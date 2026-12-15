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
    | "planPath"
    | "previousPlan"
    | "reviewConversation"
    | "agentLabel"
    | "triageMeta"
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
    changed,
    sequenceDocuments,
    planPath,
    previousPlan,
    reviewConversation,
    agentLabel,
    triageMeta,
    onOutput,
    onSurfaceReady,
    signal,
    browser,
}: SubmitPlanForReviewOptions): Promise<PlanReviewResult> {
    if (signal?.aborted) return canceledBySignal();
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
        reviewConversation,
        agentLabel,
        browser,
        onOutput,
        onSurfaceReady,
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
        if (!(changed && decision.approved === false) && !isAnsweredPlanReview(decision)) {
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
        const { approved, approvalAction, conversationTurn, feedback, documentRevision, savedPath, annotations } =
            decision;
        const plan = decision.plan === planContent ? undefined : decision.plan;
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
