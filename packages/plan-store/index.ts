import { createHash, randomUUID } from "node:crypto";
import { approvalHash, initialState, transition, type PlanEvent, type PlanDependency } from "@runwield/plan-lifecycle";
import type { Project } from "@runwield/projects";
import type { Entry, DocumentKind, Plan, PlanType, PlanWriter, StorageAdapter, WorkRecord } from "./adapter.ts";
import { filesystemStorage } from "./filesystem.ts";
import { management } from "./management.ts";

export type {
    Entry,
    DocumentKind,
    Plan,
    PlanType,
    PlanWriter,
    StorageAdapter,
    StoredDocument,
    WorkRecord,
} from "./adapter.ts";
export { approvalHash } from "@runwield/plan-lifecycle";
export type { PlanEvent, PlanState, PlanStatus } from "@runwield/plan-lifecycle";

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

export interface WriteWorkRecord extends WriteDocument {
    planIds?: string[];
}

export class PlanInUse extends Error {
    constructor(
        readonly id: string,
        readonly owner: string,
    ) {
        super(`Plan ${id} is in use by ${owner}. Confirm takeover to continue.`);
    }
}

function availableName(name: string | undefined, siblings: Entry[]) {
    const base = name?.trim();
    if (!base || base === "." || base === ".." || /[\/\\\x00-\x1f]/.test(base)) {
        throw new Error("A document needs a valid name.");
    }
    const taken = new Set(siblings.map((e) => e.name.toLowerCase()));
    let candidate = base;
    for (let n = 2; taken.has(candidate.toLowerCase()); n++) candidate = `${base}-${n}`;
    return candidate;
}

function resolve(entries: Entry[], ref: string, exact = false) {
    const byId = entries.find((e) => e.id === ref);
    if (byId) return byId;
    const matches = exact ? [] : entries.filter((e) => e.name === ref);
    if (matches.length > 1) throw new Error(`Ambiguous name "${ref}". Use the ID.`);
    if (!matches.length) throw new Error(`Document not found: ${ref}`);
    return matches[0];
}

function checkBody(input: WriteDocument, body?: string) {
    if (input.expectedBody !== undefined && input.expectedBody !== body) {
        throw new Error("This document changed since you opened it. Reload before saving.");
    }
}

function reviewDigest(body: string) {
    return createHash("sha256").update(body).digest("hex");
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
    async function readPlan(entry: Entry) {
        const document = await storage.read(entry);
        if (document.kind !== "plan") throw new Error("Expected a Plan");
        return document;
    }
    const get = async (ref: string) => readPlan(await find(ref));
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

    function insert(input: NewPlan, sourceKey?: string, archived = false) {
        return storage.runExclusive("catalog", async () => {
            if (sourceKey) {
                for (const entry of await allPlans()) {
                    const saved = await readPlan(entry);
                    if (saved.sourceKey === sourceKey) return saved;
                }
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
                id: randomUUID(),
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
            await storage.save(plan);
            return plan;
        });
    }
    async function checkDependencies(id: string, dependencies: string[]) {
        if (!dependencies.length) return;
        const entries = await allPlans();
        for (const dep of dependencies) {
            if (dep === id) throw new Error("A Plan cannot depend on itself.");
            resolve(entries, dep, true);
        }
    }
    async function dependencyStates(plan: Plan): Promise<PlanDependency[]> {
        const entries = await allPlans();
        return Promise.all(
            plan.dependencies.map(async (id) => {
                const entry = entries.find((e) => e.id === id);
                return { id, status: entry ? (await readPlan(entry)).state.status : null };
            }),
        );
    }
    async function apply(plan: Plan, event: PlanEvent) {
        const state = transition(plan.state, event);
        const next = { ...plan, state };
        await storage.save(next, plan);
        if (event.type === "approve" || event.type === "accept_deviation") await storage.setPreviousBody(plan.id);
        return next;
    }
    async function approve(ref: string, reviewedHash: string, writer?: PlanWriter) {
        return mutate(ref, writer, (plan) => apply(plan, { type: "approve", body: plan.body, reviewedHash }));
    }
    async function decideDeviation(ref: string, reviewedHash: string, reason: string | null, writer?: PlanWriter) {
        return mutate(ref, writer, (plan) =>
            apply(
                plan,
                reason === null
                    ? { type: "decline_deviation", body: plan.body, reviewedHash }
                    : { type: "accept_deviation", body: plan.body, reviewedHash, reason },
            ),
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
    async function start(writer: PlanWriter) {
        return mutate(writer.id, writer, async (plan) =>
            apply(plan, { type: "start", body: plan.body, dependencies: await dependencyStates(plan) }),
        );
    }
    async function advance(writer: PlanWriter, event: ProgressEvent) {
        return mutate(writer.id, writer, (plan) => {
            if (plan.state.approvedHash && approvalHash(plan.body) !== plan.state.approvedHash)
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
    const listings = (archived = false) => list("plan", archived);
    const plans = {
        list: listings,
        get,
        write,
        import: (input: ImportPlan) => insert(input, input.sourceKey, input.archived),
        attach,
        attachment,
        lock,
        unlock,
        clearLock,
        approve,
        review,
        decideDeviation,
        start,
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
    { type: "start" | "approve" | "accept_deviation" | "decline_deviation" }
>;
export type PlanStore = ReturnType<typeof openPlanStore>;

function records(storage: StorageAdapter) {
    const list = () => storage.list("work-record", false);
    async function read(entry: Entry) {
        const record = await storage.read(entry);
        if (record.kind !== "work-record") throw new Error("Expected a Work Record");
        return record;
    }
    const get = async (ref: string) => read(resolve(await list(), ref));
    async function write(input: WriteWorkRecord): Promise<WorkRecord> {
        return storage.runExclusive("catalog", async () => {
            const entries = await list();
            const current = input.id === undefined ? undefined : await read(resolve(entries, input.id, true));
            checkBody(input, current?.body);
            const record: WorkRecord = {
                id: current?.id ?? randomUUID(),
                kind: "work-record",
                archived: false,
                name: availableName(
                    input.name ?? current?.name,
                    entries.filter((e) => e.id !== current?.id),
                ),
                body: input.body,
                planIds: input.planIds ?? current?.planIds ?? [],
            };
            await storage.save(record, current);
            return record;
        });
    }
    async function search(query: string) {
        const matches: WorkRecord[] = [];
        for (const entry of await list()) {
            const record = await read(entry);
            if ((record.name + "\n" + record.body).toLowerCase().includes(query.toLowerCase())) matches.push(record);
        }
        return matches;
    }
    return {
        list,
        get,
        write,
        search,
        import: (input: Omit<WriteWorkRecord, "id">) => write({ ...input, id: undefined }),
    };
}
