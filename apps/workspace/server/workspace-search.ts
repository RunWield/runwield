// @ts-nocheck: Callback parameters and result shapes are implicit.
import type { OwnerProjects } from "@runwield/owner-coordination";
import { openPlanStore, type WorkRecord } from "@runwield/plan-store";
import type { ProjectId } from "@runwield/projects";
import { loadWorkspacePlanCatalog, openRegisteredWorkspaceProject } from "./plan-adapter.ts";
/** @module ui/workspace/server/workspace-search */

import { createHash } from "node:crypto";
import { mkdirSync, renameSync } from "node:fs";
import { readdir, realpath as fsRealpath, stat as fsStat } from "node:fs/promises";
import { clearInterval, clearTimeout, setInterval, setTimeout } from "node:timers";
import { DatabaseSync } from "@runwield/resources/sqlite";
import { dirname, join } from "node:path";
import { getHomeDir } from "@runwield/resources/home";
import { projectAggregateTranscript } from "@runwield/session-runtime/transcript";
import { getWorkspaceSearchRefreshMarker } from "@runwield/resources/workspace-search-refresh";
import {
    assertContainedProjectPath,
    domainLanguagePaths,
    readSafeProjectMarkdownWithStat,
} from "./project-artifacts.ts";

const SEARCH_SCHEMA_VERSION = 1;
export const WORKSPACE_SEARCH_SCAN_INTERVAL_MS = 30_000;
const DEFAULT_REFRESH_POLL_INTERVAL_MS = 1_000;
const SEARCH_IO_CONCURRENCY = 16;
const DEFAULT_PAGE_SIZE = 20;
const MAX_PAGE_SIZE = 50;
const SUPPORTED_TYPES = new Set(["plan", "work-record", "prd", "adr", "design-system", "domain-language", "session"]);

/** @typedef {{ projectId: string, projectName: string, type: string, sourceId: string, relativePath: string, title: string, headings: string, body: string, revision: string, updatedAt: string, metadata: string }} SearchDocument */

function fingerprint(text: string): string {
    return createHash("sha256").update(text).digest("hex");
}

async function mapBounded<Item, Result>(
    items: Item[],
    concurrency: number,
    mapItem: (item: Item) => Promise<Result>,
): Promise<Result[]> {
    if (!items.length) return [];
    const results = new Array<Result>(items.length);
    let nextIndex = 0;
    const workerCount = Math.min(concurrency, items.length);
    await Promise.all(
        Array.from({ length: workerCount }, async () => {
            while (nextIndex < items.length) {
                const index = nextIndex;
                nextIndex += 1;
                results[index] = await mapItem(items[index]);
            }
        }),
    );
    return results;
}

/** @param {string} markdown */
function markdownFacts(markdown) {
    const headings = [...markdown.matchAll(/^#{1,6}\s+(.+)$/gm)].map((match) => match[1].trim());
    return { title: headings[0] || "Untitled", headings: headings.join("\n") };
}

async function scanMarkdownDirectory(root: string, directory: string, type: string, canonicalRoot?: string) {
    try {
        const resolvedRoot = canonicalRoot || (await fsRealpath(root));
        await assertContainedProjectPath(root, join(root, directory), resolvedRoot);
        const pending = [directory];
        const relativePaths: string[] = [];
        while (pending.length) {
            const current = pending.pop();
            if (!current) continue;
            for (const entry of await readdir(join(root, current), { withFileTypes: true })) {
                const relativePath = `${current}/${entry.name}`.replaceAll("\\", "/");
                if (entry.isDirectory()) {
                    pending.push(relativePath);
                    continue;
                }
                if (!entry.isFile() || !entry.name.endsWith(".md")) continue;
                relativePaths.push(relativePath);
            }
        }
        return await mapBounded(relativePaths, SEARCH_IO_CONCURRENCY, (relativePath) =>
            documentationRecord(root, relativePath, type, resolvedRoot),
        );
    } catch (error) {
        if (error instanceof Error && "code" in error && error.code === "ENOENT") return [];
        throw error;
    }
}

async function documentationRecord(root: string, relativePath: string, type: string, canonicalRoot?: string) {
    const { markdown, stat } = await readSafeProjectMarkdownWithStat(root, relativePath, canonicalRoot);
    const facts = markdownFacts(markdown);
    return {
        projectId: "",
        projectName: "",
        type,
        sourceId: relativePath,
        relativePath,
        title: facts.title,
        headings: facts.headings,
        body: markdown,
        revision: fingerprint(markdown),
        updatedAt: stat.mtime?.toISOString() || "",
        metadata: "{}",
    };
}

class SearchReaderError extends Error {
    /** @param {string} reader @param {unknown} cause */
    constructor(reader, cause) {
        const causeMessage = cause instanceof Error ? cause.message : "";
        const repairMessage =
            /workflow details pending|without durable identity|duplicate durable identities|duplicate planId values/i.test(
                causeMessage,
            )
                ? ` ${causeMessage}`
                : "";
        super(`${reader} indexing failed.${repairMessage}`);
        this.name = "SearchReaderError";
        this.reader = reader;
        this.cause = cause;
    }
}

/** @template Result @param {string} reader @param {() => Promise<Result>} read */
async function readSearchDocuments(reader, read) {
    try {
        return await read();
    } catch (error) {
        throw new SearchReaderError(reader, error);
    }
}

function workRecordDocument(record: WorkRecord) {
    const facts = markdownFacts(record.body);
    return {
        projectId: "",
        projectName: "",
        type: "work-record",
        sourceId: record.id,
        relativePath: record.name,
        title: facts.title === "Untitled" ? record.name : facts.title,
        headings: facts.headings,
        body: record.body,
        revision: fingerprint(JSON.stringify(record)),
        updatedAt: record.createdAt,
        metadata: JSON.stringify({ completionMode: record.completionMode, sourceLinks: record.planIds }),
    };
}

type WorkspaceCatalogResource = Awaited<ReturnType<typeof loadWorkspacePlanCatalog>>["resources"][number];

function planSearchDocument(plan: WorkspaceCatalogResource) {
    const facts = markdownFacts(plan.body || "");
    return {
        projectId: "",
        projectName: "",
        type: "plan",
        sourceId: plan.planId,
        relativePath: plan.relativePath,
        title: plan.attrs.title || plan.name,
        headings: facts.headings,
        body: plan.body || "",
        revision: plan.revision || "",
        updatedAt: plan.attrs.verifiedAt || plan.attrs.userVerifiedAt || plan.attrs.heldAt || "",
        metadata: JSON.stringify({ status: plan.attrs.status || "" }),
    };
}

async function scanProjectDocuments(root: string, projectId: ProjectId, registry: OwnerProjects) {
    const store = openPlanStore(openRegisteredWorkspaceProject(projectId, registry));
    const documents = await readSearchDocuments("Plan reader", async () =>
        (await loadWorkspacePlanCatalog(store)).resources.map(planSearchDocument),
    );
    documents.push(
        ...(await readSearchDocuments("Work Record reader", async () =>
            (await store.workRecords.list()).map(workRecordDocument),
        )),
    );

    const canonicalRoot = await fsRealpath(root);
    documents.push(
        ...(await readSearchDocuments("Documentation reader", async () => {
            const found = [
                ...(await scanMarkdownDirectory(root, "docs/prd", "prd", canonicalRoot)),
                ...(await scanMarkdownDirectory(root, "docs/adr", "adr", canonicalRoot)),
            ];
            try {
                found.push(await documentationRecord(root, "docs/design-system.md", "design-system", canonicalRoot));
            } catch (error) {
                if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
            }
            for (const relativePath of await domainLanguagePaths(root)) {
                found.push(await documentationRecord(root, relativePath, "domain-language", canonicalRoot));
            }
            return found;
        })),
    );
    return documents;
}

/** @param {import('@runwield/owner-coordination').OwnerCoordinationStore} store @param {string} projectId @param {string} root */
async function scanSessionDocuments(store, projectId, root) {
    const documents = [];
    let page = 0;
    while (true) {
        const listed = await store.listProjectSessions(projectId, { catalog: false, page, pageSize: 100 });
        const pageDocuments = await mapBounded(listed.sessions, SEARCH_IO_CONCURRENCY, async (session) => {
            const control = store.inspectSessionActivation(session.runwieldSessionId);
            const generation = control.generation;
            let firstMessage = "";
            let committedName = session.displayName || "";
            if (generation) {
                const projection = await projectAggregateTranscript({
                    runwieldSessionId: session.runwieldSessionId,
                    cwd: root,
                    generation,
                    segments: store.listSessionTranscriptSegments(session.runwieldSessionId),
                    limit: 1,
                });
                if (!projection.ok) return null;
                firstMessage =
                    typeof projection.snapshot.firstMessage === "string" ? projection.snapshot.firstMessage : "";
                if (typeof projection.snapshot.name === "string" && projection.snapshot.name.trim()) {
                    committedName = projection.snapshot.name.trim();
                }
            }
            if (!committedName.trim() && !firstMessage.trim()) return null;
            const title = committedName.trim() || firstMessage.trim().slice(0, 100);
            const body = firstMessage.trim();
            return {
                projectId: "",
                projectName: "",
                type: "session",
                sourceId: session.runwieldSessionId,
                relativePath: "",
                title,
                headings: "",
                body,
                revision: fingerprint(`${title}\n${body}\n${generation?.digestHex || ""}`),
                updatedAt: generation?.committedAt || session.headerTimestamp || session.lastCatalogedAt || "",
                metadata: "{}",
            };
        });
        for (const document of pageDocuments) {
            if (document) documents.push(document);
        }
        if (!listed.hasNext) break;
        page += 1;
    }
    return documents;
}

/** @param {string} dbPath */
function initializeDatabase(dbPath) {
    mkdirSync(dirname(dbPath), { recursive: true });
    const db = new DatabaseSync(dbPath);
    try {
        db.exec("PRAGMA busy_timeout = 5000");
        const version = Number(db.prepare("PRAGMA user_version").get().user_version || 0);
        if (version > SEARCH_SCHEMA_VERSION) {
            throw new Error(
                `Workspace search schema ${version} is newer than supported schema ${SEARCH_SCHEMA_VERSION}.`,
            );
        }
        db.exec(`
            CREATE TABLE IF NOT EXISTS search_documents (
                identity TEXT PRIMARY KEY,
                project_id TEXT NOT NULL,
                project_name TEXT NOT NULL,
                content_type TEXT NOT NULL,
                source_id TEXT NOT NULL,
                relative_path TEXT NOT NULL,
                title TEXT NOT NULL,
                headings TEXT NOT NULL,
                body TEXT NOT NULL,
                revision TEXT NOT NULL,
                updated_at TEXT NOT NULL,
                metadata TEXT NOT NULL
            );
            CREATE VIRTUAL TABLE IF NOT EXISTS search_documents_fts USING fts5(
                identity UNINDEXED, title, headings, body, tokenize='unicode61'
            );
            PRAGMA user_version = ${SEARCH_SCHEMA_VERSION};
        `);
        return db;
    } catch (error) {
        db.close();
        throw error;
    }
}

/** @param {string} path */
function openSearchDatabase(path) {
    try {
        return initializeDatabase(path);
    } catch (error) {
        if (path === ":memory:") throw error;
        const quarantine = `${path}.quarantine-${Date.now()}`;
        try {
            renameSync(path, quarantine);
            for (const suffix of ["-wal", "-shm"]) {
                try {
                    renameSync(`${path}${suffix}`, `${quarantine}${suffix}`);
                } catch (sidecarError) {
                    if (!(sidecarError instanceof Error && "code" in sidecarError && sidecarError.code === "ENOENT")) {
                        throw sidecarError;
                    }
                }
            }
        } catch (renameError) {
            if (!(renameError instanceof Error && "code" in renameError && renameError.code === "ENOENT")) throw error;
        }
        return initializeDatabase(path);
    }
}

/** @param {string} value */
function browserSourceKey(value) {
    const bytes = new TextEncoder().encode(value);
    let binary = "";
    for (const byte of bytes) binary += String.fromCharCode(byte);
    return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

/** @param {string} value */
function ftsQuery(value) {
    const tokens = value.toLocaleLowerCase().match(/[\p{L}\p{N}_-]+/gu) || [];
    return tokens.map((token) => `"${token.replaceAll('"', '""')}"`).join(" AND ");
}

/** @param {SearchDocument} document @param {string} query */
function documentMatches(document, query) {
    const tokens = query.toLocaleLowerCase().match(/[\p{L}\p{N}_-]+/gu) || [];
    const searchable = `${document.title}\n${document.headings}\n${document.body}`.toLocaleLowerCase();
    return tokens.length > 0 && tokens.every((token) => searchable.includes(token));
}

/** @param {SearchDocument} document @param {string} query */
function matchRank(document, query) {
    const needle = query.trim().toLocaleLowerCase();
    const title = document.title.toLocaleLowerCase();
    if (title === needle) return 0;
    if (title.includes(needle) || document.headings.toLocaleLowerCase().includes(needle)) return 1;
    return 2;
}

/** Cache canonical readers for one query, not across queries: every query must see current evidence. */
async function cachedCatalog(cache, key, read) {
    if (!cache.has(key)) cache.set(key, read());
    return await cache.get(key);
}

async function hydrateCandidate(root: string, row: Record<string, string>, store, catalogs, canonicalRoot?: string) {
    if (row.content_type === "session") {
        const session = store.getSessionById(row.source_id, row.project_id);
        if (!session) throw new Error("Session not found.");
        const documents = await cachedCatalog(catalogs, `${row.project_id}:session`, () =>
            scanSessionDocuments(store, row.project_id, root),
        );
        const document = documents.find((candidate) => candidate.sourceId === row.source_id);
        if (!document) throw new Error("Session evidence is unavailable.");
        return {
            ...row,
            title: document.title,
            headings: "",
            body: document.body,
            revision: document.revision,
            updated_at: document.updatedAt,
        };
    }
    if (row.content_type === "plan" || row.content_type === "work-record") {
        const planStore = openPlanStore(openRegisteredWorkspaceProject(row.project_id, store.projects));
        let document;
        if (row.content_type === "plan") {
            const catalog = await cachedCatalog(catalogs, `${row.project_id}:plan`, () =>
                readSearchDocuments("Plan reader", () => loadWorkspacePlanCatalog(planStore)),
            );
            const plan = catalog.resources.find((resource) => resource.planId === row.source_id);
            if (!plan) throw new Error("Plan not found.");
            document = planSearchDocument(plan);
        } else {
            const records = await cachedCatalog(catalogs, `${row.project_id}:work-record`, () =>
                readSearchDocuments("Work Record reader", () => planStore.workRecords.list()),
            );
            const record = records.find((item) => item.id === row.source_id);
            if (!record) throw new Error("Work Record is not current.");
            document = workRecordDocument(record);
        }
        return {
            ...row,
            relative_path: document.relativePath,
            title: document.title,
            headings: document.headings,
            body: document.body,
            revision: document.revision,
            updated_at: document.updatedAt,
            metadata: document.metadata,
        };
    }
    if (row.content_type === "domain-language" && !(await domainLanguagePaths(root)).includes(row.relative_path))
        throw new Error("Domain Language document is not in the current map.");
    const { markdown, stat } = await readSafeProjectMarkdownWithStat(root, row.relative_path, canonicalRoot);
    const facts = markdownFacts(markdown);
    return {
        ...row,
        title: facts.title,
        headings: facts.headings,
        body: markdown,
        revision: fingerprint(markdown),
        updated_at: stat.mtime?.toISOString() || "",
    };
}

/** @param {{ store: import('@runwield/owner-coordination').OwnerCoordinationStore, dbPath?: string, scanIntervalMs?: number, refreshPollIntervalMs?: number }} options */
export function createWorkspaceSearchService(options) {
    const dbPath =
        options.dbPath ||
        (options.store.path === ":memory:"
            ? ":memory:"
            : join(
                  dirname(options.store.path || join(getHomeDir(), ".wld", "owner.sqlite3")),
                  "workspace-search.sqlite3",
              ));
    const db = openSearchDatabase(dbPath);
    const scanIntervalMs = Math.min(
        options.scanIntervalMs || WORKSPACE_SEARCH_SCAN_INTERVAL_MS,
        WORKSPACE_SEARCH_SCAN_INTERVAL_MS,
    );
    const refreshPollIntervalMs = Math.max(
        10,
        Math.min(options.refreshPollIntervalMs || DEFAULT_REFRESH_POLL_INTERVAL_MS, DEFAULT_REFRESH_POLL_INTERVAL_MS),
    );
    let closed = false;
    let scanPromise = null;
    let scanTimer = null;
    let refreshTimer = null;
    const observedRefreshMarkers = new Map();
    /** @type {Map<string, { state: string, reader?: string, message?: string }>} */
    const projectStates = new Map();

    async function scan() {
        if (closed) return;
        if (scanPromise) return await scanPromise;
        scanPromise = (async () => {
            for (const project of options.store.projects.list()) {
                if (project.status !== "active") {
                    db.prepare("DELETE FROM search_documents WHERE project_id = ?").run(project.projectId);
                    db.prepare(
                        "DELETE FROM search_documents_fts WHERE identity NOT IN (SELECT identity FROM search_documents)",
                    ).run();
                    projectStates.delete(project.projectId);
                    continue;
                }
                projectStates.set(project.projectId, { state: "indexing" });
                try {
                    const root = options.store.projects.requireActiveRoot(project.projectId);
                    const documents = await scanProjectDocuments(root, project.projectId, options.store.projects);
                    documents.push(
                        ...(await readSearchDocuments("Session reader", () =>
                            scanSessionDocuments(options.store, project.projectId, root),
                        )),
                    );
                    db.exec("BEGIN IMMEDIATE");
                    try {
                        const oldIdentities = db
                            .prepare("SELECT identity FROM search_documents WHERE project_id = ?")
                            .all(project.projectId)
                            .map((row) => String(row.identity));
                        for (const identity of oldIdentities) {
                            db.prepare("DELETE FROM search_documents_fts WHERE identity = ?").run(identity);
                        }
                        db.prepare("DELETE FROM search_documents WHERE project_id = ?").run(project.projectId);
                        const insert = db.prepare(
                            "INSERT INTO search_documents VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                        );
                        const insertFts = db.prepare(
                            "INSERT INTO search_documents_fts(identity, title, headings, body) VALUES (?, ?, ?, ?)",
                        );
                        for (const document of documents) {
                            const identity = `${project.projectId}:${document.type}:${document.sourceId}`;
                            insert.run(
                                identity,
                                project.projectId,
                                project.displayName,
                                document.type,
                                document.sourceId,
                                document.relativePath,
                                document.title,
                                document.headings,
                                document.body,
                                document.revision,
                                document.updatedAt,
                                document.metadata,
                            );
                            insertFts.run(identity, document.title, document.headings, document.body);
                        }
                        db.exec("COMMIT");
                    } catch (error) {
                        db.exec("ROLLBACK");
                        throw error;
                    }
                    projectStates.set(project.projectId, { state: "ready" });
                } catch (error) {
                    const reader = error instanceof SearchReaderError ? error.reader : "Search database";
                    projectStates.set(project.projectId, {
                        state: "failed",
                        reader,
                        message: error instanceof SearchReaderError ? error.message : `${reader} indexing failed.`,
                    });
                }
            }
        })().finally(() => {
            scanPromise = null;
            if (!closed) {
                scanTimer = setTimeout(scan, scanIntervalMs);
                scanTimer.unref();
            }
        });
        return await scanPromise;
    }

    async function checkRefreshRequests() {
        if (closed || scanPromise) return;
        for (const project of options.store.projects.list()) {
            if (project.status !== "active") continue;
            try {
                const root = options.store.projects.requireActiveRoot(project.projectId);
                const stat = await fsStat(await getWorkspaceSearchRefreshMarker(root));
                const revision = stat.mtime?.getTime() || stat.size;
                if (observedRefreshMarkers.get(project.projectId) === revision) continue;
                observedRefreshMarkers.set(project.projectId, revision);
                await refresh();
                return;
            } catch (error) {
                if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) continue;
            }
        }
    }

    async function search(input) {
        const query = String(input.query || "").trim();
        const page = Math.max(1, Number(input.page) || 1);
        const pageSize = Math.min(MAX_PAGE_SIZE, Math.max(1, Number(input.pageSize) || DEFAULT_PAGE_SIZE));
        const projectId = String(input.projectId || "");
        const contentType = String(input.contentType || "");
        if (!query) {
            return {
                query,
                page,
                pageSize,
                total: 0,
                results: [],
                projects: projectOptions(),
                contentTypes: [...SUPPORTED_TYPES],
                states: stateValues(),
            };
        }
        if (contentType && !SUPPORTED_TYPES.has(contentType)) throw new Error("Unsupported content type filter.");
        const match = ftsQuery(query);
        if (!match) {
            return {
                query,
                page,
                pageSize,
                total: 0,
                results: [],
                projects: projectOptions(),
                contentTypes: [...SUPPORTED_TYPES],
                states: stateValues(),
            };
        }
        const filters = ["search_documents_fts MATCH ?"];
        const values = [match];
        if (projectId) {
            filters.push("documents.project_id = ?");
            values.push(projectId);
        }
        if (contentType) {
            filters.push("documents.content_type = ?");
            values.push(contentType);
        }
        const rows = db
            .prepare(
                `SELECT documents.* FROM search_documents_fts JOIN search_documents documents USING(identity) WHERE ${filters.join(
                    " AND ",
                )}`,
            )
            .all(...values);
        const catalogs = new Map();
        const canonicalRoots = new Map<string, Promise<string>>();
        const hydratedResults = await mapBounded(rows, SEARCH_IO_CONCURRENCY, async (row) => {
            try {
                const root = options.store.projects.requireActiveRoot(String(row.project_id));
                let canonicalRootPromise = canonicalRoots.get(root);
                if (!canonicalRootPromise) {
                    canonicalRootPromise = fsRealpath(root);
                    canonicalRoots.set(root, canonicalRootPromise);
                }
                const canonicalRoot = await canonicalRootPromise;
                const hydrated = await hydrateCandidate(root, row, options.store, catalogs, canonicalRoot);
                const candidate = /** @type {SearchDocument} */ {
                    projectId: String(row.project_id),
                    projectName: String(row.project_name),
                    type: String(row.content_type),
                    sourceId: String(row.source_id),
                    relativePath: String(hydrated.relative_path),
                    title: String(hydrated.title),
                    headings: String(hydrated.headings),
                    body: String(hydrated.body),
                    revision: String(hydrated.revision),
                    updatedAt: String(hydrated.updated_at),
                    metadata: String(hydrated.metadata),
                };
                if (!documentMatches(candidate, query)) return null;
                const rank = matchRank(candidate, query);
                const metadata = JSON.parse(candidate.metadata || "{}");
                return {
                    id: `${candidate.projectId}:${candidate.type}:${candidate.sourceId}`,
                    projectId: candidate.projectId,
                    projectName: candidate.projectName,
                    contentType: candidate.type,
                    sourceId: candidate.sourceId,
                    title: candidate.title,
                    snippet: candidate.body
                        .replace(/^---[\s\S]*?---\s*/, "")
                        .replace(/[#*_`>\[\]()]/g, " ")
                        .replace(/\s+/g, " ")
                        .trim()
                        .slice(0, 220),
                    revision: candidate.revision,
                    freshness: candidate.revision === String(row.revision) ? "current" : "changed",
                    destination:
                        candidate.type === "plan"
                            ? `/projects/${encodeURIComponent(candidate.projectId)}/plans/${encodeURIComponent(
                                  candidate.sourceId,
                              )}`
                            : candidate.type === "session"
                              ? `/projects/${encodeURIComponent(candidate.projectId)}/sessions/${encodeURIComponent(
                                    candidate.sourceId,
                                )}`
                              : `/projects/${encodeURIComponent(candidate.projectId)}/artifacts/${encodeURIComponent(
                                    candidate.type,
                                )}/${browserSourceKey(candidate.sourceId)}`,
                    rank,
                    updatedAt: candidate.updatedAt,
                    ...metadata,
                };
            } catch (error) {
                if (error instanceof SearchReaderError) {
                    projectStates.set(String(row.project_id), {
                        state: "failed",
                        reader: error.reader,
                        message: error.message,
                    });
                }
                // Canonical evidence changed or disappeared. A stale candidate never reaches the browser.
                return null;
            }
        });
        const valid = hydratedResults.filter((item): item is NonNullable<typeof item> => item !== null);
        valid.sort((a, b) => a.rank - b.rank || b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id));
        const start = (page - 1) * pageSize;
        return {
            query,
            page,
            pageSize,
            total: valid.length,
            results: valid.slice(start, start + pageSize),
            projects: projectOptions(),
            contentTypes: [...SUPPORTED_TYPES],
            states: stateValues(),
        };
    }

    function projectOptions() {
        return options.store.projects
            .list()
            .filter((project) => project.status === "active")
            .map((project) => ({ projectId: project.projectId, name: project.displayName }));
    }
    function stateValues() {
        return [...projectStates.entries()].map(([projectId, state]) => ({ projectId, ...state }));
    }
    async function refresh() {
        // An older scan may already have passed files changed before this request.
        // Finish it, then scan again so awaiting refresh includes those changes.
        if (scanPromise) await scanPromise;
        if (scanTimer) clearTimeout(scanTimer);
        scanTimer = null;
        return await scan();
    }
    async function close() {
        if (closed) return;
        closed = true;
        if (scanTimer) clearTimeout(scanTimer);
        if (refreshTimer) clearInterval(refreshTimer);
        if (scanPromise) await scanPromise;
        db.close();
    }

    refreshTimer = setInterval(() => checkRefreshRequests().catch(() => {}), refreshPollIntervalMs);
    refreshTimer.unref();
    queueMicrotask(() => scan().catch(() => {}));
    return { search, refresh, close, dbPath, scanIntervalMs };
}
