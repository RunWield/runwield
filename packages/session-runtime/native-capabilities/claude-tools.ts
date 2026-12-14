import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { createCymbalTools } from "./cymbal/tools.ts";
import { runHelperBinary } from "./helper-binary-exec.ts";
import { createKetchTools } from "./ketch/tools.ts";
import { createMnemotecaTools } from "./mnemoteca/tools.ts";

const CLAUDE_CLI_CAPABILITY_TOOL_NAMES = [
    "memory",
    "code_search",
    "code_structure",
    "code_impls",
    "code_importers",
    "code_show",
    "code_outline",
    "code_batch",
    "code_refs",
    "code_impact",
    "code_trace",
    "code_investigate",
    "web_search",
    "web_fetch",
    "web_code_search",
    "web_docs_search",
] as const;

/** Configuration for the helper tools offered by a Claude CLI Session. */
export interface ClaudeCliCapabilityOptions {
    /** The Session checkout used for helper execution. */
    cwd: string;
}

/** Bind the allowed helper tools in Claude CLI bridge registration order. */
export function createClaudeCliCapabilityTools(options: ClaudeCliCapabilityOptions): ToolDefinition[] {
    const host = { cwd: options.cwd, exec: runHelperBinary };
    const tools = [...createMnemotecaTools(host), ...createCymbalTools(host), ...createKetchTools(host)];
    const byName = new Map(tools.map((tool) => [tool.name, tool]));
    return CLAUDE_CLI_CAPABILITY_TOOL_NAMES.map((name) => {
        const tool = byName.get(name);
        if (!tool) throw new Error(`missing Claude CLI capability tool: ${name}`);
        return tool;
    });
}
