import { requestWorkspaceSearchRefresh } from "@runwield/resources/workspace-search-refresh";
import type { Project } from "@runwield/projects";
import { createHash } from "node:crypto";
import type { Dirent } from "node:fs";
import { lstat, mkdir, mkdtemp, readdir, readFile, rename, rm } from "node:fs/promises";
import { basename, extname, dirname, join, resolve } from "node:path";
import {
    assertContainedPath,
    atomicWriteTextFile,
    openNativeFileLock,
    syncDirectory,
    writeTextAtomically,
} from "@runwield/resources/fs";
import { getCwd } from "@runwield/resources/home";
import {
    planBodyHash,
    planSummary,
    planTitle,
    reservedDeviceName,
    validDocumentId,
    validatePrototypesMetadata,
} from "./adapter.ts";
import type {
    DocumentKind,
    Entry,
    Plan,
    PlanSummary,
    PlanWriter,
    StorageAdapter,
    StoredDocument,
    WorkRecord,
} from "./adapter.ts";

type PlanMetadata = Omit<Plan, "body" | "settings"> & {
    title?: string;
    settings?: Plan["settings"];
    initialSettings?: Plan["settings"];
};
type Metadata = PlanMetadata | Omit<WorkRecord, "body">;

function currentPlanMetadata({ initialSettings, settings, state, ...metadata }: PlanMetadata) {
    return {
        ...metadata,
        settings: settings ?? initialSettings ?? {},
        state: { ...state, findingDecisions: state.findingDecisions ?? [] },
    };
}

const BODY_FILE = "body.md";
const CHILDREN_DIR = "children";

function missing(error: Error & { code?: string }): boolean {
    return error.code === "ENOENT";
}

function validId(id: string): boolean {
    return validDocumentId(id);
}

function checkedId(id: string): string {
    if (!validId(id)) throw new Error(`Invalid document ID: ${id}`);
    return id;
}

function checkedName(name: string): string {
    if (
        !name ||
        name.endsWith(".") ||
        name.endsWith(" ") ||
        /[<>:"/\\|?*]/.test(name) ||
        Array.from(name).some((char) => char.charCodeAt(0) < 32) ||
        reservedDeviceName(name)
    ) {
        throw new Error(`Invalid document name: ${name}`);
    }
    return name;
}

async function entriesAt(path: string): Promise<Dirent[]> {
    try {
        return await readdir(path, { withFileTypes: true });
    } catch (error) {
        if (error instanceof Error && missing(error)) return [];
        throw error;
    }
}

async function optionalText(path: string): Promise<string | undefined> {
    try {
        return await readFile(path, "utf8");
    } catch (error) {
        if (error instanceof Error && missing(error)) return undefined;
        throw error;
    }
}

interface ListedFile {
    entry: Entry;
    path: string;
}

async function listFolder(
    path: string,
    kind: DocumentKind,
    archived: boolean,
    parentId?: string,
): Promise<ListedFile[]> {
    const entries: ListedFile[] = [];
    for (const folder of await entriesAt(path)) {
        if (!folder.isDirectory()) continue;
        const files = await entriesAt(join(path, folder.name));
        const ids = files
            .filter((file) => file.isFile() && file.name.endsWith(".json"))
            .map((file) => file.name.slice(0, -".json".length))
            .filter(validId);
        for (const id of ids) {
            const entry = { id, name: folder.name, kind, archived, ...(parentId && { parentId }) };
            entries.push({ entry, path: join(path, folder.name, id + ".json") });
        }
        const [id] = ids;
        if (
            kind === "plan" &&
            !parentId &&
            id &&
            ids.length === 1 &&
            files.some((file) => file.name === CHILDREN_DIR && file.isDirectory())
        ) {
            entries.push(...(await listFolder(join(path, folder.name, CHILDREN_DIR), kind, archived, id)));
        }
    }
    return entries;
}

// For a combined edit, persist the next metadata before replacing the body. The body
// selects which metadata applies if the writer stops between the two replacements.
interface PendingEdit {
    digest: string;
    next: Metadata;
}
type SavedMetadata = Metadata & { pendingEdit?: PendingEdit; pendingArchive?: PlanMetadata };

function readMetadata(
    { pendingEdit, pendingArchive, ...saved }: SavedMetadata,
    location: Pick<Entry, "archived" | "name" | "parentId">,
    body?: string,
): Metadata {
    // A family move archives the child, but does not move it to the staged destination.
    const resolved =
        location.archived && pendingArchive?.name === location.name && pendingArchive.parentId === location.parentId
            ? pendingArchive
            : pendingEdit && body !== undefined && pendingEdit.digest === planBodyHash(body)
              ? pendingEdit.next
              : saved;
    if (resolved.kind === "plan" && resolved.prototypes !== undefined) {
        validatePrototypesMetadata(resolved.prototypes);
    }
    return resolved;
}

function serializeMetadata(document: StoredDocument): string {
    const { body: _body, ...metadata } = document;
    const saved = document.kind === "plan" ? { ...metadata, title: planTitle(document.body, document.name) } : metadata;
    return `${JSON.stringify(saved, null, 2)}\n`;
}

async function readSummary(root: string, { entry, path }: ListedFile): Promise<PlanSummary> {
    try {
        await assertContainedPath(root, path);
        const saved: SavedMetadata = JSON.parse(await readFile(path, "utf8"));
        let body: string | undefined;
        if (saved.pendingEdit) {
            // An interrupted edit needs the body to decide which metadata is current.
            const bodyPath = join(dirname(path), BODY_FILE);
            await assertContainedPath(root, bodyPath);
            body = await readFile(bodyPath, "utf8");
        }
        const metadata = readMetadata(saved, entry, body);
        if (
            metadata.kind !== "plan" ||
            metadata.id !== entry.id ||
            !["change", "epic", "sequence"].includes(metadata.type) ||
            typeof metadata.state?.status !== "string" ||
            !metadata.state.status
        )
            throw new Error("Invalid Plan metadata");
        const title = typeof metadata.title === "string" && metadata.title.trim();
        return planSummary(entry, currentPlanMetadata(metadata), title || entry.name);
    } catch {
        return { ...entry, kind: "plan", title: entry.name, type: null, status: null };
    }
}

async function isFile(path: string): Promise<boolean> {
    try {
        return (await lstat(path)).isFile();
    } catch (error) {
        if (error instanceof Error && missing(error)) return false;
        throw error;
    }
}

async function updateFile(path: string, text: string, previousText?: string): Promise<void> {
    const parent = await lstat(dirname(path), { bigint: true });
    const file = await lstat(path, { bigint: true });
    if (!parent.isDirectory() || !file.isFile()) throw new Error(`Expected a document file at ${path}`);
    const currentText = await readFile(path, "utf8");
    if (previousText !== undefined && currentText !== previousText) {
        throw new Error(`The document changed before saving: ${path}`);
    }
    if (currentText === text) return;
    await atomicWriteTextFile(path, text, { parent, file });
}

async function checkMoveTarget(source: string, target: string): Promise<void> {
    try {
        const destination = await lstat(target, { bigint: true });
        if (destination.isDirectory() && source.toLowerCase() === target.toLowerCase()) {
            const origin = await lstat(source, { bigint: true });
            if (origin.dev === destination.dev && origin.ino === destination.ino) return;
        }
        throw new Error(`A document already exists at ${target}`);
    } catch (error) {
        if (!(error instanceof Error && missing(error))) throw error;
    }
}

async function moveDirectory(source: string, target: string): Promise<void> {
    await checkMoveTarget(source, target);
    await rename(source, target);
    await syncDirectory(dirname(source));
    if (dirname(source) !== dirname(target)) await syncDirectory(dirname(target));
}

export function filesystemStorage(
    project: Pick<Project, "path" | "id"> & Partial<Pick<Project, "root">>,
): StorageAdapter {
    const root = resolve(getCwd(), project.path);
    const controlPath = join(root, ".plan-store");
    const refresh = () => (project.root ? requestWorkspaceSearchRefresh(project.root) : undefined);
    const stagesPath = join(controlPath, "stages");

    function documentRoot(kind: DocumentKind, archived: boolean): string {
        if (kind === "work-record")
            return archived ? join(root, "archive", "work-records") : join(root, "work-records");
        return archived ? join(root, "archive", "plans") : join(root, "plans");
    }

    async function directoryFor(entry: Entry): Promise<string> {
        checkedId(entry.id);
        const name = checkedName(entry.name);
        const base = documentRoot(entry.kind, entry.archived);
        if (!entry.parentId) return join(base, name);
        checkedId(entry.parentId);
        for (const folder of await entriesAt(base)) {
            if (folder.isDirectory() && (await isFile(join(base, folder.name, `${entry.parentId}.json`)))) {
                return join(base, checkedName(folder.name), CHILDREN_DIR, name);
            }
        }
        throw new Error(`Cannot find parent Plan ${entry.parentId}`);
    }

    async function stageDirectory(): Promise<string> {
        await mkdir(stagesPath, { recursive: true });
        return mkdtemp(join(stagesPath, "document-"));
    }

    return {
        async list(kind, archived) {
            const path = documentRoot(kind, archived);
            await assertContainedPath(root, path);
            return (await listFolder(path, kind, archived)).map(({ entry }) => entry);
        },
        async listPlanSummaries(archived) {
            const rootPath = documentRoot("plan", archived);
            await assertContainedPath(root, rootPath);
            const files = await listFolder(rootPath, "plan", archived);
            return Promise.all(files.map((file) => readSummary(root, file)));
        },
        async read(entry, refreshTitle = false) {
            const directory = await directoryFor(entry);
            try {
                await assertContainedPath(root, join(directory, BODY_FILE));
                const body = await readFile(join(directory, BODY_FILE), "utf8");
                const metadataPath = join(directory, `${entry.id}.json`);
                const text = await readFile(metadataPath, "utf8");
                const saved: SavedMetadata = JSON.parse(text);
                const metadata = readMetadata(saved, entry, body);
                if (body !== (await readFile(join(directory, BODY_FILE), "utf8"))) {
                    throw new Error("The document changed while opening. Retry.");
                }
                if (metadata?.id !== entry.id || metadata.kind !== entry.kind) {
                    throw new Error("Metadata ID or document kind does not match the directory listing");
                }
                const { id, name, parentId, archived } = entry;
                if (!archived) delete metadata.archivedAt;
                if (metadata.kind !== "plan") return { ...metadata, id, name, archived, body };
                const { title: savedTitle, ...plan } = currentPlanMetadata(metadata);
                if (refreshTitle && !archived && !saved.pendingEdit) {
                    const title = planTitle(body, name);
                    if (title !== savedTitle) {
                        const updated = JSON.stringify({ ...plan, title }, null, 2) + "\n";
                        // Cache repair is optional on a busy or read-only store.
                        await this.runExclusive(id, async () => {
                            if (!(await this.writer(id))) await updateFile(metadataPath, updated, text);
                        }).catch(() => {});
                    }
                }
                return { ...plan, id, name, parentId, archived, body };
            } catch (error) {
                throw new Error(`Cannot read ${entry.kind} ${entry.id} in ${directory}`, { cause: error });
            }
        },
        async save(document, previous) {
            if (document.kind === "work-record" && document.parentId) {
                throw new Error("Work Records cannot be nested");
            }
            if (document.parentId && previous && document.archived !== previous.archived) {
                throw new Error("Archive the parent Plan to archive its children");
            }
            const target = await directoryFor(document);
            const metadataName = `${document.id}.json`;
            const metadataText = serializeMetadata(document);
            if (previous) {
                if (previous.id !== document.id || previous.kind !== document.kind) {
                    throw new Error("A document update must preserve its ID and kind");
                }
                const source = await directoryFor(previous);
                const metadataPath = join(source, metadataName);
                if (!(await isFile(metadataPath))) {
                    throw new Error(`Cannot find ${previous.kind} ${previous.id} in ${source}`);
                }
                if (source !== target) await checkMoveTarget(source, target);
                const previousBody =
                    "body" in previous && typeof previous.body === "string" ? previous.body : undefined;
                const bodyPath = join(source, BODY_FILE);
                if (document.kind === "plan" && source !== target && document.archived !== previous.archived) {
                    const currentText = await readFile(metadataPath, "utf8");
                    const saved: SavedMetadata = JSON.parse(currentText);
                    const before = readMetadata(saved, previous, previousBody ?? document.body);
                    if (document.archived && before.kind === "plan" && before.state.status !== document.state.status) {
                        await assertContainedPath(root, target);
                        await mkdir(dirname(target), { recursive: true });
                        if ((await readFile(bodyPath, "utf8")) !== document.body)
                            throw new Error("The Plan changed before archiving.");
                        // The directory rename commits both the archive location and the completion metadata.
                        await updateFile(
                            metadataPath,
                            JSON.stringify({ ...before, pendingArchive: JSON.parse(metadataText) }),
                            currentText,
                        );
                        await moveDirectory(source, target);
                        return refresh();
                    }
                    // Keep the archived state readable even if restore stops just after the move.
                    if (before === saved.pendingArchive)
                        await updateFile(metadataPath, JSON.stringify(before), currentText);
                }
                if (previousBody !== undefined && previousBody !== document.body) {
                    if ((await readFile(bodyPath, "utf8")) !== previousBody)
                        throw new Error("The document changed before saving.");
                    const currentText = await readFile(metadataPath, "utf8");
                    if (currentText !== metadataText) {
                        const pendingEdit: PendingEdit = {
                            digest: planBodyHash(document.body),
                            next: JSON.parse(metadataText),
                        };
                        const before = readMetadata(JSON.parse(currentText), previous, previousBody);
                        const current = before.kind === "plan" ? currentPlanMetadata(before) : before;
                        await updateFile(metadataPath, JSON.stringify({ ...current, pendingEdit }), currentText);
                    }
                }
                await updateFile(bodyPath, document.body, previousBody);
                // Store the archive date before the move so pruning can recover after an interruption.
                if (source === target || document.archived) await updateFile(metadataPath, metadataText);
                if (source !== target) {
                    await mkdir(dirname(target), { recursive: true });
                    await moveDirectory(source, target);
                    if (!document.archived) await updateFile(join(target, metadataName), metadataText);
                }
                return refresh();
            }
            const stage = await stageDirectory();
            try {
                await atomicWriteTextFile(join(stage, BODY_FILE), document.body);
                await atomicWriteTextFile(join(stage, metadataName), metadataText);
                await mkdir(dirname(target), { recursive: true });
                await moveDirectory(stage, target);
            } finally {
                await rm(stage, { recursive: true, force: true });
            }
            await refresh();
        },
        async putAttachment(entry, digest, bytes) {
            writeTextAtomically(join(await directoryFor(entry), "attachments", checkedId(digest)), bytes);
        },
        async readAttachment(entry, digest) {
            return readFile(join(await directoryFor(entry), "attachments", checkedId(digest)));
        },
        async putPrototype(entry, prototypeId, revisionId, html) {
            const protoDir = join(await directoryFor(entry), "prototypes", checkedId(prototypeId));
            await assertContainedPath(root, protoDir);
            await mkdir(protoDir, { recursive: true });
            const targetPath = join(protoDir, `${checkedId(revisionId)}.html`);
            await assertContainedPath(root, targetPath);
            await atomicWriteTextFile(targetPath, html);
        },
        async readPrototype(entry, prototypeId, revisionId) {
            const targetPath = join(
                await directoryFor(entry),
                "prototypes",
                checkedId(prototypeId),
                `${checkedId(revisionId)}.html`,
            );
            await assertContainedPath(root, targetPath);
            return readFile(targetPath, "utf8");
        },
        async remove(entry) {
            const directory = await directoryFor(entry);
            if (!(await isFile(join(directory, `${entry.id}.json`)))) {
                throw new Error(`Cannot find ${entry.kind} ${entry.id} in ${directory}`);
            }
            const stage = await stageDirectory();
            try {
                await moveDirectory(directory, join(stage, "removed"));
            } finally {
                await rm(stage, { recursive: true, force: true });
            }
            await refresh();
        },
        previousBody(id) {
            return optionalText(join(controlPath, "review", `${checkedId(id)}.json`));
        },
        async setPreviousBody(id, body) {
            const path = join(controlPath, "review", `${checkedId(id)}.json`);
            if (body === undefined) await rm(path, { force: true });
            else await atomicWriteTextFile(path, body);
        },
        async writer(id) {
            const text = await optionalText(join(controlPath, "writers", `${checkedId(id)}.json`));
            if (text === undefined) return undefined;
            const writer: PlanWriter = JSON.parse(text);
            if (writer?.id !== id || typeof writer.owner !== "string" || typeof writer.token !== "string") {
                throw new Error(`Invalid writer file for Plan ${id}`);
            }
            return writer;
        },
        async setWriter(id, writer) {
            const path = join(controlPath, "writers", `${checkedId(id)}.json`);
            if (!writer) {
                await rm(path, { force: true });
                await syncDirectory(dirname(path));
                return;
            }
            if (writer.id !== id) throw new Error(`Writer ID does not match Plan ${id}`);
            await atomicWriteTextFile(path, `${JSON.stringify(writer)}\n`);
        },
        async runExclusive(key, operation, signal) {
            const locks = join(controlPath, "locks");
            await mkdir(locks, { recursive: true });
            const lock = openNativeFileLock(join(locks, `${createHash("sha256").update(key).digest("hex")}.lock`));
            try {
                await lock.lock(true, signal);
                signal?.throwIfAborted();
                return await operation();
            } finally {
                lock.close();
            }
        },
    };
}

/** Read an explicit import source without inferring a store from its parent folders. */
export async function readWorkRecordSources(path: string) {
    if (!(await lstat(path)).isDirectory()) return [await readWorkRecordSource(path)];

    const entries = await readdir(path, { withFileTypes: true });
    if (entries.some((entry) => entry.name === BODY_FILE)) {
        return [await readWorkRecordSource(join(path, BODY_FILE), basename(path))];
    }

    const files = entries
        .filter((entry) => entry.isFile() && extname(entry.name).toLowerCase() === ".md")
        .map((entry) => entry.name)
        .sort();
    if (!files.length) throw new Error(`No Markdown Work Records found in ${path}.`);
    return Promise.all(files.map((file) => readWorkRecordSource(join(path, file))));
}

async function readWorkRecordSource(path: string, name = basename(path, extname(path))) {
    const body = await readFile(path, "utf8");
    if (basename(path) === BODY_FILE) {
        const folder = dirname(path);
        const files = (await readdir(folder)).filter((file) => file.endsWith(".json") && validId(file.slice(0, -5)));
        if (files.length > 1) throw new Error("Choose a folder containing one Work Record.");
        if (files.length) {
            const meta = readMetadata(
                JSON.parse(await readFile(join(folder, files[0]), "utf8")),
                { archived: false, name },
                body,
            );
            if (
                meta.kind !== "work-record" ||
                files[0] !== meta.id + ".json" ||
                !Array.isArray(meta.planIds) ||
                !meta.planIds.every((id) => typeof id === "string" && validId(id)) ||
                typeof meta.archived !== "boolean" ||
                !Number.isFinite(Date.parse(meta.createdAt))
            ) {
                throw new Error("Invalid Work Record metadata.");
            }
            return { ...meta, body };
        }
    }
    const sourceKey = "markdown:" + createHash("sha256").update(name).update("\0").update(body).digest("hex");
    return { name, body, sourceKey };
}
