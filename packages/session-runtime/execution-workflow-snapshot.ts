import type { CustomEntry } from "@earendil-works/pi-coding-agent";
import type { ActiveExecutionWorkflow } from "@runwield/workflow/state";
import type { SessionTranscriptReader, SessionTranscriptWriter } from "./transcript-records.ts";

export interface ExecutionWorkflowSnapshot {
    version: 1;
    workflow: ActiveExecutionWorkflow | null;
}

/** Durable execution ownership, including an explicit clear tombstone. */
export const EXECUTION_WORKFLOW_CUSTOM_TYPE = "runwield.execution_workflow";

export function readExecutionWorkflowSnapshot(
    manager: SessionTranscriptReader | null,
): ExecutionWorkflowSnapshot | undefined {
    const entries = manager?.getBranch?.() || manager?.getEntries?.() || [];
    for (let i = entries.length - 1; i >= 0; i--) {
        const entry = entries[i] as CustomEntry<ExecutionWorkflowSnapshot>;
        if (entry.type !== "custom" || entry.customType !== EXECUTION_WORKFLOW_CUSTOM_TYPE) continue;
        // A malformed marker also forbids legacy inference.
        const data = entry.data;
        if (data?.version !== 1 || !data.workflow) return { version: 1, workflow: null };
        const workflow = data.workflow;
        if (
            typeof workflow.planName !== "string" ||
            (!workflow.planName && workflow.triageMeta?.classification !== "QUICK_FIX") ||
            !["engineer", "frontend-engineer"].includes(workflow.executionAgent)
        ) {
            return { version: 1, workflow: null };
        }
        return { version: 1, workflow };
    }
    return undefined;
}

/** Append to a transcript while its caller owns the Session writer lock. */
export function appendExecutionWorkflowSnapshot(
    manager: SessionTranscriptWriter,
    workflow: ActiveExecutionWorkflow | null,
): void {
    manager.appendCustomEntry?.(EXECUTION_WORKFLOW_CUSTOM_TYPE, { version: 1, workflow });
}
