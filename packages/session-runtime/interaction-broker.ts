import { emitHostedSessionRuntimeEvent, type HostedSessionEventPublisher } from "./event-publication.ts";
import { RuntimeEventTypes, type NotificationSurface } from "./events.ts";
import {
    InteractionPresenterUnavailableError,
    RuntimeInteractionOutcomes,
    RuntimeInteractionTypes,
} from "./interactions.ts";

import type { ReviewAnswerReference } from "@runwield/plan-lifecycle";
import type { LastPlanReviewReference, PlanReviewImages } from "@runwield/session-runtime/persistence";
import type { ManagedOperationCapability } from "./managed-operation.ts";
import type { PlanReviewConversationOwner } from "./plan-review-conversation.ts";
import type {
    PlanReviewVersion,
    ReviewConversation,
    RuntimeInteractionAdapter,
    RuntimeInteractionRequest,
    RuntimeInteractionResponse,
    RuntimeInteractionSurface,
} from "./interactions.ts";

/** A pending request and its answer and cancellation handlers. */
export interface ActiveInteractionRecord {
    request?: RuntimeInteractionRequest;
    abortController?: AbortController;
    lastPlanReview?: LastPlanReviewReference;
    planReviewSubmissionSource?: PlanReviewVersion;
    planReviewSegmentId?: string;
    answer?: (response: RuntimeInteractionResponse, source?: NotificationSurface) => void;
    present?: (adapter: RuntimeInteractionAdapter | null) => void;
}

export interface PlanReviewLookup {
    planId: string;
    planningAgentName: string;
}

interface ManagedInteractionSessionIdentity {
    runwieldSessionId: string;
    currentSegmentId?: string;
}

/** Hosted Session state used by the interaction broker for requests and answers. */
export interface HostedInteractionSession extends HostedSessionEventPublisher {
    readonly cwd: string;
    readonly planReviewConversations: Pick<PlanReviewConversationOwner, "rememberReviewBase" | "stopCapture">;
    readonly localInputSurface: NotificationSurface | null;
    readonly keepInteractionsOnDetach?: boolean;
    notificationSurface: NotificationSurface | null;
    getInteractionAdapter(): RuntimeInteractionAdapter | null;
    getManagedOperationCapability(): ManagedOperationCapability | null;
    getManagedMetadata(): ManagedInteractionSessionIdentity | null;
    getPlanReviewConversation(review: PlanReviewLookup): ReviewConversation;
    getActiveInteractions(): ReadonlyMap<string, ActiveInteractionRecord>;
    addActiveInteraction(id: string, record: ActiveInteractionRecord): void;
    removeActiveInteraction(id: string): void;
    setLiveCodeReviewUrl(url: string): void;
}

const DETACHABLE_INTERACTION_TYPES = new Set<string>([
    RuntimeInteractionTypes.SELECT,
    RuntimeInteractionTypes.TEXT,
    RuntimeInteractionTypes.APPROVAL,
    RuntimeInteractionTypes.PLAN_REVIEW,
    RuntimeInteractionTypes.CODE_REVIEW,
    RuntimeInteractionTypes.ARTIFACT_REVIEW,
]);

/** Check whether the current adapter or a replacement can present the interaction kind. */
export function supportsHostedSessionInteraction(
    hostedSession: HostedInteractionSession | undefined | null,
    type: string,
): boolean {
    const adapter = hostedSession?.getInteractionAdapter?.();
    if (!adapter) return Boolean(hostedSession?.keepInteractionsOnDetach && DETACHABLE_INTERACTION_TYPES.has(type));
    if (typeof adapter.supportsInteraction !== "function") return false;
    try {
        return adapter.supportsInteraction(type) === true;
    } catch {
        return false;
    }
}

function createInteractionId() {
    return crypto.randomUUID();
}

function normalizeInteractionResponse(
    response: Partial<RuntimeInteractionResponse> | undefined | null,
): RuntimeInteractionResponse {
    if (!response || typeof response !== "object") {
        return {
            outcome: RuntimeInteractionOutcomes.UNSUPPORTED,
            message: "Interaction adapter returned no response.",
        };
    }
    const outcome = response.outcome;
    if (outcome !== undefined && Object.values(RuntimeInteractionOutcomes).includes(outcome)) {
        return { ...response, outcome };
    }
    return {
        outcome: RuntimeInteractionOutcomes.UNSUPPORTED,
        message: `Unsupported interaction outcome: ${String(outcome)}`,
    };
}

/** Bind a final answer to the active Session review before Plans accepts it. */
export function recordHostedPlanReviewSubmission(
    hostedSession: HostedInteractionSession,
    interactionId: string,
    submission: ReviewAnswerReference,
    action: "record" | "release" = "record",
    approvalImages?: PlanReviewImages,
): boolean {
    const active = hostedSession.getActiveInteractions().get(interactionId);
    const displayed = active?.planReviewSubmissionSource;
    const capability = hostedSession.getManagedOperationCapability();
    if (
        !active?.lastPlanReview ||
        !displayed ||
        !capability?.recordLastPlanReview ||
        active.abortController?.signal.aborted ||
        capability.signal?.aborted
    )
        return false;
    if (
        displayed.planId !== submission.planId ||
        displayed.operationId !== submission.operationId ||
        displayed.documentRevision !== submission.documentRevision
    )
        throw new Error("Plan review submission does not match the live Session review.");
    capability.assertLive();
    const { planId, planName, planningAgentName, submission: prior, ...review } = active.lastPlanReview;
    const same =
        prior?.operationId === submission.operationId &&
        prior.documentRevision === submission.documentRevision &&
        prior.decisionDigest === submission.decisionDigest;
    if (action === "release") {
        if (same) active.lastPlanReview = { ...review, planId, planName, planningAgentName };
        return same;
    }
    if (same) return true;
    if (prior) throw new Error("A decision is already being accepted for this Plan review.");
    active.lastPlanReview = capability.recordLastPlanReview({
        planId,
        planName,
        planningAgentName,
        submission,
        ...(approvalImages && { approvalImages }),
        ...(hostedSession.localInputSurface === "workspace" && { workspaceSubmission: true }),
    });
    return true;
}

/** Route a prompt through the Hosted Session and settle it on answer or cancellation. */
export async function requestHostedSessionInteraction(
    hostedSession: HostedInteractionSession,
    request: RuntimeInteractionRequest,
    signal?: AbortSignal,
    capability: ManagedOperationCapability | null = null,
): Promise<RuntimeInteractionResponse> {
    const currentCapability = hostedSession.getManagedOperationCapability?.() || null;
    if (hostedSession.getManagedMetadata?.() && (!capability || currentCapability !== capability)) {
        return {
            outcome: RuntimeInteractionOutcomes.BLOCKED,
            message: currentCapability
                ? "Interaction request blocked: another managed operation is active."
                : "Interaction request blocked: managed operation authority is required.",
        };
    }
    capability?.assertLive?.();
    const id = request.id || createInteractionId();
    const interaction = { ...request, id };
    let reviewContainerPlanId: string | null = null;
    let lastPlanReview: LastPlanReviewReference | undefined;
    let planReviewSubmissionSource: PlanReviewVersion | undefined;
    let planReviewSegmentId: string | undefined;
    if (request.type === RuntimeInteractionTypes.PLAN_REVIEW) {
        const meta = { ...interaction._meta };
        interaction._meta = meta;
        const triagePlanId =
            meta.triageMeta && typeof meta.triageMeta === "object" && "planId" in meta.triageMeta
                ? meta.triageMeta.planId
                : null;
        const planId = meta.reviewContainerPlanId || meta.planId || triagePlanId;
        const planName = meta.reviewContainerPlanName || meta.planName;
        const planningAgentName = meta.planningAgentName;
        if (capability) {
            if (
                typeof planId !== "string" ||
                !planId.trim() ||
                typeof planName !== "string" ||
                !planName.trim() ||
                typeof planningAgentName !== "string" ||
                !planningAgentName.trim() ||
                !capability.recordLastPlanReview
            )
                throw new Error("Plan review requires a Plan ID, name, and planning Agent with writer authority");
            lastPlanReview = capability.recordLastPlanReview({ planId, planName, planningAgentName });
            planReviewSegmentId = hostedSession.getManagedMetadata()?.currentSegmentId;
            if (meta.displayedVersion) {
                planReviewSubmissionSource = meta.displayedVersion;
            }
        }
        if (
            typeof planId === "string" &&
            planId.trim() &&
            typeof planningAgentName === "string" &&
            planningAgentName.trim()
        ) {
            reviewContainerPlanId = planId;
            if (Array.isArray(meta.sequenceDocuments)) {
                for (const doc of meta.sequenceDocuments) {
                    hostedSession.planReviewConversations.rememberReviewBase(doc.planId, {
                        attrs: doc.frontmatter,
                        body: doc.body,
                    });
                }
            } else if (meta.planContent !== undefined) {
                hostedSession.planReviewConversations.rememberReviewBase(planId, {
                    attrs: meta.triageMeta || {},
                    body: meta.planContent,
                });
            }
            const conversation = hostedSession.getPlanReviewConversation({ planId, planningAgentName });
            interaction._meta = { ...meta, reviewConversation: conversation, agentLabel: conversation.agentLabel };
        }
    }
    if (request.type === RuntimeInteractionTypes.PLAN_REVIEW || request.type === RuntimeInteractionTypes.CODE_REVIEW) {
        const originalReady = request._meta?.onSurfaceReady;

        const onSurfaceReady = (surface: string | RuntimeInteractionSurface) => {
            const url = typeof surface === "string" ? surface : surface?.url;
            if (typeof url === "string" && url && hostedSession.getActiveInteractions().has(id)) {
                interaction.reviewUrl = url;
                if (request.type === RuntimeInteractionTypes.CODE_REVIEW) hostedSession.setLiveCodeReviewUrl(url);
            }
            if (typeof originalReady === "function") return originalReady(surface);
        };
        interaction._meta = { ...interaction._meta, onSurfaceReady };
    }
    const reviewMeta =
        request.type === RuntimeInteractionTypes.PLAN_REVIEW && request._meta
            ? {
                  sequenceDocuments: request._meta.sequenceDocuments?.map(({ planId, planName, revision }) => ({
                      planId,
                      planName,
                      revision,
                  })),
                  planId: typeof request._meta.planId === "string" ? request._meta.planId : undefined,
                  planName: typeof request._meta.planName === "string" ? request._meta.planName : undefined,
                  classification:
                      typeof request._meta.classification === "string" ? request._meta.classification : undefined,
                  expectedRevision:
                      typeof request._meta.expectedRevision === "string" ? request._meta.expectedRevision : undefined,
                  expectedStatus:
                      typeof request._meta.expectedStatus === "string" ? request._meta.expectedStatus : undefined,
              }
            : undefined;
    const emitRequested = () =>
        emitHostedSessionRuntimeEvent(hostedSession, {
            type: RuntimeEventTypes.INTERACTION_REQUESTED,
            interactionId: id,
            interactionType: request.type,
            prompt: request.prompt,
            ...(reviewMeta && { review: reviewMeta }),
        });
    const adapter = hostedSession.getInteractionAdapter?.();
    const detachable =
        adapter?.detachable === true ||
        Boolean(hostedSession.keepInteractionsOnDetach && DETACHABLE_INTERACTION_TYPES.has(request.type));
    if (!adapter && !detachable) {
        if (request.type === RuntimeInteractionTypes.CODE_REVIEW) hostedSession.setLiveCodeReviewUrl("");
        emitRequested();
        if (reviewContainerPlanId) hostedSession.planReviewConversations.stopCapture(reviewContainerPlanId);
        const response = {
            outcome: RuntimeInteractionOutcomes.UNSUPPORTED,
            message: "No interaction adapter is available for this session.",
        };
        emitHostedSessionRuntimeEvent(hostedSession, {
            type: RuntimeEventTypes.INTERACTION_RESOLVED,
            interactionId: id,
            interactionType: request.type,
            outcome: response.outcome,
            message: response.message,
        });
        return response;
    }
    const abortController = new AbortController();

    let removeAbortListener: (() => void) | null = null;
    const operationSignal = capability?.signal || null;
    if (signal || operationSignal) {
        const abort = () => abortController.abort();
        signal?.addEventListener("abort", abort, { once: true });
        operationSignal?.addEventListener("abort", abort, { once: true });
        removeAbortListener = () => {
            signal?.removeEventListener("abort", abort);
            operationSignal?.removeEventListener("abort", abort);
        };
    }
    const remoteAnswer = Promise.withResolvers<RuntimeInteractionResponse>();
    const presentationAnswer = Promise.withResolvers<RuntimeInteractionResponse>();
    let presentation: AbortController | undefined;
    function releasePresentation() {
        if (!presentation) return;
        const previous = presentation;
        presentation = undefined;
        previous.abort();
        delete interaction.reviewUrl;
        if (request.type === RuntimeInteractionTypes.CODE_REVIEW) hostedSession.setLiveCodeReviewUrl("");
    }
    function present(next: RuntimeInteractionAdapter | null) {
        releasePresentation();
        if (!next || abortController.signal.aborted || !hostedSession.getActiveInteractions().has(id)) return;
        const current = new AbortController();
        presentation = current;
        const signal = AbortSignal.any([abortController.signal, current.signal]);
        const onSurfaceReady = interaction._meta?.onSurfaceReady;
        const presentedRequest = onSurfaceReady
            ? {
                  ...interaction,
                  _meta: {
                      ...interaction._meta,
                      onSurfaceReady: (surface: string | RuntimeInteractionSurface) => {
                          if (!signal.aborted) return onSurfaceReady(surface);
                      },
                  },
              }
            : interaction;
        void Promise.resolve()
            .then(() => {
                if (!signal.aborted) return next.requestInteraction(presentedRequest, signal);
            })
            .then(
                (response) => {
                    if (signal.aborted || !hostedSession.getActiveInteractions().has(id)) return;
                    if (
                        response &&
                        ["selected", "text", "accepted"].includes(response.outcome) &&
                        hostedSession.localInputSurface
                    ) {
                        hostedSession.notificationSurface = hostedSession.localInputSurface;
                    }
                    hostedSession.removeActiveInteraction(id);
                    presentationAnswer.resolve(normalizeInteractionResponse(response));
                },
                (error) => {
                    if (signal.aborted || !hostedSession.getActiveInteractions().has(id)) return;
                    if (detachable && error instanceof InteractionPresenterUnavailableError) {
                        releasePresentation();
                        return;
                    }
                    presentationAnswer.reject(error);
                },
            );
    }
    const activeInteraction: ActiveInteractionRecord = {
        request: interaction,
        abortController,
        lastPlanReview,
        planReviewSubmissionSource,
        planReviewSegmentId,
        answer: (response, source) => {
            if (abortController.signal.aborted || !hostedSession.getActiveInteractions().has(id)) {
                throw new Error("This question has already been answered.");
            }
            const normalized = normalizeInteractionResponse(response);
            if (normalized.outcome === "text" && !interaction.allowEmpty && !String(normalized.value || "").trim()) {
                throw new Error("An answer is required.");
            }
            if (source) hostedSession.notificationSurface = source;
            hostedSession.removeActiveInteraction(id);
            remoteAnswer.resolve(normalized);
        },
        ...(detachable && { present }),
    };
    hostedSession.addActiveInteraction(id, activeInteraction);
    let retainCodeReview = false;
    try {
        emitRequested();
        if (signal?.aborted || operationSignal?.aborted || abortController.signal.aborted) {
            if (reviewContainerPlanId) hostedSession.planReviewConversations.stopCapture(reviewContainerPlanId);
            const response = { outcome: RuntimeInteractionOutcomes.CANCELED, message: "Interaction canceled." };
            hostedSession.removeActiveInteraction(id);
            emitHostedSessionRuntimeEvent(hostedSession, {
                type: RuntimeEventTypes.INTERACTION_CANCELED,
                interactionId: id,
                interactionType: request.type,
                outcome: response.outcome,
                message: response.message,
            });
            return response;
        }
        const canceled = new Promise<RuntimeInteractionResponse>((resolve) => {
            abortController.signal.addEventListener(
                "abort",
                () => resolve({ outcome: RuntimeInteractionOutcomes.CANCELED, message: "Interaction canceled." }),
                { once: true },
            );
        });
        // Attach the current presenter after publishing the pending request. A subscriber can answer it first.
        if (!presentation) present(hostedSession.getInteractionAdapter());
        const response = await Promise.race([presentationAnswer.promise, remoteAnswer.promise, canceled]);
        const submitted = response._meta?.committedPlanReview;
        const savedReview = activeInteraction.lastPlanReview;
        if (
            submitted &&
            savedReview?.approvalImages &&
            savedReview.submission?.operationId === submitted.operationId &&
            savedReview.submission.documentRevision === submitted.documentRevision &&
            savedReview.submission.decisionDigest === submitted.decisionDigest
        ) {
            if (!capability?.readPlanReviewImages)
                throw new Error("The Session cannot read its saved Plan review images.");
            response._meta = {
                ...response._meta,
                images: await capability.readPlanReviewImages(savedReview.approvalImages),
            };
        }
        retainCodeReview =
            request.type === RuntimeInteractionTypes.CODE_REVIEW &&
            response.outcome === RuntimeInteractionOutcomes.SELECTED &&
            response._meta?.approved !== true &&
            response._meta?.canceled !== true &&
            response._meta?.exit !== true &&
            Boolean(
                response._meta?.conversationTurn ||
                response._meta?.feedback ||
                (Array.isArray(response._meta?.annotations) && response._meta.annotations.length) ||
                (Array.isArray(response._meta?.images) && response._meta.images.length),
            );
        hostedSession.removeActiveInteraction(id);
        if (request.type === RuntimeInteractionTypes.CODE_REVIEW && !retainCodeReview)
            hostedSession.setLiveCodeReviewUrl("");
        emitHostedSessionRuntimeEvent(hostedSession, {
            type:
                response.outcome === RuntimeInteractionOutcomes.CANCELED
                    ? RuntimeEventTypes.INTERACTION_CANCELED
                    : RuntimeEventTypes.INTERACTION_RESOLVED,
            interactionId: id,
            interactionType: request.type,
            outcome: response.outcome,
            message: response.message,
        });
        if (
            reviewContainerPlanId &&
            (response.outcome === RuntimeInteractionOutcomes.CANCELED ||
                (response.outcome === RuntimeInteractionOutcomes.ACCEPTED &&
                    (response._meta?.approved === true || response._meta?.sequenceDecision?.approved === true) &&
                    response._meta?.conversationTurn !== true &&
                    response._meta?.sequenceDecision?.conversationTurn !== true))
        )
            hostedSession.planReviewConversations.stopCapture(reviewContainerPlanId);
        return response;
    } catch (error) {
        const response: RuntimeInteractionResponse =
            error instanceof DOMException && error.name === "AbortError"
                ? { outcome: RuntimeInteractionOutcomes.CANCELED, message: "Interaction canceled." }
                : {
                      outcome: RuntimeInteractionOutcomes.UNSUPPORTED,
                      message: error instanceof Error ? error.message : String(error || "Interaction failed."),
                  };
        hostedSession.removeActiveInteraction(id);
        if (request.type === RuntimeInteractionTypes.CODE_REVIEW) hostedSession.setLiveCodeReviewUrl("");
        if (reviewContainerPlanId && response.outcome === RuntimeInteractionOutcomes.CANCELED) {
            hostedSession.planReviewConversations.stopCapture(reviewContainerPlanId);
        }
        emitHostedSessionRuntimeEvent(hostedSession, {
            type:
                response.outcome === RuntimeInteractionOutcomes.CANCELED
                    ? RuntimeEventTypes.INTERACTION_CANCELED
                    : RuntimeEventTypes.INTERACTION_RESOLVED,
            interactionId: id,
            interactionType: request.type,
            outcome: response.outcome,
            message: response.message,
        });
        return response;
    } finally {
        if (request.type === RuntimeInteractionTypes.CODE_REVIEW && !retainCodeReview)
            hostedSession.setLiveCodeReviewUrl("");
        removeAbortListener?.();
        hostedSession.removeActiveInteraction?.(id);
        // Dismiss the other surface's prompt after either surface answers.
        abortController.abort();
    }
}
