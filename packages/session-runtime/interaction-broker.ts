import { checkoutPlanLocations } from "@runwield/plans/checkout-plan-locations";
import { emitHostedSessionRuntimeEvent, type HostedSessionEventPublisher } from "./event-publication.ts";
import { RuntimeEventTypes, type NotificationSurface } from "./events.ts";
import { RuntimeInteractionOutcomes, RuntimeInteractionTypes } from "./interactions.ts";

import type { ParsePlanFrontMatterResult } from "@runwield/plans";
import { planReviewSubmissionMatchesInteraction, type PlanReviewSubmissionSource } from "@runwield/plans/live-review";
import type { ReviewAnswerReference } from "@runwield/plans/lifecycle";
import type { LastPlanReviewReference, PlanReviewImages } from "@runwield/session-runtime/persistence";
import type { ManagedOperationCapability } from "./managed-operation.ts";
import type { PlanReviewConversationOwner } from "./plan-review-conversation.ts";
import type {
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
    planReviewSubmissionSource?: PlanReviewSubmissionSource;
    answer?: (response: RuntimeInteractionResponse, source?: NotificationSurface) => void;
}

export interface PlanReviewLookup {
    planId: string;
    planningAgentName: string;
}

interface ManagedInteractionSessionIdentity {
    runwieldSessionId: string;
}

/** Hosted Session state used by the interaction broker for requests and answers. */
export interface HostedInteractionSession extends HostedSessionEventPublisher {
    readonly cwd: string;
    readonly planReviewConversations: Pick<PlanReviewConversationOwner, "rememberReviewBase" | "stopCapture">;
    readonly localInputSurface: NotificationSurface | null;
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

/** Check whether a Hosted Session's current adapter advertises the interaction kind. */
export function supportsHostedSessionInteraction(
    hostedSession: HostedInteractionSession | undefined | null,
    type: string,
): boolean {
    const adapter = hostedSession?.getInteractionAdapter?.();
    if (!adapter || typeof adapter.supportsInteraction !== "function") return false;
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
    if (!planReviewSubmissionMatchesInteraction(displayed, submission))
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
    if (request.type === RuntimeInteractionTypes.PLAN_REVIEW) {
        const { checkoutPlanAccess } = await import("@runwield/plans/checkout-access");
        const reference = request._meta?.reviewContainerPlanId || request._meta?.planId || request._meta?.planName;
        if (typeof reference === "string")
            return await checkoutPlanAccess.withWorkflow(hostedSession.cwd, reference, () =>
                requestHostedSessionInteractionInScope(hostedSession, request, signal, capability),
            );
    }
    return await requestHostedSessionInteractionInScope(hostedSession, request, signal, capability);
}

async function requestHostedSessionInteractionInScope(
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
    let reviewBase: ParsePlanFrontMatterResult | undefined;
    const reviewRequest = request.type === RuntimeInteractionTypes.PLAN_REVIEW ? request._meta : undefined;
    const reviewCwd = reviewRequest?.cwd || hostedSession.cwd;
    const runwieldSessionId = hostedSession.getManagedMetadata?.()?.runwieldSessionId;
    if (reviewRequest?.sequenceDocuments && !reviewRequest.displayedVersion) {
        const { prepareSequenceReviewVersion } = await import("@runwield/plans/retained-plan-review");
        const [parent] = reviewRequest.sequenceDocuments;
        if (!parent) throw new Error("Review the Sequence and every child together.");
        const documentRoot =
            reviewRequest.cwd ?? (await checkoutPlanLocations.inspect(reviewCwd, parent.planName)).documentRoot;
        const displayedVersion = await prepareSequenceReviewVersion(
            documentRoot,
            parent.planName,
            reviewRequest.sequenceDocuments,
            runwieldSessionId,
        );
        interaction._meta = { ...reviewRequest, displayedVersion };
    } else if (reviewRequest && !reviewRequest.displayedVersion) {
        const { preparePlanReviewVersion } = await import("@runwield/plans/retained-plan-review");
        const meta = reviewRequest;
        const planId = meta.reviewContainerPlanId || meta.planId || meta.triageMeta?.planId;
        const planName = meta.reviewContainerPlanName || meta.planName || planId;
        if (!planId || !planName) {
            throw new Error("The Plan identity changed before review. Reload the Plan and review again.");
        }
        const { displayedVersion, document, markdown, planPath } = await preparePlanReviewVersion(
            reviewCwd,
            planName,
            meta.planPath,
            {
                triage: meta.triageMeta,
                runwieldSessionId,
            },
        );
        if (document.attrs.planId !== planId) {
            throw new Error("The Plan identity changed before review. Reload the Plan and review again.");
        }
        const { parsePlanFrontMatter } = await import("@runwield/plans/format");
        reviewBase = parsePlanFrontMatter(markdown);
        interaction._meta = {
            ...meta,
            planPath,
            expectedRevision: displayedVersion.revision,
            expectedStatus: document.attrs.status,
            displayedVersion,
        };
    }

    let reviewContainerPlanId: string | null = null;
    let lastPlanReview: LastPlanReviewReference | undefined;
    let planReviewSubmissionSource: PlanReviewSubmissionSource | undefined;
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
            // Verify the writer proof after the reviewed source and revision checks.
            lastPlanReview = capability.recordLastPlanReview({ planId, planName, planningAgentName });
            if (meta.displayedVersion) {
                const { getPlanReviewSubmissionSource } = await import("@runwield/plans/retained-plan-review");
                planReviewSubmissionSource = getPlanReviewSubmissionSource(meta.displayedVersion);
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
            } else if (reviewBase) {
                hostedSession.planReviewConversations.rememberReviewBase(planId, reviewBase);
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
                  sequenceDocuments: request._meta.sequenceDocuments?.map(({ body: _body, ...document }) => document),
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
    if (!adapter || typeof adapter.requestInteraction !== "function") {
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
    let activeInteraction: ActiveInteractionRecord | undefined;
    const remoteAnswer = new Promise<RuntimeInteractionResponse>((resolve) => {
        activeInteraction = {
            request: interaction,
            abortController,
            lastPlanReview,
            planReviewSubmissionSource,
            answer: (response, source) => {
                if (!hostedSession.getActiveInteractions().has(id)) {
                    throw new Error("This question has already been answered.");
                }
                const normalized = normalizeInteractionResponse(response);
                if (
                    normalized.outcome === "text" &&
                    !interaction.allowEmpty &&
                    !String(normalized.value || "").trim()
                ) {
                    throw new Error("An answer is required.");
                }
                if (source) hostedSession.notificationSurface = source;
                hostedSession.removeActiveInteraction(id);
                resolve(normalized);
            },
        };
        hostedSession.addActiveInteraction(id, activeInteraction);
    });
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
        const response = normalizeInteractionResponse(
            await Promise.race([
                Promise.resolve(adapter.requestInteraction(interaction, abortController.signal)).then((response) => {
                    if (
                        response &&
                        ["selected", "text", "accepted"].includes(response.outcome || "") &&
                        hostedSession.getActiveInteractions().has(id) &&
                        hostedSession.localInputSurface
                    ) {
                        hostedSession.notificationSurface = hostedSession.localInputSurface;
                    }
                    return response;
                }),
                remoteAnswer,
                canceled,
            ]),
        );
        const submitted = response._meta?.committedPlanReview;
        const savedReview = activeInteraction?.lastPlanReview;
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
