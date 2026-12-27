import { canTransition, PlanStatuses } from "@runwield/plan-lifecycle";
import { openPlanStore, PlanInUse, planRevision, planTitle, type Plan, type PlanWriter } from "@runwield/plan-store";
import { projects } from "@runwield/projects";
import { takeoverConfirmed } from "@runwield/workflow/plan-takeover";
import { executionLocation, type PlanActionEvidence } from "@runwield/workflow/plan-actions";
import type { TriageMeta } from "@runwield/workflow/state";
import type { PlanReviewEventPayload } from "@runwield/workflow/events";
import type { RuntimeInteractionOption } from "./interactions.ts";
import {
    buildPlanConversationRequest,
    buildReReviewRevisionRequest,
    capturePlanReview,
    planTakeoverRequest,
    planTriage,
    reviewFeedback,
    reviewRequest,
    ReviewChanged,
    saveReviewDecision,
    sequenceChildren,
    withReviewWriter,
    withSequenceWriters,
    type PlanReviewOutcome,
    type PlanReviewRequest,
} from "./plan-review.ts";
import { requestRecoverablePlanReview } from "./plan-review-recovery.ts";
import {
    approvedPlanOutcome,
    formatProductAcceptanceHandoff,
    productReviewOutcome,
} from "./plan-review-submission/sequence-review-handoff.ts";
import type { SessionRuntime } from "./session-runtime.ts";
import type {
    RuntimeExecutePlanOptions,
    RuntimePlanningOptions,
    RuntimeSlicerOptions,
} from "./runtime/workflow-options.ts";

interface DirectReviewSession {
    managedRunwieldSessionId?: string;
    getDraftWriter?(projectId: string, planId: string): PlanWriter | undefined;
    leaveDraft?(): Promise<void>;
    switchAgent(agentName: string): Promise<void>;
    activateForPlan?(title: string): Promise<void>;
    executeApprovedPlan?(options: RuntimeExecutePlanOptions): ReturnType<SessionRuntime["executeApprovedPlan"]>;
    executePlan(options: RuntimeExecutePlanOptions): ReturnType<SessionRuntime["executePlan"]>;
    runPlanningAgent(options: RuntimePlanningOptions): ReturnType<SessionRuntime["runPlanningAgent"]>;
    runSlicerAgent(options: RuntimeSlicerOptions): ReturnType<SessionRuntime["runSlicerAgent"]>;
    reviewPlan(request: PlanReviewRequest): Promise<PlanReviewOutcome>;
    readProductAcceptanceHandoff?(planId: string, acceptedRevisionId: string): PlanReviewEventPayload | undefined;
    recordProductAcceptanceHandoff?(outcome: PlanReviewEventPayload): void;
}

export interface DirectReviewPresentation {
    appendSystemMessage(message: string, isError?: boolean, header?: string): void;
    promptSelect(prompt: string, options: RuntimeInteractionOption[]): Promise<string | null>;
}

/** Review the saved Plan, continue a draft, or make a Plan with a worktree a draft and continue there. */
export type DirectReviewIntent = "review" | "resume" | "replan";

export interface DirectReviewOptions {
    intent?: DirectReviewIntent;
    projectRoot: string;
    plan: Plan;
    agentName: string;
    activatePlanningAgent?: boolean;
    deferExecution?: boolean;
    expectedDraftRevision?: string;
    onPlanningReady?: () => void;
    uiAPI: DirectReviewPresentation;
    session: DirectReviewSession;
}

export interface DirectPlanReviewEligibility {
    eligible: boolean;
    reason?: "unsupported_status";
    message?: string;
}

interface ReviewedExecutionOptions extends Pick<
    RuntimeExecutePlanOptions,
    "reviewFeedback" | "reviewImages" | "reviewPrototypeAnnotations"
> {
    planName: string;
    triageMeta: TriageMeta;
    approvalEvidence: PlanActionEvidence;
}

export interface DirectPlanReviewResult {
    keepPlanAgentActive: boolean;
    reviewUnanswered?: boolean;
    executionToStart?: {
        options: ReviewedExecutionOptions;
        fallbackPlanContent: string;
    };
}

export function getDirectPlanReviewEligibility(plan: Plan): DirectPlanReviewEligibility {
    if (
        plan.archived ||
        new Set<string>([
            PlanStatuses.VERIFIED,
            PlanStatuses.USER_VERIFIED,
            PlanStatuses.CLOSED_WITHOUT_VERIFICATION,
        ]).has(plan.state.status)
    ) {
        return {
            eligible: false,
            reason: "unsupported_status",
            message: `"${plan.name}" cannot be reviewed in its current status.`,
        };
    }
    return { eligible: true };
}

export async function reviewLoadedPlanDirectly({
    projectRoot,
    plan: selected,
    intent = "review",
    agentName,
    activatePlanningAgent = true,
    deferExecution = false,
    uiAPI,
    session,
    expectedDraftRevision,
    onPlanningReady,
}: DirectReviewOptions): Promise<DirectPlanReviewResult> {
    const project = projects.inspect(projectRoot);
    if (!project) throw new Error("No saved Project for this folder.");
    const { plans } = openPlanStore(project);
    const plan = await plans.get(selected.id);
    function checkDraftRevision(current: Plan) {
        if (expectedDraftRevision === undefined) return;
        if (current.state.executionResetPending) throw new Error("Finish the saved worktree reset before continuing.");
        if (
            current.archived ||
            current.state.status !== PlanStatuses.DRAFT ||
            current.state.completion ||
            planRevision(current) !== expectedDraftRevision
        ) {
            throw new Error("The saved draft changed. Refresh the Plan and try again.");
        }
    }
    checkDraftRevision(plan);
    const eligibility = getDirectPlanReviewEligibility(plan);
    if (!eligibility.eligible) throw new Error(eligibility.message);
    const retained = session.getDraftWriter?.(project.id, plan.id);
    const owner = `${agentName} Session ${session.managedRunwieldSessionId || "review"}`;
    const confirm = async (name: string, currentOwner: string) => {
        const takeover = planTakeoverRequest(name, currentOwner);
        return takeoverConfirmed(await uiAPI.promptSelect(takeover.prompt, takeover.options || []));
    };
    if (intent === "resume" || intent === "replan") {
        if (intent === "resume" && plan.state.status !== PlanStatuses.DRAFT)
            throw new Error("This Plan is no longer a draft.");
        try {
            const outcome = await withReviewWriter(
                plans,
                plan,
                owner,
                confirm,
                async (writer, retain) => {
                    const current = await plans.checkWriter(writer);
                    checkDraftRevision(current);
                    if (
                        intent === "replan" &&
                        (current.state.execution?.mode !== "worktree" ||
                            !canTransition(current.state, { type: "return_to_planning" }))
                    )
                        throw new Error("Choose a ready or implemented Plan with an execution worktree.");
                    if (intent === "resume" && current.state.status !== PlanStatuses.DRAFT)
                        throw new Error("This Plan is no longer a draft.");
                    // Check the worktree before changing the Plan, so a missing one leaves the status alone.
                    const worktree =
                        current.state.execution?.mode === "worktree"
                            ? (await executionLocation(project, current)).executionCwd
                            : undefined;
                    if (writer.token !== retained?.token) await session.leaveDraft?.();
                    const draft =
                        intent === "replan"
                            ? await plans.advance(writer, { type: "return_to_planning" }, planRevision(selected))
                            : current;
                    await session.activateForPlan?.(planTitle(draft.body, draft.name));
                    const guidance =
                        draft.state.execution?.mode === "worktree" && draft.state.execution.implementationCommit
                            ? "Review the implementation in this worktree and preserve all existing work. "
                            : "";
                    const acceptedId =
                        draft.product?.phase === "technical" ? draft.product.currentAcceptedRevisionId : undefined;
                    const acceptedEvidence = acceptedId
                        ? await plans.readProductAcceptance(draft.id, acceptedId)
                        : undefined;
                    if (acceptedId && !acceptedEvidence) {
                        throw new Error(`Product acceptance snapshot "${acceptedId}" is missing.`);
                    }
                    const savedHandoff = acceptedId
                        ? session.readProductAcceptanceHandoff?.(draft.id, acceptedId)
                        : undefined;
                    const destination =
                        draft.product?.destination ??
                        savedHandoff?.productDestination ??
                        (agentName === "architect" ? "architect" : "planner");
                    const initialRequest = acceptedEvidence
                        ? formatProductAcceptanceHandoff(draft, acceptedEvidence, {
                              destination,
                              feedback: savedHandoff?.feedback,
                              prototypeAnnotations: savedHandoff?.prototypeAnnotations,
                          })
                        : `Continue planning the saved Plan ${draft.name} (ID ${draft.id}). ${guidance}Read the current draft and ask what the user wants to change before editing.\n\n${draft.body}`;
                    onPlanningReady?.();
                    return await session.runPlanningAgent({
                        agentName,
                        ...(worktree && { cwd: worktree }),
                        planName: draft.name,
                        triageMeta: planTriage(draft),
                        initialRequest,
                        ...(savedHandoff?.images?.length && { images: savedHandoff.images }),
                        intent: "resume",
                        planningWriter: { projectId: project.id, writer, retain },
                    });
                },
                retained,
            );
            if (outcome.outcome === "no_call") return { keepPlanAgentActive: true };
            return await finishPlanning(outcome, plans, session, uiAPI, deferExecution);
        } catch (error) {
            if (!(error instanceof PlanInUse) || expectedDraftRevision !== undefined) throw error;
            uiAPI.appendSystemMessage(error.message, false, "RunWield");
            return { keepPlanAgentActive: false };
        }
    }
    const children = await sequenceChildren(plans, plan);
    let answered = false;
    let outcome: PlanReviewEventPayload | undefined;
    try {
        outcome = await withReviewWriter(
            plans,
            plan,
            owner,
            confirm,
            async (writer, retain) => {
                const decision = await withSequenceWriters(plans, children, writer, owner, confirm, async (writers) => {
                    const current = await plans.checkWriter(writer);
                    checkDraftRevision(current);
                    if (writer.token !== retained?.token) await session.leaveDraft?.();
                    await session.activateForPlan?.(planTitle(current.body, current.name));
                    if (activatePlanningAgent) await session.switchAgent(agentName);
                    while (true) {
                        let snapshot = await capturePlanReview(plans, plan.id, project);
                        const review = await requestRecoverablePlanReview({
                            requestReview: async () => {
                                snapshot = await capturePlanReview(plans, plan.id, project);
                                return session.reviewPlan({
                                    ...reviewRequest(snapshot, agentName, projectRoot),
                                    refreshPlanReview: async () =>
                                        reviewRequest(
                                            await capturePlanReview(plans, plan.id, project),
                                            agentName,
                                            projectRoot,
                                        ),
                                });
                            },
                            requestRetry: async () => {
                                const selected = await uiAPI.promptSelect("Review the Plan again?", [
                                    { value: "yes", label: "Yes" },
                                    { value: "no", label: "No" },
                                ]);
                                return { value: selected ?? undefined };
                            },
                        });
                        if (review.kind === "complete") {
                            uiAPI.appendSystemMessage(review.message, false, "RunWield");
                            return;
                        }
                        try {
                            const revision = review.response.documentRevision;
                            if (revision && revision !== snapshot.version.documentRevision) {
                                const current = await capturePlanReview(plans, plan.id, project);
                                if (current.version.documentRevision === revision) snapshot = current;
                            }
                            if (review.response.conversationTurn) {
                                if (
                                    review.response.plan !== undefined ||
                                    review.response.sequenceDecision?.documents?.some(({ plan }) => plan !== undefined)
                                ) {
                                    await saveReviewDecision(
                                        plans,
                                        snapshot,
                                        { ...review.response, approved: undefined },
                                        writers,
                                    );
                                }
                                return { answer: review.response };
                            }
                            const saved = await saveReviewDecision(plans, snapshot, review.response, writers);
                            if (!review.response.approved) return { answer: review.response };
                            const isProductAccept =
                                review.response.approvalAction === "product_continue" ||
                                review.response.approvalAction === "product_save";
                            return {
                                approved: isProductAccept
                                    ? await productReviewOutcome(plans, saved, review.response)
                                    : await approvedPlanOutcome(
                                          projectRoot,
                                          plans,
                                          saved,
                                          review.response,
                                          snapshot.version.operationId,
                                      ),
                            };
                        } catch (error) {
                            if (!(error instanceof ReviewChanged)) throw error;
                            uiAPI.appendSystemMessage(error.message, false, "RunWield");
                        }
                    }
                });
                if (!decision) return;
                answered = true;
                if (decision.approved) {
                    if (retained) await session.leaveDraft?.();
                    return decision.approved;
                }
                const { answer } = decision;
                const feedback = reviewFeedback(answer);
                if (!feedback && !answer.images?.length) return;
                const latest = await plans.checkWriter(writer);
                return session.runPlanningAgent({
                    agentName,
                    planName: latest.name,
                    initialRequest: answer.conversationTurn
                        ? buildPlanConversationRequest({
                              planName: latest.name,
                              feedback,
                              prototypeAnnotations: answer.prototypeAnnotations,
                          })
                        : buildReReviewRevisionRequest(latest, feedback),
                    triageMeta: planTriage(latest),
                    images: answer.images,
                    intent: "review",
                    planningWriter: { projectId: project.id, writer, retain },
                });
            },
            retained,
        );
    } catch (error) {
        if (!(error instanceof PlanInUse) || expectedDraftRevision !== undefined) throw error;
        uiAPI.appendSystemMessage(error.message, false, "RunWield");
    }
    if (!outcome) return { keepPlanAgentActive: false, ...(!answered && { reviewUnanswered: true }) };
    if (outcome.outcome === "no_call") return { keepPlanAgentActive: true };
    return finishPlanning(outcome, plans, session, uiAPI, deferExecution);
}

async function finishPlanning(
    outcome: PlanReviewEventPayload,
    plans: ReturnType<typeof openPlanStore>["plans"],
    session: DirectReviewSession,
    uiAPI: DirectReviewPresentation,
    deferExecution: boolean,
): Promise<DirectPlanReviewResult> {
    if (outcome.outcome === "product_accepted_continue" && outcome.productHandoff) {
        const handoff = outcome.productHandoff;
        await session.runPlanningAgent({
            agentName: handoff.destination,
            planName: handoff.planName,
            triageMeta: outcome.triageMeta,
            initialRequest: handoff.initialRequest,
            images: outcome.images,
            intent: "resume",
        });
        return { keepPlanAgentActive: true };
    }
    if (outcome.outcome === "product_accepted_saved") {
        session.recordProductAcceptanceHandoff?.(outcome);
        return { keepPlanAgentActive: false };
    }
    if (outcome.outcome === "approved_decompose") {
        await session.runSlicerAgent({
            planName: outcome.planName,
            triageMeta: outcome.triageMeta,
            decompositionApproval: outcome.decompositionApproval,
            reviewFeedback: outcome.feedback,
            reviewImages: outcome.images,
        });
    }
    if (outcome.executionBlocker) uiAPI.appendSystemMessage(outcome.executionBlocker, false, "RunWield");
    if (outcome.outcome === "repair_required" && outcome.feedback) {
        uiAPI.appendSystemMessage(outcome.feedback, true, "RunWield");
    }
    if (outcome.outcome === "approved_execute" && outcome.approval && outcome.planName) {
        const executing = await plans.get(outcome.approval.planId);
        const options: ReviewedExecutionOptions = {
            planName: executing.name,
            triageMeta: outcome.triageMeta ?? planTriage(executing),
            reviewFeedback: outcome.feedback,
            reviewImages: outcome.images,
            reviewPrototypeAnnotations: outcome.prototypeAnnotations,
            approvalEvidence: outcome.approval,
        };
        if (deferExecution)
            return {
                keepPlanAgentActive: false,
                executionToStart: { options, fallbackPlanContent: executing.body },
            };
        if (session.executeApprovedPlan) await session.executeApprovedPlan(options);
        else await session.executePlan(options);
        return { keepPlanAgentActive: false };
    }
    return { keepPlanAgentActive: outcome.outcome === "conversation" || outcome.outcome === "feedback" };
}
