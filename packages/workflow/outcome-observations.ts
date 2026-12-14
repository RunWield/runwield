import {
    captureWorkflowOutcomeTime,
    recordWorkflowOutcome,
    recordWorkflowOutcomeWithAttempt,
    type JournalResult,
    type WorkflowOutcome,
} from "@runwield/workflow-metrics-journal/workflow";
import type { WorkflowOutcomeSession, ValidationSessionPort } from "./host-contract.ts";

/** Facts to record with optional committed Session or checkout-attempt attribution. */
export interface WorkflowOutcomeCapture extends Omit<
    WorkflowOutcome,
    "managedSessionId" | "segmentId" | "planName" | "session"
> {
    planName?: string;
    session?: WorkflowOutcomeSession | null;
}

export async function captureWorkflowOutcome(cwd: string, observation: WorkflowOutcomeCapture): Promise<JournalResult> {
    const { session, planName, ...fields } = observation;
    const ts = captureWorkflowOutcomeTime(observation.ts);
    if (!ts) return { persisted: false, reason: "invalid_record" };
    const attribution = session?.resolveWorkflowOutcomeAttribution({ ts, planName, planId: fields.planId });
    if (!attribution?.segmentId) {
        return await recordWorkflowOutcomeWithAttempt(cwd, {
            ...fields,
            ...(attribution ? { managedSessionId: attribution.managedSessionId } : {}),
            planName,
            ts,
        });
    }

    return await recordWorkflowOutcome(cwd, {
        ...fields,
        managedSessionId: attribution.managedSessionId,
        segmentId: attribution.segmentId,
        ts,
        planId: fields.planId || attribution.planId,
    });
}

export interface OperationalRecoveryContext {
    planName: string;
    session: Pick<ValidationSessionPort, "getActiveWorkflow" | "metricsSession">;
}

/** Record a validation recovery against the active attempt. */
export async function recordOperationalRecoveryMetric(
    args: OperationalRecoveryContext,
    projectRoot: string,
): Promise<void> {
    await captureWorkflowOutcome(projectRoot, {
        category: "recovery",
        event: "operational_recovery",
        operationId: crypto.randomUUID(),
        planName: args.planName,
        attemptId: args.session.getActiveWorkflow()?.worktreeId,
        session: args.session.metricsSession,
        outcome: "ongoing",
    });
}
