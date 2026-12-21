import { createHash, randomUUID } from "node:crypto";
import {
    approvalHash,
    canResetExecution,
    initialState,
    transition,
    type PlanEvent,
    type PlanExecution,
    type PlanDependency,
    type PlanDelivery,
} from "@runwield/plan-lifecycle";
import { openRegistry, projectGit, type Project } from "@runwield/projects";
import type { Entry, DocumentKind, Plan, PlanType, PlanWriter, StorageAdapter } from "./adapter.ts";
import { records } from "./work-records.ts";
import { availableName, resolve, checkBody, withPlanLocks, planRevision, reviewDigest } from "./adapter.ts";
import { filesystemStorage } from "./filesystem.ts";
import { management } from "./management.ts";

export type {
    Entry,
    DocumentKind,
    Plan,
    PlanSummary,
    PlanType,
    PlanWriter,
    StorageAdapter,
    StoredDocument,
    WorkRecord,
} from "./adapter.ts";
export { planRevision } from "./adapter.ts";
export { readWorkRecordSource } from "./filesystem.ts";
export { approvalHash } from "@runwield/plan-lifecycle";
export type { PlanEvent, PlanExecution, PlanState, PlanStatus } from "@runwield/plan-lifecycle";

interface WriteDocument {
    id?: string;
    name?: string;
    body: string;
    expectedBody?: string;
}

export interface WritePlan extends WriteDocument {
    type?: PlanType;
    parentId?: string;
    dependencies?: string[];
    initialSettings?: Plan["initialSettings"];
    review?: boolean;
}

interface ReadPlanOptions {
    refreshTitle?: boolean;
}

export interface ReviewDocumentDecision {
    writer: PlanWriter;
    expectedRevision: string;
    body?: string;
    delivery?: PlanDelivery;
}

export interface PlanReviewDecision {
    documents: ReviewDocumentDecision[];
    approved?: boolean;
    deviationReason?: string;
}

export class PlanReviewConflict extends Error {}

export type { WriteWorkRecord, PendingProposal } from "./work-records.ts";
export type { WorkRecordProposal } from "./adapter.ts";

export class PlanInUse extends Error {
    constructor(
        readonly id: string,
        readonly owner: string,
    ) {
        super(`Plan ${id} is in use by ${owner}. Confirm takeover to continue.`);
    }
}

export function canResetPlanExecution(plan: Plan): boolean {
    return plan.type === "change" && canResetExecution(plan.state);
}

export type OpenStorage = (project: Project) => StorageAdapter;

export function openPlanStore(project: Project, adapter: OpenStorage = filesystemStorage) {
    const storage = adapter(project);
    const list = (kind: DocumentKind, archived = false) => storage.list(kind, archived);
    const allPlans = async () => [...(await list("plan")), ...(await list("plan", true))];
    async function find(ref: string, exact = false) {
        const entries = await list("plan");
        if (entries.some((e) => e.id === ref)) return resolve(entries, ref, true);
        const archived = await list("plan", true);
        if (exact || archived.some((e) => e.id === ref)) return resolve(archived, ref, true);
        return resolve(entries.some((e) => e.name === ref) ? entries : archived, ref);
    }
    async function readPlan(entry: Entry, refreshTitle = false) {
        const document = await storage.read(entry, refreshTitle);
        if (document.kind !== "plan") throw new Error("Expected a Plan");
        return document;
    }
    const get = async (ref: string, options?: ReadPlanOptions) => readPlan(await find(ref), options?.refreshTitle);
    async function assertWriter(id: string, writer?: PlanWriter) {
        const held = await storage.writer(id);
        if (writer && (writer.id !== id || held?.token !== writer.token)) throw new Error("Plan lock lost");
        if (held && !writer) throw new PlanInUse(id, held.owner);
    }
    async function mutate<T>(ref: string, writer: PlanWriter | undefined, fn: (plan: Plan) => Promise<T>) {
        const { id } = await find(ref);
        return storage.runExclusive(id, async () => {
            await assertWriter(id, writer);
            const plan = await readPlan(await find(id, true));
            if (plan.archived) throw new Error("Restore the archived Plan before editing.");
            return fn(plan);
        });
    }
    async function lock(ref: string, owner: string, confirm?: (owner: string) => Promise<boolean>) {
        const { id } = await find(ref);
        const previous = await storage.writer(id);
        // Never hold a filesystem lock while the user decides.
        if (previous && !(await confirm?.(previous.owner))) throw new PlanInUse(id, previous.owner);
        return storage.runExclusive(id, async () => {
            if ((await find(id, true)).archived) throw new Error("Cannot lock an archived Plan.");
            await assertWriter(id, previous);
            const writer: PlanWriter = { id, owner, token: randomUUID() };
            await storage.setWriter(id, writer);
            return writer;
        });
    }
    async function unlock(writer: PlanWriter) {
        await storage.runExclusive(writer.id, async () => {
            await assertWriter(writer.id, writer);
            await storage.setWriter(writer.id);
        });
    }

    async function clearLock(ref: string, confirm: (owner: string) => Promise<boolean>) {
        const writer = await storage.writer((await find(ref)).id);
        if (!writer || !(await confirm(writer.owner))) return false;
        await unlock(writer);
        return true;
    }

    async function write(input: WritePlan, writer?: PlanWriter): Promise<Plan> {
        if (input.id !== undefined) {
            const current = await find(input.id, true);
            const update = () =>
                mutate(current.id, writer, async (plan) => {
                    checkBody(input, plan.body);
                    if (
                        (input.parentId !== undefined && input.parentId !== plan.parentId) ||
                        (input.type !== undefined && input.type !== plan.type) ||
                        (input.name !== undefined && input.name !== plan.name) ||
                        input.initialSettings !== undefined
                    ) {
                        throw new Error("Use rename to change the name. Parent, type and initial settings are fixed.");
                    }
                    const next = { ...plan, body: input.body, dependencies: input.dependencies ?? plan.dependencies };
                    if (input.dependencies) await checkDependencies(plan.id, input.dependencies);
                    if (plan.body !== next.body) {
                        await storage.setPreviousBody(
                            plan.id,
                            input.review
                                ? JSON.stringify({ body: plan.body, hash: reviewDigest(next.body) })
                                : undefined,
                        );
                    }
                    await storage.save(next, plan);
                    return next;
                });
            return input.dependencies ? storage.runExclusive("catalog", update) : update();
        }
        if (writer) throw new Error("A writer must specify the Plan ID.");
        return insert(input);
    }

    function insert(input: NewPlan, sourceKey?: string, archived = false, planningCwd?: string) {
        return storage.runExclusive("catalog", async () => {
            if (sourceKey) {
                for (const entry of await allPlans()) {
                    const saved = await readPlan(entry);
                    if (saved.sourceKey === sourceKey) return saved;
                }
            }
            const checkout =
                planningCwd && !input.parentId ? await projectGit.planningCheckoutAt(project, planningCwd) : undefined;
            const requestedName = input.name?.trim();
            const pending = checkout?.pendingPlanId;
            const retryId = pending ?? (requestedName === checkout?.firstDraftName ? checkout?.planId : undefined);
            if (retryId) {
                if (checkout?.firstDraftName !== undefined && requestedName !== checkout.firstDraftName)
                    throw new Error("Finish saving the first Plan in this checkout before creating another.");
                const saved = (await allPlans()).find(({ id }) => id === retryId);
                if (saved) return await readPlan(saved);
                if (!pending) throw new Error("The first Plan in this checkout could not be found.");
            }
            const entries = await list("plan", archived);
            const type = input.type ?? "change";
            if (input.parentId !== undefined) {
                const parent = await readPlan(resolve(entries, input.parentId, true));
                if (parent.type === "change" || parent.parentId || type !== "change")
                    throw new Error("Only PROJECT Plans can contain child changes.");
            }
            const name = availableName(
                input.name,
                entries.filter((e) => e.parentId === input.parentId),
            );
            const plan: Plan = {
                id: pending ?? randomUUID(),
                kind: "plan",
                name,
                archived,
                ...(archived && { archivedAt: new Date().toISOString() }),
                ...(sourceKey && { sourceKey }),
                type,
                parentId: input.parentId,
                body: input.body,
                dependencies: input.dependencies ?? [],
                initialSettings: input.initialSettings ?? {},
                state: initialState(),
            };
            await checkDependencies(plan.id, plan.dependencies);
            if (checkout && !checkout.planId)
                await openRegistry(project).reserveCheckout(checkout.id, plan.id, requestedName ?? name, pending);
            await storage.save(plan);
            return plan;
        });
    }
    async function checkDependencies(id: string, dependencies: string[]) {
        if (!dependencies.length) return;
        const entries = await allPlans();
        const pending = [...dependencies];
        const seen = new Set<string>();
        while (pending.length) {
            const dep = pending.pop()!;
            if (dep === id) throw new Error("A Plan cannot depend on itself, even indirectly.");
            if (seen.has(dep)) continue;
            seen.add(dep);
            const saved = await readPlan(resolve(entries, dep, true));
            pending.push(...saved.dependencies);
        }
    }
    async function dependencyStates(plan: Plan): Promise<PlanDependency[]> {
        const entries = await allPlans();
        return Promise.all(
            plan.dependencies.map(async (id) => {
                const entry = entries.find((e) => e.id === id);
                return { id, name: entry?.name, status: entry ? (await readPlan(entry)).state.status : null };
            }),
        );
    }
    function transitionPlan(plan: Plan, event: PlanEvent) {
        const state = transition(plan.state, event);
        const next = { ...plan, state };
        if (
            state.status === "draft" ||
            state.status === "user_verified" ||
            state.status === "closed_without_verification" ||
            event.type === "begin_execution_reset"
        )
            delete next.validationCheckpoint;
        return next;
    }
    async function apply(plan: Plan, event: PlanEvent) {
        const next = transitionPlan(plan, event);
        await storage.save(next, plan);
        if (event.type === "approve" || event.type === "accept_deviation") await storage.setPreviousBody(plan.id);
        return next;
    }
    function approve(ref: string, reviewedHash: string, writer?: PlanWriter) {
        return mutate(ref, writer, (plan) => apply(plan, { type: "approve", body: plan.body, reviewedHash }));
    }
    function decideDeviation(ref: string, reviewedHash: string, reason: string | null, writer?: PlanWriter) {
        return mutate(ref, writer, (plan) =>
            apply(
                plan,
                reason === null
                    ? { type: "decline_deviation", body: plan.body, reviewedHash }
                    : { type: "accept_deviation", body: plan.body, reviewedHash, reason },
            ),
        );
    }
    function saveReview({ documents, approved, deviationReason }: PlanReviewDecision) {
        const ids = documents.map(({ writer }) => writer.id);
        const primaryId = ids[0];
        if (!primaryId || new Set(ids).size !== ids.length) throw new Error("A review needs distinct Plan IDs.");
        return storage.runExclusive("catalog", () =>
            withPlanLocks(storage, ids, async () => {
                const entries = await list("plan");
                const current = await Promise.all(
                    documents.map(async ({ writer, expectedRevision }) => {
                        await assertWriter(writer.id, writer);
                        const entry = entries.find(({ id }) => id === writer.id);
                        const plan = entry && (await readPlan(entry));
                        if (!plan || planRevision(plan) !== expectedRevision) throw new PlanReviewConflict();
                        return plan;
                    }),
                );
                const children =
                    current[0].type === "sequence" ? entries.filter(({ parentId }) => parentId === primaryId) : [];
                if (children.length !== ids.length - 1 || children.some(({ id }) => !ids.includes(id)))
                    throw new PlanReviewConflict();

                const updates = current.map((plan, index) => {
                    const body = documents[index].body ?? plan.body;
                    const edited = body !== plan.body;
                    const reviewedHash = approvalHash(body);
                    const changed = plan.state.approvedHash !== null && plan.state.approvedHash !== reviewedHash;
                    let next = edited ? { ...plan, body } : plan;
                    if (changed && approved !== undefined) {
                        next = transitionPlan(
                            next,
                            approved
                                ? {
                                      type: "accept_deviation",
                                      body,
                                      reviewedHash,
                                      reason:
                                          deviationReason?.trim() || "User accepted the changed Plan during review.",
                                  }
                                : { type: "decline_deviation", body, reviewedHash },
                        );
                    } else if (approved) {
                        next = transitionPlan(next, { type: "approve", body, reviewedHash });
                    }
                    const delivery = documents[index].delivery;
                    if (approved && delivery) next = { ...next, state: { ...next.state, approvedDelivery: delivery } };
                    if (index === 0 && approved && next.type === "epic" && next.state.status === "approved")
                        next = transitionPlan(next, { type: "set_status", status: "ready_for_decomposition" });
                    return { plan, next, edited };
                });
                for (const { plan, next, edited } of updates) {
                    if (next === plan) continue;
                    if (edited && !approved)
                        await storage.setPreviousBody(
                            plan.id,
                            JSON.stringify({ body: plan.body, hash: reviewDigest(next.body) }),
                        );
                    await storage.save(next, plan);
                    if (approved) await storage.setPreviousBody(plan.id);
                }
                return updates[0].next;
            }),
        );
    }
    async function review(ref: string) {
        const plan = await get(ref);
        const hash = approvalHash(plan.body);
        const raw = await storage.previousBody(plan.id);
        const previous: PreviousBody | undefined = raw ? JSON.parse(raw) : undefined;
        const approved = plan.state.approvedHash;
        return {
            plan,
            hash,
            changed: approved !== null && approved !== hash,
            previousBody: approved !== hash && previous?.hash === reviewDigest(plan.body) ? previous.body : undefined,
        };
    }
    function checkRevision(plan: Plan, expected?: string) {
        if (expected !== undefined && planRevision(plan) !== expected)
            throw new Error("Plan changed. Refresh the Plan before continuing.");
    }
    async function startEvent(plan: Plan, expected?: string, execution?: PlanExecution): Promise<PlanEvent> {
        checkRevision(plan, expected);
        if (plan.parentId && (await get(plan.parentId)).state.status === "on_hold")
            throw new Error("Resume the parent Plan before starting a child.");
        return {
            type: "start",
            executionId: randomUUID(),
            execution,
            body: plan.body,
            dependencies: await dependencyStates(plan),
        };
    }
    function checkStart(writer: PlanWriter, expectedRevision?: string) {
        return mutate(writer.id, writer, async (plan) => {
            transition(plan.state, await startEvent(plan, expectedRevision));
            return plan;
        });
    }
    function start(writer: PlanWriter, expectedRevision?: string, execution?: PlanExecution) {
        return mutate(writer.id, writer, async (plan) =>
            apply(plan, await startEvent(plan, expectedRevision, execution)),
        );
    }
    function resetExecution(
        writer: PlanWriter,
        expectedRevision: string,
        prepareReset: (plan: Plan) => Promise<() => Promise<void>>,
    ) {
        return mutate(writer.id, writer, async (plan) => {
            checkRevision(plan, expectedRevision);
            if (!canResetPlanExecution(plan)) throw new Error("This Plan cannot reset its execution worktree.");
            if (approvalHash(plan.body) !== plan.state.approvedHash)
                throw new Error("Confirm the changed Plan before resetting execution.");
            const restoreCheckout = await prepareReset(plan);
            const pending = plan.state.executionResetPending
                ? plan
                : await apply(plan, { type: "begin_execution_reset", executionId: randomUUID() });
            try {
                checkRevision(await readPlan(pending), planRevision(pending));
                await restoreCheckout();
                return await apply(pending, { type: "finish_execution_reset" });
            } catch (error) {
                const detail = error instanceof Error ? error.message : String(error);
                throw new Error(`The worktree reset is unfinished. Inspect it and confirm the reset again. ${detail}`, {
                    cause: error,
                });
            }
        });
    }
    function saveValidationCheckpoint(writer: PlanWriter, checkpoint: string | undefined, expectedRevision: string) {
        return mutate(writer.id, writer, async (plan) => {
            checkRevision(plan, expectedRevision);
            if (plan.state.approvedHash !== approvalHash(plan.body))
                throw new Error("Confirm the changed Plan before proceeding.");
            const next = { ...plan, validationCheckpoint: checkpoint };
            await storage.save(next, plan);
            return next;
        });
    }
    function advance(writer: PlanWriter, event: ProgressEvent, expectedRevision?: string) {
        return mutate(writer.id, writer, (plan) => {
            checkRevision(plan, expectedRevision);
            const recovery =
                event.type === "reset_to_draft" ||
                event.type === "return_to_planning" ||
                (event.type === "set_status" &&
                    (event.status === "on_hold" || event.status === "closed_without_verification"));
            if (!recovery && plan.state.approvedHash && approvalHash(plan.body) !== plan.state.approvedHash)
                throw new Error("Confirm the changed Plan before proceeding.");
            return apply(plan, event);
        });
    }
    function attach(ref: string, bytes: Uint8Array, writer?: PlanWriter) {
        const content = Uint8Array.from(bytes);
        return mutate(ref, writer, async (plan) => {
            const digest = createHash("sha256").update(content).digest("hex");
            await storage.putAttachment(plan, digest, content);
            return digest;
        });
    }
    async function attachment(ref: string, digest: string) {
        if (!/^[a-f0-9]{64}$/.test(digest)) throw new Error("Invalid attachment digest");
        return storage.readAttachment(await find(ref), digest);
    }
    async function saveManualQa(writer: PlanWriter, markdown: string): Promise<boolean> {
        if (!markdown.trim()) throw new Error("The checklist is empty.");
        return await mutate(writer.id, writer, async (plan) => {
            if (plan.manualQaAttachment) return false;
            const bytes = new TextEncoder().encode(markdown);
            const digest = createHash("sha256").update(bytes).digest("hex");
            await storage.putAttachment(plan, digest, bytes);
            await storage.save({ ...plan, manualQaAttachment: digest }, plan);
            return true;
        });
    }
    async function manualQa(ref: string): Promise<string | undefined> {
        const plan = await get(ref);
        if (plan.manualQaAttachment)
            return new TextDecoder().decode(await attachment(plan.id, plan.manualQaAttachment));
    }
    const listings = (archived = false) => list("plan", archived);
    const plans = {
        list: listings,
        summaries: (archived = false) => storage.listPlanSummaries(archived),
        get,
        write,
        /** Reserve the source checkout before making a new top-level draft visible. */
        createPlanningDraft: (input: NewPlan, cwd: string) => insert(input, undefined, false, cwd),
        import: (input: ImportPlan) => insert(input, input.sourceKey, input.archived),
        attach,
        attachment,
        saveManualQa,
        manualQa,
        lock,
        unlock,
        clearLock,
        approve,
        review,
        saveReview,
        decideDeviation,
        checkWriter: (writer: PlanWriter) => mutate(writer.id, writer, (plan) => Promise.resolve(plan)),
        saveValidationCheckpoint,
        checkStart,
        start,
        resetExecution,
        advance,
        ...management(project, storage, find, readPlan, assertWriter, availableName),
    };
    const workRecords = records(storage);
    return { plans, workRecords };
}

interface PreviousBody {
    body: string;
    hash: string;
}
type NewPlan = Omit<WritePlan, "id">;
export interface ImportPlan extends NewPlan {
    sourceKey?: string;
    archived?: boolean;
}
export type ProgressEvent = Exclude<
    PlanEvent,
    | { type: "start" | "approve" | "accept_deviation" | "decline_deviation" }
    | { type: "begin_execution_reset" | "finish_execution_reset" }
>;
export type PlanStore = ReturnType<typeof openPlanStore>;
