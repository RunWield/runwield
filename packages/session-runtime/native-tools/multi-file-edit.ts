import { toolRegistry, type MultiFileEdit, type MultiFileEditInput, type MultiFileEditParams } from "@runwield/tools";
import { realpath, readFile as fsReadFile, writeFile as fsWriteFile } from "node:fs/promises";
/**
 * @module tools/multi_file_edit
 *
 * Custom tool for performing multiple exact-text replacements across one or more
 * files. Each edit item carries its own path so the schema is distinct from
 * the single-file `edit` tool.
 */

import { defineTool, withFileMutationQueue } from "@earendil-works/pi-coding-agent";
import type { AgentToolResult } from "@earendil-works/pi-coding-agent";
import { dirname, isAbsolute, join } from "node:path";
import { getHomeDir } from "@runwield/resources/home";
const multiFileEdit = toolRegistry.get("multi_file_edit");

interface PreparedFileEdit {
    path: string;
    original: string;
    replacement: string;
}

async function readOrdinarySource(path: string) {
    try {
        return await fsReadFile(path, "utf8");
    } catch (error) {
        if (error instanceof Error && "code" in error && error.code === "ENOENT")
            throw new Error("Could not find file: " + path);
        throw error;
    }
}

interface EditTarget {
    path: string;
    label: string;
    edits: MultiFileEdit[];
}

interface MultiFileEditDetails {
    diff: string;
    firstChangedLine?: number;
}

type MultiFileEditResult = AgentToolResult<MultiFileEditDetails | null> & { isError?: boolean };

/**
 * @param {string} targetPath
 * @param {string} baseDir
 * @returns {string}
 */
function resolveToBaseDir(targetPath: string, baseDir: string): string {
    const expanded = targetPath.startsWith("~") ? getHomeDir() + targetPath.slice(1) : targetPath;
    if (isAbsolute(expanded)) return expanded;
    return join(baseDir, expanded);
}

/**
 * @param {string} root
 * @param {string} cwd
 * @returns {string}
 */
function resolveRoot(root: string, cwd: string): string {
    const trimmed = root.trim();
    if (!trimmed) return cwd;
    return resolveToBaseDir(trimmed, cwd);
}

/**
 * @param {string} cwd
 * @returns {import('@earendil-works/pi-coding-agent').ToolDefinition}
 */
export function createMultiFileEditTool(cwd: string) {
    return defineTool<typeof multiFileEdit.definition.parameters, MultiFileEditDetails | null>({
        ...multiFileEdit.definition,
        promptGuidelines: [...multiFileEdit.definition.promptGuidelines],

        // Pi validates the prepared arguments against the model-facing schema before execute.
        prepareArguments: (input) => multiFileEdit.prepareArguments(input as MultiFileEditInput) as MultiFileEditParams,
        async execute(_toolCallId, params, _signal, _onUpdate, _ctx): Promise<MultiFileEditResult> {
            const typedParams: MultiFileEditParams = params;
            const baseDir = typedParams.root ? resolveRoot(typedParams.root, cwd) : cwd;
            const groupedEdits = multiFileEdit.groupByPath(typedParams.edits);
            const written: PreparedFileEdit[] = [];
            try {
                const targets: EditTarget[] = [];
                for (const [label, edits] of groupedEdits) {
                    const targetPath = await realpath(resolveToBaseDir(label, baseDir));
                    if (targets.some((target) => target.path === targetPath))
                        throw new Error("Duplicate file reached through different paths.");
                    targets.push({
                        path: targetPath,
                        label,
                        edits,
                    });
                }
                const prepared: PreparedFileEdit[] = [];
                for (const target of targets) {
                    const original = await readOrdinarySource(target.path);
                    const replacement = multiFileEdit.apply(original, target.edits, target.label);
                    prepared.push({ path: target.path, original, replacement });
                }
                for (const edit of prepared) {
                    await withFileMutationQueue(edit.path, async () => {
                        if ((await readOrdinarySource(edit.path)) !== edit.original)
                            throw new Error("File changed before edit: " + edit.path);
                        await fsWriteFile(edit.path, edit.replacement);
                    });
                    written.push(edit);
                }
                const diffSections = [];
                let firstChangedLine;
                for (const [i, edit] of prepared.entries()) {
                    const diff = multiFileEdit.diff(edit.original, edit.replacement);
                    diffSections.push(`--- ${targets[i].label}\n${diff.diff}`);
                    firstChangedLine ??= diff.firstChangedLine;
                }
                const replacementCount = typedParams.edits.length;
                const fileCount = groupedEdits.size;
                const replacementNoun = replacementCount === 1 ? "replacement" : "replacements";
                const fileNoun = fileCount === 1 ? "file" : "files";
                return {
                    content: [
                        {
                            type: "text" as const,
                            text: `Successfully applied ${replacementCount} ${replacementNoun} across ${fileCount} ${fileNoun}.`,
                        },
                    ],
                    details: { diff: diffSections.join("\n\n"), firstChangedLine },
                };
            } catch (err) {
                for (const edit of written.toReversed()) {
                    try {
                        await withFileMutationQueue(edit.path, async () => {
                            if ((await fsReadFile(edit.path, "utf8")) === edit.replacement)
                                await fsWriteFile(edit.path, edit.original);
                        });
                    } catch {
                        /* Preserve concurrent edits and report the original failure. */
                    }
                }
                const message = err instanceof Error ? err.message : String(err);
                return {
                    content: [{ type: "text", text: message }],
                    details: null,
                    isError: true,
                };
            }
        },
    });
}
