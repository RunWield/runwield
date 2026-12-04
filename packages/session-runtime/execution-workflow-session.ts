import type { CustomEntry } from "@earendil-works/pi-coding-agent";
import type { ActiveExecutionWorkflow } from "@runwield/workflow/state";
import type { HostedSession, MinimalSessionManagerLike } from "./hosted-session.ts";
import { readPlanAssociations } from "./plan-association.ts";
import {
    appendExecutionWorkflowSnapshot,
    EXECUTION_WORKFLOW_CUSTOM_TYPE,
    type ExecutionWorkflowSnapshot,
} from "./execution-workflow-snapshot.ts";
import type { ExecutionSegmentContinuation } from "@runwield/workflow/segment-handoff";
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
        return !!snapshot && sameRetainedHandoff(snapshot, workflow);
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
    const marker = readPersistedPendingSegmentContinuationEntry(prefix)?.payload;
    if (!marker || typeof marker !== "object" || Array.isArray(marker)) return;
    const continuation = marker as Partial<ExecutionSegmentContinuation>;
    if (
        continuation.version !== 1 ||
        continuation.kind !== "execution" ||
        continuation.session?.runwieldSessionId !== lineage.runwieldSessionId ||
        continuation.plan?.planId !== workflow.triageMeta.planId ||
        continuation.plan.planName !== workflow.planName ||
        !continuation.activeWorkflow ||
        !sameRetainedHandoff(continuation.activeWorkflow, workflow) ||
        typeof continuation.reviewOperationId !== "string" ||
        !/^[a-f0-9-]{36}$/.test(continuation.reviewOperationId)
    )
        return;
    return { reviewOperationId: continuation.reviewOperationId };
}

function sameRetainedHandoff(left: ActiveExecutionWorkflow, right: ActiveExecutionWorkflow): boolean {
    return (
        left.planName === right.planName &&
        left.triageMeta?.planId === right.triageMeta.planId &&
        left.executionAttemptStartedAtMs === right.executionAttemptStartedAtMs &&
        left.executionMode === right.executionMode &&
        left.projectRoot === right.projectRoot &&
        left.executionCwd === right.executionCwd
    );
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
