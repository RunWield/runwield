import { planWorkspace, type Project } from "@runwield/projects";
import type { Entry, Plan, PlanWriter, StorageAdapter } from "./adapter.ts";

export interface DeletePreview {
    removed: Plan[];
    detached: Plan[];
    dependents: Plan[];
    unpublished: Plan[];
}

function scope(preview: DeletePreview) {
    const names = (plans: Plan[]) => plans.map((p) => [p.id, p.name, p.archived]).sort();
    return JSON.stringify([names(preview.removed), names(preview.detached), names(preview.unpublished)]);
}

export interface DeleteOptions {
    expected?: DeletePreview;
    cascade?: boolean;
    discardUnpublished?: boolean;
}

export function management(
    project: Project,
    storage: StorageAdapter,
    find: (ref: string) => Promise<Entry>,
    read: (entry: Entry) => Promise<Plan>,
    assertWriter: (id: string, writer?: PlanWriter) => Promise<void>,
    availableName: (name: string, siblings: Entry[]) => string,
) {
    const workspace = planWorkspace(project);
    async function exclusive<T>(ids: string[], operation: () => Promise<T>) {
        const keys = [...new Set(ids)].sort();
        function next(index: number): Promise<T> {
            if (index === keys.length) return operation();
            return storage.runExclusive(keys[index], () => next(index + 1));
        }
        return next(0);
    }

    function move(ref: string, name?: string, archived?: boolean) {
        return storage.runExclusive("catalog", async () => {
            const entry = await find(ref);
            if (archived !== undefined && entry.parentId) throw new Error("Archive or restore the parent Plan.");
            const entries = await storage.list("plan", entry.archived);
            const family = entries.filter((e) => e.id === entry.id || e.parentId === entry.id);
            return exclusive(
                family.map((e) => e.id),
                async () => {
                    for (const member of family) await assertWriter(member.id);
                    const plan = await read(entry);
                    if (plan.archived === archived) return plan;
                    const destination = archived ?? plan.archived;
                    const siblings = (await storage.list("plan", destination)).filter(
                        (e) => e.id !== plan.id && e.parentId === entry.parentId,
                    );
                    const next = {
                        ...plan,
                        name: availableName(name ?? plan.name, siblings),
                        archived: destination,
                        archivedAt: destination ? (plan.archivedAt ?? new Date().toISOString()) : undefined,
                    };
                    await storage.save(next, plan);
                    return next;
                },
            );
        });
    }

    async function impact(ref: string, cascade: boolean) {
        const entry = await find(ref);
        const entries = [...(await storage.list("plan", false)), ...(await storage.list("plan", true))];
        const plans = await Promise.all(entries.map(read));
        const selected = new Set([entry.id]);
        const dependents = new Set<string>();
        let previous = 0;
        while (previous !== selected.size) {
            previous = selected.size;
            for (const plan of plans) {
                if (plan.parentId && selected.has(plan.parentId)) selected.add(plan.id);
                if (!selected.has(plan.id) && plan.dependencies.some((id) => selected.has(id))) {
                    dependents.add(plan.id);
                    if (cascade) selected.add(plan.id);
                }
            }
        }
        const removed = plans.filter((p) => selected.has(p.id));
        const detached = plans.filter((p) => !selected.has(p.id) && p.dependencies.some((id) => selected.has(id)));
        const unpublished: Plan[] = [];
        for (const plan of removed) {
            if (
                await workspace.hasUnpublishedWork(
                    plan.id,
                    plan.state.publication.status === "published" ? plan.state.publication.commit : undefined,
                )
            )
                unpublished.push(plan);
        }
        return { selected, removed, detached, unpublished, dependents: plans.filter((p) => dependents.has(p.id)) };
    }

    async function removeLocked(ref: string, options: DeleteOptions) {
        const preview = await impact(ref, Boolean(options.cascade));
        return exclusive([...preview.selected, ...preview.detached.map((p) => p.id)], async () => {
            const result = await impact(ref, Boolean(options.cascade));
            if (scope(result) !== scope(options.expected ?? preview)) {
                throw new Error("Plans changed. Review the deletion again.");
            }
            if (result.detached.length && options.cascade === undefined)
                throw new Error("Choose whether to cascade deletion.");
            if (result.unpublished.length && !options.discardUnpublished) {
                throw new Error(
                    `Confirm removal of unpublished work: ${result.unpublished.map((p) => p.name).join(", ")}`,
                );
            }
            for (const plan of [...result.removed, ...result.detached]) await assertWriter(plan.id);
            for (const plan of result.detached) {
                await storage.save(
                    { ...plan, dependencies: plan.dependencies.filter((id) => !result.selected.has(id)) },
                    plan,
                );
            }
            for (const plan of result.removed) {
                await workspace.discard(plan.id);
                await storage.setPreviousBody(plan.id);
                if (!plan.parentId || !result.selected.has(plan.parentId)) await storage.remove(plan);
            }
            return result.removed.map((p) => p.id);
        });
    }
    function remove(ref: string, options: DeleteOptions = {}) {
        return storage.runExclusive("catalog", () => removeLocked(ref, options));
    }

    async function previewPrune(retentionDays: number) {
        if (!Number.isFinite(retentionDays) || retentionDays < 0) throw new Error("Invalid retention period");
        const cutoff = Date.now() - retentionDays * 86400000;
        const eligible: Plan[] = [];
        for (const entry of await storage.list("plan", true)) {
            if (entry.parentId) continue;
            const plan = await read(entry);
            if (plan.archivedAt && Date.parse(plan.archivedAt) <= cutoff) {
                const preview = await impact(plan.id, false);
                if (!preview.unpublished.length && !preview.detached.some((dependent) => !dependent.archived))
                    eligible.push(plan);
            }
        }
        return eligible;
    }

    async function prune(retentionDays: number, options?: { expected: Plan[] }) {
        return storage.runExclusive("catalog", async () => {
            const eligible = await previewPrune(retentionDays);
            const ids = (plans: Plan[]) => JSON.stringify(plans.map((p) => [p.id, p.archivedAt]).sort());
            if (options && ids(options.expected) !== ids(eligible))
                throw new Error("Archive changed. Review pruning again.");
            const removed: string[] = [];
            for (const plan of eligible) {
                removed.push(...(await removeLocked(plan.id, { cascade: false })));
            }
            return removed;
        });
    }
    return {
        rename: (ref: string, name: string) => move(ref, name),
        archive: (ref: string) => move(ref, undefined, true),
        restore: (ref: string) => move(ref, undefined, false),
        previewDelete: (ref: string, cascade = true) => impact(ref, cascade),
        delete: remove,
        previewPrune,
        prune,
    };
}
