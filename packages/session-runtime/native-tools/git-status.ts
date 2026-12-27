import { defineTool, type AgentToolResult } from "@earendil-works/pi-coding-agent";
import { toolRegistry, type GitStatusPayload } from "@runwield/tools";
import { detectGitOperation, formatGitFailure, runReadOnlyGit } from "./git-exec.ts";

const gitStatusEntry = toolRegistry.get("git_status");
const definition = gitStatusEntry.definition;

interface GitStatusToolOptions {
    cwd: string;
}

export interface GitStatusDetails {
    cwd: string;
    status: GitStatusPayload | null;
    error?: string;
}

type GitStatusToolResult = AgentToolResult<GitStatusDetails> & { isError?: boolean };

export function createGitStatusTool({ cwd }: GitStatusToolOptions) {
    return defineTool<typeof definition.parameters, GitStatusDetails>({
        ...definition,
        async execute(_toolCallId, params, signal): Promise<GitStatusToolResult> {
            try {
                const validated = gitStatusEntry.validate(params);
                if (!validated.ok) {
                    return {
                        content: [{ type: "text", text: validated.error }],
                        details: { cwd, status: null, error: validated.error },
                        isError: true,
                    };
                }
                const statusResult = await runReadOnlyGit({
                    cwd,
                    args: gitStatusEntry.buildArgs(validated.value),
                    signal,
                });
                if (!statusResult.success) {
                    const message = formatGitFailure(statusResult, "git status failed");
                    return {
                        content: [{ type: "text", text: message }],
                        details: { cwd, status: null, error: message },
                        isError: true,
                    };
                }
                const operation = await detectGitOperation(cwd, signal);
                const payload = gitStatusEntry.parse(statusResult.stdout, {
                    maxUntracked: validated.value.maxUntracked,
                    operation,
                });
                return {
                    content: [{ type: "text", text: JSON.stringify(payload) }],
                    details: { cwd, status: payload },
                };
            } catch (error) {
                const message = error instanceof Error ? error.message : String(error);
                return {
                    content: [{ type: "text", text: message }],
                    details: { cwd, status: null, error: message },
                    isError: true,
                };
            }
        },
    });
}
