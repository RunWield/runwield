import {
    DEFAULT_DIFF_CONTEXT_LINES,
    DEFAULT_DIFF_PATCH_MAX_BYTES,
    MAX_DIFF_CONTEXT_LINES,
    MAX_DIFF_PATCH_MAX_BYTES,
    MIN_DIFF_PATCH_MAX_BYTES,
} from "./definitions/git-diff.ts";
import { DEFAULT_MAX_UNTRACKED, MAX_UNTRACKED_LIMIT } from "./definitions/git-status.ts";

export const EMPTY_TREE_OID = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
export const DIFF_PATCH_CAPTURE_LIMIT_BYTES = 2 * 1024 * 1024;
export const GIT_SUBPROCESS_TIMEOUT_MS = 15_000;

export const DETERMINISTIC_DIFF_FLAGS: readonly string[] = Object.freeze([
    "--no-color",
    "--no-ext-diff",
    "--no-textconv",
    "--no-relative",
    "--src-prefix=a/",
    "--dst-prefix=b/",
]);

export const DEFAULT_GENERATED_DIFF_PATTERNS: readonly string[] = Object.freeze([
    "package-lock.json",
    "bun.lock",
    "bun.lockb",
    "pnpm-lock.yaml",
    "yarn.lock",
    "Cargo.lock",
    "poetry.lock",
    "Gemfile.lock",
    "composer.lock",
    "go.sum",
    "*.min.js",
    "*.min.css",
    "*.map",
    "*.snap",
]);

const DEFAULT_GENERATED_BASENAMES = new Set([
    "package-lock.json",
    "bun.lock",
    "bun.lockb",
    "pnpm-lock.yaml",
    "yarn.lock",
    "Cargo.lock",
    "poetry.lock",
    "Gemfile.lock",
    "composer.lock",
    "go.sum",
]);

const DEFAULT_GENERATED_SUFFIXES = [".min.js", ".min.css", ".map", ".snap"] as const;

export type GitOperationKind = "merge" | "rebase" | "cherry-pick" | "revert" | "bisect";

export type GitDiffScope = "unstaged" | "staged" | "all" | "range";
export type GitDiffMode = "summary" | "patch";
export type GitDiffFileStatus = "added" | "modified" | "deleted" | "renamed" | "copied" | "typechange" | "unmerged";

export type GitStatusEntry = {
    path: string;
    status: string;
    oldPath?: string;
};

export type GitStatusPayload = {
    branch: string | null;
    oid: string | null;
    detached: boolean;
    unborn: boolean;
    upstream: string | null;
    ahead: number;
    behind: number;
    operation: GitOperationKind | null;
    clean: boolean;
    conflicted: string[];
    staged: GitStatusEntry[];
    unstaged: GitStatusEntry[];
    untracked: string[];
    untrackedTotal: number;
    untrackedTruncated: boolean;
};

export interface GitStatusRequest {
    path?: string;
    includeUntracked?: boolean;
    maxUntracked?: number;
}

export interface NormalizedGitStatusRequest {
    path?: string;
    includeUntracked: boolean;
    maxUntracked: number;
}

export type GitDiffFileSummary = {
    path: string;
    status: GitDiffFileStatus;
    oldPath?: string;
    added: number | null;
    deleted: number | null;
    binary: boolean;
};

export type GitDiffSummaryTotals = {
    files: number;
    added: number;
    deleted: number;
    binaryFiles: number;
};

export type GitDiffSummaryPayload = {
    scope: GitDiffScope;
    target?: string;
    files: GitDiffFileSummary[];
    totals: GitDiffSummaryTotals;
};

export interface GitDiffNameStatusEntry {
    path: string;
    status: GitDiffFileStatus;
    oldPath?: string;
}

export interface GitDiffRangeTarget {
    kind: "single" | "range";
    raw: string;
    operator?: ".." | "...";
    endpoints: string[];
}

export interface GitDiffRequest {
    scope?: GitDiffScope;
    target?: string;
    mode?: GitDiffMode;
    paths?: string[];
    exclude?: string[];
    includeGenerated?: boolean;
    contextLines?: number;
    offsetBytes?: number;
    maxBytes?: number;
}

export interface NormalizedGitDiffRequest {
    scope: GitDiffScope;
    target?: string;
    parsedTarget?: GitDiffRangeTarget;
    mode: GitDiffMode;
    paths: string[];
    exclude: string[];
    includeGenerated: boolean;
    contextLines: number;
    offsetBytes: number;
    maxBytes: number;
}

export interface PartitionedDiffPaths {
    kept: GitDiffNameStatusEntry[];
    keptPathspecs: string[];
    skippedGenerated: string[];
    excluded: string[];
}

export interface GitDiffPatchPageOptions {
    offsetBytes: number;
    maxBytes: number;
    skippedGenerated?: readonly string[];
    excluded?: readonly string[];
    keptFiles?: readonly string[];
    captureTruncated?: boolean;
    captureLimitBytes?: number;
}

export interface GitDiffPatchPage {
    text: string;
    patch: string;
    totalBytes: number;
    offsetBytes: number;
    returnedBytes: number;
    nextOffsetBytes: number | null;
    truncated: boolean;
    omittedFiles: string[];
    skippedGenerated: string[];
    excluded: string[];
}

export type ValidationResult<Value> = { ok: true; value: Value } | { ok: false; error: string };

const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder("utf-8", { fatal: false });

function rejectUnsafeValue(value: string, label: string): string | null {
    if (value.includes("\0")) return `${label} must not contain NUL bytes.`;
    const trimmed = value.trim();
    if (!trimmed) return `${label} must not be empty.`;
    if (value.startsWith("-") || trimmed.startsWith("-")) {
        return `${label} must not start with '-'.`;
    }
    return null;
}

export function validateGitStatusRequest(input: GitStatusRequest): ValidationResult<NormalizedGitStatusRequest> {
    let path: string | undefined;
    if (input.path !== undefined) {
        const error = rejectUnsafeValue(input.path, "path");
        if (error) return { ok: false, error };
        path = input.path;
    }
    const includeUntracked = input.includeUntracked ?? true;
    const maxUntracked = input.maxUntracked ?? DEFAULT_MAX_UNTRACKED;
    if (!Number.isInteger(maxUntracked) || maxUntracked < 0 || maxUntracked > MAX_UNTRACKED_LIMIT) {
        return {
            ok: false,
            error: `maxUntracked must be an integer between 0 and ${MAX_UNTRACKED_LIMIT}.`,
        };
    }
    return {
        ok: true,
        value: { path, includeUntracked, maxUntracked },
    };
}

export function buildGitStatusArgs(request: NormalizedGitStatusRequest): string[] {
    const args = [
        "status",
        "--porcelain=v2",
        "-z",
        "--branch",
        `--untracked-files=${request.includeUntracked ? "all" : "no"}`,
    ];
    if (request.path !== undefined) {
        args.push("--", request.path);
    }
    return args;
}

function parseGitDiffTarget(raw: string): ValidationResult<GitDiffRangeTarget> {
    const initialError = rejectUnsafeValue(raw, "target");
    if (initialError) return { ok: false, error: initialError };

    const trimmed = raw.trim();
    let operator: ".." | "..." | undefined;
    let parts: string[];

    if (trimmed.includes("...")) {
        operator = "...";
        parts = trimmed.split("...");
    } else if (trimmed.includes("..")) {
        operator = "..";
        parts = trimmed.split("..");
    } else {
        return { ok: true, value: { kind: "single", raw: trimmed, endpoints: [trimmed] } };
    }

    if (
        parts.length !== 2 ||
        !parts[0].trim() ||
        !parts[1].trim() ||
        parts[0].includes("..") ||
        parts[1].includes("..")
    ) {
        return {
            ok: false,
            error: "range target must be a commit, ref, 'a..b', or 'a...b' with two non-empty endpoints.",
        };
    }

    const left = parts[0].trim();
    const right = parts[1].trim();
    const leftError = rejectUnsafeValue(left, "target endpoint");
    if (leftError) return { ok: false, error: leftError };
    const rightError = rejectUnsafeValue(right, "target endpoint");
    if (rightError) return { ok: false, error: rightError };

    return {
        ok: true,
        value: {
            kind: "range",
            raw: trimmed,
            operator,
            endpoints: [left, right],
        },
    };
}

export function validateGitDiffRequest(input: GitDiffRequest): ValidationResult<NormalizedGitDiffRequest> {
    const scope: GitDiffScope = input.scope ?? "unstaged";
    const mode: GitDiffMode = input.mode ?? "summary";
    const includeGenerated = input.includeGenerated ?? false;
    const contextLines = input.contextLines ?? DEFAULT_DIFF_CONTEXT_LINES;
    const offsetBytes = input.offsetBytes ?? 0;
    const maxBytes = input.maxBytes ?? DEFAULT_DIFF_PATCH_MAX_BYTES;

    if (!Number.isInteger(contextLines) || contextLines < 0 || contextLines > MAX_DIFF_CONTEXT_LINES) {
        return {
            ok: false,
            error: `contextLines must be an integer between 0 and ${MAX_DIFF_CONTEXT_LINES}.`,
        };
    }
    if (!Number.isInteger(offsetBytes) || offsetBytes < 0) {
        return { ok: false, error: "offsetBytes must be a non-negative integer." };
    }
    if (!Number.isInteger(maxBytes) || maxBytes < MIN_DIFF_PATCH_MAX_BYTES || maxBytes > MAX_DIFF_PATCH_MAX_BYTES) {
        return {
            ok: false,
            error: `maxBytes must be an integer between ${MIN_DIFF_PATCH_MAX_BYTES} and ${MAX_DIFF_PATCH_MAX_BYTES}.`,
        };
    }

    let target: string | undefined;
    let parsedTarget: GitDiffRangeTarget | undefined;
    if (scope === "range") {
        if (input.target === undefined) {
            return { ok: false, error: "target is required when scope is 'range'." };
        }
        const parsed = parseGitDiffTarget(input.target);
        if (!parsed.ok) return parsed;
        parsedTarget = parsed.value;
        target = parsed.value.raw;
    } else if (input.target !== undefined) {
        return { ok: false, error: "target is only allowed when scope is 'range'." };
    }

    const paths: string[] = [];
    for (const entry of input.paths ?? []) {
        const error = rejectUnsafeValue(entry, "paths entry");
        if (error) return { ok: false, error };
        paths.push(entry);
    }

    const exclude: string[] = [];
    for (const entry of input.exclude ?? []) {
        const error = rejectUnsafeValue(entry, "exclude entry");
        if (error) return { ok: false, error };
        exclude.push(entry);
    }

    return {
        ok: true,
        value: {
            scope,
            target,
            parsedTarget,
            mode,
            paths,
            exclude,
            includeGenerated,
            contextLines,
            offsetBytes,
            maxBytes,
        },
    };
}

export function buildGitDiffScopeArgs(
    request: Pick<NormalizedGitDiffRequest, "scope" | "target">,
    options?: { unbornHead?: boolean },
): string[] {
    switch (request.scope) {
        case "unstaged":
            return [];
        case "staged":
            return ["--cached"];
        case "all":
            return [options?.unbornHead ? EMPTY_TREE_OID : "HEAD"];
        case "range":
            if (!request.target) {
                throw new Error("target is required when scope is 'range'.");
            }
            return [request.target];
    }
}

export function buildGitDiffArgs(
    request: NormalizedGitDiffRequest,
    variant: "numstat" | "name-status" | "patch",
    options?: { unbornHead?: boolean; pathspecs?: readonly string[] },
): string[] {
    const args = ["diff", ...DETERMINISTIC_DIFF_FLAGS];
    if (variant === "numstat") {
        args.push("--numstat", "-z");
    } else if (variant === "name-status") {
        args.push("--name-status", "-z");
    } else {
        args.push(`-U${request.contextLines}`);
    }
    args.push(...buildGitDiffScopeArgs(request, options));
    const pathspecs = options?.pathspecs ?? request.paths;
    if (pathspecs.length > 0) {
        args.push("--", ...pathspecs);
    }
    return args;
}

export function parseGitStatusPorcelainV2(
    raw: string,
    options?: { maxUntracked?: number; operation?: GitOperationKind | null },
): GitStatusPayload {
    const maxUntracked = options?.maxUntracked ?? DEFAULT_MAX_UNTRACKED;
    const operation = options?.operation ?? null;

    let branch: string | null = null;
    let oid: string | null = null;
    let detached = false;
    let unborn = false;
    let upstream: string | null = null;
    let ahead = 0;
    let behind = 0;
    const conflicted: string[] = [];
    const staged: GitStatusEntry[] = [];
    const unstaged: GitStatusEntry[] = [];
    const untracked: string[] = [];
    let untrackedTotal = 0;

    const tokens = raw.split("\0");
    for (let i = 0; i < tokens.length; i += 1) {
        const record = tokens[i];
        if (!record) continue;

        if (record.startsWith("# branch.oid ")) {
            const value = record.slice("# branch.oid ".length).trim();
            if (value === "(initial)") {
                unborn = true;
                oid = null;
            } else {
                oid = value || null;
            }
            continue;
        }
        if (record.startsWith("# branch.head ")) {
            const value = record.slice("# branch.head ".length).trim();
            if (value === "(detached)") {
                detached = true;
                branch = null;
            } else {
                branch = value || null;
            }
            continue;
        }
        if (record.startsWith("# branch.upstream ")) {
            const value = record.slice("# branch.upstream ".length).trim();
            upstream = value || null;
            continue;
        }
        if (record.startsWith("# branch.ab ")) {
            const match = /\+(\d+)\s+-(\d+)/.exec(record);
            if (match) {
                ahead = Number(match[1]);
                behind = Number(match[2]);
            }
            continue;
        }
        if (record.startsWith("1 ")) {
            const match = /^1 (.)(.) \S+ \S+ \S+ \S+ \S+ \S+ (.*)$/s.exec(record);
            if (!match) continue;
            const [, x, y, filePath] = match;
            if (x !== ".") staged.push({ path: filePath, status: x });
            if (y !== ".") unstaged.push({ path: filePath, status: y });
            continue;
        }
        if (record.startsWith("2 ")) {
            const match = /^2 (.)(.) \S+ \S+ \S+ \S+ \S+ \S+ \S+ (.*)$/s.exec(record);
            if (!match) continue;
            const [, x, y, filePath] = match;
            const oldPath = i + 1 < tokens.length ? tokens[i + 1] : undefined;
            i += 1;
            if (x !== ".") {
                staged.push(oldPath ? { path: filePath, status: x, oldPath } : { path: filePath, status: x });
            }
            if (y !== ".") {
                unstaged.push(
                    oldPath && (y === "R" || y === "C")
                        ? { path: filePath, status: y, oldPath }
                        : { path: filePath, status: y },
                );
            }
            continue;
        }
        if (record.startsWith("u ")) {
            const match = /^u \S+ \S+ \S+ \S+ \S+ \S+ \S+ \S+ \S+ (.*)$/s.exec(record);
            if (match) conflicted.push(match[1]);
            continue;
        }
        if (record.startsWith("? ")) {
            const filePath = record.slice(2);
            untrackedTotal += 1;
            if (untracked.length < maxUntracked) {
                untracked.push(filePath);
            }
        }
    }

    const clean = conflicted.length === 0 && staged.length === 0 && unstaged.length === 0 && untrackedTotal === 0;

    return {
        branch,
        oid,
        detached,
        unborn,
        upstream,
        ahead,
        behind,
        operation,
        clean,
        conflicted,
        staged,
        unstaged,
        untracked,
        untrackedTotal,
        untrackedTruncated: untrackedTotal > untracked.length,
    };
}

function mapStatusCode(code: string): GitDiffFileStatus {
    const letter = code[0];
    switch (letter) {
        case "A":
            return "added";
        case "D":
            return "deleted";
        case "R":
            return "renamed";
        case "C":
            return "copied";
        case "T":
            return "typechange";
        case "U":
            return "unmerged";
        default:
            return "modified";
    }
}

export function parseGitDiffNameStatusZ(raw: string): GitDiffNameStatusEntry[] {
    const entries: GitDiffNameStatusEntry[] = [];
    const tokens = raw.split("\0");
    let i = 0;
    while (i < tokens.length) {
        const statusToken = tokens[i];
        if (!statusToken) {
            i += 1;
            continue;
        }
        const status = mapStatusCode(statusToken);
        if (status === "renamed" || status === "copied") {
            const oldPath = tokens[i + 1] ?? "";
            const newPath = tokens[i + 2] ?? "";
            if (newPath) {
                entries.push({ path: newPath, status, oldPath });
            }
            i += 3;
        } else {
            const filePath = tokens[i + 1] ?? "";
            if (filePath) {
                entries.push({ path: filePath, status });
            }
            i += 2;
        }
    }
    return entries;
}

interface ParsedNumstatEntry {
    path: string;
    oldPath?: string;
    added: number | null;
    deleted: number | null;
    binary: boolean;
}

function parseGitDiffNumstatZ(raw: string): ParsedNumstatEntry[] {
    const entries: ParsedNumstatEntry[] = [];
    const tokens = raw.split("\0");
    let i = 0;
    while (i < tokens.length) {
        const token = tokens[i];
        if (!token) {
            i += 1;
            continue;
        }
        const firstTab = token.indexOf("\t");
        const secondTab = firstTab >= 0 ? token.indexOf("\t", firstTab + 1) : -1;
        if (firstTab < 0 || secondTab < 0) {
            i += 1;
            continue;
        }
        const addedRaw = token.slice(0, firstTab);
        const deletedRaw = token.slice(firstTab + 1, secondTab);
        const rest = token.slice(secondTab + 1);
        const binary = addedRaw === "-" || deletedRaw === "-";
        const added = binary ? null : Number(addedRaw);
        const deleted = binary ? null : Number(deletedRaw);
        if (rest === "") {
            const oldPath = tokens[i + 1] ?? "";
            const newPath = tokens[i + 2] ?? "";
            if (newPath) {
                entries.push({ path: newPath, oldPath, added, deleted, binary });
            }
            i += 3;
        } else {
            entries.push({ path: rest, added, deleted, binary });
            i += 1;
        }
    }
    return entries;
}

export function parseGitDiffSummary(
    scope: GitDiffScope,
    numstatRaw: string,
    nameStatusRaw: string,
    target?: string,
): GitDiffSummaryPayload {
    const nameStatusEntries = parseGitDiffNameStatusZ(nameStatusRaw);
    const numstatEntries = parseGitDiffNumstatZ(numstatRaw);
    const numstatByKey = new Map<string, ParsedNumstatEntry>();
    const numstatByPath = new Map<string, ParsedNumstatEntry>();
    for (const stat of numstatEntries) {
        const key = `${stat.oldPath ?? ""}\0${stat.path}`;
        numstatByKey.set(key, stat);
        numstatByPath.set(stat.path, stat);
    }

    const files: GitDiffFileSummary[] = [];
    const seen = new Set<string>();
    for (const entry of nameStatusEntries) {
        const key = `${entry.oldPath ?? ""}\0${entry.path}`;
        const stat = numstatByKey.get(key) ?? numstatByPath.get(entry.path);
        seen.add(entry.path);
        files.push({
            path: entry.path,
            status: entry.status,
            ...(entry.oldPath ? { oldPath: entry.oldPath } : {}),
            added: stat ? stat.added : null,
            deleted: stat ? stat.deleted : null,
            binary: stat ? stat.binary : false,
        });
    }
    for (const stat of numstatEntries) {
        if (seen.has(stat.path)) continue;
        files.push({
            path: stat.path,
            status: stat.oldPath ? "renamed" : "modified",
            ...(stat.oldPath ? { oldPath: stat.oldPath } : {}),
            added: stat.added,
            deleted: stat.deleted,
            binary: stat.binary,
        });
    }

    let added = 0;
    let deleted = 0;
    let binaryFiles = 0;
    for (const file of files) {
        if (file.binary) binaryFiles += 1;
        if (file.added !== null) added += file.added;
        if (file.deleted !== null) deleted += file.deleted;
    }

    return {
        scope,
        ...(target !== undefined ? { target } : {}),
        files,
        totals: {
            files: files.length,
            added,
            deleted,
            binaryFiles,
        },
    };
}

function normalizePathForMatch(value: string): string {
    return value.replaceAll("\\", "/").replace(/^\.\//, "").replace(/\/+$/, "");
}

function globToRegExp(pattern: string): RegExp {
    let source = "^";
    for (let i = 0; i < pattern.length; i += 1) {
        const char = pattern[i];
        if (char === "*") {
            if (pattern[i + 1] === "*") {
                if (pattern[i + 2] === "/") {
                    source += "(?:.*/)?";
                    i += 2;
                } else {
                    source += ".*";
                    i += 1;
                }
            } else {
                source += "[^/]*";
            }
        } else if (char === "?") {
            source += "[^/]";
        } else if (/[.+^${}()|[\]\\]/.test(char)) {
            source += `\\${char}`;
        } else {
            source += char;
        }
    }
    source += "$";
    return new RegExp(source);
}

function matchesSinglePathPattern(filePath: string, rawPattern: string): boolean {
    const normalizedPath = normalizePathForMatch(filePath);
    const normalizedPattern = normalizePathForMatch(rawPattern);
    if (!normalizedPattern) return false;
    const hasGlob = /[*?]/.test(normalizedPattern);
    if (!hasGlob) {
        if (normalizedPath === normalizedPattern) return true;
        if (normalizedPath.startsWith(`${normalizedPattern}/`)) return true;
        return false;
    }
    const regex = globToRegExp(normalizedPattern);
    if (regex.test(normalizedPath)) return true;
    if (!normalizedPattern.includes("/")) {
        const slashIndex = normalizedPath.lastIndexOf("/");
        const basename = slashIndex >= 0 ? normalizedPath.slice(slashIndex + 1) : normalizedPath;
        return regex.test(basename);
    }
    return false;
}

export function isDefaultGeneratedDiffPath(filePath: string): boolean {
    const normalized = normalizePathForMatch(filePath);
    const slashIndex = normalized.lastIndexOf("/");
    const basename = slashIndex >= 0 ? normalized.slice(slashIndex + 1) : normalized;
    if (DEFAULT_GENERATED_BASENAMES.has(basename)) return true;
    return DEFAULT_GENERATED_SUFFIXES.some((suffix) => basename.endsWith(suffix));
}

export function partitionDiffPatchPaths(
    entries: readonly GitDiffNameStatusEntry[],
    options: { paths?: readonly string[]; exclude?: readonly string[]; includeGenerated?: boolean },
): PartitionedDiffPaths {
    const explicitPaths = options.paths ?? [];
    const excludePatterns = options.exclude ?? [];
    const includeGenerated = options.includeGenerated ?? false;

    const kept: GitDiffNameStatusEntry[] = [];
    const keptPathspecSet = new Set<string>();
    const skippedGenerated: string[] = [];
    const excluded: string[] = [];

    for (const entry of entries) {
        const isExcluded = excludePatterns.some(
            (pattern) =>
                matchesSinglePathPattern(entry.path, pattern) ||
                (entry.oldPath !== undefined && matchesSinglePathPattern(entry.oldPath, pattern)),
        );
        if (isExcluded) {
            excluded.push(entry.path);
            continue;
        }

        const explicitlyRequested = explicitPaths.some(
            (pattern) =>
                matchesSinglePathPattern(entry.path, pattern) ||
                (entry.oldPath !== undefined && matchesSinglePathPattern(entry.oldPath, pattern)),
        );
        if (!includeGenerated && !explicitlyRequested && isDefaultGeneratedDiffPath(entry.path)) {
            skippedGenerated.push(entry.path);
            continue;
        }

        kept.push(entry);
        if (entry.oldPath) {
            const oldExcluded = excludePatterns.some((pattern) => matchesSinglePathPattern(entry.oldPath!, pattern));
            if (!oldExcluded) keptPathspecSet.add(entry.oldPath);
        }
        keptPathspecSet.add(entry.path);
    }

    return {
        kept,
        keptPathspecs: [...keptPathspecSet],
        skippedGenerated,
        excluded,
    };
}

function unquoteGitPath(raw: string): string {
    if (!(raw.startsWith('"') && raw.endsWith('"'))) return raw;
    return raw.slice(1, -1).replace(/\\(["\\nt])/g, (_match, escaped: string) => {
        if (escaped === "n") return "\n";
        if (escaped === "t") return "\t";
        return escaped;
    });
}

function parsePatchSectionOffsets(patchText: string): Array<{ path: string; startByte: number }> {
    const sections: Array<{ path: string; startByte: number }> = [];
    const regex = /^diff --git /gm;
    let match: RegExpExecArray | null;
    while ((match = regex.exec(patchText)) !== null) {
        const lineEnd = patchText.indexOf("\n", match.index);
        const line = lineEnd >= 0 ? patchText.slice(match.index, lineEnd) : patchText.slice(match.index);
        const bIndex = line.lastIndexOf(" b/");
        const rawPath =
            bIndex >= 0
                ? line.slice(bIndex + 3)
                : line.includes(' "b/')
                  ? `"${line.slice(line.lastIndexOf(' "b/') + 4)}`
                  : "";
        const filePath = unquoteGitPath(rawPath.trim());
        if (!filePath) continue;
        const startByte = utf8Encoder.encode(patchText.slice(0, match.index)).byteLength;
        sections.push({ path: filePath, startByte });
    }
    return sections;
}

function isContinuationByte(byte: number): boolean {
    return (byte & 0xc0) === 0x80;
}

function alignUtf8SliceBounds(bytes: Uint8Array, rawStart: number, rawEnd: number): { start: number; end: number } {
    let start = Math.max(0, Math.min(rawStart, bytes.byteLength));
    let end = Math.max(start, Math.min(rawEnd, bytes.byteLength));

    while (start < bytes.byteLength && isContinuationByte(bytes[start])) {
        start += 1;
    }
    if (end < bytes.byteLength && isContinuationByte(bytes[end])) {
        while (end > start && isContinuationByte(bytes[end])) {
            end -= 1;
        }
    }
    return { start, end };
}

function formatPathListPreview(paths: readonly string[], limit = 20): string {
    if (paths.length <= limit) return paths.join(", ");
    return `${paths.slice(0, limit).join(", ")} (+${paths.length - limit} more)`;
}

export function formatGitDiffPatchPage(patchText: string, options: GitDiffPatchPageOptions): GitDiffPatchPage {
    const skippedGenerated = [...(options.skippedGenerated ?? [])];
    const excluded = [...(options.excluded ?? [])];
    const captureTruncated = options.captureTruncated ?? false;
    const captureLimitBytes = options.captureLimitBytes ?? DIFF_PATCH_CAPTURE_LIMIT_BYTES;
    const encoded = utf8Encoder.encode(patchText);
    const totalBytes = encoded.byteLength;
    const requestedOffset = Math.max(0, options.offsetBytes);
    const maxBytes = Math.max(MIN_DIFF_PATCH_MAX_BYTES, Math.min(MAX_DIFF_PATCH_MAX_BYTES, options.maxBytes));

    const headerLines: string[] = [];
    if (skippedGenerated.length > 0) {
        headerLines.push(
            `Skipped ${skippedGenerated.length} generated file(s): ${formatPathListPreview(skippedGenerated)}. Pass includeGenerated: true or explicit paths to include.`,
        );
    }
    if (excluded.length > 0) {
        headerLines.push(`Excluded ${excluded.length} file(s): ${formatPathListPreview(excluded)}.`);
    }

    if (totalBytes === 0) {
        const parts = [...headerLines];
        if (captureTruncated) {
            parts.push(
                `Patch output exceeded the ${captureLimitBytes}-byte capture limit. Narrow the diff with paths or exclude.`,
            );
        } else if (parts.length === 0) {
            parts.push("No diff output.");
        }
        return {
            text: parts.join("\n"),
            patch: "",
            totalBytes: 0,
            offsetBytes: requestedOffset,
            returnedBytes: 0,
            nextOffsetBytes: null,
            truncated: captureTruncated,
            omittedFiles: [],
            skippedGenerated,
            excluded,
        };
    }

    const { start, end } = alignUtf8SliceBounds(encoded, requestedOffset, requestedOffset + maxBytes);
    const slice = encoded.subarray(start, end);
    const body = utf8Decoder.decode(slice);
    const returnedBytes = slice.byteLength;
    const moreInBuffer = end < totalBytes;
    const truncated = moreInBuffer || captureTruncated;
    const nextOffsetBytes = moreInBuffer ? end : null;

    const sections = parsePatchSectionOffsets(patchText);
    const seenInPatch = new Set(sections.map((section) => section.path));
    const omittedFiles: string[] = [];
    if (moreInBuffer) {
        for (const section of sections) {
            if (section.startByte >= end && !omittedFiles.includes(section.path)) {
                omittedFiles.push(section.path);
            }
        }
    }
    if (captureTruncated && options.keptFiles) {
        for (const filePath of options.keptFiles) {
            if (!seenInPatch.has(filePath) && !omittedFiles.includes(filePath)) {
                omittedFiles.push(filePath);
            }
        }
    }

    const footerLines: string[] = [];
    if (start >= totalBytes && requestedOffset > 0) {
        footerLines.push(
            `offsetBytes ${requestedOffset} is at or past the end of ${captureTruncated ? `the ${totalBytes}-byte captured prefix` : `${totalBytes} bytes`}.`,
        );
    } else if (truncated) {
        const totalLabel = captureTruncated
            ? `>=${totalBytes} bytes (capture limit ${captureLimitBytes} bytes)`
            : `${totalBytes} bytes`;
        footerLines.push(
            `Truncated: showing bytes ${start}..${end} of ${totalLabel}.${nextOffsetBytes !== null ? ` Next offsetBytes: ${nextOffsetBytes}.` : ""} Narrow with paths or exclude to see less.`,
        );
        if (omittedFiles.length > 0) {
            footerLines.push(`Omitted files after cut: ${formatPathListPreview(omittedFiles)}.`);
        }
    }

    const outputParts: string[] = [];
    if (headerLines.length > 0) outputParts.push(headerLines.join("\n"));
    if (body) outputParts.push(body.trimEnd());
    if (footerLines.length > 0) outputParts.push(footerLines.join("\n"));

    return {
        text: outputParts.join("\n\n"),
        patch: body,
        totalBytes,
        offsetBytes: start,
        returnedBytes,
        nextOffsetBytes,
        truncated,
        omittedFiles,
        skippedGenerated,
        excluded,
    };
}
