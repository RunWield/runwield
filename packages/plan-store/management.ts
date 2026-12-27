import { approvalHash, transition, PlanStatuses, type PlanStatus } from "@runwield/plan-lifecycle";
import { planWorkspace, type Project } from "@runwield/projects";
import type { Entry, Plan, PlanWriter, StorageAdapter } from "./adapter.ts";
import { planRevision, resolve, withPlanLocks } from "./adapter.ts";

export interface PruneCandidate {
    id: string;
    name: string;
    family: Plan[];
}

function familyContents(plans: Plan[]) {
    return JSON.stringify(plans.toSorted((a, b) => a.id.localeCompare(b.id)));
}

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

export type PlanCleanup =
    | { mode: "delete"; id: string }
    | { mode: "archive"; id: string }
    | { mode: "verify_and_archive"; id: string; userVerificationNote: string };

export interface PlanCleanupReceipt {
    mode: PlanCleanup["mode"];
    id: string;
    affectedIds: string[];
    status?: PlanStatus;
}

type WriterFor = (id: string) => PlanWriter | undefined;

interface MoveOptions {
    name?: string;
    archived?: boolean;
    expected?: Plan;
    writer?: PlanWriter;
    writerFor?: WriterFor;
    cleanup?: Exclude<PlanCleanup, { mode: "delete" }>;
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
    const activeById = async (id: string) => resolve(await storage.list("plan", false), id, true);

    function move(ref: string, { name, archived, expected, writer, writerFor, cleanup }: MoveOptions) {
        return storage.runExclusive("catalog", async () => {
            const entry = cleanup ? await activeById(ref) : await find(ref);
            if (!cleanup && archived !== undefined && entry.parentId)
                throw new Error("Archive or restore the parent Plan.");
            const entries = await storage.list("plan", entry.archived);
            const family = entries.filter((e) => e.id === entry.id || e.parentId === entry.id);
            const affectedIds = family.map((e) => e.id);
            const lockedIds = cleanup && entry.parentId ? [...affectedIds, entry.parentId] : affectedIds;
            return withPlanLocks(storage, lockedIds, async () => {
                for (const id of lockedIds)
                    await assertWriter(id, id === entry.id && writer ? writer : writerFor?.(id));
                const plan = await read(entry);
                if (expected && (plan.archived || planRevision(plan) !== planRevision(expected)))
                    throw new Error("The Plan changed. Refresh before archiving.");
                if (plan.archived === archived) return { plan, affectedIds };
                if (cleanup && plan.state.status === PlanStatuses.DRAFT)
                    throw new Error("Cleanup can only archive a non-draft Plan.");
                const destination = archived ?? plan.archived;
                const parentId = cleanup ? undefined : entry.parentId;
                const siblings = (await storage.list("plan", destination)).filter(
                    (e) => e.id !== plan.id && e.parentId === parentId,
                );
                const destinationName = availableName(name ?? plan.name, siblings);
                if (archived === false && destinationName !== plan.name)
                    throw new Error(
                        `An active Plan already uses the name "${plan.name}". Rename one before restoring.`,
                    );
                const now = new Date().toISOString();
                const next = {
                    ...plan,
                    name: destinationName,
                    parentId,
                    archived: destination,
                    archivedAt: destination ? (plan.archivedAt ?? now) : undefined,
                };
                if (cleanup?.mode === "verify_and_archive") {
                    if (plan.state.approvedHash && approvalHash(plan.body) !== plan.state.approvedHash)
                        throw new Error("Confirm the changed Plan before proceeding.");
                    next.state = transition(plan.state, {
                        type: "user_verify",
                        at: now,
                        note: cleanup.userVerificationNote,
                    });
                }
                await storage.save(next, plan);
                return { plan: next, affectedIds };
            });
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

    async function removeLocked(
        ref: string,
        options: DeleteOptions,
        family?: Plan[],
        cleanup?: { entry: Entry; writerFor?: WriterFor },
    ) {
        const preview = await impact(ref, Boolean(options.cascade));
        const parentId = cleanup?.entry.parentId;
        const lockedIds = [...preview.selected, ...preview.detached.map((p) => p.id), ...(parentId ? [parentId] : [])];
        return withPlanLocks(storage, lockedIds, async () => {
            const result = await impact(ref, Boolean(options.cascade));
            if (family && familyContents(family) !== familyContents(result.removed))
                throw new Error("Archive changed. Review pruning again.");
            if (scope(result) !== scope(options.expected ?? preview)) {
                throw new Error("Plans changed. Review the deletion again.");
            }
            if (cleanup) {
                const target = result.removed.find((plan) => plan.id === cleanup.entry.id);
                if (!target || target.archived || target.state.status !== PlanStatuses.DRAFT)
                    throw new Error("Cleanup can only delete an active draft Plan.");
                if (result.removed.length !== 1 || result.dependents.length)
                    throw new Error("Cannot delete a draft with children or dependents through Plan cleanup.");
            }
            if (result.detached.length && options.cascade === undefined)
                throw new Error("Choose whether to cascade deletion.");
            if (result.unpublished.length && !options.discardUnpublished) {
                const names = result.unpublished.map((p) => p.name).join(", ");
                throw new Error(
                    cleanup
                        ? `Cannot delete a draft with unpublished work: ${names}`
                        : `Confirm removal of unpublished work: ${names}`,
                );
            }
            for (const id of lockedIds) await assertWriter(id, cleanup?.writerFor?.(id));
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

    async function cleanupPlan(request: PlanCleanup, writerFor?: WriterFor): Promise<PlanCleanupReceipt> {
        const { mode, id } = request;
        if (mode === "delete") {
            const affectedIds = await storage.runExclusive("catalog", async () =>
                removeLocked(id, {}, undefined, { entry: await activeById(id), writerFor }),
            );
            return { mode, id, affectedIds };
        }
        const { plan, affectedIds } = await move(id, { archived: true, cleanup: request, writerFor });
        return { mode, id, affectedIds, status: plan.state.status };
    }

    async function previewPrune(retentionDays: number) {
        if (!Number.isFinite(retentionDays) || retentionDays < 0) throw new Error("Invalid retention period");
        const cutoff = Date.now() - retentionDays * 86400000;
        const eligible: PruneCandidate[] = [];
        for (const entry of await storage.list("plan", true)) {
            if (entry.parentId) continue;
            const plan = await read(entry);
            if (plan.archivedAt && Date.parse(plan.archivedAt) <= cutoff) {
                const preview = await impact(plan.id, false);
                if (!preview.unpublished.length && !preview.detached.some((dependent) => !dependent.archived))
                    eligible.push({ id: plan.id, name: plan.name, family: preview.removed });
            }
        }
        return eligible;
    }

    function prune(retentionDays: number, options?: { expected: PruneCandidate[] }) {
        return storage.runExclusive("catalog", async () => {
            const eligible = await previewPrune(retentionDays);
            const ids = (plans: PruneCandidate[]) => familyContents(plans.flatMap((p) => p.family));
            if (options && ids(options.expected) !== ids(eligible))
                throw new Error("Archive changed. Review pruning again.");
            const removed = new Set<string>();
            for (const plan of eligible) {
                // Earlier deletions detach their dependents in the same archive.
                const family = plan.family.map((member) => ({
                    ...member,
                    dependencies: member.dependencies.filter((id) => !removed.has(id)),
                }));
                for (const id of await removeLocked(plan.id, { cascade: false }, family)) removed.add(id);
            }
            return [...removed];
        });
    }
    return {
        rename: async (ref: string, name: string) => (await move(ref, { name })).plan,
        archive: async (ref: string, expected?: Plan, writer?: PlanWriter) =>
            (await move(ref, { archived: true, expected, writer })).plan,
        restore: async (ref: string) => (await move(ref, { archived: false })).plan,
        cleanup: cleanupPlan,
        previewDelete: (ref: string, cascade = true) => impact(ref, cascade),
        delete: remove,
        previewPrune,
        prune,
    };
}
