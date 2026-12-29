/** Host contracts used by the embedded Plannotator code-review components. */

import { realpathSync, statSync } from "node:fs";
import { realpath } from "node:fs/promises";
import { isPathInside, readContainedTextFile } from "@runwield/resources/fs";
import { isAbsolute, relative, resolve } from "node:path";
import { captureForegroundProcess } from "@runwield/resources/process";
import {
    isReviewTreePath,
    readReviewBlob,
    readWorktreeReviewBaseFile,
    WorktreeReviewComparisonError,
    type ReviewTrees,
} from "@runwield/projects";
import { classifyMatch, type CodeNavLocation } from "@plannotator/shared/code-nav.ts";
import {
    createLocalLfsImageReader,
    handleReviewImageRequest,
    handleReviewImageSizesRequest,
    reviewImageErrorResponse,
    type ReviewImageRequest,
} from "@plannotator/shared/review-image.ts";
import { parseLfsPointer } from "@plannotator/shared/diff-paths.ts";
import { MAX_PACKAGE_FILE_BYTES } from "@plannotator/shared/package-changes-service.ts";
import { getCwd } from "@runwield/resources/home";

export interface WorkspaceFile {
    /** Canonical absolute path. Keep this inside the host, never in browser payloads. */
    absolutePath: string;
    /** Canonical Project-relative path. */
    path: string;
}

export interface WorkspaceFileOptions {
    allowRelativeTraversal?: boolean;
}

/**
 * Resolve one regular file without scanning the Project. Both lexical and final
 * real paths must remain inside the canonical root. Synchronous for TUI rendering.
 * Missing files return null; unsafe paths throw a generic PermissionDenied error.
 * Paths are already decoded by the caller; do not decode query parameters twice.
 * This path result does not authorize a later pathname read; validate the opened file too.
 */
export function resolveWorkspaceFile(
    projectRoot: string,
    filePath: string,
    options: WorkspaceFileOptions = {},
): WorkspaceFile | null {
    if (
        !filePath ||
        filePath.includes("\0") ||
        filePath.includes("\\") ||
        isAbsolute(filePath) ||
        /^[a-z][a-z\d+.-]*:/i.test(filePath) ||
        (!options.allowRelativeTraversal && filePath.split("/").includes(".."))
    )
        throw Object.assign(new Error("File path is outside this review workspace."), { code: "EACCES" });

    try {
        const root = realpathSync(projectRoot);
        const candidate = resolve(root, filePath);
        if (!isPathInside(candidate, root)) {
            throw Object.assign(new Error("File path is outside this review workspace."), { code: "EACCES" });
        }
        const absolutePath = realpathSync(candidate);
        if (!isPathInside(absolutePath, root)) {
            throw Object.assign(new Error("File path is outside this review workspace."), { code: "EACCES" });
        }
        if (!statSync(absolutePath).isFile()) return null;
        return { absolutePath, path: relative(root, absolutePath).replaceAll("\\", "/") };
    } catch (error) {
        if (error instanceof Error && ["ENOENT", "ENOTDIR"].includes(Reflect.get(error, "code"))) return null;
        throw error;
    }
}

export interface ReviewFileContentOptions {
    cwd?: string;
    targetBranch?: string;
    targetBaseRef?: string;
    initialTargetCommit?: string;
    headRef?: string;
}

interface WorkspaceTextFile {
    path: string;
    contents: string;
}

/**
 * Return safely available selected-ref or worktree content and, when a target is supplied,
 * before text from the shared proposed-branch comparison.
 */
export async function reviewFileContentApi(
    request: Request,
    options: ReviewFileContentOptions = {},
): Promise<Response> {
    const url = new URL(request.url);
    const filePath = stripLineReference(url.searchParams.get("path")?.trim() || "");
    const oldPath = url.searchParams.get("oldPath")?.trim();
    const baseDirs = url.searchParams.getAll("base").map((base) => base.trim());
    if (!filePath) return Response.json({ error: "File path required." }, { status: 400 });

    const cwd = resolve(options.cwd || getCwd());
    if (
        !hasSafeCandidate(filePath, baseDirs, cwd) ||
        (oldPath && !hasSafeCandidate(stripLineReference(oldPath), baseDirs, cwd))
    ) {
        return Response.json({ error: "File path is outside this review workspace." }, { status: 403 });
    }

    try {
        const file = options.headRef
            ? await readRefTextFile(cwd, options.headRef, filePath, baseDirs)
            : await readWorkspaceTextFile(cwd, filePath, baseDirs);
        let oldContent: string | null = null;
        if (options.targetBranch) {
            try {
                const basePath = oldPath ? stripLineReference(oldPath) : file?.path || filePath;
                for (const candidate of candidatePaths(cwd, basePath, baseDirs)) {
                    if (!isPathInside(candidate, cwd)) continue;
                    oldContent = await readWorktreeReviewBaseFile(
                        cwd,
                        options.targetBranch,
                        relative(cwd, candidate).replaceAll("\\", "/"),
                        options.targetBaseRef,
                        options.initialTargetCommit,
                    );
                    if (oldContent !== null) break;
                }
                oldContent ??= file ? "" : null;
            } catch (error) {
                if (!(error instanceof WorktreeReviewComparisonError)) throw error;
            }
        }
        return Response.json(
            {
                oldContent,
                newContent: file?.contents ?? null,
                codeFile: file !== null,
                contents: file?.contents,
                filepath: file?.path || filePath,
                ...(!file && { error: `File not found in project: ${filePath}` }),
            },
            {
                headers: { "cache-control": "no-store" },
            },
        );
    } catch (error) {
        if (error instanceof Error && ["EACCES", "EPERM"].includes(Reflect.get(error, "code"))) {
            return Response.json({ error: "File path is outside this review workspace." }, { status: 403 });
        }
        return Response.json({ error: "Unable to read file content." }, { status: 500 });
    }
}

export interface DisplayedReviewSource {
    cwd: string;
    trees: ReviewTrees;
    patch: string;
    revision: string;
    isCurrent(): boolean;
}

export async function readReviewSnapshotFile(
    searchParams: URLSearchParams,
    source?: DisplayedReviewSource,
    signal?: AbortSignal,
    maxBytes = MAX_PACKAGE_FILE_BYTES,
) {
    const error = (message: string, status: number) => ({ status, body: { error: message } });
    if (!source) return error("Source is unavailable for this review.", 404);
    const stale = () => error("The review changed. Reload Code Review to read its source.", 409);
    const revision = searchParams.get("revision");
    const snapshot = searchParams.get("snapshot"); // Plannotator's full-file edit request calls the revision a snapshot.
    if (
        (revision ?? snapshot) !== source.revision ||
        (snapshot !== null && snapshot !== source.revision) ||
        !source.isCurrent()
    )
        return stale();
    const path = searchParams.get("path");
    const oldPath = searchParams.get("oldPath") ?? path;
    if (!path || !oldPath) return error("File path required.", 400);
    if (!isReviewTreePath(path) || !isReviewTreePath(oldPath)) return error("File path is outside this review.", 403);
    const side = searchParams.get("side");
    if (side !== null && side !== "old" && side !== "new") return error("Invalid review side.", 400);
    const symbol = searchParams.get("definition");
    if (symbol !== null) {
        if (!/^[\p{L}_$][\p{L}\p{N}_$]{0,127}$/u.test(symbol) || (side !== "old" && side !== "new"))
            return error("Invalid definition lookup.", 400);
        try {
            const tree = side === "old" ? source.trees.ancestor : source.trees.tree;
            const definitions = await findReviewDefinitions(
                source.cwd,
                tree,
                symbol,
                searchParams.get("language") || undefined,
                signal,
            );
            return source.isCurrent() ? { status: 200, body: { definitions } } : stale();
        } catch (cause) {
            if (signal?.aborted) throw cause;
            return source.isCurrent() ? error("Unable to find definitions in this review.", 503) : stale();
        }
    }
    const read = (tree: string, path: string) =>
        readReviewBlob(source.cwd, tree, path, maxBytes, signal);
    try {
        const [oldBlob, newBlob] = await Promise.all([
            side === "new" ? null : read(source.trees.ancestor, oldPath),
            side === "old" ? null : read(source.trees.tree, path),
        ]);
        if (!source.isCurrent()) return stale();
        if (oldBlob?.kind === "too-large" || newBlob?.kind === "too-large")
            return error("File is too large to read.", 413);
        const text = (blob: typeof newBlob) => (blob?.kind === "blob" ? new TextDecoder().decode(blob.bytes) : null);
        const oldContent = text(oldBlob);
        const newContent = text(newBlob);
        if (oldContent?.includes("\0") || newContent?.includes("\0")) return error("File is not text.", 415);
        return { status: 200, body: { oldContent, newContent, filepath: path, contents: newContent, codeFile: newContent !== null } };
    } catch (cause) {
        if (signal?.aborted) throw cause;
        if (!source.isCurrent()) return stale();
        return error("Unable to read the captured review source.", 500);
    }
}

export async function reviewSnapshotFileApi(request: Request, source?: DisplayedReviewSource): Promise<Response> {
    const result = await readReviewSnapshotFile(new URL(request.url).searchParams, source, request.signal);
    return Response.json(result.body, { status: result.status, headers: { "cache-control": "no-store" } });
}

/** Search the captured Git objects without checking them out or invoking an external resolver. */
async function findReviewDefinitions(
    cwd: string,
    tree: string,
    symbol: string,
    language: string | undefined,
    signal?: AbortSignal,
) {
    const options = {
        cwd,
        env: { GIT_NO_LAZY_FETCH: "1" },
        signal: AbortSignal.any(signal ? [signal, AbortSignal.timeout(4000)] : [AbortSignal.timeout(4000)]),
        maxOutputBytes: 4 * 1024 * 1024,
    };
    const listing = await captureForegroundProcess("git", {
        ...options,
        args: ["--no-replace-objects", "ls-tree", "-r", "--full-tree", "-l", "-z", tree],
    });
    if (!listing.success) throw new Error("Unable to list the captured review tree.");
    const excluded = [];
    for (const entry of new TextDecoder("utf-8", { fatal: true }).decode(listing.stdout).split("\0")) {
        const blob = /^100(?:644|755) blob [a-f0-9]+ +(\d+)\t/.exec(entry);
        if (blob && Number(blob[1]) > MAX_PACKAGE_FILE_BYTES)
            excluded.push(`:(top,literal,exclude)${entry.slice(blob[0].length)}`);
    }
    if (new TextEncoder().encode(excluded.join("\0")).byteLength > 64 * 1024)
        throw new Error("Too many large files to search the captured review tree.");
    const result = await captureForegroundProcess("git", {
        ...options,
        args: [
            "--no-replace-objects",
            "grep",
            "--full-name",
            "--no-color",
            "--no-textconv",
            "--no-recurse-submodules",
            "--threads=1",
            "-n",
            "-I",
            "-z",
            "-F",
            "-e",
            symbol,
            tree,
            "--",
            ...excluded,
        ],
    });
    if (result.code === 1) return [];
    if (!result.success) throw new Error("Git could not search the captured review tree.");
    const definitions: CodeNavLocation[] = [];
    const output = new TextDecoder().decode(result.stdout);
    for (const [, source, line, snippet] of output.matchAll(/([^\0]+)\0(\d+)\0([^\n]*)\n/g)) {
        const path = source.slice(tree.length + 1);
        if (
            !source.startsWith(`${tree}:`) ||
            !isReviewTreePath(path) ||
            classifyMatch(snippet, symbol, language) !== "definition"
        )
            continue;
        definitions.push({
            kind: "definition",
            confidence: "likely",
            filePath: path,
            line: Number(line),
            column: snippet.indexOf(symbol),
            snippet: snippet.trim().slice(0, 240),
        });
    }
    return definitions;
}

const readLocalReviewLfs = createLocalLfsImageReader({
    async runGit(args, options) {
        const result = await captureForegroundProcess("git", { cwd: options?.cwd ?? getCwd(), args });
        const decoder = new TextDecoder();
        return { stdout: decoder.decode(result.stdout), stderr: decoder.decode(result.stderr), exitCode: result.code };
    },
    readTextFile: () => Promise.resolve(null),
    getFileInfo: () => Promise.resolve(null),
    readLink: () => Promise.resolve(null),
});

export async function readReviewSnapshotImage(params: URLSearchParams, source?: DisplayedReviewSource, signal?: AbortSignal, sizes = false, limit = Infinity) {
    const readSide: ReviewImageRequest["readSide"] = async (side, path, oldPath, maxBytes, signal) => {
        if (!source) return { kind: "unavailable" };
        const blob = await readReviewBlob(
            source.cwd,
            side === "old" ? source.trees.ancestor : source.trees.tree,
            side === "old" ? (oldPath ?? path) : path,
            Math.min(maxBytes, limit),
            signal,
        );
        if (blob.kind !== "blob") return blob;
        const pointer = blob.bytes.length <= 1024 ? parseLfsPointer(new TextDecoder().decode(blob.bytes)) : null;
        if (pointer) {
            const object = await readLocalReviewLfs({ cwd: source.cwd, pointer, signal });
            if (object.kind !== "missing") return object;
        }
        return { kind: "ok", bytes: blob.bytes };
    };
    const options: ReviewImageRequest = {
        params,
        signal,
        available: Boolean(source),
        patch: source?.patch ?? "",
        isCurrentSnapshot: (snapshot) => source?.revision === snapshot && source.isCurrent(),
        readSide,
        readLfsSide: (pointer, _side, _path, _oldPath, signal) =>
            source
                ? readLocalReviewLfs({ cwd: source.cwd, pointer, signal })
                : Promise.resolve({ kind: "unavailable" }),
    };
    const result = sizes ? await handleReviewImageSizesRequest(options) : await handleReviewImageRequest(options);
    const current = !source || options.isCurrentSnapshot(params.get("snapshot") ?? "");
    return current
        ? result
        : reviewImageErrorResponse(409, { reason: "stale", error: "The review changed." });
}

export async function reviewSnapshotImageApi(request: Request, source?: DisplayedReviewSource): Promise<Response> {
    const url = new URL(request.url);
    const { body, status, headers } = await readReviewSnapshotImage(url.searchParams, source, request.signal, url.pathname === "/api/review-image-sizes");
    return new Response(body instanceof Uint8Array ? new Uint8Array(body).buffer : body, { status, headers });
}

/** Plannotator hides its open-in control when the host reports unavailable. */
export function reviewOpenInAppsApi(): Response {
    return Response.json(
        { available: false, apps: [] },
        {
            headers: { "cache-control": "no-store" },
        },
    );
}

/**
 * Plannotator's config store already persists these settings in its cookies.
 * Acknowledge its optional server-sync request without introducing a second
 * RunWield settings source.
 */
export function reviewLocalConfigApi(): Response {
    return Response.json(
        { ok: true },
        {
            headers: { "cache-control": "no-store" },
        },
    );
}

function stripLineReference(value: string): string {
    return value.replace(/#.*$/, "").replace(/:\d+(?:-\d+)?$/, "");
}

function hasSafeCandidate(path: string, baseDirs: string[], cwd: string): boolean {
    if (!path || path.includes("\0") || isAbsolute(path)) return false;
    return candidatePaths(cwd, path, baseDirs).some((candidate) => isPathInside(candidate, cwd));
}

function candidatePaths(cwd: string, filePath: string, baseDirs: string[]): string[] {
    const candidates = [resolve(cwd, filePath)];
    for (const base of baseDirs) {
        if (base && !base.includes("\0") && !isAbsolute(base)) candidates.push(resolve(cwd, base, filePath));
    }
    return [...new Set(candidates)];
}

async function readRefTextFile(
    cwd: string,
    headRef: string,
    filePath: string,
    baseDirs: string[],
): Promise<WorkspaceTextFile | null> {
    for (const candidate of candidatePaths(cwd, filePath, baseDirs)) {
        if (!isPathInside(candidate, cwd)) continue;
        const path = relative(cwd, candidate).replaceAll("\\", "/");
        const result = await captureForegroundProcess("git", {
            cwd,
            args: ["show", `${headRef}:${path}`],
        });
        if (result.success) return { path, contents: new TextDecoder().decode(result.stdout) };
    }
    return null;
}

async function readWorkspaceTextFile(
    cwd: string,
    filePath: string,
    baseDirs: string[],
): Promise<WorkspaceTextFile | null> {
    const realCwd = await realpath(cwd);
    for (const candidate of candidatePaths(realCwd, filePath, baseDirs)) {
        if (!isPathInside(candidate, realCwd)) continue;
        const file = await readCandidate(realCwd, candidate);
        if (file) return file;
    }
    return null;
}

async function readCandidate(realCwd: string, candidate: string): Promise<WorkspaceTextFile | null> {
    const file = resolveWorkspaceFile(realCwd, relative(realCwd, candidate).replaceAll("\\", "/"), {
        allowRelativeTraversal: true,
    });
    if (!file) return null;
    const contents = await readContainedTextFile(realCwd, file.absolutePath);
    return contents === null ? null : { path: file.path, contents };
}
