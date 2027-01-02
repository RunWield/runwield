/** Review decision transport for Workspace-hosted review surfaces. */

import { toolRegistry } from "@runwield/tools";
import { readPlanApprovalAction } from "../../plan-approval.ts";
import type {
    CodeReviewAnnotation,
    ProductReviewDestination,
    ProductReviewMetadata,
    SequenceReviewDecision,
    SequenceReviewPresentation,
} from "@runwield/session-runtime/interactions";
import type { TriageMeta } from "@runwield/workflow/state";
import type { PlanQuestionAnswer } from "../../react/plan-questions.ts";

import type { PrototypeHandoffAnnotation } from "../../react/plan-review-prototypes.ts";

interface ReviewImageInput {
    path: string;
    name: string;
}

interface ReviewImageDecision {
    annotations?: CodeReviewAnnotation[];
    images?: ReviewImageInput[];
    globalAttachments?: ReviewImageInput[];
}

export interface ReviewExecutionPolicy {
    executionAgent?: "engineer" | "frontend-engineer";
    collaborationRecommendation?: "autonomous" | "pair";
}

export interface ReviewDecisionFields {
    documentRevision?: string;
    plan?: string;
    questionAnswers?: PlanQuestionAnswer[];
    savedPath?: string;
    agentSwitch?: string;
    permissionMode?: string;
    reviewAction?: string;
    conversationTurn?: boolean;
    exit?: boolean;
    canceled?: boolean;
    prototypeAnnotations?: PrototypeHandoffAnnotation[];
}

export type ReviewDecision = SequenceReviewDecision &
    ReviewImageDecision &
    ReviewExecutionPolicy &
    ReviewDecisionFields;

export interface ReviewPlanSave {
    enabled?: boolean;
    path?: string;
}

export interface ReviewRequestFields {
    approved?: boolean;
    executionAgent?: string;
    collaborationRecommendation?: string;
    reviewRevision?: number;
    approvalAction?: string;
    productDestination?: string;
    reviewType?: "plan" | "code";
    planSave?: ReviewPlanSave;
}

export type ReviewRequestBody = Omit<
    ReviewDecision,
    "executionAgent" | "collaborationRecommendation" | "approvalAction" | "productDestination" | "approved"
> &
    ReviewRequestFields;

export interface ReviewPayload {
    documentRevision?: string;
    reviewRevision?: number;
    classification?: string;
    reviewKind?: "product_plan" | "plan_written";
    productReview?: ProductReviewMetadata;
    frontmatter?: Pick<TriageMeta, "classification" | "delivery">;
    sequenceDocuments?: Omit<SequenceReviewPresentation, "body">[];
}

export interface ReviewRequestState {
    reviewType?: "plan" | "code";
    cwd: string;
    reviewToken?: string;
    reviewPayload?: ReviewPayload;
    onDecision?: ReviewDecisionSink;
    keepConversationTurns?: boolean;
}

export interface ReviewDecisionReceipt {
    /** Core-created durable operation identity. */
    operationId: string;
    workflowId: string;
    actionId: string;
    attemptId: string;
    generation: string;
    /** Candidate-bound validation decision identity. */
    decisionKey: string;
}

export type ReviewDecisionSink = (decision: ReviewDecision) => Promise<void | ReviewDecisionReceipt>;

export interface ReviewRequestContext {
    req: Request;
    request?: Request;
    state?: ReviewRequestState;
}

export type ReviewDecisionResolver = (decision: ReviewDecision) => void;
export type ReviewDecisionFactory = (body: ReviewRequestBody) => ReviewDecision | Response;

export interface ReviewDecisionPending {
    resolve: ReviewDecisionResolver;
    promise: Promise<ReviewDecision>;
}

const reviewDecisions = new Map<string, ReviewDecisionPending>();

export function registerReviewDecisionPromise(token: string): ReviewDecisionPending {
    unregisterReviewDecision(token);

    let resolveDecision: ReviewDecisionResolver = () => {};

    const promise = new Promise<ReviewDecision>((resolve) => {
        resolveDecision = resolve;
    });
    reviewDecisions.set(token, { resolve: resolveDecision, promise });
    return { resolve: resolveDecision, promise };
}

export function resolveReviewDecision(token: string, decision: ReviewDecision): boolean {
    const entry = reviewDecisions.get(token);
    if (!entry) return false;
    reviewDecisions.delete(token);
    entry.resolve(decision);
    return true;
}

export function unregisterReviewDecision(token: string) {
    const entry = reviewDecisions.get(token);
    if (!entry) return;
    reviewDecisions.delete(token);
}

export async function reviewDecisionApi(ctx: ReviewRequestContext) {
    return await resolveFromRequest(ctx, (body) => {
        const approvalAction = readPlanApprovalAction(body.approvalAction);
        const isProductReview = Boolean(ctx.state?.reviewPayload?.productReview?.isProductReview);
        const isProductAction = approvalAction === "product_continue" || approvalAction === "product_save";
        if (isProductReview && !isProductAction) {
            return jsonError(
                "invalid_product_action",
                'Product review requires "product_continue" or "product_save".',
                400,
            );
        }
        let productDestination: ProductReviewDestination | undefined;
        if (isProductAction) {
            if (body.productDestination !== "planner" && body.productDestination !== "architect") {
                return jsonError(
                    "invalid_product_destination",
                    'Choose "planner" or "architect" as the technical destination.',
                    400,
                );
            }
            productDestination = body.productDestination;
        }
        const executionPolicy =
            isProductAction || ctx.state?.reviewPayload?.sequenceDocuments
                ? {}
                : validateApprovedExecutionPolicy(body, ctx.state?.reviewPayload);
        if (executionPolicy instanceof Response) return executionPolicy;
        return {
            approved: true,
            ...(Array.isArray(body.questionAnswers) && {
                questionAnswers: body.questionAnswers.filter(
                    (answer) =>
                        answer &&
                        typeof answer.id === "string" &&
                        (typeof answer.value === "boolean" || typeof answer.value === "string"),
                ),
            }),
            feedback: typeof body.feedback === "string" ? body.feedback : undefined,
            annotations: Array.isArray(body.annotations) ? body.annotations : [],
            ...reviewPrototypeDecisionFields(body),
            ...reviewImageDecisionFields(body),
            plan: typeof body.plan === "string" ? body.plan : undefined,
            savedPath: readPlanSavePath(body.planSave),
            approvalAction,
            ...(productDestination && { productDestination }),
            ...executionPolicy,
            agentSwitch: typeof body.agentSwitch === "string" ? body.agentSwitch : undefined,
            permissionMode: typeof body.permissionMode === "string" ? body.permissionMode : undefined,
        };
    });
}

export async function reviewDenyApi(ctx: ReviewRequestContext) {
    return await resolveFromRequest(ctx, (body) => ({
        approved: false,
        ...(body.conversationTurn === true && { conversationTurn: true }),
        feedback: typeof body.feedback === "string" ? body.feedback : "",
        annotations: Array.isArray(body.annotations) ? body.annotations : [],
        ...reviewPrototypeDecisionFields(body),
        ...reviewImageDecisionFields(body),
        plan: typeof body.plan === "string" ? body.plan : undefined,
        savedPath: readPlanSavePath(body.planSave),
    }));
}

export async function reviewFeedbackApi(ctx: ReviewRequestContext) {
    return await resolveFromRequest(ctx, (body) => ({
        approved: body.approved === true,
        ...(["post_comments", "approve_pr", "approve_commit"].includes(String(body.reviewAction)) && {
            reviewAction: body.reviewAction,
        }),
        feedback: typeof body.feedback === "string" ? body.feedback : "",
        annotations: Array.isArray(body.annotations) ? body.annotations : [],
        ...reviewPrototypeDecisionFields(body),
        ...reviewImageDecisionFields(body),
        agentSwitch: typeof body.agentSwitch === "string" ? body.agentSwitch : undefined,
    }));
}

function reviewPrototypeDecisionFields(body: ReviewRequestBody) {
    if (!Array.isArray(body.prototypeAnnotations) || !body.prototypeAnnotations.length) return {};
    const valid = body.prototypeAnnotations.filter(
        (item): item is PrototypeHandoffAnnotation =>
            Boolean(item) &&
            typeof item === "object" &&
            Boolean(item.prototypeRef) &&
            ((typeof item.prototypeRef.planId === "string" && item.prototypeRef.planId.trim().length > 0) ||
                (typeof item.prototypeRef.sessionId === "string" && item.prototypeRef.sessionId.trim().length > 0)) &&
            typeof item.prototypeRef.prototypeId === "string" &&
            typeof item.prototypeRef.revisionId === "string",
    );
    return valid.length > 0 ? { prototypeAnnotations: valid } : {};
}

function reviewImageDecisionFields(body: ReviewRequestBody) {
    const globalAttachments = readImageAttachments(body.globalAttachments);
    const images = collectImageAttachments(body);
    return {
        ...(globalAttachments.length > 0 && { globalAttachments }),
        ...(images.length > 0 && { images }),
    };
}

function collectImageAttachments(body: ReviewRequestBody) {
    const candidates = [
        ...readImageAttachments(body.globalAttachments),
        ...(Array.isArray(body.annotations) ? body.annotations.flatMap(readAnnotationImageAttachments) : []),
    ];
    const seen = new Set();
    return candidates.filter((image) => {
        if (seen.has(image.path)) return false;
        seen.add(image.path);
        return true;
    });
}

function readAnnotationImageAttachments(annotation: CodeReviewAnnotation) {
    return readImageAttachments(annotation?.images);
}

function readImageAttachments(value: CodeReviewAnnotation[string] | ReviewImageInput[]) {
    if (!Array.isArray(value)) return [];
    return value.flatMap((image) => {
        if (!image || typeof image !== "object" || Array.isArray(image)) return [];
        const path = typeof image?.path === "string" ? image.path.trim() : "";
        if (!path) return [];
        const name = typeof image?.name === "string" && image.name.trim() ? image.name.trim() : "image";
        return [{ path, name }];
    });
}

export async function reviewExitApi(ctx: ReviewRequestContext) {
    return await resolveFromRequest(ctx, (body) => {
        if (body.reviewType === "plan") {
            return { approved: false, feedback: "", exit: true };
        }
        return {
            approved: false,
            feedback: "",
            annotations: [],
            exit: true,
        };
    });
}

async function resolveFromRequest(ctx: ReviewRequestContext, createDecision: ReviewDecisionFactory) {
    const token = reviewToken(ctx.request || ctx.req);
    if (!token) return jsonError("missing_token", "Review token required.", 401);
    const expectedToken = ctx.state?.reviewToken;
    if (expectedToken && token !== expectedToken) return jsonError("invalid_token", "Invalid review token.", 401);
    if (!reviewDecisions.has(token)) return jsonError("review_not_found", "Review expired or completed.", 404);

    let body: ReviewRequestBody = {};
    try {
        body = await (ctx.request || ctx.req).json();
    } catch {
        body = {};
    }

    const documentRevision = ctx.state?.reviewPayload?.documentRevision;
    if (documentRevision && body.documentRevision !== documentRevision)
        return jsonError("stale_plan_review", "Plan documents changed. Refresh the review; your draft was kept.", 409);
    const expectedRevision = ctx.state?.reviewPayload?.reviewRevision;
    if (expectedRevision !== undefined && body?.reviewRevision !== expectedRevision) {
        return jsonError(
            ctx.state?.reviewType === "code" ? "stale_code_review" : "stale_sequence_review",
            "This browser page shows a superseded review revision. Reload it.",
            409,
        );
    }
    const decision = createDecision(body || {});
    if (decision instanceof Response) return decision;
    if (documentRevision) decision.documentRevision = documentRevision;
    if (ctx.state?.reviewPayload?.sequenceDocuments && !decision.exit) {
        const expected = ctx.state.reviewPayload.sequenceDocuments;
        if (
            !Array.isArray(body.documents) ||
            expected.length !== body.documents.length ||
            expected.some((document, index) => body.documents?.[index]?.planId !== document.planId)
        ) {
            return jsonError("invalid_sequence_review", "The answer must include every displayed Plan in order.", 400);
        }
        decision.documents = body.documents;
    }

    let receipt: void | ReviewDecisionReceipt = undefined;
    if (ctx.state?.onDecision) {
        try {
            receipt = await ctx.state.onDecision(decision);
        } catch (error) {
            return jsonError(
                ctx.state.reviewType === "code" ? "stale_code_review" : "stale_sequence_review",
                error instanceof Error ? error.message : String(error),
                409,
            );
        }
    }
    if (!(decision.conversationTurn && ctx.state?.keepConversationTurns) && !resolveReviewDecision(token, decision)) {
        return jsonError("review_not_found", "Review expired or completed.", 404);
    }
    return Response.json({ ok: true, ...receipt }, { headers: { "cache-control": "no-store" } });
}

function validateApprovedExecutionPolicy(
    body: ReviewRequestBody,
    reviewPayload?: ReviewPayload,
): ReviewExecutionPolicy | Response {
    const hasAgent = Object.hasOwn(body, "executionAgent");
    const hasRecommendation = Object.hasOwn(body, "collaborationRecommendation");
    if (!hasAgent && !hasRecommendation) return {};
    if (!hasAgent || !hasRecommendation) {
        return jsonError(
            "invalid_execution_policy",
            "Approval must include both executionAgent and collaborationRecommendation.",
            400,
        );
    }

    const classification = trustedReviewClassification(reviewPayload);
    if (!classification) {
        return jsonError("invalid_classification", "The review Plan classification is unsupported.", 400);
    }
    if (classification === "PROJECT") {
        return jsonError(
            "project_execution_policy",
            "PROJECT Epics are non-executable and cannot approve execution policy fields.",
            400,
        );
    }

    const executionAgent = body.executionAgent;
    if (executionAgent !== "engineer" && executionAgent !== "frontend-engineer") {
        return jsonError(
            "invalid_execution_agent",
            `Invalid executionAgent: ${String(
                body.executionAgent,
            )}. Supported values are engineer and frontend-engineer.`,
            400,
        );
    }
    const collaborationRecommendation = body.collaborationRecommendation;
    if (collaborationRecommendation !== "autonomous" && collaborationRecommendation !== "pair") {
        return jsonError(
            "invalid_collaboration_recommendation",
            `Invalid collaborationRecommendation: ${String(
                body.collaborationRecommendation,
            )}. Supported values are autonomous and pair.`,
            400,
        );
    }
    return { executionAgent, collaborationRecommendation };
}

function trustedReviewClassification(reviewPayload?: ReviewPayload) {
    const classification =
        typeof reviewPayload?.classification === "string"
            ? reviewPayload.classification
            : typeof reviewPayload?.frontmatter?.classification === "string"
              ? reviewPayload.frontmatter.classification
              : "PLANNED_CHANGE";
    if (toolRegistry.get("triage_report").hasRetiredRoutingIntent(undefined, classification)) return null;
    if (classification === "QUICK_FIX" || classification === "PROJECT") return classification;
    return "PLANNED_CHANGE";
}

function readPlanSavePath(planSave?: ReviewPlanSave) {
    if (!planSave || typeof planSave !== "object") return undefined;
    if (planSave.enabled === false) return undefined;
    return typeof planSave.path === "string" ? planSave.path : undefined;
}

function reviewToken(request: Request) {
    const url = new URL(request.url);
    return request.headers.get("x-runwield-review-token") || url.searchParams.get("token") || "";
}

function jsonError(error: string, message: string, status: number) {
    return Response.json({ error, message, status }, { status, headers: { "cache-control": "no-store" } });
}
