import { defineTool, type AgentToolResult } from "@earendil-works/pi-coding-agent";
import { toolRegistry, type GitDiffMode, type GitDiffScope, type GitDiffSummaryPayload } from "@runwield/tools";
import { formatGitFailure, isUnbornHead, runReadOnlyGit, runReadOnlyGitPrefix, verifyGitRevision } from "./git-exec.ts";

const gitDiffEntry = toolRegistry.get("git_diff");
const definition = gitDiffEntry.definition;

interface GitDiffToolOptions {
    cwd: string;
}

export interface GitDiffDetails {
    cwd: string;
    scope: GitDiffScope;
    mode: GitDiffMode;
    target?: string;
    summary?: GitDiffSummaryPayload;
    truncated?: boolean;
    totalBytes?: number;
    offsetBytes?: number;
    returnedBytes?: number;
    nextOffsetBytes?: number | null;
    skippedGenerated?: string[];
    excluded?: string[];
    omittedFiles?: string[];
    captureTruncated?: boolean;
    error?: string;
}

type GitDiffToolResult = AgentToolResult<GitDiffDetails> & { isError?: boolean };

export function createGitDiffTool({ cwd }: GitDiffToolOptions) {
    return defineTool<typeof definition.parameters, GitDiffDetails>({
        ...definition,
        async execute(_toolCallId, params, signal): Promise<GitDiffToolResult> {
            const fallbackScope: GitDiffScope = params.scope ?? "unstaged";
            const fallbackMode: GitDiffMode = params.mode ?? "summary";
            try {
                const validated = gitDiffEntry.validate(params);
                if (!validated.ok) {
                    return {
                        content: [{ type: "text", text: validated.error }],
                        details: { cwd, scope: fallbackScope, mode: fallbackMode, error: validated.error },
                        isError: true,
                    };
                }
                const request = validated.value;
                if (request.scope === "range" && request.parsedTarget) {
                    for (const endpoint of request.parsedTarget.endpoints) {
                        await verifyGitRevision(cwd, endpoint, signal);
                    }
                }
                const unbornHead = request.scope === "all" ? await isUnbornHead(cwd, signal) : false;

                if (request.mode === "summary") {
                    const [numstatResult, nameStatusResult] = await Promise.all([
                        runReadOnlyGit({
                            cwd,
                            args: gitDiffEntry.buildArgs(request, "numstat", { unbornHead }),
                            signal,
                        }),
                        runReadOnlyGit({
                            cwd,
                            args: gitDiffEntry.buildArgs(request, "name-status", { unbornHead }),
                            signal,
                        }),
                    ]);
                    if (!numstatResult.success) {
                        const message = formatGitFailure(numstatResult, "git diff --numstat failed");
                        return {
                            content: [{ type: "text", text: message }],
                            details: {
                                cwd,
                                scope: request.scope,
                                mode: request.mode,
                                ...(request.target !== undefined ? { target: request.target } : {}),
                                error: message,
                            },
                            isError: true,
                        };
                    }
                    if (!nameStatusResult.success) {
                        const message = formatGitFailure(nameStatusResult, "git diff --name-status failed");
                        return {
                            content: [{ type: "text", text: message }],
                            details: {
                                cwd,
                                scope: request.scope,
                                mode: request.mode,
                                ...(request.target !== undefined ? { target: request.target } : {}),
                                error: message,
                            },
                            isError: true,
                        };
                    }
                    const summary = gitDiffEntry.parseSummary(
                        request.scope,
                        numstatResult.stdout,
                        nameStatusResult.stdout,
                        request.target,
                    );
                    return {
                        content: [{ type: "text", text: JSON.stringify(summary) }],
                        details: {
                            cwd,
                            scope: request.scope,
                            mode: request.mode,
                            ...(request.target !== undefined ? { target: request.target } : {}),
                            summary,
                            truncated: false,
                        },
                    };
                }

                const nameStatusResult = await runReadOnlyGit({
                    cwd,
                    args: gitDiffEntry.buildArgs(request, "name-status", { unbornHead }),
                    signal,
                });
                if (!nameStatusResult.success) {
                    const message = formatGitFailure(nameStatusResult, "git diff --name-status failed");
                    return {
                        content: [{ type: "text", text: message }],
                        details: {
                            cwd,
                            scope: request.scope,
                            mode: request.mode,
                            ...(request.target !== undefined ? { target: request.target } : {}),
                            error: message,
                        },
                        isError: true,
                    };
                }

                const entries = gitDiffEntry.parseNameStatus(nameStatusResult.stdout);
                const partitioned = gitDiffEntry.partitionPatchPaths(entries, {
                    paths: request.paths,
                    exclude: request.exclude,
                    includeGenerated: request.includeGenerated,
                });

                let patchText = "";
                let captureTruncated = false;
                if (partitioned.kept.length > 0) {
                    const patchResult = await runReadOnlyGitPrefix({
                        cwd,
                        args: gitDiffEntry.buildArgs(request, "patch", {
                            unbornHead,
                            pathspecs: partitioned.keptPathspecs,
                        }),
                        signal,
                        maxOutputBytes: gitDiffEntry.patchCaptureLimitBytes,
                    });
                    if (!patchResult.success) {
                        const message = formatGitFailure(patchResult, "git diff failed");
                        return {
                            content: [{ type: "text", text: message }],
                            details: {
                                cwd,
                                scope: request.scope,
                                mode: request.mode,
                                ...(request.target !== undefined ? { target: request.target } : {}),
                                error: message,
                            },
                            isError: true,
                        };
                    }
                    patchText = patchResult.stdout;
                    captureTruncated = patchResult.truncated;
                }

                const page = gitDiffEntry.formatPatchPage(patchText, {
                    offsetBytes: request.offsetBytes,
                    maxBytes: request.maxBytes,
                    skippedGenerated: partitioned.skippedGenerated,
                    excluded: partitioned.excluded,
                    keptFiles: partitioned.kept.map((entry) => entry.path),
                    captureTruncated,
                    captureLimitBytes: gitDiffEntry.patchCaptureLimitBytes,
                });

                return {
                    content: [{ type: "text", text: page.text }],
                    details: {
                        cwd,
                        scope: request.scope,
                        mode: request.mode,
                        ...(request.target !== undefined ? { target: request.target } : {}),
                        truncated: page.truncated,
                        totalBytes: page.totalBytes,
                        offsetBytes: page.offsetBytes,
                        returnedBytes: page.returnedBytes,
                        nextOffsetBytes: page.nextOffsetBytes,
                        skippedGenerated: page.skippedGenerated,
                        excluded: page.excluded,
                        omittedFiles: page.omittedFiles,
                        captureTruncated,
                    },
                };
            } catch (error) {
                const message = error instanceof Error ? error.message : String(error);
                return {
                    content: [{ type: "text", text: message }],
                    details: {
                        cwd,
                        scope: fallbackScope,
                        mode: fallbackMode,
                        ...(params.target !== undefined ? { target: params.target } : {}),
                        error: message,
                    },
                    isError: true,
                };
            }
        },
    });
}
