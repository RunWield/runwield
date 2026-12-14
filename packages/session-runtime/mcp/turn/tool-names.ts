const workflowAliases = new Map([
    ["plan_written", "runwield_plan_written"],
    ["task_completed", "runwield_task_completed"],
    ["review_complete", "runwield_review_complete"],
    ["triage_report", "runwield_triage_report"],
]);

export const CLAUDE_MCP_TOOL_PREFIX = "mcp__runwield__";

export function advertisedMcpAlias(internalName: string): string {
    return workflowAliases.get(internalName) ?? internalName;
}

export function isLifecycleMcpTool(internalName: string): boolean {
    return internalName === "pair_checkpoint" || workflowAliases.has(internalName);
}
