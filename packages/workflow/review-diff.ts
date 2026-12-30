/** Host-neutral, read-only diff parsing and byte paging. */
import { reviewPatchEntries, type InheritedReviewChange } from "@runwield/projects";
import { readTextPage, type TextPage, type TextPageOptions } from "./text-page.ts";
import type { ReviewDiffScope, ReviewDiffSpan } from "./state.ts";

export type DiffChangeType = "added" | "deleted" | "modified" | "renamed" | "copied";
export interface DiffHunkLines {
    added: number;
    removed: number;
}
export interface DiffFileEntry {
    path: string;
    sourcePath: string;
    additionalSourcePaths?: string[];
    changeType: DiffChangeType;
    byteLength: number;
    lineCount: number;
    hunkLines: DiffHunkLines;
    text: string;
}
export interface DiffReviewStats {
    changedFiles: number;
    changedLines: number;
    addedLines: number;
    removedLines: number;
    meaningfulAreas: string[];
    lowSignalOnly: boolean;
    paths: string[];
}
export interface DiffPage extends TextPage {
    found: true;
    entry: DiffFileEntry;
}
export interface DiffPageMissing {
    found: false;
    message: string;
}
export type DiffPageResult = DiffPage | DiffPageMissing;
export interface DiffFileSummary {
    path: string;
    changeType: DiffChangeType;
    byteLength: number;
    lineCount: number;
    hunkLines: DiffHunkLines;
    truncated: boolean;
    maxInlineBytes: number | null;
}
export interface DiffInspectionOptions {
    hasRepairScope?: boolean;
    scope?: ReviewDiffScope;
    inherited?: InheritedReviewChange[];
}
export interface ReviewDiffTexts {
    full: string;
    repair?: string;
    inherited?: InheritedReviewChange[];
}
export interface ReviewDiffParams extends TextPageOptions {
    command: string;
    scope?: string;
    path?: string;
}
export interface ReviewDiffDetails {
    command: string;
    scope: ReviewDiffScope;
    available?: boolean;
    fileCount?: number;
    path?: string;
    found?: boolean;
    truncated?: boolean;
    remainingBytes?: number;
    nextOffsetBytes?: number;
    error?: string;
}
export interface ReviewDiffRead {
    text: string;
    details: ReviewDiffDetails;
    isError?: boolean;
    hasDiff?: boolean;
    coverage?: ReviewDiffSpan;
}

/** A nonempty patch whose changed files cannot be read. */
export class ReviewDiffParseError extends Error {
    constructor() {
        super("RunWield could not read the changed files from the review diff. The change was not approved.");
        this.name = "ReviewDiffParseError";
    }
}

/** Reject unreadable content rather than treating it as an empty patch. */
export function requiredReviewDiffFiles(text: string): DiffFileEntry[] {
    const files = parseDiffFiles(text);
    if (text.trim() && files.length === 0) throw new ReviewDiffParseError();
    return files;
}

export function parseDiffFiles(diffText: string): DiffFileEntry[] {
    if (!diffText || !diffText.trim()) return [];

    const entries = new Map<string, DiffFileEntry>();
    const encoder = new TextEncoder();
    for (const { path, sourcePath, move, start, end } of reviewPatchEntries(diffText)) {
        const chunk = diffText.slice(start, end);

        // Determine change type from diff headers within this chunk
        let changeType: DiffChangeType = "modified";
        if (/^new file mode /m.test(chunk)) changeType = "added";
        else if (/^deleted file mode /m.test(chunk)) changeType = "deleted";
        else if (move) changeType = move === "rename" ? "renamed" : "copied";

        // Check for binary files
        if (/^Binary files /m.test(chunk)) {
            changeType = changeType === "deleted" ? "deleted" : "modified";
        }

        // Count diff lines (lines starting with +, -, or @@)
        let added = 0;
        let removed = 0;
        const lines = chunk.split("\n");
        for (const line of lines) {
            const trimmed = line.trimEnd();
            if (trimmed.startsWith("+") && !trimmed.startsWith("+++")) added++;
            else if (trimmed.startsWith("-") && !trimmed.startsWith("---")) removed++;
        }

        const byteLength = encoder.encode(chunk).byteLength;
        const existing = entries.get(path);
        // Git can emit a separate deletion and addition for one path. Page both in patch order.
        if (existing) {
            existing.text += chunk;
            existing.changeType = "modified";
            existing.byteLength += byteLength;
            existing.lineCount += lines.length - 1;
            existing.hunkLines.added += added;
            existing.hunkLines.removed += removed;
            if (sourcePath !== existing.sourcePath) (existing.additionalSourcePaths ??= []).push(sourcePath);
            continue;
        }
        entries.set(path, {
            path,
            sourcePath,
            changeType,
            byteLength,
            lineCount: lines.length,
            hunkLines: { added, removed },
            text: chunk,
        });
    }

    return [...entries.values()];
}

/** Every source and the destination must be proven before the whole file diff is optional. */
export function inheritedReviewParent(inherited: InheritedReviewChange[] = []) {
    const paths = new Map<string, string>();
    for (const { path, sourcePath, parent } of inherited) {
        paths.set(path, parent);
        if (!paths.has(sourcePath)) paths.set(sourcePath, parent);
    }
    return ({ path, sourcePath, additionalSourcePaths }: DiffFileEntry) =>
        paths.has(sourcePath) && !additionalSourcePaths?.some((source) => !paths.has(source))
            ? paths.get(path)
            : undefined;
}

function inheritedLabel(parent: string) {
    return `Inherited change from ${parent.slice(0, 7)} — reading optional`;
}

export function formatDiffFileSummary(entry: DiffFileEntry): string {
    const typeLabel = entry.changeType.charAt(0).toUpperCase() + entry.changeType.slice(1);
    const lineInfo = `${entry.hunkLines.added} added, ${entry.hunkLines.removed} removed`;
    const sizeInfo = `(${formatByteSize(entry.byteLength)})`;
    return `  ${typeLabel}: ${entry.path} — ${lineInfo} ${sizeInfo}`;
}

function formatByteSize(bytes: number): string {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function formatChangedFileList(entries: DiffFileEntry[], inherited?: InheritedReviewChange[]): string {
    if (entries.length === 0) return "(no changed files detected)";
    const totalBytes = entries.reduce((sum, e) => sum + e.byteLength, 0);
    const totalAdded = entries.reduce((sum, e) => sum + e.hunkLines.added, 0);
    const totalRemoved = entries.reduce((sum, e) => sum + e.hunkLines.removed, 0);
    const lines = [
        `**Total:** ${entries.length} file(s), ${formatByteSize(
            totalBytes,
        )} diff, ${totalAdded} added, ${totalRemoved} removed lines.`,
        "",
    ];

    const parentFor = inheritedReviewParent(inherited);
    for (const entry of entries) {
        const parent = parentFor(entry);
        lines.push(formatDiffFileSummary(entry) + (parent ? ` — ${inheritedLabel(parent)}` : ""));
    }

    return lines.join("\n");
}

const LOW_REVIEW_SIGNAL_PATTERNS = [
    /^docs\//,
    /^third_party\//,
    /(^|\/)package-lock\.json$/,
    /(^|\/)pnpm-lock\.yaml$/,
    /(^|\/)yarn\.lock$/,
    /(^|\/)dist\//,
    /(^|\/)generated\//,
    /\.md$/,
];

export function summarizeDiffForReview(entries: DiffFileEntry[]): DiffReviewStats {
    const paths = entries.map((entry) => entry.path);
    const lowSignalOnly =
        entries.length > 0 &&
        entries.every((entry) => LOW_REVIEW_SIGNAL_PATTERNS.some((pattern) => pattern.test(entry.path)));
    const meaningfulAreas = [
        ...new Set(
            entries.flatMap((entry) => {
                if (LOW_REVIEW_SIGNAL_PATTERNS.some((pattern) => pattern.test(entry.path))) return [];
                const [first, second] = entry.path.split("/");
                return first === "src" && second ? [`src/${second}`] : [first || entry.path];
            }),
        ),
    ].sort();
    const addedLines = entries.reduce((sum, entry) => sum + entry.hunkLines.added, 0);
    const removedLines = entries.reduce((sum, entry) => sum + entry.hunkLines.removed, 0);
    return {
        changedFiles: entries.length,
        changedLines: addedLines + removedLines,
        addedLines,
        removedLines,
        meaningfulAreas,
        lowSignalOnly,
        paths,
    };
}

export function getFileDiff(entries: DiffFileEntry[], path: string, options: TextPageOptions = {}): DiffPageResult {
    const entry = entries.find((e) => e.path === path) || entries.find((e) => e.path.endsWith(`/${path}`));
    if (!entry) {
        return { found: false, message: `File "${path}" not found in diff. Use "list" to see available files.` };
    }

    return { found: true, entry, ...readTextPage(entry.text, options) };
}

export function listDiffFiles(entries: DiffFileEntry[], maxInlineBytes = 64 * 1024): DiffFileSummary[] {
    return entries.map((entry) => ({
        path: entry.path,
        changeType: entry.changeType,
        byteLength: entry.byteLength,
        lineCount: entry.lineCount,
        hunkLines: entry.hunkLines,
        truncated: entry.byteLength > maxInlineBytes,
        maxInlineBytes: entry.byteLength > maxInlineBytes ? maxInlineBytes : null,
    }));
}

export function buildDiffInspectionSection(diffText: string, options: DiffInspectionOptions = {}): string {
    const entries = parseDiffFiles(diffText);
    const scopeArg = options.scope === "repair" ? ', scope: "repair"' : "";
    const inherited = options.scope === "repair" ? undefined : options.inherited;
    const readingRule = inherited?.length
        ? "every file without the Inherited change label in full"
        : "every listed file";
    const totalBytes = entries.reduce((sum, entry) => sum + entry.byteLength, 0);
    const lines = [
        "### Changed Files",
        "",
        `The ${options.scope === "repair" ? "repair" : "workflow"} diff is ${formatByteSize(
            totalBytes,
        )} across ${entries.length} file(s). It is not inlined here —` + " read it with `review_diff`.",
        "",
        formatChangedFileList(entries, inherited),
        "",
        "### How to Inspect",
        "",
        `1. Start with \`review_diff(command: "list"${scopeArg})\` to see everything in this scope.`,
        `2. Read ${readingRule} with \`review_diff(command: "show"${scopeArg}, path: "<file>")\`. Large per-file diffs come back in` +
            " bounded chunks; page through them with `offsetBytes`." +
            (inherited?.length ? " `show` still returns the full diff for inherited changes." : ""),
        "3. Use `read`, `grep`, `find`, and `ls` for surrounding context: the current contents around changed lines," +
            " related modules, type definitions, and tests the change touches.",
    ];

    if (options.hasRepairScope) {
        lines.push(
            '4. Add `scope: "repair"` to either command to see only what the most recent repair changed. The default' +
                ' scope, `"full"`, is the entire proposed branch patch, including uncommitted work.',
        );
    }

    return lines.join("\n");
}

/** Coverage always uses the canonical path and bytes actually returned, not requested offsets. */
export function getDiffCoverage(page: DiffPage, scope: ReviewDiffScope): ReviewDiffSpan | undefined {
    return page.nextOffsetBytes > page.offsetBytes
        ? { scope, path: page.entry.path, start: page.offsetBytes, end: page.nextOffsetBytes }
        : undefined;
}

export type ReviewDiffReader = (params: ReviewDiffParams) => ReviewDiffRead;
interface ReviewDiffEntries {
    full: DiffFileEntry[];
    repair: DiffFileEntry[];
}

/** Parse each immutable round's diffs once, even when the caller pages through many files. */
export function createReviewDiffReader(diffs: string | ReviewDiffTexts): ReviewDiffReader {
    const entries: ReviewDiffEntries = {
        full: parseDiffFiles(typeof diffs === "string" ? diffs : diffs.full || ""),
        repair: parseDiffFiles(typeof diffs === "string" ? "" : diffs.repair || ""),
    };
    const hasRepairScope = typeof diffs !== "string" && typeof diffs.repair === "string";
    const parentFor = inheritedReviewParent(typeof diffs === "string" ? undefined : diffs.inherited);
    return (params) => readParsedReviewDiff(entries, hasRepairScope, parentFor, params);
}

/** Shared list/show protocol; adapters only publish events and record returned coverage. */
export function readReviewDiff(diffs: string | ReviewDiffTexts, params: ReviewDiffParams): ReviewDiffRead {
    return createReviewDiffReader(diffs)(params);
}

function readParsedReviewDiff(
    entriesByScope: ReviewDiffEntries,
    hasRepairScope: boolean,
    parentFor: ReturnType<typeof inheritedReviewParent>,
    params: ReviewDiffParams,
): ReviewDiffRead {
    const scope = params.scope === "repair" ? "repair" : "full";
    const details: ReviewDiffDetails = { command: params.command || "", scope };
    if (scope === "repair" && !hasRepairScope) {
        return {
            text: "No repair scope in this round: nothing has been repaired yet, so there is no repair diff to inspect. Use scope 'full'.",
            details: { ...details, available: false },
        };
    }
    const entries = entriesByScope[scope];
    const scopeLabel = scope === "repair" ? "repair diff" : "workflow diff";
    const maxBytes = params.maxBytes || 64 * 1024;
    if (params.command === "list") {
        const summaries = listDiffFiles(entries);
        const listDetails = { ...details, fileCount: summaries.length };
        if (!summaries.length) {
            return { text: `No changed files detected in the ${scopeLabel}.`, details: listDetails, hasDiff: false };
        }
        const lines = [
            `## Changed Files — ${scopeLabel} (${summaries.length} total)`,
            "",
            "| Path | Change | Added | Removed | Size | Full diff available |",
            "|------|--------|-------|---------|------|---------------------|",
        ];
        let hasInherited = false;
        for (const [i, s] of summaries.entries()) {
            const status = s.truncated ? `Trucated (max ${formatByteSize(64 * 1024)} shown)` : "Yes";
            const parent = scope === "full" ? parentFor(entries[i]) : undefined;
            if (parent) hasInherited = true;
            lines.push(
                `| \`${s.path}\` | ${s.changeType} | ${s.hunkLines.added} | ${s.hunkLines.removed} | ${formatByteSize(
                    s.byteLength,
                )} | ${status}${parent ? ` — ${inheritedLabel(parent)}` : ""} |`,
            );
        }
        lines.push(
            "",
            `Use \`review_diff(command: "show", scope: "${scope}", path: "<file-path>")\` to read the diff for a specific file.`,
        );
        if (hasInherited) lines.push("`show` still returns the full diff for inherited changes.");
        return { text: lines.join("\n"), details: listDetails, hasDiff: true };
    }
    if (params.command === "show") {
        if (!params.path) return { text: "Error: 'path' is required for 'show' command.", isError: true, details };
        const page = getFileDiff(entries, params.path, { offsetBytes: params.offsetBytes, maxBytes });
        if (!page.found) {
            return { text: page.message, isError: true, details: { ...details, path: params.path, found: false } };
        }
        const content = [`## Diff: ${page.entry.path} (${scopeLabel})`];
        if (page.entry.changeType !== "modified") content.push(`Change type: ${page.entry.changeType}`);
        if (page.truncated) {
            content.push(
                "",
                `[Diff truncated at ${formatByteSize(
                    maxBytes,
                )}. Use offsetBytes=${page.nextOffsetBytes} to read next chunk. ${formatByteSize(
                    page.remainingBytes,
                )} remaining.]`,
            );
        }
        content.push("", "```diff", page.content, "```");
        return {
            text: content.join("\n"),
            details: {
                ...details,
                path: page.entry.path,
                truncated: page.truncated,
                remainingBytes: page.remainingBytes,
                nextOffsetBytes: page.nextOffsetBytes,
            },
            hasDiff: true,
            coverage: getDiffCoverage(page, scope),
        };
    }
    return {
        text: `Error: unknown command "${params.command}". Use 'list' or 'show'.`,
        isError: true,
        details: { ...details, error: "unknown_command" },
    };
}
