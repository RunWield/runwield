/** Adds Markdown section reads and keeps binary/control-byte text out of terminal output. */

import { open as fsOpen, readFile as fsReadFile, stat as fsStat } from "node:fs/promises";
import {
    createReadToolDefinition,
    formatSize,
    truncateHead,
    type ReadToolDetails,
    type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Buffer } from "node:buffer";
import { isAbsolute, join, resolve as resolvePath } from "node:path";
import { getHomeDir } from "@runwield/resources/home";
import { mimeTypeForImagePath } from "@runwield/resources/image-formats";
import {
    extractMarkdownSection,
    parseMarkdownAnchorTarget,
    type MarkdownAnchorTarget,
    type MarkdownSection,
} from "./markdown-section.ts";

const BINARY_DISPLAY_SAMPLE_BYTES = 8192;
const BINARY_DISPLAY_SUPPRESSED_DETAIL = "binary_display_suppressed";
const binaryDisplayResults = new WeakSet<ToolResult>();

interface ToolContentPart {
    type?: string;
    text?: string;
    data?: string;
    mimeType?: string;
}

export interface DisplayImage {
    base64: string;
    mimeType: string;
}

export interface RunWieldReadDetails extends ReadToolDetails {
    runwieldDisplay?: string;
    runwieldDisplayImages?: DisplayImage[];
    runwieldMarkdownPath?: string;
}

interface ToolResult {
    content?: ToolContentPart[];
    details?: RunWieldReadDetails;
}

interface ReadToolArgs {
    path?: string;
    file_path?: string;
    offset?: number;
    limit?: number;
}

function containsUnsafeDisplayText(text: string): boolean {
    for (const char of text) {
        const code = char.charCodeAt(0);
        if (code < 32 && code !== 9 && code !== 10 && code !== 13) return true;
        if (code === 127 || code === 0xfffd) return true;
    }
    return false;
}

function getResultContent(result: ToolResult): ToolContentPart[] {
    const content = result?.content;
    return Array.isArray(content) ? content : [];
}

function resultHasImageContent(result: ToolResult): boolean {
    return getResultContent(result).some((part) => part?.type === "image");
}

function resultLooksUnsafeForDisplay(result: ToolResult): boolean {
    for (const part of getResultContent(result)) {
        if (part?.type === "text" && typeof part.text === "string" && containsUnsafeDisplayText(part.text)) {
            return true;
        }
    }
    return false;
}

function resultHasBinaryDisplaySuppression(result: ToolResult): boolean {
    return result?.details?.runwieldDisplay === BINARY_DISPLAY_SUPPRESSED_DETAIL;
}

function markBinaryDisplaySuppressed(result: ToolResult) {
    if (typeof result !== "object" || result === null) return;
    result.details = {
        ...(result.details || {}),
        runwieldDisplay: BINARY_DISPLAY_SUPPRESSED_DETAIL,
    };
    binaryDisplayResults.add(result);
}

function bytesLookBinaryForDisplay(bytes: Uint8Array): boolean {
    if (bytes.length === 0) return false;
    for (const byte of bytes) {
        if (byte === 0) return true;
        if (byte < 32 && byte !== 9 && byte !== 10 && byte !== 13) return true;
        if (byte === 127) return true;
    }

    try {
        const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
        return containsUnsafeDisplayText(text);
    } catch {
        return true;
    }
}

async function readDisplaySampleBytes(absolutePath: string): Promise<Uint8Array> {
    const file = await fsOpen(absolutePath, "r");
    try {
        const buffer = new Uint8Array(BINARY_DISPLAY_SAMPLE_BYTES);
        const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
        return buffer.slice(0, bytesRead ?? 0);
    } finally {
        await file.close();
    }
}

function readToolPath(args: ReadToolArgs): string | undefined {
    return args?.path ?? args?.file_path;
}

function normalizeReadToolPath(path: string): string {
    return path.startsWith("@") ? path.slice(1) : path;
}

function resolveReadToolPath(cwd: string, path: string): string {
    const normalizedPath = normalizeReadToolPath(path);
    if (normalizedPath.startsWith("~/")) return join(getHomeDir(), normalizedPath.slice(2));
    return isAbsolute(normalizedPath) ? normalizedPath : resolvePath(cwd, normalizedPath);
}

function withReadToolPath<T extends ReadToolArgs>(args: T, path: string): T {
    return { ...args, path, ...(args.file_path === undefined ? {} : { file_path: path }) };
}

async function findMarkdownAnchorTarget(cwd: string, path?: string): Promise<MarkdownAnchorTarget | null> {
    if (!path?.includes("#")) return null;
    try {
        await fsStat(resolveReadToolPath(cwd, path));
        return null;
    } catch (error) {
        // Prefer Pi's original read when stat cannot establish that the literal path is absent.
        if (error instanceof Error && "code" in error && (error.code === "ENOENT" || error.code === "ENOTDIR")) {
            return parseMarkdownAnchorTarget(path);
        }
        return null;
    }
}

async function fileLooksBinaryForDisplay(cwd: string, args: ReadToolArgs): Promise<boolean> {
    const path = readToolPath(args);
    if (typeof path !== "string" || path.length === 0) return false;

    try {
        const bytes = await readDisplaySampleBytes(resolveReadToolPath(cwd, path));
        return bytesLookBinaryForDisplay(bytes);
    } catch {
        return false;
    }
}

async function readDisplayImage(cwd: string, args: ReadToolArgs): Promise<DisplayImage | null> {
    const path = readToolPath(args);
    if (typeof path !== "string" || path.length === 0) return null;

    try {
        const mimeType = mimeTypeForImagePath(path);
        const bytes = await fsReadFile(resolveReadToolPath(cwd, path));
        return { base64: Buffer.from(bytes).toString("base64"), mimeType };
    } catch {
        return null;
    }
}

function attachImageContent(result: ToolResult, image: DisplayImage) {
    if (typeof result !== "object" || result === null) return;
    result.details = {
        ...(result.details || {}),
        runwieldDisplayImages: [image],
    };
    if (!Array.isArray(result.content)) result.content = [];
    if (!resultHasImageContent(result)) {
        result.content.push({ type: "image", data: image.base64, mimeType: image.mimeType });
    }
}

export type RunWieldReadToolDefinition = ToolDefinition<
    ReturnType<typeof createReadToolDefinition>["parameters"],
    RunWieldReadDetails | undefined
>;

type ReadResult = Awaited<ReturnType<RunWieldReadToolDefinition["execute"]>>;

function createSectionResult(section: MarkdownSection, barePath: string, args: ReadToolArgs): ReadResult {
    const start = Math.max(0, (args.offset || 1) - 1);
    if (start >= section.lines.length) {
        throw new Error(`Offset ${args.offset} is beyond end of section (${section.lines.length} lines total)`);
    }

    const end = args.limit === undefined ? undefined : start + args.limit;
    const truncation = truncateHead(section.lines.slice(start, end).join("\n"));
    const parts = [truncation.content];
    if (truncation.firstLineExceedsLimit) {
        const skipHint =
            start + 1 < section.lines.length ? ` Use offset=${start + 2} to continue after this line.` : "";
        parts.push(`[Section line ${start + 1} exceeds the ${formatSize(truncation.maxBytes)} limit.${skipHint}]`);
    } else if (truncation.truncated) {
        parts.push(
            `[Section output truncated. Use offset=${start + truncation.outputLines + 1} to continue in this section.]`,
        );
    } else if (end !== undefined && end >= start && end < section.lines.length) {
        parts.push(`[More lines in this section. Use offset=${end + 1} to continue.]`);
    }
    parts.push(
        `[Showing section "${section.headingText}" (lines ${section.startLine}-${section.endLine} of ${section.totalFileLines}) from ${barePath}. Re-run read without #${section.anchor} on "${barePath}" to read the whole file.]`,
    );
    const text = parts.filter(Boolean).join("\n\n");
    const result: ReadResult = {
        content: [{ type: "text", text }],
        structuredContent: text,
        details: { runwieldMarkdownPath: barePath, ...(truncation.truncated ? { truncation } : {}) },
    };
    if (resultLooksUnsafeForDisplay(result)) markBinaryDisplaySuppressed(result);
    return result;
}

function appendReadNotice(result: ReadResult, notice: string): void {
    const text = result.content.find((part) => part.type === "text");
    if (!text) return;
    text.text += `\n\n${notice}`;
    const output = result.structuredContent;
    if (typeof output === "string") result.structuredContent = text.text;
    else if (output && typeof output === "object" && "note" in output) output.note = text.text;
}

export function createRunWieldReadToolDefinition(cwd: string): RunWieldReadToolDefinition {
    const original: RunWieldReadToolDefinition = createReadToolDefinition(cwd);
    const originalExecute = original.execute;
    const originalRenderResult = original.renderResult;
    const tool = original;

    const markdownGuidance =
        "Use a Markdown path with #heading to read one section. Omit #heading to read the whole file.";
    tool.description = `${original.description} ${markdownGuidance} For a section, offset and limit count from its heading. Suppresses binary/control-byte text in terminal rendering while preserving the tool result.`;
    tool.promptSnippet = `${original.promptSnippet}; use #heading for Markdown sections`;
    tool.promptGuidelines = [
        ...(original.promptGuidelines || []),
        markdownGuidance,
        "Use read for files you need to inspect; terminal rendering may hide binary/control-byte output.",
    ];
    tool.execute = async (toolCallId, args, signal, onUpdate, context) => {
        if (signal?.aborted) throw new Error("Operation aborted");
        const readCwd = context?.cwd || cwd;
        const target = await findMarkdownAnchorTarget(readCwd, readToolPath(args));
        const readArgs = target ? withReadToolPath(args, target.barePath) : args;
        let missingSectionNotice: string | undefined;
        if (target) {
            const markdown = await fsReadFile(resolveReadToolPath(readCwd, target.barePath), {
                encoding: "utf8",
                signal,
            }).catch(() => null);
            if (signal?.aborted) throw new Error("Operation aborted");
            // On a read error, let Pi report the error for the bare path.
            if (markdown !== null) {
                const section = extractMarkdownSection(markdown, target.anchor);
                if (section) return createSectionResult(section, target.barePath, args);
                missingSectionNotice = `[Section "#${target.anchor}" was not found in ${target.barePath}. Showing the whole file.]`;
            }
        }

        const result = await originalExecute(toolCallId, readArgs, signal, onUpdate, context);
        if (target) result.details = { ...result.details, runwieldMarkdownPath: target.barePath };
        if (missingSectionNotice) appendReadNotice(result, missingSectionNotice);
        const displayCwd = target ? readCwd : cwd;
        const displayImage = !resultHasImageContent(result) ? await readDisplayImage(displayCwd, readArgs) : null;
        if (displayImage) attachImageContent(result, displayImage);
        if (
            !displayImage &&
            !resultHasImageContent(result) &&
            (resultLooksUnsafeForDisplay(result) || (await fileLooksBinaryForDisplay(displayCwd, readArgs)))
        ) {
            markBinaryDisplaySuppressed(result);
        }
        return result;
    };
    tool.renderResult = (result, _options, _theme, context) => {
        const text = context.lastComponent instanceof Text ? context.lastComponent : new Text("", 0, 0);
        if (
            resultHasBinaryDisplaySuppression(result) ||
            binaryDisplayResults.has(result) ||
            (!resultHasImageContent(result) && resultLooksUnsafeForDisplay(result))
        ) {
            text.setText("");
            return text;
        }
        const markdownPath = result.details?.runwieldMarkdownPath;
        const renderContext = markdownPath
            ? { ...context, args: withReadToolPath(context.args, markdownPath) }
            : context;
        return originalRenderResult?.(result, _options, _theme, renderContext) ?? text;
    };

    return tool;
}
