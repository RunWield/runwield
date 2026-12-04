import { randomUUID } from "node:crypto";
import { executeManagedMutation, managedLocator, managedPlanClient } from "./managed-plan-client.ts";
import type { CreateProjectWorkRecord, ProjectWorkRecord } from "./store.ts";
import {
    workRecords,
    type WorkRecordQueryOptions,
    type WorkRecordResource,
    type WorkRecordSearchResult,
} from "./work-records.ts";

export async function createManagedProjectWorkRecord(
    cwd: string,
    input: CreateProjectWorkRecord,
): Promise<ProjectWorkRecord> {
    return await executeManagedMutation(
        cwd,
        { kind: "create-project-work-record", operationId: randomUUID(), input },
        (result) => {
            if (!("createdRecord" in result)) throw new Error("Managed owner returned another Work Record result.");
            const { markdown, relativePath } = result.createdRecord;
            return workRecords.documents.toProjectDocument(workRecords.documents.parse(markdown, { relativePath }));
        },
    );
}

export async function listManagedWorkRecords(cwd: string): Promise<WorkRecordResource[]> {
    const owner = await managedPlanClient(cwd);
    if (!owner) return [];
    const result = (await owner.execute({ kind: "record-catalog" })).result;
    if (!("recordResources" in result)) throw new Error("Managed owner returned another record result.");
    return result.recordResources.map((record) => ({ ...record, path: managedLocator(cwd, record.path) }));
}
export async function searchManagedWorkRecords(
    cwd: string,
    query: string,
    options: WorkRecordQueryOptions,
): Promise<WorkRecordSearchResult> {
    const accessMode = options.includeAll ? "all" : options.accessMode || "current";
    const owner = await managedPlanClient(cwd);
    if (!owner) return { query, accessMode, records: [], staleRecordIds: [], bootstrapped: false, rebuild: null };
    const result = (await owner.execute({ kind: "record-query", query, limit: options.limit || 20, accessMode }))
        .result;
    if (!("recordSearch" in result)) throw new Error("Managed owner returned another record result.");
    return {
        ...result.recordSearch,
        records: result.recordSearch.records.map((record) => ({ ...record, path: managedLocator(cwd, record.path) })),
    };
}
