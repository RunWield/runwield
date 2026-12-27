import { openPlanStore, planRevision, type Plan, type PlanStore } from "@runwield/plan-store";
import { projects } from "@runwield/projects";
import {
    incompleteDependenciesMessage,
    type ProductAcceptanceEvidence,
    type ProductTechnicalDestination,
} from "@runwield/plan-lifecycle";
import type { TriageMeta } from "@runwield/workflow/state";
import { workflowEvents, type PlanReviewEventPayload } from "@runwield/workflow/events";
import { loadPlanActionEvidence } from "@runwield/workflow/plan-actions";
import type { PrototypeHandoffAnnotation } from "@runwield/workflow/segment-handoff";
import {
    formatPrototypeHandoffSummary,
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

export function formatProductAcceptanceHandoff(
    plan: Pick<Plan, "id" | "name">,
    evidence: ProductAcceptanceEvidence,
    options: {
        destination: ProductTechnicalDestination;
        feedback?: string;
        prototypeAnnotations?: readonly PrototypeHandoffAnnotation[];
    },
): string {
    const destinationLabel = options.destination === "architect" ? "Architect" : "Planner";
    const prototypeLines = evidence.prototypeRefs.length
        ? evidence.prototypeRefs.map((ref) => `- ${ref.planId}:${ref.prototypeId}@${ref.revisionId}`)
        : ["- None"];
    const findingLines = evidence.feasibilityFindings.length
        ? evidence.feasibilityFindings.map((item) => `- [${item.classification}] ${item.summary}`)
        : ["- None recorded"];
    const decisionLines = evidence.decisions.length ? evidence.decisions.map((item) => `- ${item}`) : ["- None"];
    const uncertaintyLines = evidence.uncertainties.length
        ? evidence.uncertainties.map((item) => `- ${item}`)
        : ["- None"];
    const annotationSummary = formatPrototypeHandoffSummary(options.prototypeAnnotations);
    const queuedLines = [
        ...(evidence.queuedFeedback ?? []).map((item) => {
            const context = [
                item.prototypeRef
                    ? `${item.prototypeRef.planId}/${item.prototypeRef.prototypeId}@${item.prototypeRef.revisionId}`
                    : "",
                item.screen ? `screen: ${item.screen}` : "",
                item.state ? `state: ${item.state}` : "",
                item.anchor ? `anchor: \`${item.anchor}\`` : "",
            ].filter(Boolean);
            return context.length ? `- ${context.join(" | ")} | ${item.text}` : `- ${item.text}`;
        }),
        ...(options.feedback ? [`- ${options.feedback}`] : []),
    ];
    return [
        `Continue technical planning for "${plan.name}" (ID ${plan.id}) as ${destinationLabel}.`,
        "",
        `Accepted Product Revision: ${evidence.productRevisionId}`,
        `Agreement Hash: ${evidence.agreementHash}`,
        `Accepted At: ${evidence.acceptedAt}`,
        "",
        "## Accepted Product Agreement",
        evidence.agreementText,
        "",
        "## Active Prototype Revisions",
        ...prototypeLines,
        "",
        "## Feasibility Findings",
        ...findingLines,
        "",
        "## Recorded Decisions",
        ...decisionLines,
        "",
        "## Uncertainties",
        ...uncertaintyLines,
        ...(annotationSummary ? ["", annotationSummary] : []),
        ...(queuedLines.length ? ["", "## Queued Feedback", ...queuedLines] : []),
        "",
        `Read the current draft with read_plan (id: "${plan.id}"). Add technical planning outside "## Product Agreement" without altering accepted product intent. When complete, call write_plan with mode: "review"${options.destination === "architect" ? ' (and type: "epic" if converting this product change draft to an Epic)' : ""} for explicit technical submission.`,
    ].join("\n");
}

export async function productReviewOutcome(
    plans: PlanStore["plans"],
    plan: Plan,
    answer: PlanReviewOutcome,
    fallback?: TriageMeta,
): Promise<PlanReviewEventPayload> {
    const destination = answer.productDestination;
    if (destination !== "planner" && destination !== "architect") {
        throw new Error('Choose "planner" or "architect" as the technical destination.');
    }
    const acceptedId = plan.product?.currentAcceptedRevisionId;
    if (!acceptedId) {
        throw new Error("The accepted product revision is missing.");
    }
    const evidence = await plans.readProductAcceptance(plan.id, acceptedId);
    if (!evidence) {
        throw new Error(`Product acceptance snapshot "${acceptedId}" is missing.`);
    }
    const feedback = reviewFeedback(answer);
    const initialRequest = formatProductAcceptanceHandoff(plan, evidence, {
        destination,
        feedback,
        prototypeAnnotations: answer.prototypeAnnotations,
    });
    const common = {
        planName: plan.name,
        triageMeta: planTriage(plan, fallback),
        feedback,
        images: answer.images,
        ...(answer.prototypeAnnotations?.length ? { prototypeAnnotations: [...answer.prototypeAnnotations] } : {}),
        productDestination: destination,
        productAcceptanceId: evidence.productRevisionId,
    };
    if (answer.approvalAction === "product_continue") {
        return {
            ...common,
            outcome: "product_accepted_continue",
            productHandoff: {
                planId: plan.id,
                planName: plan.name,
                acceptedRevisionId: evidence.productRevisionId,
                agreementHash: evidence.agreementHash,
                destination,
                initialRequest,
            },
        };
    }
    return {
        ...common,
        outcome: "product_accepted_saved",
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
