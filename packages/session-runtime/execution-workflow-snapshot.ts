import type { CustomEntry } from "@earendil-works/pi-coding-agent";
import type { ActiveExecutionWorkflow } from "@runwield/workflow/state";
import type { SessionTranscriptReader, SessionTranscriptWriter } from "./transcript-records.ts";

export interface ExecutionWorkflowSnapshot {
    version: 1;
    workflow: ActiveExecutionWorkflow | null;
    release?: "agent_switch";
}

/** Durable execution ownership, including an explicit clear tombstone. */
export const EXECUTION_WORKFLOW_CUSTOM_TYPE = "runwield.execution_workflow";

function* executionWorkflowSnapshots(manager: SessionTranscriptReader | null) {
    const entries = manager?.getBranch?.() || manager?.getEntries?.() || [];
    for (let i = entries.length - 1; i >= 0; i--) {
        const entry = entries[i] as CustomEntry<ExecutionWorkflowSnapshot>;
        if (entry.type !== "custom" || entry.customType !== EXECUTION_WORKFLOW_CUSTOM_TYPE) continue;
        const data = entry.data;
        const workflow = data?.workflow;
        const snapshot: ExecutionWorkflowSnapshot = { version: 1, workflow: null };
        // A malformed marker also forbids legacy inference.
        if (
            data?.version === 1 &&
            workflow &&
            typeof workflow.planName === "string" &&
            (workflow.planName || workflow.triageMeta?.classification === "QUICK_FIX") &&
            ["engineer", "frontend-engineer"].includes(workflow.executionAgent)
        ) {
            snapshot.workflow = workflow;
        }
        yield {
            snapshot,
            explicitClear: data?.version === 1 && workflow === null,
            release: data?.release,
        };
    }
}

export function readExecutionWorkflowSnapshot(
    manager: SessionTranscriptReader | null,
): ExecutionWorkflowSnapshot | undefined {
    return executionWorkflowSnapshots(manager).next().value?.snapshot;
}

/** An explicit clear retires execution only if the saved branch previously named an owner. */
export function observeExecutionWorkflow(manager: SessionTranscriptReader | null) {
    const snapshots = executionWorkflowSnapshots(manager);
    const latest = snapshots.next().value;
    let retiredWorkflow: ActiveExecutionWorkflow | undefined;
    let initiallyUnassigned = !latest;
    let releasedByAgentSwitch = false;
    if (latest?.explicitClear) {
        // Compaction can append another clear without ever assigning execution in this segment.
        initiallyUnassigned = true;
        releasedByAgentSwitch = latest.release === "agent_switch";
        for (const prior of snapshots) {
            if (prior.explicitClear) {
                releasedByAgentSwitch ||= prior.release === "agent_switch";
                continue;
            }
            initiallyUnassigned = false;
            retiredWorkflow = prior.snapshot.workflow ?? undefined;
            break;
        }
    }
    return {
        snapshot: latest?.snapshot,
        clearsExecution: !!retiredWorkflow,
        releasedByAgentSwitch,
        retiredWorkflow,
        initiallyUnassigned,
    };
}

/** Append to the execution’s selected transcript. */
export function appendExecutionWorkflowSnapshot(
    manager: SessionTranscriptWriter,
    workflow: ActiveExecutionWorkflow | null,
    release?: ExecutionWorkflowSnapshot["release"],
): void {
    manager.appendCustomEntry?.(EXECUTION_WORKFLOW_CUSTOM_TYPE, {
        version: 1,
        workflow,
        ...(release && { release }),
    });
}
