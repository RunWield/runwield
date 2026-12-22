import { PlanStatuses } from "@runwield/plan-lifecycle";
import { extractYaml, splitYamlFrontMatter } from "@runwield/parsing/front-matter";
import { readWorkRecordSources, type PlanStore, type WorkRecord } from "@runwield/plan-store";
import { join } from "node:path";
import { readdir } from "node:fs/promises";

interface LegacyRecord {
    kind?: string;
    recordId?: string;
    createdAt?: Date | string;
    status?: string;
    completionMode?: string;
    provenance?: { sourcePlans?: string[] };
}

type RecordSource = Parameters<PlanStore["workRecords"]["import"]>[0];

function validId(id: string) {
    return typeof id === "string" && /^[a-z0-9][a-z0-9_-]{0,127}$/i.test(id);
}

function historicalRecord(source: RecordSource): RecordSource {
    if ("kind" in source || !splitYamlFrontMatter(source.body)) return source;
    const { attrs } = extractYaml<LegacyRecord>(source.body);
    if (attrs?.kind !== "work_record") return source;
    const { recordId, createdAt, status, completionMode } = attrs;
    const planIds = attrs.provenance?.sourcePlans ?? [];
    const date = createdAt instanceof Date ? createdAt.toISOString() : createdAt;
    if (
        !source.name ||
        !recordId ||
        !validId(recordId) ||
        typeof date !== "string" ||
        !Number.isFinite(Date.parse(date)) ||
        !Array.isArray(planIds) ||
        !planIds.every(validId)
    )
        throw new Error(`Invalid Work Record metadata in ${source.name}.md. Check the ID, date and source Plans.`);
    // Preserve the original provenance in the Markdown. Older drafts and pending
    // records must never appear as current evidence just because they were copied.
    const record: WorkRecord = {
        kind: "work-record",
        id: recordId,
        name: source.name,
        body: source.body,
        sourceKey: source.sourceKey,
        createdAt: date,
        planIds,
        archived: status !== "approved",
    };
    if (
        status === "approved" &&
        (completionMode === PlanStatuses.VERIFIED || completionMode === PlanStatuses.USER_VERIFIED)
    )
        record.completionMode = completionMode;
    return record;
}

export async function readRepositoryRecords(folder: string) {
    const sources: RecordSource[] = [];
    for (const file of await readdir(folder, { withFileTypes: true })) {
        if (!file.isFile() || !file.name.toLowerCase().endsWith(".md")) continue;
        const [source] = await readWorkRecordSources(join(folder, file.name));
        sources.push(historicalRecord(source));
    }
    return sources;
}

export async function importRecords(store: PlanStore, sources: RecordSource[]) {
    const saved = await store.workRecords.list(true);
    let imported = 0;
    for (const source of sources) {
        const prior = saved.find(
            (r) => (source.sourceKey && r.sourceKey === source.sourceKey) || ("kind" in source && r.id === source.id),
        );
        if (prior) {
            if (
                "kind" in source &&
                prior.id === source.id &&
                prior.sourceKey !== source.sourceKey &&
                prior.body !== source.body
            )
                throw new Error(
                    `Work Record ${source.name} conflicts with saved record ${prior.id}. The saved record is unchanged.`,
                );
            continue;
        }
        saved.push(await store.workRecords.import(source));
        imported++;
    }
    console.log(`[RunWield] Work Records: ${imported} imported, ${sources.length - imported} already saved.`);
}
