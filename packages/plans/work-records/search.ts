import { readLocalHomeStore } from "../local-plan-owner.ts";
import { managedPersonalStoreActive } from "../managed-project-connection.ts";
import { searchManagedWorkRecords } from "../managed-work-records.ts";
import { workRecordCollections } from "../project-store-collections.ts";
import type {
    WorkRecordAccessMode,
    WorkRecordReadResult,
    WorkRecordQueryOptions,
    WorkRecordSearchResult,
} from "../work-records.ts";
import { workRecordViews } from "./views.ts";
import {
    getWorkRecordIndexCollectionName,
    inspectWorkRecordIndexCollection,
    isMissingWorkRecordIndexCollection,
    rebuildWorkRecordIndexForRecords,
    recordIdFromTags,
    runMnemotecaWorkRecordCommand,
    workRecordIndexDatabaseExists,
} from "./index-storage.ts";

import type { ProjectWorkRecord } from "../store.ts";
import type { WorkRecordIndexOptions } from "./index-storage.ts";

/** Search visibility, limit, and external Mnemoteca process. */
export type WorkRecordSearchOptions = WorkRecordIndexOptions & WorkRecordQueryOptions;

/** Visibility for a canonical lookup. The default is all statuses. */
export interface WorkRecordReadOptions {
    accessMode?: WorkRecordAccessMode;
}

interface WorkRecordDocumentSearchResult extends Omit<WorkRecordSearchResult, "records"> {
    records: ProjectWorkRecord[];
}

interface RawJsonObject {
    [key: string]: RawJson;
}

type RawJson = null | boolean | number | string | RawJsonObject | RawJson[];

function asObject(value: RawJson | undefined): RawJsonObject | undefined {
    return value && typeof value === "object" && !Array.isArray(value) ? value : undefined;
}

function extractTags(value: RawJson): string[] {
    const result = asObject(value);
    const metadataTags = asObject(result?.metadata)?.tags;
    const legacyTags = result?.tags;
    const tags = Array.isArray(metadataTags) ? metadataTags : Array.isArray(legacyTags) ? legacyTags : [];
    return tags.filter((tag) => typeof tag === "string");
}

function parseWorkRecordSearchJson(output: string): string[] {
    if (!output.trim()) return [];
    const parsed: RawJson = JSON.parse(output);
    const results = asObject(parsed)?.results;
    return Array.isArray(results) ? results.map((result) => recordIdFromTags(extractTags(result))).filter(Boolean) : [];
}

function canAccessRecord(accessMode: WorkRecordAccessMode, record: ProjectWorkRecord) {
    return accessMode === "all" || workRecordViews.isCurrent(record);
}

function emptySearchResult(query: string, accessMode: WorkRecordAccessMode) {
    return { query, accessMode, records: [], staleRecordIds: [], bootstrapped: false, rebuild: null };
}

export async function searchWorkRecords(
    cwd: string,
    query: string,
    options: WorkRecordSearchOptions,
): Promise<WorkRecordSearchResult> {
    if (managedPersonalStoreActive()) return await searchManagedWorkRecords(cwd, query, options);
    return await readLocalHomeStore(
        cwd,
        async () => {
            const result = await searchWorkRecordDocumentsInOwner(cwd, query, options);
            return {
                ...result,
                records: result.records.map((record) =>
                    workRecordViews.hydrate(record, workRecordCollections.displayPath(cwd, record)),
                ),
            };
        },
        () => emptySearchResult(query, options.includeAll ? "all" : options.accessMode || "current"),
    );
}
/** Resolve derived index candidates against a single canonical owner catalog. */
async function searchWorkRecordDocumentsInOwner(
    cwd: string,
    query: string,
    options: WorkRecordSearchOptions,
): Promise<WorkRecordDocumentSearchResult> {
    const trimmed = String(query || "").trim();
    if (!trimmed) throw new Error("Work Record search query is required.");
    const accessMode = options.includeAll ? "all" : options.accessMode || "current";
    const canonical = await workRecordCollections.forCheckout(cwd).list();
    const hasCanonicalRecords = canonical.length > 0;
    if (!hasCanonicalRecords && !(await workRecordIndexDatabaseExists(cwd)))
        return emptySearchResult(trimmed, accessMode);

    const collection = await getWorkRecordIndexCollectionName(cwd);
    const collectionState = await inspectWorkRecordIndexCollection(cwd, collection, options);
    if (!hasCanonicalRecords && collectionState !== "populated") return emptySearchResult(trimmed, accessMode);

    const rebuild =
        collectionState === "populated" ? null : await rebuildWorkRecordIndexForRecords(cwd, options, canonical);
    const args = ["search", "--name", collection, "--format", "json", "--limit", String(options.limit || 20), trimmed];
    let output: string;
    try {
        output = await runMnemotecaWorkRecordCommand(cwd, args, options);
    } catch (error) {
        if (
            collectionState !== "populated" ||
            !(error instanceof Error) ||
            !isMissingWorkRecordIndexCollection(error, collection)
        )
            throw error;
        // Another process may be rebuilding its previously populated collection. Recheck without writing.
        if (
            !(await workRecordIndexDatabaseExists(cwd)) ||
            (await inspectWorkRecordIndexCollection(cwd, collection, options)) !== "populated"
        )
            return emptySearchResult(trimmed, accessMode);
        output = await runMnemotecaWorkRecordCommand(cwd, args, options);
    }
    let candidates: string[];
    try {
        candidates = parseWorkRecordSearchJson(output);
    } catch (error) {
        throw new Error(
            `Unable to parse Work Record index search results: ${
                error instanceof Error ? error.message : String(error)
            }`,
        );
    }
    const seen = new Set<string>();
    const duplicates = new Set<string>();
    for (const recordId of candidates) {
        const key = recordId.toLowerCase();
        if (seen.has(key)) duplicates.add(recordId);
        seen.add(key);
    }
    if (duplicates.size) {
        throw new Error(
            `Duplicate Work Record index entries for ${[...duplicates].join(
                ", ",
            )}. Run wld wr index rebuild to repair the derived Work Record index.`,
        );
    }
    const recordsById = new Map<string, ProjectWorkRecord>();
    const ambiguousIds = new Set<string>();
    for (const record of canonical) {
        const id = record.attrs.recordId.toLowerCase();
        if (recordsById.has(id)) ambiguousIds.add(id);
        else recordsById.set(id, record);
    }
    const records: ProjectWorkRecord[] = [];
    const stale: string[] = [];
    for (const recordId of candidates) {
        const id = recordId.toLowerCase();
        if (ambiguousIds.has(id)) throw new Error(`Ambiguous Work Record ID: ${recordId}`);
        const record = recordsById.get(id);
        if (!record) {
            stale.push(recordId);
            continue;
        }
        if (!canAccessRecord(accessMode, record)) continue;
        records.push(record);
    }
    return {
        query: trimmed,
        accessMode,
        records,
        staleRecordIds: stale,
        bootstrapped: rebuild !== null,
        rebuild,
    };
}

export async function readWorkRecordById(
    cwd: string,
    recordId: string,
    options: WorkRecordReadOptions = {},
): Promise<WorkRecordReadResult> {
    return await workRecordCollections.withReadScope(
        cwd,
        () => readWorkRecordByIdInOwner(cwd, recordId, options),
        () => {
            throw new Error(`Work Record not found: ${recordId}`);
        },
    );
}
async function readWorkRecordByIdInOwner(
    cwd: string,
    recordId: string,
    options: WorkRecordReadOptions,
): Promise<WorkRecordReadResult> {
    const trimmed = String(recordId || "").trim();
    if (!trimmed) throw new Error("Work Record recordId is required.");
    const accessMode = options.accessMode || "all";
    const record = await workRecordCollections.forCheckout(cwd).read(trimmed);
    if (!record) throw new Error(`Work Record not found: ${trimmed}`);
    if (!canAccessRecord(accessMode, record)) {
        throw new Error(`Work Record ${trimmed} is not current and cannot be read in current-only mode.`);
    }
    return {
        accessMode,
        ...workRecordViews.hydrate(record, workRecordCollections.displayPath(cwd, record)),
        body: record.body,
        markdown: record.markdown,
    };
}

/** Adapt a selected managed-owner query to the SSH protocol's canonical Markdown evidence. */
export async function searchWorkRecordEvidence(
    cwd: string,
    query: string,
    options: Pick<WorkRecordSearchOptions, "limit" | "mnemotecaPort">,
) {
    const result = await searchWorkRecordDocumentsInOwner(cwd, query, { ...options, accessMode: "current" });
    return result.records.map((record) => ({ recordId: record.attrs.recordId, markdown: record.markdown }));
}
