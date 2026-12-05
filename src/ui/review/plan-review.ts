import { checkoutPlanReview } from "@runwield/plans/checkout-plan-review";
import { checkoutWorkflowPreparation } from "@runwield/plans/checkout-workflow-preparation";
import type { SequenceReviewDecision } from "@runwield/plans/lifecycle";
import { openPlanLifecycleForCheckout } from "../../plan-store/index.ts";
import {
    planReviewDocumentRevision,
    preparePlanReviewVersion,
    prepareSequenceReviewVersion,
    refreshPlanReviewVersion,
    validatePlanReviewSequence,
} from "@runwield/plans/retained-plan-review";
import { checkoutPlanAccess } from "@runwield/plans/checkout-access";
import type { PlanReviewApproval, PlanReviewVersion, SequenceReviewPresentation } from "@runwield/plans/lifecycle";
import { type LoadedReviewImage, loadReviewFeedbackImages } from "@runwield/plans/review-images";
import type { ReviewAnnotationInput, ReviewImageInput } from "@runwield/plans/lifecycle";
/**
 * @module ui/review/plan-review
 * Browser plan-review consumer used by the terminal runtime adapter.
 *
 * Launches the review UI through review-launcher.js so a future Workspace-hosted
 * The browser surface is isolated here so core only requests a review.
 */

import { isAnsweredPlanReview } from "../../shared/workflow/plan-review-recovery.ts";
import { startPlanReviewSurface } from "./review-launcher.ts";
import type { PlanFrontMatter } from "@runwield/plans";
import type { ReviewConversation, ReviewServerOutput } from "@runwield/session-runtime/interactions";
import type { PlanApprovalAction } from "@runwield/plans/lifecycle";
import type { BrowserPort } from "../../shared/browser-port.ts";
import type { ReviewDecision } from "../workspace/routes/api/review-handlers.ts";

interface PlanReviewDecision extends SequenceReviewDecision {
    approved?: boolean;
    canceled?: boolean;
    exit?: boolean;
    _cancelled?: boolean;
    feedback?: string;
    approvalAction?: PlanApprovalAction;
    plan?: string;
    savedPath?: string;
    executionAgent?: "engineer" | "frontend-engineer";
    collaborationRecommendation?: "autonomous" | "pair";
    images?: ReviewImageInput[];
    globalAttachments?: ReviewImageInput[];
    annotations?: ReviewAnnotationInput[];
    codeAnnotations?: ReviewAnnotationInput[];
    conversationTurn?: boolean;
}

interface PlanReviewRecoveryRequired {
    message: string;
}

export interface PlanReviewResult {
    [key: string]:
        | string
        | boolean
        | PlanApprovalAction
        | PlanReviewApproval
        | SequenceReviewDecision
        | LoadedReviewImage[]
        | PlanReviewRecoveryRequired
        | undefined;
    sequenceDecision?: SequenceReviewDecision;
    conversationTurn?: boolean;
    approved: boolean;
    canceled?: boolean;
    cancellationReason?: string;
    feedback?: string;
    approvalAction?: PlanApprovalAction;
    planAttrs?: PlanReviewApproval;
    revision?: string;
    documentRevision?: string;
    savedPath?: string;
    images?: LoadedReviewImage[];
    recoveryRequired?: PlanReviewRecoveryRequired;
}

interface ReviewSurfaceReady {
    url: string;
    opened: boolean;
}

interface SubmitPlanForReviewOptions {
    sequenceDocuments?: SequenceReviewPresentation[];
    displayedVersion?: PlanReviewVersion;
    cwd: string;
    planName: string;
    planPath: string;
    previousPlan?: string;
    planVersions?: Array<{ plan: string; timestamp: string }>;
    reviewConversation?: ReviewConversation;
    agentLabel?: string;
    triageMeta?: Partial<PlanFrontMatter>;
    onOutput?(output: ReviewServerOutput): void;
    onSurfaceReady?(surface: ReviewSurfaceReady): void;
    signal?: AbortSignal;
    browser: BrowserPort;
}

// ─── Main Function ────────────────────────────────────────────────────

/**
 * Submit a plan for interactive review via the browser review surface.
 */
export async function submitPlanForReview(options: SubmitPlanForReviewOptions): Promise<PlanReviewResult> {
    return await checkoutPlanAccess.withWorkflow(options.cwd, options.planName, () =>
        submitPlanForReviewInScope(options),
    );
}
async function submitPlanForReviewInScope({
    cwd,
    sequenceDocuments,
    displayedVersion,
    planName,
    planPath,
    previousPlan,
    planVersions,
    reviewConversation,
    agentLabel,
    triageMeta,
    onOutput,
    onSurfaceReady,
    signal,
    browser,
}: SubmitPlanForReviewOptions): Promise<PlanReviewResult> {
    await checkoutWorkflowPreparation.prepareWorkflow(cwd, planName);
    const preparation = { triage: triageMeta, renderMarkdown: true };
    const individual = sequenceDocuments
        ? undefined
        : await preparePlanReviewVersion(cwd, planName, planPath, preparation);
    const sequenceVersion = sequenceDocuments
        ? (displayedVersion ?? (await prepareSequenceReviewVersion(cwd, planName, sequenceDocuments)))
        : undefined;
    const initialVersion = sequenceVersion ?? individual!.displayedVersion;
    const acceptedVersions = new WeakMap<ReviewDecision, PlanReviewVersion>();
    const bindDecision = (version: PlanReviewVersion) => async (decision: ReviewDecision) => {
        if (!decision.exit) {
            if (sequenceVersion) await validatePlanReviewSequence(cwd, version, decision);
            const documentRevision = planReviewDocumentRevision(version);
            const current = await refreshPlanReviewVersion(cwd, version, {
                ...preparation,
                legacyDocumentRevision: documentRevision,
            });
            if (current.documentRevision !== documentRevision)
                throw new Error("Plan documents changed. Refresh the review; your draft was kept.");
        }
        acceptedVersions.set(decision, version);
    };
    const server = await startPlanReviewSurface<PlanReviewDecision>({
        cwd,
        plan: individual?.markdown ?? sequenceDocuments![0].plan,
        sequenceDocuments,
        planPath,
        previousPlan,
        planVersions,
        reviewConversation,
        agentLabel,
        browser,
        onOutput,
        onSurfaceReady,
        documentRevision: planReviewDocumentRevision(initialVersion),
        onDecision: bindDecision(initialVersion),
        refreshPlanReview: async () => {
            const { displayedVersion: refreshed, ...source } = await refreshPlanReviewVersion(
                cwd,
                initialVersion,
                preparation,
            );
            source.sequenceDocuments?.forEach((document) => {
                document.planVersions = sequenceDocuments?.find(
                    (prior) => prior.planId === document.planId,
                )?.planVersions;
            });
            return { ...source, planRevision: refreshed.revision, onDecision: bindDecision(refreshed) };
        },
    });

    let keepSurfaceOpen = false;
    try {
        const canceled = new Promise<PlanReviewDecision>((resolveCanceled) => {
            if (signal?.aborted) {
                resolveCanceled({ _cancelled: true });
                return;
            }
            signal?.addEventListener("abort", () => resolveCanceled({ _cancelled: true }), { once: true });
        });
        const decision: PlanReviewDecision = await (signal
            ? Promise.race([server.waitForDecision(), canceled])
            : server.waitForDecision());
        keepSurfaceOpen = decision.conversationTurn === true;

        // Handle cancellation triggered from the TUI or review timeout/exit before
        // writing edited review content or recording Plan Review lifecycle events.
        if (decision._cancelled) {
            return {
                approved: false,
                canceled: true,
                feedback: "Cancelled by user (Esc)",
                cancellationReason: "abort_signal",
            };
        }
        if (decision?.canceled || decision?.exit) {
            return {
                approved: false,
                canceled: true,
                feedback: typeof decision.feedback === "string" ? decision.feedback : "",
                cancellationReason: decision.exit ? "review_exit" : "review_canceled",
            };
        }
        if (!isAnsweredPlanReview(decision)) {
            return {
                approved: false,
                feedback: typeof decision?.feedback === "string" ? decision.feedback : "",
                cancellationReason: "malformed_review_response",
            };
        }

        const version = acceptedVersions.get(decision);
        if (!version) throw new Error("Plan review decision did not retain its displayed revision.");
        if (sequenceDocuments) {
            // Return the exact displayed answer so Plans can commit the whole review and its Run handoff.
            return {
                approved: decision.approved === true,
                approvalAction: decision.approvalAction,
                feedback: decision.feedback,
                sequenceDecision: decision,
                documentRevision: planReviewDocumentRevision(version),
                ...(decision.conversationTurn === true && { conversationTurn: true }),
            };
        }
        const lifecycle = openPlanLifecycleForCheckout(cwd);
        if (!lifecycle) throw new Error("The review Project is no longer available.");
        const actionResult = decision.conversationTurn
            ? await checkoutPlanReview.converse(cwd, version, decision)
            : await lifecycle.applyEvent(version.planId, {
                  ...decision,
                  event: decision.approved === true ? "review_approved" : "review_feedback",
                  displayedVersion: version,
              });

        const images = await loadReviewFeedbackImages(decision, cwd);
        return {
            ...actionResult,
            ...(decision.conversationTurn === true && { conversationTurn: true }),
            ...(decision.savedPath && { savedPath: decision.savedPath }),
            ...(images.length > 0 && { images }),
        };
    } finally {
        // Conversation turns keep the token page alive for the agent's next Plan revision.
        if (!keepSurfaceOpen) await server.stop();
    }
}
