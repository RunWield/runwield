import type { RuntimeToolStartEvent } from "@runwield/session-runtime/events";

/** Workflow tool names in Workspace Session history. */
export const WORKFLOW_TOOL_NAMES: readonly string[] = Object.freeze([
    "triage_report",
    "write_plan",
    "plan_written", // Historical Session blocks.
    "task_completed",
    "review_complete",
    "qa_checklist_generated",
    "pair_checkpoint",
    "record_plan_deviation",
    "slicer_finalize",
    "slicer_finalize_decomposition",
    "artifact_written",
    "user_interview",
    "work_record_completed",
    "manual_qa_completed",
]);

/** Whether the TUI shows this call outside the tool group. */
export function isStandaloneWorkflowToolCall(toolName: string, args?: RuntimeToolStartEvent["args"]): boolean {
    if (toolName === "write_plan") {
        return Boolean(args && typeof args === "object" && !Array.isArray(args) && args.mode === "review");
    }
    return WORKFLOW_TOOL_NAMES.includes(toolName);
}
