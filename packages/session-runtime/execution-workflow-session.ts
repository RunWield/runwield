import type { CustomEntry } from "@earendil-works/pi-coding-agent";
import type { ActiveExecutionWorkflow } from "@runwield/workflow/state";
import type { HostedSession, MinimalSessionManagerLike } from "./hosted-session.ts";
import { readPlanAssociations } from "./plan-association.ts";
import {
    appendExecutionWorkflowSnapshot,
    EXECUTION_WORKFLOW_CUSTOM_TYPE,
    type ExecutionWorkflowSnapshot,
} from "./execution-workflow-snapshot.ts";
import { workflowSegmentHandoffs } from "@runwield/workflow/segment-handoff";
import {
    readPersistedPendingSegmentContinuationEntry,
    readPersistedSegmentLineageEvidence,
} from "./workflow-context-session.ts";

interface RetainedExecutionApproval {
    reviewOperationId: string;
    reviewAttemptId?: string;
}

/** Recover only the approval that preceded this execution snapshot on its saved branch. */
export function readRetainedExecutionAssociation(
    manager: MinimalSessionManagerLike | null,
    workflow: ActiveExecutionWorkflow,
    runwieldSessionId?: string,
): RetainedExecutionApproval | undefined {
    if (!workflow.executionAttemptStartedAtMs || !workflow.triageMeta.planId) return;
    const entries = manager?.getBranch?.() || manager?.getEntries?.() || [];
    const firstSnapshot = entries.findIndex((entry) => {
        if (entry.type !== "custom" || entry.customType !== EXECUTION_WORKFLOW_CUSTOM_TYPE) return false;
        const snapshot = (entry as CustomEntry<ExecutionWorkflowSnapshot>).data?.workflow;
        return !!snapshot && workflowSegmentHandoffs.matchesExecutionAttempt(snapshot, workflow);
    });
    if (firstSnapshot < 0) return;
    const prior = entries.slice(0, firstSnapshot);
    const association = readPlanAssociations(prior).findLast(({ purpose }) => purpose === "execution");
    if (association) {
        if (
            association.planId !== workflow.triageMeta.planId ||
            association.planName !== workflow.planName ||
            !association.reviewAttemptId ||
            !association.reviewOperationId
        )
            return;
        return { reviewOperationId: association.reviewOperationId, reviewAttemptId: association.reviewAttemptId };
    }

    // Execution rollover leaves the association in the predecessor. Keep the
    // pinned continuation even after a user message marks its dispatch complete.
    const prefix = { getBranch: () => prior };
    const lineage = readPersistedSegmentLineageEvidence(prefix);
    if (
        lineage?.kind !== "execution" ||
        !lineage.parentSegmentId ||
        !lineage.parentPiSessionId ||
        (runwieldSessionId && lineage.runwieldSessionId !== runwieldSessionId)
    )
        return;
    const payload = readPersistedPendingSegmentContinuationEntry(prefix)?.payload ?? null;
    const reviewOperationId = workflowSegmentHandoffs.executionReviewOperation(
        payload,
        lineage.runwieldSessionId,
        workflow,
    );
    return reviewOperationId ? { reviewOperationId } : undefined;
}

export function recordExecutionWorkflowSnapshot(session: HostedSession): void {
    const manager = session.getRootSessionManager();
    if (!manager) return;
    if (session.getManagedMetadata()) {
        const capability = session.getManagedOperationCapability();
        if (!capability) throw new Error("managed_operation_required");
        capability.assertLive();
    }
    appendExecutionWorkflowSnapshot(manager, session.getActiveExecutionWorkflow());
}
