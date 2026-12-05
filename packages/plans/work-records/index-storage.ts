import { readLocalHomeStore } from "../local-plan-owner.ts";
import { createHash } from "node:crypto";
import type { WorkRecordIndexFailure, WorkRecordIndexRebuildResult } from "../work-records.ts";
import { projects } from "@runwield/projects";
import { workRecordCollections } from "../project-store-collections.ts";
import { workRecordOwnerLayout } from "../work-record-files.ts";
import { assertContainedPath, openNativeFileLock } from "@runwield/resources/fs";
import { lstat, mkdir as fsMkdir } from "node:fs/promises";
import { captureForegroundProcess } from "@runwield/resources/process";
import { checkedProjectRuntimeLayout } from "@runwield/project-runtime/layout";
import { basename, dirname } from "node:path";
import type { MnemotecaCommandResult, WorkRecordMnemotecaPort } from "../work-record-mnemoteca.ts";
import type { ProjectWorkRecord } from "../store.ts";

/** External process dependency supplied by the caller. */
export interface WorkRecordIndexOptions {
    mnemotecaPort: WorkRecordMnemotecaPort;
}

interface PlainListOptions {
    recordId?: string;
}

/** The result of projecting a stable Work Record ID into the index. */
export interface WorkRecordIndexSyncResult {
    action: "added" | "updated" | "skipped";
    recordId: string;
    documentId?: number;
}

const LOCATOR_PREFIX = "work-record:";
const CONTENT_PREFIX = "work-record-content:";
const REBUILD_GUIDANCE = "Run `wld wr index rebuild` to repair the derived Work Record index.";

class MnemotecaExitError extends Error {
    constructor(
        readonly code: number,
        message: string,
    ) {
        super(message);
    }
}

export function isMissingWorkRecordIndexCollection(error: Error, collection: string): boolean {
    return (
        error instanceof MnemotecaExitError &&
        error.code === 1 &&
        error.message ===
            `Error: collection ${JSON.stringify(collection)} does not exist; run 'mnemoteca init --name ${collection}' first`
    );
}

async function resolveGitCommonDir(cwd: string) {
    try {
        const result = await captureForegroundProcess("git", {
            args: ["rev-parse", "--path-format=absolute", "--git-common-dir"],
            cwd,
        });
        if (result.code !== 0) return "";
        return decode(result.stdout);
    } catch {
        return "";
    }
}

function resolveWorkRecordIndexProjectName(cwd: string, gitCommonDir: string) {
    const rawName = gitCommonDir ? basename(dirname(gitCommonDir)) || basename(cwd) : basename(cwd);
    return rawName === "global" || !rawName ? "default" : rawName;
}

export async function getWorkRecordIndexCollectionName(cwd: string): Promise<string> {
    return await readLocalHomeStore(
        cwd,
        () => getWorkRecordIndexCollectionNameInScope(cwd),
        () => getWorkRecordIndexCollectionNameInScope(cwd),
    );
}

async function getWorkRecordIndexCollectionNameInScope(cwd: string) {
    const owner = workRecordOwnerLayout();
    if (owner) return owner.collection;
    return `${resolveWorkRecordIndexProjectName(cwd, await resolveGitCommonDir(cwd))}:work-records`;
}

function getWorkRecordLocatorTag(record: ProjectWorkRecord) {
    return `${LOCATOR_PREFIX}${record.attrs.recordId}`;
}

function contentTag(record: ProjectWorkRecord) {
    const digest = createHash("sha256").update(record.markdown).digest("hex");
    return `${CONTENT_PREFIX}${record.attrs.recordId.toLowerCase()}:${digest}`;
}

export function recordIdFromTags(tags: string[]) {
    const tag = tags.find((candidate) => candidate.startsWith(LOCATOR_PREFIX));
    return tag ? tag.slice(LOCATOR_PREFIX.length) : "";
}

function buildWorkRecordIndexTags(record: ProjectWorkRecord) {
    const tags = [
        `status:${record.attrs.status}`,
        `scope:${record.attrs.scope}`,
        ...(record.attrs.workKind ? [`workKind:${record.attrs.workKind}`] : []),
        `origin:${record.attrs.origin}`,
        `completion:${record.attrs.completionMode}`,
        `archived:${record.attrs.archivedAt ? "true" : "false"}`,
        `superseded:${record.attrs.status === "superseded" || record.attrs.supersededBy ? "true" : "false"}`,
        contentTag(record),
        getWorkRecordLocatorTag(record),
    ];
    return [...new Set(tags)];
}

function buildWorkRecordIndexDocument(record: ProjectWorkRecord) {
    const sourcePlans = record.attrs.provenance?.sourcePlans || [];
    const ticketUrls = (record.attrs.tickets || []).map((ticket) => ticket.url).filter(Boolean);
    return [
        `# ${record.title}`,
        "",
        `recordId: ${record.attrs.recordId}`,
        `status: ${record.attrs.status}`,
        `scope: ${record.attrs.scope}`,
        `origin: ${record.attrs.origin}`,
        `completionMode: ${record.attrs.completionMode}`,
        sourcePlans.length ? `sourcePlans: ${sourcePlans.join(", ")}` : "sourcePlans: none",
        ticketUrls.length ? `ticketUrls: ${ticketUrls.join(", ")}` : "ticketUrls: none",
        "",
        "## Summary",
        "",
        record.summary,
        // Finalized records keep the implementation narrative under a labeled historical section.
        // Retain that context in search without presenting its provisional status as current.
        ...(record.body.includes("\n## Historical pre-publication notes\n")
            ? ["", record.body.slice(record.body.indexOf("\n## Historical pre-publication notes\n") + 1)]
            : []),
    ]
        .join("\n")
        .trim();
}

function decode(bytes: Uint8Array) {
    return new TextDecoder().decode(bytes || new Uint8Array()).trim();
}

export async function runMnemotecaWorkRecordCommand(
    cwd: string,
    args: string[],
    options: WorkRecordIndexOptions,
): Promise<string> {
    return await readLocalHomeStore(
        cwd,
        () => runMnemotecaWorkRecordCommandInScope(cwd, args, options),
        () => runMnemotecaWorkRecordCommandInScope(cwd, args, options),
    );
}

async function indexDatabasePath(cwd: string): Promise<string | undefined> {
    const admitted = workRecordOwnerLayout();
    if (admitted) {
        await assertContainedPath(admitted.identity.executionAccountHome, admitted.database);
        return admitted.database;
    }
    const layout = (await checkedProjectRuntimeLayout(cwd)).primary;
    if (projects.checkout.inspect(cwd).kind === "existing") return layout.workRecordIndexDatabasePath;
    // An identity-free Project retains its existing derived collection until deliberate admission.
    return undefined;
}

/** Check the selected database without letting Mnemoteca create one for an empty catalog. */
export async function workRecordIndexDatabaseExists(cwd: string): Promise<boolean> {
    const database = await indexDatabasePath(cwd);
    if (!database) return true; // The process resolves the legacy database location.
    try {
        await lstat(database);
        return true;
    } catch (error) {
        if (error instanceof Error && "code" in error && error.code === "ENOENT") return false;
        throw error;
    }
}

async function withIndexLock<T>(cwd: string, action: () => Promise<T>): Promise<T> {
    const run = async () => {
        const database = await indexDatabasePath(cwd);
        if (!database) return await action();
        const path = `${database}.lock`;
        const owner = workRecordOwnerLayout();
        if (owner) await assertContainedPath(owner.identity.executionAccountHome, path);
        await fsMkdir(dirname(database), { recursive: true, mode: 0o700 });
        const lock = openNativeFileLock(path);
        try {
            await lock.lock(true);
            return await action();
        } finally {
            lock.close();
        }
    };
    return await readLocalHomeStore(cwd, run, run);
}

async function runMnemotecaWorkRecordCommandInScope(cwd: string, args: string[], options: WorkRecordIndexOptions) {
    let result: MnemotecaCommandResult;
    try {
        const database = await indexDatabasePath(cwd);
        if (database) await fsMkdir(dirname(database), { recursive: true, mode: 0o700 });
        result = await options.mnemotecaPort.run(
            args,
            database ? { cwd, env: { MNEMOTECA_DB_PATH: database } } : { cwd },
        );
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        throw new Error(`mnemoteca ${args[0] || ""} failed: ${message}`);
    }
    if (!result.success) {
        const stderr = decode(result.stderr);
        const stdout = decode(result.stdout);
        throw new MnemotecaExitError(
            result.code,
            stderr || stdout || `mnemoteca ${args[0] || ""} failed with exit code ${result.code}`,
        );
    }
    return decode(result.stdout) || decode(result.stderr);
}

async function verifyMnemotecaUpdateAvailable(cwd: string, options: WorkRecordIndexOptions) {
    const help = await runMnemotecaWorkRecordCommand(cwd, ["update", "--help"], options);
    if (!help.includes("update <id>") || !help.includes("--replace-tags")) {
        throw new Error("mnemoteca update prerequisite is unavailable or missing strict --replace-tags support.");
    }
}

async function initializeWorkRecordIndex(cwd: string, collection: string, options: WorkRecordIndexOptions) {
    await runMnemotecaWorkRecordCommand(cwd, ["init", "--name", collection], options);
}

function isEmptyPlainListOutput(output: string) {
    const trimmed = String(output || "").trim();
    return !trimmed || /^no\s+documents\b/i.test(trimmed);
}

function isPlainListFooterLine(line: string) {
    return /^Showing\s+\d+\s+of\s+\d+\s+documents\b/i.test(line.trim());
}

function parsePlainListDocumentIds(output: string, options: PlainListOptions = {}) {
    if (isEmptyPlainListOutput(output)) return [];
    const ids = [];
    for (const line of String(output || "").split("\n")) {
        if (!line.trim() || isPlainListFooterLine(line)) continue;
        const match = line.match(/^\s*\[(\d+)\]/);
        if (match) ids.push(Number(match[1]));
    }
    if (ids.length === 0) {
        const target = options.recordId ? ` for ${options.recordId}` : "";
        throw new Error(
            `Work Record index locator listing${target} did not include a parseable Mnemoteca numeric document ID. ${REBUILD_GUIDANCE}`,
        );
    }
    return ids;
}

export async function findIndexedDocumentIdsByRecordId(cwd: string, recordId: string, options: WorkRecordIndexOptions) {
    const out = await runMnemotecaWorkRecordCommand(
        cwd,
        [
            "list",
            "--name",
            await getWorkRecordIndexCollectionName(cwd),
            "--format",
            "plain",
            "--limit",
            "1000",
            "--tag",
            `${LOCATOR_PREFIX}${recordId}`,
        ],
        options,
    );
    return parsePlainListDocumentIds(out, { recordId });
}

export async function syncWorkRecordToIndex(
    cwd: string,
    record: ProjectWorkRecord,
    options: WorkRecordIndexOptions,
): Promise<WorkRecordIndexSyncResult> {
    if (!isIndexableWorkRecord(record)) return { action: "skipped", recordId: record.attrs.recordId };
    return await withIndexLock(cwd, async () => {
        await verifyMnemotecaUpdateAvailable(cwd, options);
        const collection = await getWorkRecordIndexCollectionName(cwd);
        await initializeWorkRecordIndex(cwd, collection, options);
        return await syncIndexedRecord(cwd, collection, record, options);
    });
}

async function syncIndexedRecord(
    cwd: string,
    collection: string,
    record: ProjectWorkRecord,
    options: WorkRecordIndexOptions,
): Promise<WorkRecordIndexSyncResult> {
    const tags = buildWorkRecordIndexTags(record);
    const content = buildWorkRecordIndexDocument(record);
    const ids = await findIndexedDocumentIdsByRecordId(cwd, record.attrs.recordId, options);
    const tagArgs = tags.flatMap((tag) => ["--tag", tag]);
    if (ids.length > 1) {
        throw new Error(`Duplicate Work Record index entries for ${record.attrs.recordId}. ${REBUILD_GUIDANCE}`);
    }
    if (ids.length === 0) {
        await runMnemotecaWorkRecordCommand(cwd, ["add", "--name", collection, ...tagArgs, content], options);
        return { action: "added", recordId: record.attrs.recordId };
    }
    const id = ids[0];
    if (!Number.isFinite(id)) throw new Error(`Missing Mnemoteca numeric document ID for ${record.attrs.recordId}.`);
    await runMnemotecaWorkRecordCommand(
        cwd,
        ["update", String(id), "--name", collection, "--replace-tags", ...tagArgs, content],
        options,
    );
    return { action: "updated", recordId: record.attrs.recordId, documentId: id };
}

/** Refresh new or changed canonical Markdown in an existing host index. */
export async function refreshIndexedWorkRecords(
    cwd: string,
    collection: string,
    records: readonly ProjectWorkRecord[],
    options: WorkRecordIndexOptions,
): Promise<void> {
    if (!records.length || !workRecordOwnerLayout()) return;
    const byId = Map.groupBy(records, (record) => record.attrs.recordId.toLowerCase());
    async function staleRecords() {
        try {
            const out = await runMnemotecaWorkRecordCommand(
                cwd,
                ["tags", "--name", collection, "--format", "plain"],
                options,
            );
            const tags = new Set(
                out
                    .split("\n")
                    .filter((line) => line.startsWith("- "))
                    .map((line) => line.slice(2)),
            );
            return [...byId.values()].flatMap(([record, duplicate]) =>
                record && !duplicate && !tags.has(contentTag(record)) ? [record] : [],
            );
        } catch (error) {
            if (error instanceof Error && isMissingWorkRecordIndexCollection(error, collection)) return [];
            throw error;
        }
    }
    if (!(await staleRecords()).length) return;
    await withIndexLock(cwd, async () => {
        const stale = await staleRecords();
        if (!stale.length) return;
        await verifyMnemotecaUpdateAvailable(cwd, options);
        for (const record of stale) await syncIndexedRecord(cwd, collection, record, options);
    });
}

export async function inspectWorkRecordIndexCollection(
    cwd: string,
    collection: string,
    options: WorkRecordIndexOptions,
) {
    try {
        const out = await runMnemotecaWorkRecordCommand(
            cwd,
            ["list", "--name", collection, "--format", "plain", "--limit", "1"],
            options,
        );
        return parsePlainListDocumentIds(out).length === 0 ? "empty" : "populated";
    } catch (error) {
        if (error instanceof Error && isMissingWorkRecordIndexCollection(error, collection)) return "absent";
        throw error;
    }
}

export async function rebuildWorkRecordIndex(
    cwd: string,
    options: WorkRecordIndexOptions,
): Promise<WorkRecordIndexRebuildResult> {
    return await rebuildWorkRecordIndexForRecords(cwd, options, await workRecordCollections.forCheckout(cwd).list());
}

export async function rebuildWorkRecordIndexForRecords(
    cwd: string,
    options: WorkRecordIndexOptions,
    records: readonly ProjectWorkRecord[],
): Promise<WorkRecordIndexRebuildResult> {
    return await withIndexLock(cwd, () => rebuildIndex(cwd, options, records.filter(isIndexableWorkRecord)));
}

export function isIndexableWorkRecord(record: ProjectWorkRecord): boolean {
    return record.attrs.status !== "pending_verification";
}

async function rebuildIndex(
    cwd: string,
    options: WorkRecordIndexOptions,
    records: readonly ProjectWorkRecord[],
): Promise<WorkRecordIndexRebuildResult> {
    await verifyMnemotecaUpdateAvailable(cwd, options);
    const collection = await getWorkRecordIndexCollectionName(cwd);
    try {
        await runMnemotecaWorkRecordCommand(cwd, ["forget", "--name", collection, "--yes"], options);
    } catch (error) {
        if (!(error instanceof Error && isMissingWorkRecordIndexCollection(error, collection))) throw error;
    }
    await initializeWorkRecordIndex(cwd, collection, options);
    const failures: WorkRecordIndexFailure[] = [];
    let added = 0;
    for (const record of records) {
        try {
            const tags = buildWorkRecordIndexTags(record).flatMap((tag) => ["--tag", tag]);
            await runMnemotecaWorkRecordCommand(
                cwd,
                ["add", "--name", collection, ...tags, buildWorkRecordIndexDocument(record)],
                options,
            );
            added += 1;
        } catch (error) {
            failures.push({
                recordId: record.attrs.recordId,
                path: record.relativePath,
                error: error instanceof Error ? error.message : String(error),
            });
        }
    }
    return { collection, total: records.length, added, failed: failures.length, failures };
}

/** Numeric IDs are selected by the stable record tag inside this owner's collection. */
export async function pruneWorkRecordIndex(
    cwd: string,
    recordId: string,
    options: WorkRecordIndexOptions,
): Promise<string | undefined> {
    try {
        await withIndexLock(cwd, async () => {
            for (const id of await findIndexedDocumentIdsByRecordId(cwd, recordId, options))
                await runMnemotecaWorkRecordCommand(cwd, ["delete", String(id)], options);
        });
    } catch (error) {
        return `Work Record was pruned. ${REBUILD_GUIDANCE} ${error instanceof Error ? error.message : String(error)}`;
    }
}
