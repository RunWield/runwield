import type { AgentToolResult } from "@earendil-works/pi-coding-agent";
import { hasPlanEdits, openPlanStore, PlanInUse, planRevision, type Plan, type PlanWriter, type WritePlan } from "@runwield/plan-store";
import { assertPlanningWrite, PlanStatuses } from "@runwield/plan-lifecycle";
import { projects } from "@runwield/projects";
import type { PlanReviewEventPayload } from "@runwield/workflow/events";
import type { TriageMeta } from "@runwield/workflow/state";
import { emitSystemStatus } from "./event-publication.ts";
import { requestHostedSessionInteraction } from "./interaction-broker.ts";
import { RuntimeInteractionTypes } from "./interactions.ts";
import { claimPlanningCheckout } from "./planning-checkout.ts";
import {
    acceptedTakeover,
    buildPlanConversationRequest,
    buildReReviewRevisionRequest,
    capturePlanReview,
    checkPlanReviewWriters,
    decodePlanReview,
    planTakeoverRequest,
    planTriage,
    reviewFeedback,
    reviewAnswerReference,
    reviewRequest,
    ReviewChanged,
    saveReviewDecision,
    sequenceChildren,
    withReviewWriter,
    withSequenceWriters,
    type ReviewImage,
} from "./plan-review.ts";
import { requestPlanReviewRetryConfirmation, requestRecoverablePlanReview } from "./plan-review-recovery.ts";
import { approvedPlanOutcome, publishSequenceReviewHandoff } from "./plan-review-submission/sequence-review-handoff.ts";
import type { NativePlanSubmissionSession } from "./plan-review-submission/session.ts";

export {
    recoverSequencePlanningOutcome,
    publishSequenceReviewHandoff,
} from "./plan-review-submission/sequence-review-handoff.ts";

interface PlanReviewDetails {
    planName?: string;
    planId?: string;
    outcome?: PlanReviewEventPayload["outcome"];
    triageMeta?: TriageMeta;
    feedback?: string;
    executionBlocker?: string;
    imageCount?: number;
    reviewUrl?: string;
    planPath?: string;
    conversationTurn?: boolean;
    approved?: boolean;
    approvalAction?: string;
}

interface PlanReviewSubmission {
    toolCallId: string;
    edits: WritePlan;
    expectedRevision?: string;
    hostedSession: NativePlanSubmissionSession;
    cwd?: string;
    triageMeta?: TriageMeta;
    agentName?: string;
    intent?: "submit" | "review";
    signal?: AbortSignal;
    onUpdate?: (result: PlanReviewToolResult) => void;
}

export type PlanReviewToolResult = AgentToolResult<PlanReviewDetails | null> & { terminate?: boolean };

function textResult(
    text: string,
    details: PlanReviewDetails | null = null,
    terminate = false,
    images: ReviewImage[] = [],
): PlanReviewToolResult {
    return {
        content: [
            { type: "text", text },
            ...images.map(({ base64, mimeType }) => ({ type: "image" as const, data: base64, mimeType })),
        ],
        details,
        ...(terminate && { terminate }),
    };
}

export async function submitPlanForReview({
    toolCallId,
    edits,
    expectedRevision,
    hostedSession,
    cwd = hostedSession.cwd,
    triageMeta,
    agentName = "planner",
    intent = "submit",
    signal,
    onUpdate,
}: PlanReviewSubmission): Promise<PlanReviewToolResult> {
    const capability = hostedSession.getManagedOperationCapability();
    capability?.assertLive();
    signal?.throwIfAborted();
    const stopSignal = hostedSession.operationStopSignal;
    const request = (interaction: Parameters<typeof requestHostedSessionInteraction>[1]) => {
        if (stopSignal.aborted) return Promise.resolve({ outcome: "canceled" as const });
        return requestHostedSessionInteraction(hostedSession, interaction, signal, capability);
    };
    const confirm = async (planName: string, owner: string) => {
        const prompt = planTakeoverRequest(planName, owner);
        return acceptedTakeover(prompt, await request(prompt));
    };
    if (!edits.id && (!edits.name?.trim() || !edits.body?.trim()))
        throw new Error("Give a new Plan a name and Markdown body, or supply the ID of a saved Plan.");
    const project = edits.id ? projects.inspect(cwd) : await projects.open(cwd);
    if (!project) throw new Error("Open a saved Project before reviewing a Plan.");
    const identity = hostedSession.getManagedMetadata();
    if (identity && identity.projectId !== project.id) throw new Error("The Session belongs to a different Project.");
    const { plans } = openPlanStore(project);
    const selected = edits.id ? await plans.getById(edits.id) : await plans.write(edits, undefined, cwd);
    const writerOwner = `${agentName} Session ${identity?.runwieldSessionId || "review"}`;
    const retained = hostedSession.getPlanningWriter?.(project.id, selected.id);
    function checkRevision(plan: Plan) {
        if (expectedRevision !== undefined && planRevision(plan) !== expectedRevision)
            throw new Error("Plan changed. Refresh before opening review.");
    }
    try {
        const review = async (writer: PlanWriter) => {
            signal?.throwIfAborted();
            capability?.assertLive();
            const plan =
                edits.id && hasPlanEdits(edits)
                    ? await plans.write(edits, writer)
                    : await plans.checkWriter(writer, edits.expectedHash);
            checkRevision(plan);
            assertPlanningWrite(plan.state);
            if (plan.state.status === PlanStatuses.DRAFT) await claimPlanningCheckout(project, cwd, plan.id);
            const children = await sequenceChildren(plans, plan);
            if (plan.type === "sequence" && !children.length)
                return textResult(`Write the child Plans before reviewing "${plan.name}".`);
            return withSequenceWriters(plans, children, writer, writerOwner, confirm, async (writers, include) => {
                capability?.assertLive();
                signal?.throwIfAborted();
                let snapshot = await capturePlanReview(plans, plan.id, project);
                await include(snapshot.documents.map(({ plan }) => plan));
                if (expectedRevision !== undefined) {
                    checkRevision(await plans.checkWriter(writer));
                    checkRevision(snapshot.documents[0].plan);
                }
                for (const document of [plan, ...children]) {
                    try {
                        hostedSession.recordPlanAssociation({
                            planId: document.id,
                            planName: document.name,
                            purpose: intent === "review" ? "review" : "planning",
                        });
                    } catch (error) {
                        emitSystemStatus(
                            hostedSession,
                            `Could not link "${document.name}" to this Session. ${error instanceof Error ? error.message : String(error)}`,
                            {
                                header: "RunWield",
                                level: "warning",
                            },
                        );
                    }
                }
                const meta = planTriage(plan, triageMeta);
                hostedSession.setWorkflowPlanName(plan.name);
                hostedSession.setWorkflowExecutionContext({ planName: plan.name, triageMeta: meta });
                capability?.assertLive();
                const details = {
                    planName: plan.name,
                    planId: plan.id,
                    triageMeta: meta,
                    planPath: `plan:${plan.id}`,
                };
                let outcome: PlanReviewEventPayload;
                let approved: boolean | undefined;
                let conversationTurn = false;
                let approvalAction: string | undefined;
                let text: string;

                // The opening revision admits the review. A reopened round must show the latest snapshot.
                let refreshSnapshot = false;
                while (true) {
                    const reviewed = await requestRecoverablePlanReview({
                        requestReview: async () => {
                            if (refreshSnapshot) {
                                snapshot = await capturePlanReview(plans, plan.id, project);
                                await include(snapshot.documents.map(({ plan }) => plan));
                            }
                            refreshSnapshot = true;
                            const review = reviewRequest(snapshot, agentName, project.root, meta);
                            return decodePlanReview(
                                await request({
                                    type: RuntimeInteractionTypes.PLAN_REVIEW,
                                    toolCallId,
                                    prompt: `Review plan "${plan.name}"`,
                                    _meta: {
                                        ...review,
                                        checkPlanReviewWriters: (memberIds) => checkPlanReviewWriters(plans, writers, memberIds),
                                        refreshPlanReview: async () =>
                                            reviewRequest(await capturePlanReview(plans, plan.id, project), agentName, project.root, meta),
                                        onSurfaceReady: (surface) => {
                                            const reviewUrl = typeof surface === "string" ? surface : surface.url;
                                            onUpdate?.(
                                                textResult(`Waiting for review of "${plan.name}".`, {
                                                    ...details,
                                                    reviewUrl,
                                                }),
                                            );
                                        },
                                    },
                                }),
                            );
                        },
                        requestRetry: (round) =>
                            requestPlanReviewRetryConfirmation(
                                hostedSession,
                                (_host, prompt) => request(prompt),
                                round,
                            ),
                    });
                    if (reviewed.kind === "complete") {
                        outcome = { outcome: "canceled", planName: plan.name, triageMeta: meta };
                        text = reviewed.message;
                        break;
                    }
                    const answer = reviewed.response;
                    const feedback = reviewFeedback(answer);
                    approved = answer.approved;
                    conversationTurn = answer.conversationTurn === true;
                    approvalAction = answer.approvalAction;
                    if (answer.remoteReview && answer.approved === undefined && !feedback) {
                        return textResult(`Review for "${plan.name}" is waiting for a remote decision.`, details);
                    }
                    capability?.assertLive();
                    signal?.throwIfAborted();
                    try {
                        if (answer.documentRevision && answer.documentRevision !== snapshot.version.documentRevision) {
                            const current = await capturePlanReview(plans, plan.id, project);
                            if (current.version.documentRevision === answer.documentRevision) {
                                await include(current.documents.map(({ plan }) => plan));
                                snapshot = current;
                            }
                        }
                        if (conversationTurn) {
                            if (
                                answer.plan !== undefined ||
                                answer.sequenceDecision?.documents?.some(({ plan }) => plan !== undefined)
                            ) {
                                await saveReviewDecision(plans, snapshot, { ...answer, approved: undefined }, writers);
                            }
                            outcome = {
                                outcome: "conversation",
                                reviewTarget: { projectId: project.id, planId: plan.id },
                                planName: plan.name,
                                triageMeta: meta,
                                feedback,
                                images: answer.images,
                            };
                            text = buildPlanConversationRequest({ planName: plan.name, feedback });
                            break;
                        }
                        const accepted = await saveReviewDecision(plans, snapshot, answer, writers);
                        if (approved) {
                            if (!answer.committedPlanReview) {
                                capability?.recordLastPlanReview?.({
                                    planId: accepted.id,
                                    planName: accepted.name,
                                    planningAgentName: agentName,
                                    submission: reviewAnswerReference(snapshot, answer),
                                    ...(hostedSession.localInputSurface === "workspace" && {
                                        workspaceSubmission: true,
                                    }),
                                });
                            }
                            outcome = await approvedPlanOutcome(
                                project.root,
                                plans,
                                accepted,
                                answer,
                                snapshot.version.operationId,
                                triageMeta,
                            );
                            text =
                                outcome.outcome === "approved_execute"
                                    ? `Plan "${outcome.planName}" approved for execution.`
                                    : outcome.outcome === "approved_decompose"
                                      ? `Plan "${accepted.name}" approved for decomposition.`
                                      : outcome.outcome === "repair_required"
                                        ? outcome.feedback || "Execution needs repair."
                                        : outcome.executionBlocker || `Plan "${accepted.name}" approved and saved.`;
                        } else if (approved === false && snapshot.documents.some((document) => document.changed)) {
                            outcome = {
                                outcome: "canceled",
                                planName: accepted.name,
                                triageMeta: planTriage(accepted),
                            };
                            text = `Changes to Plan "${accepted.name}" were declined.`;
                        } else {
                            outcome = {
                                outcome: "feedback",
                                planName: plan.name,
                                triageMeta: planTriage(accepted),
                                feedback,
                                images: answer.images,
                            };
                            text = feedback
                                ? buildReReviewRevisionRequest(accepted, feedback)
                                : `Plan "${plan.name}" was not approved.`;
                        }
                        break;
                    } catch (error) {
                        if (!(error instanceof ReviewChanged)) throw error;
                        emitSystemStatus(hostedSession, error.message, { header: "RunWield" });
                    }
                }

                const handoffError = publishSequenceReviewHandoff(hostedSession, toolCallId, outcome);
                if (handoffError) return textResult(handoffError, { ...details, outcome: "repair_required" });
                return textResult(
                    text,
                    {
                        ...details,
                        outcome: outcome.outcome,
                        feedback: outcome.feedback,
                        executionBlocker: outcome.executionBlocker,
                        triageMeta: outcome.triageMeta,
                        approved,
                        conversationTurn,
                        approvalAction,
                        imageCount: outcome.images?.length,
                    },
                    ["approved_execute", "approved_decompose", "saved", "canceled"].includes(outcome.outcome),
                    outcome.images,
                );
            });
        };
        return await withReviewWriter(
            plans,
            selected,
            writerOwner,
            confirm,
            async (writer, retain) => {
                const result = await review(writer);
                if (result.details?.outcome === "feedback" || result.details?.outcome === "conversation")
                    await hostedSession.keepDraftOpen(project, { projectId: project.id, writer, retain });
                else if (result.terminate && retained?.token === writer.token) await hostedSession.leaveDraft?.();
                return result;
            },
            retained,
        );
    } catch (error) {
        if (error instanceof PlanInUse)
            return textResult(error.message, { planName: selected.name, outcome: "canceled" });
        throw error;
    }
}
