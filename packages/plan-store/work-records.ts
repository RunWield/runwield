import { randomUUID } from "node:crypto";
import {
    availableName,
    checkBody,
    resolve,
    type Entry,
    type WorkRecord,
    type StorageAdapter,
    type WorkRecordProposal,
} from "./adapter.ts";

export interface WriteWorkRecord {
    id?: string;
    sourceKey?: string;
    name?: string;
    body: string;
    expectedBody?: string;
    planIds?: string[];
    completionMode?: WorkRecord["completionMode"];
    proposals?: Omit<WorkRecordProposal, "decision">[];
}

export interface PendingProposal {
    successorId: string;
    recordId: string;
    reason: string;
}

export function records(storage: StorageAdapter) {
    const entries = async () => [
        ...(await storage.list("work-record", false)),
        ...(await storage.list("work-record", true)),
    ];
    async function read(entry: Entry) {
        const record = await storage.read(entry);
        if (record.kind !== "work-record") throw new Error("Expected a Work Record");
        return record;
    }

    // The decision lives on the successor. Reading both sides never requires a second metadata write.
    async function history() {
        const documents = await Promise.all((await entries()).map(read));
        const replacements = new Map<string, string>();
        for (const record of documents)
            for (const proposal of record.proposals ?? []) {
                if (proposal.decision === "confirm") replacements.set(proposal.recordId, record.id);
            }
        return documents.map((record) =>
            replacements.has(record.id) ? { ...record, supersededBy: replacements.get(record.id) } : record,
        );
    }
    const current = (record: WorkRecord) => !record.archived && !record.supersededBy;
    async function get(ref: string) {
        const documents = await history();
        const entry = resolve(documents, ref);
        return documents.find((doc) => doc.id === entry.id)!;
    }
    async function list(all = false) {
        const documents = await history();
        return all ? documents : documents.filter(current);
    }
    async function write(input: WriteWorkRecord) {
        return storage.runExclusive("catalog", async () => {
            if (input.id === undefined && input.sourceKey) {
                const prior = (await history()).find((record) => record.sourceKey === input.sourceKey);
                if (prior) return prior;
            }
            const all = await entries();
            const saved = input.id === undefined ? undefined : await read(resolve(all, input.id, true));
            checkBody(input, saved?.body);
            if (saved?.archived) throw new Error("Restore the archived Work Record before editing.");
            if (
                saved &&
                (input.sourceKey !== undefined || input.proposals !== undefined || input.completionMode !== undefined)
            )
                throw new Error("An edit cannot change Work Record evidence or supersession decisions.");
            const ids = new Set<string>();
            const proposals = input.proposals?.map(({ recordId, reason }) => {
                resolve(all, recordId, true);
                if (ids.has(recordId) || !reason.trim())
                    throw new Error("Each replacement needs a distinct predecessor and reason.");
                ids.add(recordId);
                return { recordId, reason };
            });
            const record: WorkRecord = {
                ...saved,
                id: saved?.id ?? randomUUID(),
                kind: "work-record",
                archived: false,
                name: availableName(
                    input.name ?? saved?.name,
                    all.filter((e) => e.id !== saved?.id),
                ),
                body: input.body,
                planIds: input.planIds ?? saved?.planIds ?? [],
                createdAt: saved?.createdAt ?? new Date().toISOString(),
                ...(input.sourceKey && { sourceKey: input.sourceKey }),
                ...(proposals && { proposals }),
                ...(input.completionMode && { completionMode: input.completionMode }),
            };
            await storage.save(record, saved);
            return record;
        });
    }
    async function search(query: string, all = false) {
        const needle = query.toLowerCase();
        return (await list(all)).filter((record) => (record.name + "\n" + record.body).toLowerCase().includes(needle));
    }
    function move(ref: string, archived: boolean) {
        return storage.runExclusive("catalog", async () => {
            const record = await read(resolve(await entries(), ref));
            if (record.archived === archived) return record;
            const next = { ...record, archived, archivedAt: archived ? new Date().toISOString() : undefined };
            await storage.save(next, record);
            return next;
        });
    }
    async function pendingProposals(successorId?: string): Promise<PendingProposal[]> {
        const pending: PendingProposal[] = [];
        for (const record of await list()) {
            if (successorId && successorId !== record.id) continue;
            for (const { recordId, reason, decision } of record.proposals ?? [])
                if (!decision) pending.push({ successorId: record.id, recordId, reason });
        }
        return pending;
    }
    function decide(successorId: string, predecessorId: string, decision: "confirm" | "reject") {
        return storage.runExclusive("catalog", async () => {
            const documents = await history();
            const record = documents.find((item) => item.id === successorId);
            if (
                !record ||
                !current(record) ||
                !record.proposals?.some((p) => p.recordId === predecessorId && !p.decision)
            )
                throw new Error("No pending proposal for these Work Records.");
            if (decision === "confirm" && !documents.some((item) => item.id === predecessorId && current(item)))
                throw new Error("The earlier Work Record is no longer current.");
            const proposals = record.proposals.map((p) => (p.recordId === predecessorId ? { ...p, decision } : p));
            await storage.save({ ...record, proposals }, record);
        });
    }
    async function previewPrune(days: number) {
        if (!Number.isFinite(days) || days < 0) throw new Error("Invalid retention period");
        const cutoff = Date.now() - days * 86400000;
        const all = await history();
        const referenced = new Set(
            all.flatMap((record) => record.proposals?.filter((p) => !p.decision).map((p) => p.recordId) ?? []),
        );
        const successors = new Set(all.map((record) => record.supersededBy));
        return all
            .filter(
                (record) =>
                    record.archived &&
                    record.archivedAt &&
                    Date.parse(record.archivedAt) <= cutoff &&
                    !referenced.has(record.id) &&
                    !successors.has(record.id),
            )
            .sort((a, b) => a.id.localeCompare(b.id));
    }
    function prune(days: number, { expected }: { expected: WorkRecord[] }) {
        return storage.runExclusive("catalog", async () => {
            const eligible = await previewPrune(days);
            if (JSON.stringify(expected) !== JSON.stringify(eligible))
                throw new Error("Work Records changed. Review pruning again.");
            for (const record of eligible) await storage.remove(record);
            return eligible.map((record) => record.id);
        });
    }
    return {
        list,
        get,
        write,
        search,
        import: (input: Omit<WriteWorkRecord, "id">) => write({ ...input, id: undefined }),
        archive: (ref: string) => move(ref, true),
        restore: (ref: string) => move(ref, false),
        pendingProposals,
        decide,
        previewPrune,
        prune,
    };
}
