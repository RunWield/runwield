import type { AgentToolResult } from "@earendil-works/pi-coding-agent";
import {
    hasPlanEdits,
    openPlanStore,
    PlanInUse,
    planRevision,
    planTitle,
    type Plan,
    type PlanWriter,
    type WritePlan,
} from "@runwield/plan-store";
import { assertPlanningWrite, PlanStatuses } from "@runwield/plan-lifecycle";
import { projectGit, projects, type Project } from "@runwield/projects";
import { ensurePlanBranch } from "@runwield/workflow/plan-branch";
import { resolvePlanDelivery } from "@runwield/workflow/plan-target";
import type { PlanReviewEventPayload } from "@runwield/workflow/events";
import type { TriageMeta } from "@runwield/workflow/state";
import { emitSystemStatus } from "./event-publication.ts";
import { requestHostedSessionInteraction } from "./interaction-broker.ts";
import { RuntimeInteractionTypes } from "./interactions.ts";
import { claimPlanningCheckout } from "./planning-checkout.ts";
import { prepareEpicCheckout } from "./epic-drafts.ts";
import {
    acceptedTakeover,
    buildPlanConversationRequest,
    buildReReviewRevisionRequest,
    capturePlanReview,
    decodePlanReview,
    isProductReviewSession,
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
import {
    approvedPlanOutcome,
    productReviewOutcome,
    publishSequenceReviewHandoff,
} from "./plan-review-submission/sequence-review-handoff.ts";
import type { NativePlanSubmissionSession } from "./plan-review-submission/session.ts";

export {
    recoverSequencePlanningOutcome,
    publishSequenceReviewHandoff,
} from "./plan-review-submission/sequence-review-handoff.ts";

interface PlanReviewDetails {
    planName?: string;
    planId?: string;
    planTitle?: string;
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

async function assignReviewBranch(project: Project, plan: Plan, cwd: string) {
    // Started attempts keep the branch recorded for execution, including when reopened for planning.
    if (plan.state.execution) return;
    if (plan.type === "epic") {
        const delivery = await resolvePlanDelivery(project, plan);
        if (delivery.kind === "git") await prepareEpicCheckout(project, plan, delivery.target);
    } else if (plan.type === "change") {
        const { branch } = await ensurePlanBranch({
            projectRoot: project.root,
            planId: plan.id,
            planName: plan.name,
            sourceBranch: await projectGit.startingBranch(cwd),
        });
        await projectGit.useWorktreeBranch(project, plan.id, branch);
    }
}

export async function submitPlanForReview({
    toolCallId,
    edits,
    hostedSession,
    cwd = hostedSession.cwd,
    triageMeta,
    agentName,
    intent = "submit",
    signal,
    onUpdate,
}: PlanReviewSubmission): Promise<PlanReviewToolResult> {
    const displayAgentName = agentName ?? "planner";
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
    const selected = edits.id
        ? await plans.getById(edits.id)
        : agentName === "product-planner"
          ? await plans.beginProductDraft(edits, undefined, cwd)
          : await plans.write(edits, undefined, cwd);
    const writerOwner = `${displayAgentName} Session ${identity?.runwieldSessionId || "review"}`;
    const retained = hostedSession.getPlanningWriter?.(project.id, selected.id);
    try {
        const review = async (writer: PlanWriter) => {
            signal?.throwIfAborted();
            capability?.assertLive();
            const isProductTypeConversion =
                Boolean(selected.productOrigin || selected.product) &&
                edits.type !== undefined &&
                edits.type !== selected.type;
            const writeEdits = isProductTypeConversion ? { ...edits, type: undefined } : edits;
            const needsTechnicalSubmission = (candidate: typeof selected) =>
                intent === "submit" &&
                (candidate.productOrigin || candidate.product) &&
                !isProductReviewSession(candidate, agentName ?? "") &&
                agentName !== "product-planner" &&
                (candidate.product?.phase !== "submitted" || isProductTypeConversion);
            const liveTurnId = hostedSession.getActiveTurnId?.()?.trim() || "";
            const liveAgentName = hostedSession.getActiveAgentInfo?.()?.agentName?.trim() || "";
            const checkTrustedTechnicalTurn = (): { agentName: "planner" | "architect"; turnId: string } => {
                if (!agentName || (agentName !== "planner" && agentName !== "architect")) {
                    throw new Error("Technical submission requires an explicit Planner or Architect agent.");
                }
                if (!liveTurnId || liveAgentName !== agentName) {
                    throw new Error(
                        "Technical submission requires the chosen Agent's live turn; start a live planning turn before submitting.",
                    );
                }
                return { agentName, turnId: liveTurnId };
            };
            if (
                needsTechnicalSubmission(selected) ||
                (edits.id &&
                    hasPlanEdits(writeEdits) &&
                    (selected.productOrigin || selected.product) &&
                    !isProductReviewSession(selected, agentName ?? "") &&
                    agentName !== "product-planner")
            ) {
                checkTrustedTechnicalTurn();
            }
            let plan =
                edits.id && hasPlanEdits(writeEdits)
                    ? await plans.write(writeEdits, writer)
                    : await plans.checkWriter(writer, edits.expectedHash);
            assertPlanningWrite(plan.state);
            if (needsTechnicalSubmission(plan)) {
                const trusted = checkTrustedTechnicalTurn();
                plan = await plans.submitTechnicalPlan({
                    id: plan.id,
                    writer,
                    expectedRevision: planRevision(plan),
                    agentName: trusted.agentName,
                    turnId: trusted.turnId,
                    trustedSubmissionTurn: true,
                    ...(isProductTypeConversion && (edits.type === "change" || edits.type === "epic")
                        ? { targetType: edits.type }
                        : {}),
                });
            }
            if (plan.state.status === PlanStatuses.DRAFT) {
                try {
                    const claimed = await claimPlanningCheckout(project, cwd, plan.id);
                    if (claimed && intent === "submit" && agentName !== "product-planner")
                        await assignReviewBranch(project, plan, cwd);
                } catch (error) {
                    if (edits.id || intent !== "submit") throw error;
                    const retry = JSON.stringify({ id: plan.id, mode: "review" });
                    const reason = error instanceof Error ? error.message : String(error);
                    throw new Error(
                        `Draft "${plan.name}" was saved, but review did not open. ${reason}\nAfter resolving the error, retry with write_plan(${retry}).`,
                        { cause: error },
                    );
                }
            }
            const children = await sequenceChildren(plans, plan);
            if (plan.type === "sequence" && !children.length)
                return textResult(`Write the child Plans before reviewing "${plan.name}".`);
            return withSequenceWriters(plans, children, writer, writerOwner, confirm, async (writers) => {
                capability?.assertLive();
                signal?.throwIfAborted();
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
                    planTitle: planTitle(plan.body, plan.name),
                    triageMeta: meta,
                    planPath: `plan:${plan.id}`,
                };
                let outcome: PlanReviewEventPayload;
                let approved: boolean | undefined;
                let conversationTurn = false;
                let approvalAction: string | undefined;
                let text: string;

                while (true) {
                    let snapshot = await capturePlanReview(plans, plan.id, project);
                    const reviewed = await requestRecoverablePlanReview({
                        requestReview: async () => {
                            snapshot = await capturePlanReview(plans, plan.id, project);
                            const review = reviewRequest(snapshot, displayAgentName, project.root, meta);
                            return decodePlanReview(
                                await request({
                                    type: RuntimeInteractionTypes.PLAN_REVIEW,
                                    toolCallId,
                                    prompt: `Review plan "${plan.name}"`,
                                    _meta: {
                                        ...review,
                                        refreshPlanReview: async () =>
                                            reviewRequest(
                                                await capturePlanReview(plans, plan.id, project),
                                                displayAgentName,
                                                project.root,
                                                meta,
                                            ),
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
                            if (current.version.documentRevision === answer.documentRevision) snapshot = current;
                        }
                        if (conversationTurn) {
                            if (
                                answer.plan !== undefined ||
                                answer.sequenceDecision?.documents?.some(({ plan }) => plan !== undefined)
                            ) {
                                const saved = await saveReviewDecision(
                                    plans,
                                    snapshot,
                                    { ...answer, approved: undefined },
                                    writers,
                                );
                                details.planTitle = planTitle(saved.body, saved.name);
                            }
                            outcome = {
                                outcome: "conversation",
                                planName: plan.name,
                                triageMeta: meta,
                                feedback,
                                images: answer.images,
                                ...(answer.prototypeAnnotations?.length
                                    ? { prototypeAnnotations: [...answer.prototypeAnnotations] }
                                    : {}),
                            };
                            text = buildPlanConversationRequest({
                                planName: plan.name,
                                feedback,
                                prototypeAnnotations: answer.prototypeAnnotations,
                            });
                            break;
                        }
                        const accepted = await saveReviewDecision(plans, snapshot, answer, writers);
                        details.planTitle = planTitle(accepted.body, accepted.name);
                        if (approved) {
                            const isProductAccept =
                                answer.approvalAction === "product_continue" ||
                                answer.approvalAction === "product_save";
                            if (!isProductAccept && !answer.committedPlanReview) {
                                capability?.recordLastPlanReview?.({
                                    planId: accepted.id,
                                    planName: accepted.name,
                                    planningAgentName: displayAgentName,
                                    submission: reviewAnswerReference(snapshot, answer),
                                    ...(hostedSession.localInputSurface === "workspace" && {
                                        workspaceSubmission: true,
                                    }),
                                });
                            }
                            outcome = isProductAccept
                                ? await productReviewOutcome(plans, accepted, answer, triageMeta)
                                : await approvedPlanOutcome(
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
                                      : outcome.outcome === "product_accepted_continue"
                                        ? `Product agreement accepted for "${accepted.name}". Handing off to ${outcome.productDestination}.`
                                        : outcome.outcome === "product_accepted_saved"
                                          ? `Product agreement accepted and saved as draft for "${accepted.name}".`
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
                    [
                        "approved_execute",
                        "approved_decompose",
                        "product_accepted_continue",
                        "product_accepted_saved",
                        "saved",
                        "canceled",
                    ].includes(outcome.outcome),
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
                if (
                    result.details?.outcome === "feedback" ||
                    result.details?.outcome === "conversation" ||
                    result.details?.outcome === "product_accepted_continue"
                )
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
