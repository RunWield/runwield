import { openPlanStore, planRevision, type Plan, type PlanStore } from "@runwield/plan-store";
import { projects } from "@runwield/projects";
import { incompleteDependenciesMessage } from "@runwield/plan-lifecycle";
import type { TriageMeta } from "@runwield/workflow/state";
import { workflowEvents, type PlanReviewEventPayload } from "@runwield/workflow/events";
import { loadPlanActionEvidence } from "@runwield/workflow/plan-actions";
import {
    nextSequenceChild,
    planTriage,
    reviewFeedback,
    sequenceChildren,
    type PlanReviewOutcome,
} from "../plan-review.ts";
import type { NativePlanSubmissionSession } from "./session.ts";

export async function approvedPlanOutcome(
    root: string,
    plans: PlanStore["plans"],
    plan: Plan,
    answer: PlanReviewOutcome,
    operationId: string,
    fallback?: TriageMeta,
): Promise<PlanReviewEventPayload> {
    const common = {
        planName: plan.name,
        triageMeta: planTriage(plan, fallback),
        feedback: reviewFeedback(answer),
        images: answer.images,
        ...(answer.prototypeAnnotations?.length ? { prototypeAnnotations: [...answer.prototypeAnnotations] } : {}),
    };
    if (plan.type === "epic") {
        return answer.approvalAction === "decompose"
            ? {
                  ...common,
                  outcome: "approved_decompose",
                  decompositionApproval: { planId: plan.id, revision: common.triageMeta.revision! },
              }
            : { ...common, outcome: "saved" };
    }
    if (answer.approvalAction !== "run") return { ...common, outcome: "saved" };
    const execution = plan.type === "sequence" ? nextSequenceChild(await sequenceChildren(plans, plan)) : plan;
    if (!execution) return { ...common, outcome: "saved" };
    const blocker = incompleteDependenciesMessage(await plans.dependencyStates(execution));
    if (blocker) {
        return {
            ...common,
            outcome: "saved",
            executionBlocker: `Plan "${plan.name}" approved and saved. Execution did not start. ${blocker}`,
        };
    }
    const evidence = await loadPlanActionEvidence(root, execution.id);
    if (evidence.kind !== "success") {
        return { ...common, outcome: "repair_required", feedback: evidence.message };
    }
    return {
        ...common,
        planName: execution.name,
        triageMeta: execution.id === plan.id ? common.triageMeta : planTriage(execution),
        outcome: "approved_execute",
        approval: { ...evidence.evidence, reviewOperationId: operationId },
    };
}

export function publishSequenceReviewHandoff(
    session: NativePlanSubmissionSession,
    toolCallId: string,
    outcome: PlanReviewEventPayload,
): string | undefined {
    try {
        if (outcome.outcome === "approved_execute" && outcome.planName) session.setWorkflowPlanName(outcome.planName);
        workflowEvents(session).publish({ toolCallId, kind: "plan_review", payload: outcome });
    } catch (error) {
        return `The Plan was saved, but the Session could not record the next step. ${error instanceof Error ? error.message : String(error)}`;
    }
}

/** Recover a pending execution request from this Session's journal. */
export async function recoverSequencePlanningOutcome(
    session: NativePlanSubmissionSession,
    planName: string,
    cwd: string,
    _agentName: string,
): Promise<PlanReviewEventPayload | undefined> {
    const project = projects.inspect(cwd);
    if (!project) return;
    const { plans } = openPlanStore(project);
    const selected = (await plans.list()).find((entry) => entry.id === planName || entry.name === planName);
    if (!selected) return;
    const children = await sequenceChildren(plans, await plans.get(selected.id));
    const ids = new Set([selected.id, ...children.map(({ id }) => id)]);
    const queue = workflowEvents(session);
    for (const event of queue.pending().reverse()) {
        if (event.kind !== "plan_review") continue;
        const payload = event.payload as PlanReviewEventPayload;
        if (payload.outcome !== "approved_execute" || !payload.approval || !ids.has(payload.approval.planId)) continue;
        const current = await plans.review(payload.approval.planId);
        if (
            current.plan.state.executionId ||
            current.changed ||
            planRevision(current.plan) !== payload.approval.revision
        )
            continue;
        queue.settle(event);
        return payload;
    }
}
