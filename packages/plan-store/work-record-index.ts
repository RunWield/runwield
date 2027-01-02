import { canonicalJson } from "@runwield/resources/canonical-json";
import { openNativeFileLock } from "@runwield/resources/fs";
import { getCwd, getHomeDir } from "@runwield/resources/home";
import { remotePersonalResourcesActive } from "@runwield/resources/personal";
import { captureForegroundProcess, isMissingExecutableError } from "@runwield/resources/process";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { WorkRecord } from "./adapter.ts";
import { workRecordSummary, workRecordTitle } from "./work-record-markdown.ts";

const LOCATOR = "work-record:";
const CONTENT = "work-record-content:";
const CURRENT = "visibility:current";
const HISTORICAL = "visibility:historical";
const LIMIT = 10;
const decoder = new TextDecoder();

interface IndexDocument {
    id: string;
    content: string;
    locator: string;
    digest: string;
    visibility: string;
}

interface RemoteConnection {
    port: number;
    credential: string;
}

interface RemoteReceipt {
    requestId: string;
    recordIds?: string[];
    error?: string;
}

let remoteConnection: RemoteConnection | undefined;

export function configureRemoteWorkRecordSearch(connection: RemoteConnection): () => void {
    if (
        remoteConnection ||
        !Number.isInteger(connection.port) ||
        connection.port < 1 ||
        connection.port > 65535 ||
        !/^[a-f0-9]{64}$/.test(connection.credential)
    )
        throw new Error("Invalid remote Work Record search connection.");
    remoteConnection = { ...connection };
    return () => {
        remoteConnection = undefined;
    };
}

async function remoteSearch(projectId: string, query: string, all: boolean, signal?: AbortSignal): Promise<string[]> {
    const connection = remoteConnection;
    if (!connection) throw new Error("Remote Work Record search requires the laptop service.");
    const requestId = randomUUID();
    const timeout = AbortSignal.timeout(120_000);
    const response = await fetch(`http://127.0.0.1:${connection.port}/work-records/search`, {
        method: "POST",
        headers: { Authorization: `Bearer ${connection.credential}`, "Content-Type": "application/json" },
        body: JSON.stringify({ requestId, projectId, query, all }),
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
        redirect: "error",
    });
    const receipt: RemoteReceipt | null = await response.json().catch(() => null);
    if (!response.ok) {
        const detail =
            receipt?.requestId === requestId && typeof receipt.error === "string" ? `: ${receipt.error}` : "";
        throw new Error(`Laptop Work Record search failed (${response.status})${detail}`);
    }
    if (
        receipt?.requestId !== requestId ||
        !Array.isArray(receipt.recordIds) ||
        receipt.recordIds.length > LIMIT ||
        !receipt.recordIds.every((id) => typeof id === "string") ||
        new Set(receipt.recordIds).size !== receipt.recordIds.length
    ) {
        throw new Error("Invalid laptop Work Record search receipt.");
    }
    return receipt.recordIds;
}

const current = (record: WorkRecord) => !record.archived && !record.supersededBy;
const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

function indexDocument(record: WorkRecord): IndexDocument {
    const id = record.id.toLowerCase();
    const title = workRecordTitle(record.body, record.name);
    const summary = workRecordSummary(record.body);
    const visibility = current(record) ? CURRENT : HISTORICAL;
    return {
        id,
        content: [title, ...(title === record.name ? [] : [record.name]), summary].join("\n\n"),
        locator: `${LOCATOR}${id}`,
        digest: `${CONTENT}${id}:${sha256(canonicalJson(JSON.stringify([title, record.name, summary, visibility])))}`,
        visibility,
    };
}

const tagsFor = (doc: IndexDocument) => [doc.locator, doc.digest, doc.visibility];

class RepairableIndexError extends Error {}
class MissingCollection extends RepairableIndexError {}

function localIndex(collection: string, records: WorkRecord[], signal?: AbortSignal) {
    const documents = records.map(indexDocument);
    const expected = new Set(documents.map(({ id }) => id));

    async function run(args: string[], stdinText?: string): Promise<string> {
        const action = args[0];
        let result;
        try {
            result = await captureForegroundProcess("mnemoteca", {
                cwd: getCwd(),
                args,
                stdinText,
                signal,
                timeoutMs: 110_000,
            });
        } catch (error) {
            signal?.throwIfAborted();
            if (error instanceof Error && isMissingExecutableError(error)) {
                throw new Error("Work Record search requires mnemoteca on PATH.", { cause: error });
            }
            throw new Error(
                `Work Record index: mnemoteca ${action} failed: ${error instanceof Error ? error.message : String(error)}`,
                { cause: error },
            );
        }
        if (result.success) return decoder.decode(result.stdout).trim();
        const detail = decoder.decode(result.stderr).trim();
        if (
            result.code === 1 &&
            detail ===
                `Error: collection ${JSON.stringify(collection)} does not exist; run 'mnemoteca init --name ${collection}' first`
        ) {
            throw new MissingCollection(detail);
        }
        throw new Error(`Work Record index: mnemoteca ${action} failed (${result.code})${detail ? `: ${detail}` : ""}`);
    }

    async function withLock<T>(operation: () => Promise<T>): Promise<T> {
        const home = getHomeDir();
        const dbScope = process.env.MNEMOTECA_DB_PATH || home;
        const dir = join(home, ".cache", "runwield", "work-record-index");
        await mkdir(dir, { recursive: true, mode: 0o700 });
        const lock = openNativeFileLock(join(dir, `${sha256(dbScope + "\0" + collection)}.lock`));
        try {
            await lock.lock(true, signal);
            signal?.throwIfAborted();
            return await operation();
        } finally {
            lock.close();
        }
    }

    async function append(batch: IndexDocument[]): Promise<void> {
        if (!batch.length) return;
        const dir = await mkdtemp(join(tmpdir(), "wld-work-record-index-"));
        try {
            const file = join(dir, "records.jsonl");
            const header = JSON.stringify({
                version: 1,
                exported_at: new Date().toISOString(),
                collection,
                doc_count: batch.length,
            });
            const lines = batch.map((doc) =>
                JSON.stringify({ content: doc.content, metadata: JSON.stringify({ tags: tagsFor(doc) }) }),
            );
            await writeFile(file, [header, ...lines, ""].join("\n"), { mode: 0o600 });
            await run(["import", file, "--name", collection]);
        } finally {
            await rm(dir, { recursive: true, force: true });
        }
    }

    async function repair(): Promise<void> {
        // Project and global memories share the database. Reset only this collection.
        try {
            await run(["forget", "--name", collection, "--yes"]);
        } catch (error) {
            if (!(error instanceof MissingCollection)) throw error;
        }
        await append(documents);
    }

    async function readTags(): Promise<Set<string>> {
        try {
            const output = await run(["tags", "--name", collection, "--format", "plain"]);
            if (output === `No tags found in collection ${JSON.stringify(collection)}`) return new Set();
            const [header, ...lines] = output.split(/\r?\n/);
            if (
                header !== `Tags in ${JSON.stringify(collection)}:` ||
                !lines.length ||
                lines.some((line) => !line.startsWith("- "))
            ) {
                throw new Error("Work Record index: invalid mnemoteca tag list.");
            }
            return new Set(lines.map((line) => line.slice(2)));
        } catch (error) {
            if (error instanceof MissingCollection) return new Set();
            throw error;
        }
    }

    function changes(tags: Set<string>) {
        const locators = [...tags].filter((tag) => tag.startsWith(LOCATOR));
        const contentIds = new Set<string>();
        let duplicate = false;
        for (const tag of tags) {
            if (!tag.startsWith(CONTENT)) continue;
            const id = tag.slice(CONTENT.length).split(":", 1)[0]!;
            if (contentIds.has(id)) duplicate = true;
            contentIds.add(id);
        }
        const additions: IndexDocument[] = [];
        const changed: IndexDocument[] = [];
        for (const doc of documents) {
            if (!tags.has(doc.locator)) additions.push(doc);
            else if (!tags.has(doc.digest)) changed.push(doc);
        }
        return {
            empty: !locators.length,
            duplicate,
            removed: locators.filter((tag) => !expected.has(tag.slice(LOCATOR.length))),
            additions,
            changed,
        };
    }

    async function documentId(locator: string): Promise<string | undefined> {
        const output = await run(["list", "--name", collection, "--tag", locator, "--format", "plain", "--limit", "2"]);
        if (output === `No documents in collection ${JSON.stringify(collection)}`) return undefined;
        const ids = [...output.matchAll(/^\[(\d+)\] \d{4}-\d\d-\d\d \d\d:\d\d:\d\d - /gm)];
        if (ids.length > 1) throw new RepairableIndexError(`Duplicate Work Record index documents for ${locator}.`);
        if (ids.length !== 1 || ids[0]!.index !== 0)
            throw new Error(`Work Record index: invalid mnemoteca list for ${locator}.`);
        return ids[0]![1];
    }

    async function reconcile(): Promise<void> {
        const initial = changes(await readTags());
        if (
            !initial.empty &&
            !initial.duplicate &&
            !initial.removed.length &&
            !initial.changed.length &&
            !initial.additions.length
        )
            return;
        await withLock(async () => {
            const { empty, duplicate, removed, changed, additions } = changes(await readTags());
            if (duplicate) return repair();
            if (empty) return append(documents);
            try {
                for (const locator of removed) {
                    const id = await documentId(locator);
                    if (id) await run(["delete", id]);
                }
                for (const doc of changed) {
                    const id = await documentId(doc.locator);
                    if (!id) additions.push(doc);
                    else
                        await run(
                            [
                                "update",
                                id,
                                "--name",
                                collection,
                                "--replace-tags",
                                "--stdin",
                                ...tagsFor(doc).flatMap((tag) => ["--tag", tag]),
                            ],
                            doc.content,
                        );
                }
                await append(additions);
            } catch (error) {
                if (!(error instanceof RepairableIndexError)) throw error;
                await repair();
            }
        });
    }

    async function search(query: string, all: boolean): Promise<string[]> {
        await reconcile();
        const ftsOnly = /^(1|true|yes|on)$/i.test((process.env.MNEMOTECA_FTS_ONLY ?? "").trim());
        // Give keyword and semantic scores equal weight. A vector-only hit needs at least 0.5 cosine similarity.
        const ranking = ftsOnly
            ? ["--fts-only", "--no-rerank"]
            : ["--fusion", "vector-bm25", "--bm25-weight", "0.5", "--threshold", "0.25", "--no-rerank"];
        const args = [
            "search",
            "--name",
            collection,
            "--format",
            "json",
            ...ranking,
            "--limit",
            String(LIMIT),
            ...(all ? [] : ["--tag", CURRENT]),
            "--",
            query,
        ];
        const read = async () => rankedIds(await run(args));
        try {
            return await read();
        } catch (error) {
            if (!(error instanceof RepairableIndexError)) throw error;
            await withLock(repair);
            return await read();
        }
    }
    return { search };
}

interface SearchOutput {
    results?: Array<{ metadata?: { tags?: string[] } }>;
}

function rankedIds(output: string): string[] {
    let parsed: SearchOutput | null;
    try {
        parsed = JSON.parse(output);
    } catch (error) {
        throw new RepairableIndexError("Work Record index: malformed mnemoteca search JSON.", { cause: error });
    }
    if (!Array.isArray(parsed?.results))
        throw new RepairableIndexError("Work Record index: missing mnemoteca search results.");
    const ids = new Set<string>();
    for (const hit of parsed.results) {
        const tags = hit?.metadata?.tags;
        const locators = Array.isArray(tags)
            ? tags.filter((tag) => typeof tag === "string" && tag.startsWith(LOCATOR))
            : [];
        const id = locators[0]?.slice(LOCATOR.length).toLowerCase();
        if (locators.length !== 1 || !id || ids.has(id)) {
            throw new RepairableIndexError(
                "Work Record index: missing or duplicate Work Record locator in mnemoteca results.",
            );
        }
        ids.add(id);
    }
    return [...ids];
}

export async function searchWorkRecordIndex(
    projectId: string,
    query: string,
    allRecords: WorkRecord[],
    all: boolean,
    signal?: AbortSignal,
): Promise<string[]> {
    const ids = remotePersonalResourcesActive()
        ? await remoteSearch(projectId, query, all, signal)
        : await localIndex(`${projectId}:work-records`, allRecords, signal).search(query, all);
    return ids.slice(0, LIMIT);
}
