import type { BrowserPort } from "@runwield/resources/browser";
import type {
    RuntimeInteractionRequestMetadata,
    RuntimeInteractionResponseMetadata,
    RuntimeInteractionSurface,
} from "@runwield/session-runtime/interactions";
import { isAnsweredPlanReview } from "@runwield/session-runtime/plan-review-recovery";
import { startPlanReviewSurface } from "./review-launcher.ts";
import type { ReviewDecision } from "./routes/api/review-handlers.ts";
import { loadReviewFeedbackImages } from "./routes/api/review-image-handlers.ts";

export interface PlanReviewResult extends RuntimeInteractionResponseMetadata {
    approved: boolean;
}

interface SubmitPlanForReviewOptions extends Pick<
    RuntimeInteractionRequestMetadata,
    | "sequenceDocuments"
    | "displayedVersion"
    | "refreshPlanReview"
    | "planPath"
    | "previousPlan"
    | "reviewConversation"
    | "agentLabel"
    | "triageMeta"
    | "prototypes"
    | "reviewKind"
    | "productReview"
    | "onOutput"
> {
    cwd: string;
    planId: string;
    planName: string;
    planContent: string;
    expectedRevision: string;
    changed?: boolean;
    onSurfaceReady?(surface: RuntimeInteractionSurface): void | Promise<void>;
    signal?: AbortSignal;
    browser: BrowserPort;
}

export async function submitPlanForReview({
    cwd,
    planId,
    planName,
    planContent,
    expectedRevision,
    displayedVersion,
    refreshPlanReview,
    changed,
    sequenceDocuments,
    planPath,
    previousPlan,
    reviewConversation,
    agentLabel,
    triageMeta,
    prototypes,
    reviewKind,
    productReview,
    onOutput,
    onSurfaceReady,
    signal,
    browser,
}: SubmitPlanForReviewOptions): Promise<PlanReviewResult> {
    if (signal?.aborted) return canceledBySignal();
    let reviewedBody = planContent;
    let reviewedChange = changed;
    const checkDecision =
        refreshPlanReview &&
        (async (decision: ReviewDecision) => {
            if (decision.exit || decision.canceled) return;
            const current = await refreshPlanReview();
            if (current.displayedVersion?.documentRevision !== decision.documentRevision)
                throw new Error("The Plan changed. Reload the review and read the current text.");
            reviewedChange = current.changed;
        });
    const server = await startPlanReviewSurface<ReviewDecision>({
        cwd,
        planId,
        planName,
        plan: planContent,
        sequenceDocuments,
        planPath,
        previousPlan,
        changed,
        frontmatter: triageMeta,
        prototypes,
        reviewKind,
        productReview,
        reviewConversation,
        agentLabel,
        browser,
        onOutput,
        onSurfaceReady,
        onDecision: checkDecision,
        refreshPlanReview:
            refreshPlanReview &&
            checkDecision &&
            (async () => {
                const latest = await refreshPlanReview();
                // Only a page refresh replaces the text shown to the user. A later disk check
                // can have the same approval hash and different line wrapping.
                reviewedBody = latest.planContent ?? planContent;
                return {
                    plan: latest.planContent ?? planContent,
                    planPath: latest.planPath,
                    previousPlan: latest.previousPlan,
                    changed: latest.changed,
                    frontmatter: latest.triageMeta ?? {},
                    documentRevision: latest.displayedVersion?.documentRevision ?? expectedRevision,
                    sequenceDocuments: latest.sequenceDocuments,
                    prototypes: latest.prototypes,
                    reviewKind: latest.reviewKind,
                    productReview: latest.productReview,
                    onDecision: checkDecision,
                };
            }),
        documentRevision: displayedVersion?.documentRevision ?? expectedRevision,
    });

    let keepSurfaceOpen = false;
    const aborted = Promise.withResolvers<null>();
    const onAbort = () => aborted.resolve(null);
    signal?.addEventListener("abort", onAbort, { once: true });
    try {
        if (signal?.aborted) return canceledBySignal();
        const decision = await Promise.race([server.waitForDecision(), aborted.promise]);
        if (!decision) return canceledBySignal();
        if (decision.canceled || decision.exit) {
            return {
                approved: false,
                canceled: true,
                feedback: decision.feedback ?? "",
                cancellationReason: decision.exit ? "review_exit" : "review_canceled",
            };
        }
        if (!(reviewedChange && decision.approved === false) && !isAnsweredPlanReview(decision)) {
            return {
                approved: false,
                feedback: decision.feedback ?? "",
                cancellationReason: "malformed_review_response",
            };
        }
        const images = await loadReviewFeedbackImages(cwd, [
            ...(decision.images ?? []),
            ...(decision.documents ?? []).flatMap((document) => document.globalAttachments ?? []),
        ]);
        keepSurfaceOpen = decision.conversationTurn === true;
        const {
            approved,
            approvalAction,
            productDestination,
            conversationTurn,
            feedback,
            documentRevision,
            savedPath,
            annotations,
        } = decision;
        const plan = decision.plan === reviewedBody ? undefined : decision.plan;
        const planAttrs =
            decision.executionAgent && decision.collaborationRecommendation
                ? {
                      executionAgent: decision.executionAgent,
                      collaborationRecommendation: decision.collaborationRecommendation,
                  }
                : undefined;
        return {
            approved: approved === true,
            approvalAction,
            ...(productDestination && { productDestination }),
            conversationTurn,
            feedback,
            documentRevision,
            savedPath,
            annotations,
            plan,
            planAttrs,
            ...(images.length && { images }),
            ...(sequenceDocuments && { sequenceDecision: decision }),
        };
    } finally {
        signal?.removeEventListener("abort", onAbort);
        if (!keepSurfaceOpen) await server.stop();
    }
}

function canceledBySignal(): PlanReviewResult {
    return {
        approved: false,
        canceled: true,
        feedback: "Cancelled by user (Esc)",
        cancellationReason: "abort_signal",
    };
}
