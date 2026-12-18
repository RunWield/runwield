import { tmpdir } from "node:os";
import { join } from "node:path";
import { env } from "node:process";
import { open as fsOpen, rm as fsRm } from "node:fs/promises";
import { sessionMcpTurn, type ClaudeMcpTurnConfig } from "../mcp/turn/host.ts";

/** The selected model, system prompt, and optional bridge configuration for this turn. */
interface ClaudeCliCommandRequest {
    selector: string;
    systemPrompt: string;
    /** Additive Claude MCP config for this turn. */
    mcpConfig?: ClaudeMcpTurnConfig;
    /** Claude Code tool names pre-authorized for this non-interactive turn. */
    allowedToolNames?: readonly string[];
    guardedPlanning?: boolean;
}

/** Direct subprocess arguments and the temporary files this turn owns. */
export interface PreparedClaudeCliCommand {
    command: "claude";
    args: string[];
    promptFilePath: string;
    env: Record<string, string>;
    /** Owner-only temporary MCP config file path, when mcpConfig was supplied. */
    mcpConfigPath?: string;
}

const CLAUDE_PLANNING_NATIVE_TOOLS = ["Read", "Glob", "Grep", "LS", "NotebookRead", "TodoWrite"];

const CLAUDE_CLI_PROJECT_TOOL_NAMES = [
    "Read",
    "Write",
    "Edit",
    "MultiEdit",
    "Bash",
    "Glob",
    "Grep",
    "LS",
    "TodoWrite",
    "Task",
    "NotebookRead",
    "NotebookEdit",
    "EnterWorktree",
];

/** Create and write a private temporary file, cleaning up if setup fails. */
async function writeOwnerOnlyTempFile(prefix: string, suffix: string, content: string): Promise<string> {
    const path = join(tmpdir(), `${prefix}${crypto.randomUUID()}${suffix}`);
    const file = await fsOpen(path, "wx", 0o600);
    try {
        await file.writeFile(content);
        await file.chmod(0o600).catch(() => {
            // Best effort on platforms without chmod support.
        });
        await file.close();
    } catch (error) {
        await file.close().catch(() => {});
        await fsRm(path, { force: true }).catch(() => {});
        throw error;
    }
    return path;
}

/** Prepare Claude print mode and its owner-only prompt and MCP configuration files. */
export async function prepareClaudeCliCommand(request: ClaudeCliCommandRequest): Promise<PreparedClaudeCliCommand> {
    const selector = request.selector.trim();
    if (!selector) throw new Error("Claude CLI model selector is required");
    const promptFilePath = await writeOwnerOnlyTempFile("runwield-claude-system-", ".md", request.systemPrompt);
    const args = [
        "-p",
        "--model",
        selector,
        "--output-format",
        "stream-json",
        "--input-format",
        "stream-json",
        "--replay-user-messages",
        "--verbose",
        "--include-partial-messages",
        "--no-session-persistence",
        "--permission-mode",
        "acceptEdits",
        "--append-system-prompt-file",
        promptFilePath,
    ];
    let mcpConfigPath: string | undefined;
    if (request.mcpConfig) {
        try {
            mcpConfigPath = await writeOwnerOnlyTempFile(
                "runwield-claude-mcp-",
                ".json",
                JSON.stringify(request.mcpConfig),
            );
        } catch (error) {
            await fsRm(promptFilePath, { force: true }).catch(() => {});
            throw error;
        }
        // Additive on purpose: user/project MCP servers must stay available, so
        // `--strict-mcp-config` is deliberately never passed.
        args.push("--mcp-config", mcpConfigPath);
    }
    const nativeTools = request.guardedPlanning ? CLAUDE_PLANNING_NATIVE_TOOLS : CLAUDE_CLI_PROJECT_TOOL_NAMES;
    const allowedToolNames = [...new Set([...nativeTools, ...(request.allowedToolNames || [])])].filter(
        (name) => name.trim().length > 0,
    );
    if (request.guardedPlanning) args.push("--tools", nativeTools.join(","));
    args.push("--allowedTools", ...allowedToolNames);
    return {
        command: "claude",
        args,
        promptFilePath,
        env: {
            CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT: sessionMcpTurn.claudeIdleTimeout(env.CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT),
        },
        ...(mcpConfigPath ? { mcpConfigPath } : {}),
    };
}

/** Remove the temporary system prompt, tolerating earlier cleanup. */
async function removeClaudeCliPromptFile(command: PreparedClaudeCliCommand): Promise<void> {
    try {
        await fsRm(command.promptFilePath);
    } catch (error) {
        if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
    }
}

/** Remove an optional temporary bridge configuration, tolerating earlier cleanup. */
async function removeClaudeCliMcpConfigFile(command: PreparedClaudeCliCommand): Promise<void> {
    if (!command.mcpConfigPath) return;
    try {
        await fsRm(command.mcpConfigPath);
    } catch (error) {
        if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
    }
}

/** Attempt to remove both turn files, even if the first removal fails. */
export async function removeClaudeCliFiles(command: PreparedClaudeCliCommand): Promise<void> {
    try {
        await removeClaudeCliPromptFile(command);
    } finally {
        await removeClaudeCliMcpConfigFile(command);
    }
}
