/** Resolve outcome attribution across native Session and checkout records. */
import { readCommittedSessionPlanIdAtTime } from "@runwield/session-runtime/persistence";
import { readCheckoutWorktree } from "@runwield/project-runtime/retained-worktrees";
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
    const ts = observation.ts || new Date().toISOString();
    const { session, planName, ...fields } = observation;
    let planId = fields.planId;
    if (!planId && session?.currentSegmentId) {
        planId = readCommittedSessionPlanIdAtTime(session.runwieldSessionId, {
            segmentId: session.currentSegmentId,
            ts,
            planName,
        });
    } else if (!planId && fields.attemptId) {
        try {
            const entry = await readCheckoutWorktree(cwd, fields.attemptId);
            if (entry && Date.parse(entry.createdAt) <= Date.parse(ts) && (!planName || entry.planName === planName)) {
                planId = entry.planId;
            }
        } catch {
            // Missing registry evidence leaves the observation without a Plan.
        }
    }
    return await workflowMetrics.outcomes.record(cwd, {
        ...fields,
        ts,
        planId,
        ...(session ? { managedSessionId: session.runwieldSessionId, segmentId: session.currentSegmentId } : {}),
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
