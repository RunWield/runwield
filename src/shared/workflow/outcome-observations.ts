/** Content-free observations of actual workflow operations, never delivery authority. */
import { createHash } from "node:crypto";
import { openLocalFileSessionStore } from "@runwield/session-runtime/persistence";
import { planAssociationAtTime } from "@runwield/session-runtime/transcript";
import { readCheckoutWorktree } from "@runwield/project-runtime/retained-worktrees";
import { workflowMetrics, type WorkflowMetricV2Input } from "@runwield/workflow/metrics";

import type { OutcomeSession } from "@runwield/workflow/host-contract";

export interface WorkflowOutcome {
    event: WorkflowMetricV2Input["event"];
    category: "validation" | "recovery" | "execution";
    operationId: string;
    outcome: string;
    planId?: string;
    planKind?: string;
    historyEpoch?: string;
    attemptId?: string;
    transitionId?: string;
    operation?: string;
    roundId?: string;
    attempt?: number;
    round?: number;
    phase?: string;
    initialFindingCount?: number;
    missedOriginalCount?: number;
    repairRegressionCount?: number;
    unclassifiedNewCount?: number;
    existingStillOpenCount?: number;
    fixConfirmedCount?: number;
    findingCount?: number;
    advisoryCount?: number;
    elapsedMs?: number;
    planName?: string;
    session?: OutcomeSession | null;
    ts?: string;
    persistenceDeadline?: number;
}

/** Same committed operation has the same identity after restart. */
export function workflowOutcomeEventId(event: string, operationId: string): string {
    const identity = `${event}:${operationId}`;
    return identity.length <= 128 && /^[A-Za-z0-9][A-Za-z0-9_.:-]*$/.test(identity)
        ? identity
        : `${event}:${createHash("sha256").update(operationId).digest("hex")}`;
}

export async function recordWorkflowOutcome(cwd: string, observation: WorkflowOutcome) {
    const ts = observation.ts || new Date().toISOString();
    const { session, planName, ...fields } = observation;
    let planId: string | undefined = observation.planId;
    try {
        if (!planId && session?.currentSegmentId) {
            const store = openLocalFileSessionStore();
            try {
                planId = planAssociationAtTime(
                    store.listSessionPlanAssociations(session.runwieldSessionId),
                    store.listSessionTranscriptSegments(session.runwieldSessionId),
                    { segmentId: session.currentSegmentId, ts, planName },
                )?.planId;
            } finally {
                store.close();
            }
        } else if (!planId && observation.attemptId) {
            const entry = await readCheckoutWorktree(cwd, observation.attemptId);
            if (entry && Date.parse(entry.createdAt) <= Date.parse(ts) && (!planName || entry.planName === planName)) {
                planId = entry.planId;
            }
        }
    } catch {
        /* Missing attribution does not invent a Plan relationship. */
    }
    if (observation.persistenceDeadline && Date.now() >= observation.persistenceDeadline) {
        return { persisted: false, reason: "lock_timeout" };
    }
    return await workflowMetrics.recording.record(
        {
            ...fields,
            ts,
            v: 2,
            eventId: workflowOutcomeEventId(observation.event, observation.operationId),
            recorderId: createHash("sha256")
                .update(workflowOutcomeEventId(observation.event, observation.operationId))
                .digest("hex"),
            seq: 0,
            ...(planId ? { planId } : {}),
            ...(session ? { managedSessionId: session.runwieldSessionId, segmentId: session.currentSegmentId } : {}),
        },
        cwd,
    );
}
