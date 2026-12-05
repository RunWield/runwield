/** Resolve outcome attribution across native Session and checkout records. */
import { readCommittedSessionPlanIdAtTime } from "@runwield/session-runtime/persistence";
import { workflowMetrics, type JournalResult, type WorkflowOutcome } from "@runwield/workflow/metrics";
import type { OutcomeSession, ValidationSessionPort } from "@runwield/workflow/host-contract";

interface NativeWorkflowOutcome extends Omit<
    WorkflowOutcome,
    "managedSessionId" | "segmentId" | "planName" | "session"
> {
    planName?: string;
    session?: OutcomeSession | null;
}

export async function recordWorkflowOutcome(cwd: string, observation: NativeWorkflowOutcome): Promise<JournalResult> {
    const { session, planName, ...fields } = observation;
    if (!session?.currentSegmentId) {
        return await workflowMetrics.outcomes.recordWithAttempt(cwd, {
            ...fields,
            ...(session ? { managedSessionId: session.runwieldSessionId } : {}),
            planName,
        });
    }

    const ts = observation.ts || new Date().toISOString();
    const planId =
        fields.planId ||
        readCommittedSessionPlanIdAtTime(session.runwieldSessionId, {
            segmentId: session.currentSegmentId,
            ts,
            planName,
        });
    return await workflowMetrics.outcomes.record(cwd, {
        ...fields,
        managedSessionId: session.runwieldSessionId,
        segmentId: session.currentSegmentId,
        ts,
        planId,
    });
}

interface OperationalRecoveryContext {
    planName: string;
    session: Pick<ValidationSessionPort, "getActiveWorkflow" | "metricsSession">;
}

/** Record a validation recovery against the active attempt. */
export async function recordOperationalRecoveryMetric(
    args: OperationalRecoveryContext,
    projectRoot: string,
): Promise<void> {
    await recordWorkflowOutcome(projectRoot, {
        category: "recovery",
        event: "operational_recovery",
        operationId: crypto.randomUUID(),
        planName: args.planName,
        attemptId: args.session.getActiveWorkflow()?.worktreeId,
        session: args.session.metricsSession,
        outcome: "ongoing",
    });
}
