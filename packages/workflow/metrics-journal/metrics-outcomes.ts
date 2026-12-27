import { createHash } from "node:crypto";
import { projects } from "@runwield/projects";
import { openPlanStore } from "@runwield/plan-store";
import { publicationConfirmedEventId } from "@runwield/workflow-publication-format/observation-id";
import { recordWorkflowMetric, type WorkflowMetricV2Input } from "./metrics-recording.ts";
import { normalizeObservedTime } from "./metrics-export-record.ts";
import type { JournalResult } from "./metrics-journal.ts";

/** Content-free outcome facts and already resolved attribution. */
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
    reviewScope?: "full" | "repair";
    newIssueCount?: number;
    stillFailingCount?: number;
    reopenedCount?: number;
    elapsedMs?: number;
    managedSessionId?: string;
    segmentId?: string;
    planName?: never;
    session?: never;
    ts?: string;
    persistenceDeadline?: number;
}

/** Same committed operation has the same identity after restart. */
export function workflowOutcomeEventId(event: string, operationId: string): string {
    if (event === "publication_confirmed") return publicationConfirmedEventId(operationId);
    const identity = `${event}:${operationId}`;
    return identity.length <= 128 && /^[A-Za-z0-9][A-Za-z0-9_.:-]*$/.test(identity)
        ? identity
        : `${event}:${createHash("sha256").update(operationId).digest("hex")}`;
}

/** Capture the clock only when the caller omitted the observation time. */
export function captureWorkflowOutcomeTime(ts?: string): string | null {
    return ts === undefined ? new Date().toISOString() : normalizeObservedTime(ts);
}

/** Record a Workflow outcome under the existing Project consent and history rules. */
export async function recordWorkflowOutcome(cwd: string, observation: WorkflowOutcome): Promise<JournalResult> {
    const ts = captureWorkflowOutcomeTime(observation.ts);
    if (!ts) return { persisted: false, reason: "invalid_record" };
    if (observation.persistenceDeadline && Date.now() >= observation.persistenceDeadline) {
        return { persisted: false, reason: "lock_timeout" };
    }
    const eventId = workflowOutcomeEventId(observation.event, observation.operationId);
    return await recordWorkflowMetric(
        {
            ...observation,
            ts,
            v: 2,
            eventId,
            recorderId: createHash("sha256").update(eventId).digest("hex"),
            seq: 0,
        },
        cwd,
    );
}

/** Outcome facts plus the optional Plan name used to check a retained attempt. */
export interface AttemptWorkflowOutcome extends Omit<WorkflowOutcome, "planName" | "segmentId"> {
    /** Compare this name with the registry entry before attributing the outcome. */
    planName?: string;
    segmentId?: never;
}

/** Attribute an outcome with no Session segment to its retained attempt when the evidence matches. */
export async function recordWorkflowOutcomeWithAttempt(
    cwd: string,
    observation: AttemptWorkflowOutcome,
): Promise<JournalResult> {
    const ts = captureWorkflowOutcomeTime(observation.ts);
    if (!ts) return { persisted: false, reason: "invalid_record" };
    const { planName, ...fields } = observation;
    let planId = fields.planId;
    if (!planId && fields.attemptId) {
        try {
            const project = projects.inspect(cwd);
            if (project) {
                const { plans } = openPlanStore(project);
                const entries = (await plans.list()).filter((entry) => !planName || entry.name === planName);
                for (const entry of entries) {
                    const plan = await plans.get(entry.id);
                    if (plan.state.executionId === fields.attemptId) {
                        planId = plan.id;
                        break;
                    }
                }
            }
        } catch {
            // Missing registry evidence leaves the observation without a Plan.
        }
    }
    return await recordWorkflowOutcome(cwd, { ...fields, ts, planId });
}
