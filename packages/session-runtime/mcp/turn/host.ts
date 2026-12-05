import { CLAUDE_MCP_TOOL_TIMEOUT_MS, openClaudeMcpTurn, type ClaudeMcpTurn } from "./claude-bridge.ts";
import { buildPromptAppendix } from "./prompt.ts";

export type {
    ClaudeMcpTurn,
    ClaudeMcpTurnConfig,
    ClaudeMcpTurnOptions,
    ClaudeMcpTurnMessage,
} from "./claude-bridge.ts";
export type { McpTurnPromptOptions } from "./prompt.ts";

/** Native Session tools for one external host turn and its prompt. */
export const sessionMcpTurn = {
    openClaude: openClaudeMcpTurn,
    promptAppendix: buildPromptAppendix,
    /** Keep human-paced workflow tools alive and honor a longer host timeout. */
    claudeIdleTimeout(inherited?: string): string {
        const timeout = Number(inherited);
        return String(
            Number.isFinite(timeout) && timeout > CLAUDE_MCP_TOOL_TIMEOUT_MS
                ? Math.trunc(timeout)
                : CLAUDE_MCP_TOOL_TIMEOUT_MS,
        );
    },
    /** Identify calls whose canonical messages come from the bridge. */
    isClaudeToolName(name: string, turn: ClaudeMcpTurn | null): boolean {
        return turn?.allowedToolNames.includes(name) === true;
    },
};
