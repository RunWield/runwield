/** Tool calls shown as expanded workflow blocks in TUI and Workspace Session history. */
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
