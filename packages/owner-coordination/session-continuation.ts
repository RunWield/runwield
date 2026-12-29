import { PlanStatuses } from "@runwield/plan-lifecycle";
import type { OwnedWorkSettlement, SubmissionLookup } from "@runwield/session-runtime/session-submission-contract";
import type { SteerSessionResult } from "@runwield/session-runtime";
import { listPromptTemplates, listSkills } from "@runwield/session-runtime/native-commands";
import {
    liveSession,
    liveSessionTargetKey,
    type LiveSessionAttachment,
    type LiveSessionCommand,
    type LiveSessionCommandResult,
    type LiveSessionTarget,
} from "@runwield/session-runtime/live/host";
import type {
    RuntimeInteractionAdapter,
    RuntimeInteractionOption,
    RuntimeInteractionRequest,
    RuntimeInteractionResponse,
    RuntimeInteractionResponseMetadata,
    SequenceDocumentDecision,
    PlanReviewVersion,
} from "@runwield/session-runtime/interactions";
import type {
    RuntimeAttentionRequestedEvent,
    RuntimeQueuedMessage,
    SessionRuntimeEvent,
    ImageAttachment,
} from "@runwield/session-runtime/events";
import type { LiveSessionInfo } from "@runwield/session-runtime/live/projection";
import type { BrowserNotificationPolicy } from "@runwield/session-runtime/notification-content";
import type { OwnerCoordinationStore } from "@runwield/owner-coordination";
import type { JsonRecord } from "@runwield/parsing/jsonc";
import type { ThinkingLevel } from "@runwield/session-runtime/host";
interface CodeReviewDisplay {
    revision: string;
    trees: ReviewTrees;
    rawPatch: string;
}

interface CodeReviewRefreshContext {
    cwd: string;
    targetBranch: string;
    targetBaseRef?: string;
    initialTargetCommit?: string;
    display?: CodeReviewDisplay;
    status?: CodeReviewStatus;
    requestedRefresh?: number;
    publishedRefresh?: number;
    guideAgent?: ReviewAgentState;
    planContent?: string;
}
import { openPlanStore, planRevision } from "@runwield/plan-store";
import {
    captureWorktreeReview,
    readReviewWorktreeStatus,
    type CodeReviewStatus,
    type ReviewTrees,
} from "@runwield/projects";
import {
    cleanupReviewAgentState,
    createReviewAgentState,
    getGuideRunner,
    reviewAgentApi,
    type ReviewAgentState,
} from "@runwield/browser-review/routes/api/review-agent-handlers";
import type { DisplayedReviewSource } from "@runwield/browser-review/routes/api/review-file-handlers";
import { capturePlanReview } from "@runwield/session-runtime/plan-review";
import { loadReviewFeedbackImages, storeReviewFeedbackImage } from "@runwield/browser-review/routes/api/review-image-handlers";
import { executionLocation } from "@runwield/workflow/plan-actions";
import { planTriage, type TriageMeta } from "@runwield/workflow/state";

import fs, { stat as fsStat } from "node:fs/promises";
export interface LiveCodeReviewOptions {
    projectId: string;
    operationId: string;
    interactionId: string;
    runwieldSessionId: string;
}
/* @module ui/workspace/server/session-continuation */

import {
    liveSessionEventSequence,
    appendLiveSessionEvent,
    projectLiveSessionInfo,
} from "@runwield/session-runtime/live/projection";
import { canonicalJson } from "@runwield/resources/canonical-json";
import { createHash } from "node:crypto";
import { getMergedCustomSetting, isMascotEnabled, refreshNativeSettings } from "@runwield/pi-ai/settings";
import { modelPreferences } from "@runwield/pi-ai/model-presets";
import {
    applyUserAgentSelection,
    applyUserModelSelection,
    getDefaultUserAgentOption,
    listUserAgentOptions,
    listUserModelOptions,
    requireUserAgentOption,
    requireUserModelOption,
} from "@runwield/session-runtime/user-selection";
import {
    normalizeBrowserNotificationPolicy,
    type NotificationSettingsRecord,
} from "@runwield/session-runtime/notification-content";
import { createInteractiveSessionRuntime as createSessionRuntime } from "@runwield/session-runtime/services";
import {
    projectAggregateTranscript,
    summarizeProjectedEntries,
    summarizeResumableTranscript,
} from "@runwield/session-runtime/transcript";
import {
    openRegisteredWorkspaceProject,
    requireOwnerProjectRoot,
    sessionBelongsToOwnerProject,
} from "./owner-projects.ts";
import {
    draftPlanActionBlocker,
    draftSessionProjectionBlocker,
    findAssociatedPlanSessions,
    readPlanSessionProjection,
    readWorkspacePlan,
} from "./plan-access.ts";

/** A rejected image submission has not been accepted as an operation. */
export class ImageSubmissionValidationError extends Error {
    constructor(message: string = "Cannot attach image.") {
        super(message);
        this.name = "ImageSubmissionValidationError";
    }
}

export type WorkspaceThinkingLevel = ThinkingLevel;
export type SessionListInfo = { name: string; firstMessage: string };
export interface SessionListOptions {
    page?: number;
    pageSize?: number;
    includeEmpty?: boolean;
    includeTotal?: boolean;
    planId?: string;
    archiveState?: "active" | "archived" | "all";
    excludedPlanIds?: string[];
    excludedSessionIds?: string[];
}
export type CreateSessionResult = {
    operationId: string;
    status: string;
    runwieldSessionId: string | null;
};
export type PendingCreateRequest = { requestHash: string; settled: Promise<void> };
export type VoidResolver = (value?: void | PromiseLike<void>) => void;
export type SessionListInfoCacheEntry = {
    size: number;
    mtime: number | undefined;
    ctime: number | undefined;
    info: SessionListInfo;
};
const sessionListInfoCache: Map<string, SessionListInfoCacheEntry> = new Map();

function stableHash<Value>(value: Value) {
    return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function codeFromError<ErrorValue>(error: ErrorValue) {
    const message = error instanceof Error ? error.message : String(error);
    if (message.includes("not enabled")) return "rollout_disabled";
    return "invalid_state";
}

function requireReceipt<T>(receipt: T | null): T {
    if (!receipt) throw new Error("Operation receipt was not created.");
    return receipt;
}

function safePlanReviewReference(request: RuntimeInteractionRequest) {
    const meta = request._meta && typeof request._meta === "object" ? request._meta : {};
    const triageMeta = meta.triageMeta;
    const planId =
        typeof meta.planId === "string" && meta.planId.trim()
            ? meta.planId.trim()
            : typeof triageMeta?.planId === "string" && triageMeta.planId.trim()
              ? triageMeta.planId.trim()
              : typeof meta.planName === "string" && meta.planName.trim()
                ? meta.planName.trim()
                : "";
    if (!planId) return null;
    const planName = typeof meta.planName === "string" && meta.planName.trim() ? meta.planName.trim() : planId;
    const classification =
        typeof meta.classification === "string" && meta.classification.trim()
            ? meta.classification.trim()
            : typeof triageMeta?.classification === "string"
              ? triageMeta.classification
              : "PLANNED_CHANGE";
    return {
        planId,
        planName,
        sequenceDocuments: meta.sequenceDocuments?.map(({ body: _body, ...document }) => document),
        agentLabel: typeof meta.agentLabel === "string" && meta.agentLabel.trim() ? meta.agentLabel.trim() : "Planner",
        classification,
        expectedRevision: meta.expectedRevision,
        documentRevision: meta.displayedVersion?.documentRevision,
        plan: meta.planContent,
        frontmatter: meta.triageMeta,
        planPath: meta.planPath,
        previousPlan: meta.previousPlan,
        changed: meta.changed === true,
    };
}

function safeCodeReviewReference(request: RuntimeInteractionRequest) {
    const meta = request._meta && typeof request._meta === "object" ? request._meta : {};
    const rawPatch = typeof meta.diffText === "string" ? meta.diffText : "";
    const planName =
        typeof meta.planName === "string" && meta.planName.trim() ? meta.planName.trim() : "Workspace changes";
    const planTitle = typeof meta.planTitle === "string" && meta.planTitle.trim() ? meta.planTitle.trim() : planName;
    const conversation = meta.reviewConversation;
    const conversationEvents =
        conversation &&
        typeof conversation === "object" &&
        "events" in conversation &&
        Array.isArray(conversation.events)
            ? conversation.events
            : [];
    return {
        rawPatch,
        documentRevision:
            meta.sourceTrees && meta.executionCwd && meta.targetBranch
                ? stableHash([rawPatch, meta.sourceTrees.ancestor, meta.sourceTrees.tree])
                : stableHash(rawPatch),
        sourceReadable: Boolean(meta.sourceTrees && meta.executionCwd && meta.targetBranch),
        guidedReview: meta.guidedReview,
        guideAvailable: Boolean(meta.sourceTrees && meta.executionCwd && meta.targetBranch && rawPatch),
        conversationEvents,
        conversationTurns: conversation?.conversationTurns ?? [],
        gitRef: `RunWield workflow diff: ${planName}`,
        planName,
        planTitle,
        agentLabel:
            typeof meta.agentLabel === "string" && meta.agentLabel.trim()
                ? meta.agentLabel.trim()
                : conversation && typeof conversation === "object" && "agentLabel" in conversation && typeof conversation.agentLabel === "string"
                  ? conversation.agentLabel
                  : "Reviewer Feedback Engineer",
    };
}

function safeArtifactReviewReference(request: RuntimeInteractionRequest) {
    const meta = request._meta && typeof request._meta === "object" ? request._meta : {};
    const artifactId = typeof meta.artifactId === "string" ? meta.artifactId.trim() : "";
    if (!artifactId) return null;
    return {
        artifactId,
        title: typeof meta.title === "string" && meta.title.trim() ? meta.title.trim() : "Session artifact",
        kind: typeof meta.artifactKind === "string" ? meta.artifactKind : "report",
        path: typeof meta.artifactPath === "string" ? meta.artifactPath : "",
    };
}

type ReviewImageReference = Parameters<typeof loadReviewFeedbackImages>[1][number];

function reviewImageReferences(value: RuntimeInteractionResponseMetadata["images"]): ReviewImageReference[] {
    if (!Array.isArray(value)) return [];
    return value.flatMap((image) =>
        typeof image?.path === "string" && image.path.trim() && typeof image.name === "string"
            ? [{ path: image.path, name: image.name }]
            : [],
    );
}

function reviewAttachments(decision: ReviewDecisionInput) {
    return [
        ...reviewImageReferences(decision.images),
        ...reviewImageReferences(decision.globalAttachments),
        ...(Array.isArray(decision.annotations)
            ? decision.annotations.flatMap((annotation) =>
                  reviewImageReferences(annotation?.images as ReviewImageReference[]),
              )
            : []),
    ];
}

interface ReviewDecisionInput extends RuntimeInteractionResponseMetadata {
    globalAttachments?: readonly ReviewImageReference[];
    documents?: SequenceDocumentDecision[];
}

async function workspacePlanReviewAnswer(
    response: RuntimeInteractionResponse,
    review: NonNullable<ReturnType<typeof safePlanReviewReference>>,
    root: string,
): Promise<RuntimeInteractionResponse> {
    const decision: ReviewDecisionInput = response._meta || {};
    if (Object.hasOwn(decision, "approved") && typeof decision.approved !== "boolean") {
        throw new Error("Plan review approved must be a boolean.");
    }
    if (response.outcome === "canceled" || decision.canceled === true || decision.exit === true)
        return { outcome: "canceled" };
    const { approved, approvalAction, feedback, plan, deviationReason } = decision;
    let documents: SequenceDocumentDecision[] | undefined;
    if (review.sequenceDocuments && Array.isArray(decision.documents)) {
        const planIds = new Set(review.sequenceDocuments.map(({ planId }) => planId));
        documents = decision.documents.map((document) => {
            if (!document || !planIds.delete(document.planId))
                throw new Error("Plan review must identify each document by its own Plan ID.");
            return {
                planId: document.planId,
                plan: typeof document.plan === "string" ? document.plan : undefined,
                feedback: typeof document.feedback === "string" ? document.feedback : undefined,
            };
        });
    }
    const images = await loadReviewFeedbackImages(root, [
        ...reviewAttachments(decision),
        ...(Array.isArray(decision.documents)
            ? decision.documents.flatMap((document) => reviewAttachments(document || {}))
            : []),
    ]);
    return {
        outcome: "accepted",
        _meta: {
            approved,
            approvalAction:
                approvalAction === "run" || approvalAction === "save" || approvalAction === "decompose"
                    ? approvalAction
                    : undefined,
            feedback: typeof feedback === "string" ? feedback : undefined,
            plan: typeof plan === "string" ? plan : undefined,
            deviationReason: typeof deviationReason === "string" ? deviationReason : undefined,
            conversationTurn: decision.conversationTurn === true,
            documentRevision: review.documentRevision,
            ...(documents && { sequenceDecision: { approved: approved === true, documents } }),
            ...(images.length && { images }),
        },
    };
}

function readCompletedInteractionAnswer(body: JsonRecord) {
    // Earlier Workspace versions saved recovery responses inside an extra result property.
    const previous = body.result;
    if (previous && !Array.isArray(previous) && typeof previous === "object" && previous.status === "recovery_required")
        return previous;
    const { planReview: _retained, reviewOperationId: _operation, reviewInteractionId: _interaction, planId: _plan,
        conversationTurn: _conversation, discussionId: _discussion, discussionEventOffset: _offset, ...result } = body;
    return result;
}

function acceptedInteractionResponse(response: unknown): RuntimeInteractionResponse {
    if (response && typeof response === "object") {
        const source = response as Record<string, unknown>;
        const outcome = source.outcome;
        switch (outcome) {
            case "selected":
            case "text":
            case "accepted":
            case "canceled":
            case "unsupported":
            case "blocked":
                return { ...source, outcome };
        }
        return { outcome: "accepted", _meta: source };
    }
    return { outcome: "unsupported", message: "Workspace interaction response is invalid." };
}

function compactSessionName(value: string) {
    return value.trim().replace(/\s+/g, " ");
}

async function readSessionListInfo(transcriptPath: string) {
    const stat = await fsStat(transcriptPath);
    const cached = sessionListInfoCache.get(transcriptPath);
    if (
        cached &&
        cached.size === stat.size &&
        cached.mtime === stat.mtime?.getTime() &&
        cached.ctime === stat.ctime?.getTime()
    )
        return cached.info;
    const entries = [];
    const transcript = await fs.readFile(transcriptPath, "utf8");
    for (const line of transcript.split("\n")) {
        if (!line.trim()) continue;
        try {
            const entry = JSON.parse(line);
            entries.push(entry);
        } catch {
            // The saved Session list can still show names from complete records during an append.
        }
    }
    const name = summarizeProjectedEntries(entries).name;
    const info = {
        name: typeof name === "string" ? compactSessionName(name) : "",
        firstMessage: compactSessionName(summarizeResumableTranscript(entries).firstMessage || "").slice(0, 100),
    };
    sessionListInfoCache.set(transcriptPath, {
        size: stat.size,
        mtime: stat.mtime?.getTime(),
        ctime: stat.ctime?.getTime(),
        info,
    });
    if (sessionListInfoCache.size > 512) {
        const oldest = sessionListInfoCache.keys().next().value;
        if (oldest) sessionListInfoCache.delete(oldest);
    }
    return info;
}

export async function readSessionName(transcriptPath: string) {
    const info = await readSessionListInfo(transcriptPath);
    return info.name || info.firstMessage;
}

async function readSessionDisplayName(paths: string[]) {
    const infos = await Promise.all(paths.map(readSessionListInfo));
    const savedName = infos.findLast((info) => info.name)?.name || "";
    const name = savedName && !/^untitled(?: session)?$/i.test(savedName) ? savedName : "";
    return name || infos.find((info) => info.firstMessage)?.firstMessage || "";
}

async function savedHistoryGeneration(manifest: NonNullable<ReturnType<OwnerCoordinationStore["readSessionManifest"]>>) {
    // Pi appends transcript entries without replacing the manifest.
    const segments = await Promise.all(manifest.segments.map(({ transcriptPath }) => fsStat(transcriptPath)));
    return Math.max(...segments.map(({ mtimeMs }) => Math.floor(mtimeMs)));
}

export interface WorkspaceInteractionFields {
    type?: string;
    prompt?: string;
    reviewUrl?: string | null;
    planReview?: NonNullable<ReturnType<typeof safePlanReviewReference>>;
    codeReview?: ReturnType<typeof safeCodeReviewReference> & { planId?: string };
}

type LiveOperationSnapshot = Awaited<ReturnType<typeof readLiveOperation>>;

function readLiveOperation(runwieldSessionId: string, operationId: string) {
    return liveSession.read(runwieldSessionId, operationId);
}

export type WorkspaceInteractionRequest = WorkspaceInteractionFields & Record<string, unknown>;

export interface WorkspaceLiveInteraction {
    interactionId: string;
    request: WorkspaceInteractionRequest;
}

export interface WorkspaceOperationRecord {
    createReceipt?: { requestId: string; requestHash: string; deviceId: string | null };
    status: string;
    projectId: string;
    events: SessionRuntimeEvent[];
    remote?: boolean;
    streamUnavailable?: boolean;
    sessionInfo?: LiveSessionInfo | null;
    queuedMessages?: RuntimeQueuedMessage[];
    error?: string;
    runwieldSessionId?: string | null;
    runtimeSessionId?: string;
    planId?: string;
    planningReady?: boolean;
    target?: LiveSessionTarget;
    pendingConfiguration?: PendingSessionConfiguration;
    liveInteraction?: WorkspaceLiveInteraction;
    planReviewVersion?: PlanReviewVersion;
    canRecordPlanReviewSubmission?: boolean;
    planReviewSegmentId?: string;
    browserNotificationPolicy?: BrowserNotificationPolicy;
    answer?: {
        resolve: (value: RuntimeInteractionResponse) => void | Promise<void>;
        reject: (error: Error) => void;
    } | null;
}

export interface WorkspaceAttentionNotification {
    event: RuntimeAttentionRequestedEvent;
    url: string;
    policy: BrowserNotificationPolicy;
}

export type WorkspacePlanReviewStarted = { operationId: string; reviewUrl: string };

export interface WorkspaceSessionArchiveRequest {
    projectId: string;
    runwieldSessionId: string;
}

export interface WorkspaceSteeringRequest {
    projectId: string;
    operationId: string;
    selection?: WorkspaceLiveSelection;
    requestId: string;
    text: string;
    images: ImageAttachment[];
}

interface WorkspaceSteeringSubmission extends WorkspaceSteeringRequest {
    runwieldSessionId: string;
}

type OperationSnapshotListener = (snapshot: ReturnType<SessionContinuationService["getOperation"]>) => void;

export type WorkspaceLiveSelection = Pick<LiveSessionTarget, "operationId" | "runtimeSessionId">;

interface OperationOptions {
    operationId: string;
    selection?: WorkspaceLiveSelection;
}

export interface SessionCommandCatalog {
    list(): { name: string; description: string }[];
    isReserved(name: string): boolean;
}
interface SessionContinuationOptions {
    commands: SessionCommandCatalog;
    ownerProcessKind?: "workspace" | "acp";
    integratedPlans?: boolean;
    integratedCodeReview?: boolean;
    store: OwnerCoordinationStore;
}

interface TimelineOptions {
    projectId?: string;
    cursorEventId?: string;
    limit?: number;
    latest?: boolean;
    beforeEventId?: string;
}

interface WorkspaceThinkingLevels extends Array<WorkspaceThinkingLevel> {
    includes(value: string, fromIndex?: number): boolean;
}

interface ThinkingSelectionOptions {
    thinkingLevels: WorkspaceThinkingLevels;
}

interface PendingSessionConfiguration {
    agentName?: string;
    model?: string;
    provider?: string;
}

interface ConfigureSessionOptions {
    projectId: string;
    runwieldSessionId: string;
    operationId: string;
    selection?: WorkspaceLiveSelection;
    agentName?: string;
    model?: string;
    provider?: string;
    thinkingLevel?: string;
}

interface CreateSessionOptions {
    deviceId?: string | null;
    projectId: string;
    requestId: string;
    text: string;
    images?: ImageAttachment[];
    agentName?: string;
    model?: string;
    provider?: string;
    thinkingLevel?: string;
}

interface LegacyGenerationRequest {
    /** Used only to find receipts written by older Workspace versions. */
    legacyExpectedGeneration?: number;
}

interface StartPlanReviewOptions extends LegacyGenerationRequest {
    deviceId?: string | null;
    projectId: string;
    runwieldSessionId: string;
    requestId: string;
}

interface StartContinuationOptions extends CreateSessionOptions, LegacyGenerationRequest {
    runwieldSessionId: string;
}

interface CodeReviewDecisionNote {
    file?: string;
    line?: number;
    endLine?: number;
    side?: "old" | "new";
    text: string;
    originalCode?: string;
    suggestedCode?: string;
    imageIndexes?: number[];
}

interface CodeReviewDecision {
    documentRevision: string;
    kind: "approved" | "feedback" | "conversationTurn";
    message?: string;
    annotations?: CodeReviewDecisionNote[];
    editSuggestions?: CodeReviewDecisionNote[];
    images?: { name: string; mimeType: string; base64: string }[];
}

function codeReviewAnswer(decision: CodeReviewDecision): RuntimeInteractionResponse {
    const { documentRevision, kind, message, annotations, editSuggestions, images } = decision;
    return {
        outcome: kind === "approved" ? "accepted" : "selected",
        _meta: {
            documentRevision,
            approved: kind === "approved",
            conversationTurn: kind === "conversationTurn",
            feedback: message,
            annotations: [...(annotations ?? []), ...(editSuggestions ?? [])].map((note) => ({ ...note })),
            images,
        },
    };
}

async function storeCodeReviewAnswerImages(root: string, meta: RuntimeInteractionResponseMetadata) {
    if (!meta.images?.length) return;
    const stored: ReviewImageReference[] = [];
    try {
        for (const image of meta.images) {
            if (!("base64" in image) || !image.name) throw new Error("Invalid review image content.");
            const path = await storeReviewFeedbackImage(Buffer.from(image.base64, "base64"), image.mimeType);
            stored.push({ path, name: image.name });
        }
        meta.annotations = meta.annotations?.map(({ imageIndexes, ...note }) => ({
            ...note,
            ...(Array.isArray(imageIndexes) && {
                images: imageIndexes.map((index) => {
                    const image = typeof index === "number" ? stored[index] : undefined;
                    if (!image) throw new Error("Invalid review image reference.");
                    return { path: image.path, name: image.name, number: Number(index) + 1 };
                }),
            }),
        }));
        const loaded = await loadReviewFeedbackImages(root, stored);
        if (loaded.length !== stored.length) throw new Error("Could not load all stored review images.");
        meta.images = loaded;
    } catch (error) {
        await Promise.all(stored.map(({ path }) => fs.rm(path, { force: true })));
        throw error;
    }
}

interface InteractionAnswerAddress {
    deviceId?: string | null;
    projectId: string;
    operationId: string;
    interactionId: string;
    runwieldSessionId?: string | null;
    requestId: string;
    requirePlanDocumentRevision?: boolean;
    planReviewEvidence?: { planId: string; memberId: string; stateRevision: string };
    selection?: WorkspaceLiveSelection;
}

type AnswerInteractionOptions = InteractionAnswerAddress & (
    { response: unknown; codeReviewDecision?: never } | { codeReviewDecision: CodeReviewDecision; response?: never }
);

interface GetLivePlanReviewOptions {
    projectId: string;
    operationId: string;
    interactionId: string;
    runwieldSessionId: string;
    planId: string;
}

interface StartPlanWorkflowHandoffOptions extends LegacyGenerationRequest {
    requestId: string;
    deviceId?: string | null;
    action?: string;
    expectedRevision?: string;
    runwieldSessionId: string;
    projectId: string;
    planName: string;
    planContent?: string;
    triageMeta?: Pick<TriageMeta, "planId" | "status">;
    reviewFeedback?: string;
    reviewImages?: ImageAttachment[];
}

interface StartSavedDraftActionOptions {
    requestId: string;
    deviceId?: string | null;
    projectId: string;
    planId: string;
    runwieldSessionId?: string;
    action: "resume_planning" | "review_draft";
    expectedRevision: string;
    waitForWriterDecision?: boolean;
}

type DraftDestination = { operationId: string; sessionUrl?: string; reviewUrl?: string };

export function findLocalPlanOperation(
    service: Pick<SessionContinuationService, "store" | "operations" | "runtime">,
    projectId: string,
    planId: string,
) {
    let running: {
        operationId: string;
        runwieldSessionId?: string | null;
        interaction?: WorkspaceLiveInteraction;
    } | null = null;
    for (const [operationId, operation] of service.operations) {
        if (operation.remote || operation.projectId !== projectId || operation.status !== "running") continue;
        const request = operation.liveInteraction?.request;
        const info =
            (operation.runtimeSessionId && service.runtime.getSessionSnapshot(operation.runtimeSessionId)) ||
            operation.sessionInfo;
        // Historical associations do not own a live interaction.
        const currentPlanId =
            request?.planReview?.planId ||
            request?.codeReview?.planId ||
            operation.planId ||
            info?.activeExecutionWorkflow?.triageMeta?.planId ||
            info?.workflowContext?.planId ||
            info?.planAssociations?.at(-1)?.planId ||
            (operation.runwieldSessionId &&
                service.store.listSessionPlanAssociations(operation.runwieldSessionId, projectId).at(-1)?.planId);
        if (currentPlanId !== planId) continue;
        const active = {
            operationId,
            runwieldSessionId: operation.runwieldSessionId,
            interaction: operation.liveInteraction,
        };
        if (active.interaction?.interactionId) return active;
        running = active;
    }
    return running;
}

export class SessionContinuationService {
    declare store: OwnerCoordinationStore;
    declare ownerInstanceId: string;
    declare runtime: ReturnType<typeof createSessionRuntime>;
    declare operations: Map<string, WorkspaceOperationRecord>;
    declare operationListeners: Map<string, Set<OperationSnapshotListener>>;
    declare operationChanges: Map<string, Set<(status: string) => void>>;
    declare notificationListeners: Set<(notification: WorkspaceAttentionNotification) => void>;
    declare remoteNotificationStreams: Map<string, Promise<() => void>>;
    declare createRequests: Map<string, { requestHash: string; operationId: string }>;
    declare pendingCreateRequests: Map<string, PendingCreateRequest>;
    declare codeReviewRefreshContexts: Map<string, CodeReviewRefreshContext>;
    private readonly startingDraftPlans = new Set<string>();
    private readonly interactionAnswers = new Set<string>();
    declare retainedSessions: Map<string, { sessionId: string; unsubscribe: () => void }>;
    declare closingRetainedSessions: Map<
        string,
        ReturnType<SessionContinuationService["runtime"]["closeSessionWhenIdle"]>
    >;
    private readonly recoveringPlanReviews = new Set<string>();
    private readonly attachedOperations = new Map<string, LiveSessionAttachment>();
    private readonly knownTargets = new Map<string, Map<string, LiveSessionTarget>>();
    declare backgroundOperations: Set<Promise<void>>;
    declare closed: boolean;
    declare closing: Promise<void> | null;

    private readonly commands: SessionCommandCatalog;
    private readonly integratedPlans: boolean;
    private readonly integratedCodeReview: boolean;
    private readonly runtimeInteractions = new WeakMap<WorkspaceInteractionRequest, RuntimeInteractionRequest>();
    private readonly openingContinuations = new Map<string, number>();
    private draining = false;
    private drainPromise: Promise<OwnedWorkSettlement> | null = null;
    private readonly drainedSessionIds = new Set<string>();
    constructor(options: SessionContinuationOptions) {
        this.commands = options.commands;
        this.integratedPlans = options.integratedPlans === true;
        this.integratedCodeReview = options.integratedCodeReview === true;
        this.store = options.store;
        this.ownerInstanceId = crypto.randomUUID();
        this.runtime = createSessionRuntime({
            sessionStore: this.store,
            ownerProcessKind: options.ownerProcessKind ?? "workspace",
            ownerInstanceId: this.ownerInstanceId,
        });
        this.operations = new Map();
        this.operationListeners = new Map();
        this.operationChanges = new Map();
        this.notificationListeners = new Set();
        this.remoteNotificationStreams = new Map();
        this.createRequests = new Map();
        this.pendingCreateRequests = new Map();
        this.codeReviewRefreshContexts = new Map();
        this.retainedSessions = new Map();
        this.closingRetainedSessions = new Map();
        this.backgroundOperations = new Set();
        this.closed = false;
        this.closing = null;
    }

    assertAcceptingWork() {
        if (this.draining) throw new Error("Session connection is draining.");
    }

    runBackgroundOperation<T>(work: () => Promise<T>) {
        const operation = Promise.resolve().then(work);
        const settled = operation.then(() => {});
        this.backgroundOperations.add(settled);
        // Track settlement without changing the result returned to the caller.
        void settled.then(
            () => this.backgroundOperations.delete(settled),
            (error) => {
                this.backgroundOperations.delete(settled);
                console.error("[Workspace] Background operation failed:", error);
            },
        );
        return operation;
    }

    drainOwnedWork(runwieldSessionId?: string): Promise<OwnedWorkSettlement> {
        if (!runwieldSessionId && this.drainPromise) return this.drainPromise;
        if (!runwieldSessionId) this.draining = true;
        const drain = (async () => {
            const owned = new Set<string>(
                [...this.drainedSessionIds].filter((id) => !runwieldSessionId || id === runwieldSessionId),
            );
            for (const op of this.operations.values()) {
                if (
                    !op.remote &&
                    op.runwieldSessionId &&
                    (!runwieldSessionId || op.runwieldSessionId === runwieldSessionId)
                ) {
                    owned.add(op.runwieldSessionId);
                    this.drainedSessionIds.add(op.runwieldSessionId);
                }
            }
            const matches = (id: string) => !runwieldSessionId || id === runwieldSessionId;
            // Admissions can still be opening a Runtime. Wait for those real owners,
            // canceling newly opened instances before waiting on foreground settlement.
            while (true) {
                const sessions = this.runtime.listSessions().filter((session) => {
                    const id = this.runtime.getSessionSnapshot(session.id)?.managed?.runwieldSessionId || "";
                    if (id && matches(id)) {
                        owned.add(id);
                        this.drainedSessionIds.add(id);
                    }
                    return !runwieldSessionId || id === runwieldSessionId;
                });
                for (const session of sessions) this.runtime.cancelSession(session.id);
                const opening = runwieldSessionId
                    ? this.openingContinuations.has(runwieldSessionId)
                    : this.pendingCreateRequests.size > 0 || this.openingContinuations.size > 0;
                const running = [...this.operations.values()].some(
                    (op) =>
                        !op.remote &&
                        op.status === "running" &&
                        (!runwieldSessionId || op.runwieldSessionId === runwieldSessionId),
                );
                if (!opening && !running && (runwieldSessionId || !this.backgroundOperations.size)) {
                    await Promise.all(sessions.map((session) => this.runtime.closeSessionWhenIdle(session.id)));
                    break;
                }
                await new Promise((resolve) => setTimeout(resolve, 10));
            }
            if (runwieldSessionId) await this.closingRetainedSessions.get(runwieldSessionId);
            else await Promise.all(this.closingRetainedSessions.values());
            const sessions = [...owned].map((sessionId) => {
                const session = this.store.getSessionById(sessionId);
                const manifest = session && this.store.readSessionManifest(sessionId, session.projectId);
                return {
                    sessionId,
                    state: manifest ? "idle" : "unknown",
                    generation: manifest ? Date.parse(manifest.updatedAt) : null,
                };
            });
            const settled = sessions.every((session) => session.state === "idle");
            return { status: settled ? ("settled" as const) : ("unsettled" as const), sessions };
        })();
        if (!runwieldSessionId) {
            this.drainPromise = drain;
            void drain
                .finally(() => {
                    this.drainPromise = null;
                })
                .catch(() => {});
        }
        return drain;
    }

    close() {
        if (this.closing) return this.closing;
        this.draining = true;
        this.closing = (async () => {
            // Accepted operations can wait for a model or a browser answer. Cancel
            // those waits before draining them, while their store is still open.
            for (const session of this.runtime.listSessions()) this.runtime.cancelSession(session.id, "stop");
            while (this.backgroundOperations.size) await Promise.all(this.backgroundOperations);
            await Promise.all(this.closingRetainedSessions.values());
            await this.runtime.closeAllSessionsWhenIdle();
            this.closed = true;
            for (const retained of this.retainedSessions.values()) retained.unsubscribe();
            this.retainedSessions.clear();
            this.operationListeners.clear();
            this.operationChanges.clear();
            this.notificationListeners.clear();
            for (const operationId of this.remoteNotificationStreams.keys()) this.closeRemoteNotifications(operationId);
            this.operations.clear();
            this.createRequests.clear();
            this.pendingCreateRequests.clear();
            for (const attached of this.attachedOperations.values()) attached.close();
            this.attachedOperations.clear();
            this.knownTargets.clear();
            const reviews = [...this.codeReviewRefreshContexts.values()];
            this.codeReviewRefreshContexts.clear();
            await Promise.all(reviews.map(({ guideAgent }) => guideAgent && cleanupReviewAgentState(guideAgent)));
        })();
        return this.closing;
    }

    notifyOperation(operationId: string) {
        const status = this.operations.get(operationId)?.status || "unknown";
        for (const listener of [...(this.operationChanges.get(operationId) || [])]) listener(status);
        const listeners = this.operationListeners.get(operationId);
        if (!listeners?.size) return;
        const snapshot = this.getOperation(operationId);
        for (const listener of [...listeners]) listener(snapshot);
    }

    setOperation(operationId: string, record: WorkspaceOperationRecord) {
        if (this.closed) return;
        const previous = this.operations.get(operationId);
        if (previous?.status !== "running" && previous) return;
        const priorInteraction = previous?.liveInteraction?.interactionId;
        if (
            priorInteraction &&
            (record.status !== "running" || priorInteraction !== record.liveInteraction?.interactionId)
        ) {
            const key = `${operationId}:${priorInteraction}`;
            const guideAgent = this.codeReviewRefreshContexts.get(key)?.guideAgent;
            this.codeReviewRefreshContexts.delete(key);
            if (guideAgent) void this.runBackgroundOperation(() => cleanupReviewAgentState(guideAgent));
        }
        if (record.status === "running") {
            this.operations.set(operationId, {
                ...record,
                browserNotificationPolicy: this.resolveBrowserNotificationPolicy(record.projectId),
            });
        } else {
            if (previous?.createReceipt && this.store.getOperationReceipt(operationId)) {
                this.store.updateOperationReceipt(operationId, {
                    status: record.status === "completed" ? "completed" : "failed",
                    resultBody: { ok: record.status === "completed" },
                    errorMessage: record.error,
                });
            }
            const stopped = record.events.findLast(
                (event): event is RuntimeAttentionRequestedEvent =>
                    event.type === "attention_requested" &&
                    event.reason === "agentStopped" &&
                    !event.eventId &&
                    !event.notificationSurface,
            );
            this.operations.set(operationId, {
                status: record.status,
                projectId: record.projectId,
                runwieldSessionId: record.runwieldSessionId || null,
                error: record.error,
                events: stopped
                    ? [
                          {
                              type: stopped.type,
                              reason: stopped.reason,
                              agentName: stopped.agentName,
                              sessionName: stopped.sessionName,
                              sessionId: stopped.sessionId,
                              timestamp: stopped.timestamp,
                          },
                      ]
                    : [],
                browserNotificationPolicy:
                    previous?.browserNotificationPolicy || this.resolveBrowserNotificationPolicy(record.projectId),
            });
            this.closeRemoteNotifications(operationId);
            this.attachedOperations.get(operationId)?.close();
            this.attachedOperations.delete(operationId);
            const known = record.runwieldSessionId && this.knownTargets.get(record.runwieldSessionId);
            if (known && record.runtimeSessionId) {
                for (const [id, target] of known) {
                    if (target.runtimeSessionId === record.runtimeSessionId) known.delete(id);
                }
            }
        }
        this.notifyOperation(operationId);
    }

    closeRemoteNotifications(operationId: string) {
        const stream = this.remoteNotificationStreams.get(operationId);
        if (!stream) return;
        this.remoteNotificationStreams.delete(operationId);
        void stream.then((close) => close()).catch(() => {});
    }

    /** Release a task owner only when no task, result, or user submission still needs it. */
    async releaseRetainedIfDrained(executionId: string) {
        const retained = this.retainedSessions.get(executionId);
        if (!retained) return;
        if (
            [...this.operations.values()].some(
                (operation) => operation.runtimeSessionId === retained.sessionId && operation.status === "running",
            )
        )
            return;
        const tasks = this.runtime.getSessionBackgroundTaskState(retained.sessionId);
        if (tasks && (tasks.active > 0 || tasks.pending > 0)) return;
        // Release only this execution. Other executions of the saved Session may still have work.
        this.retainedSessions.delete(executionId);
        retained.unsubscribe();
        const closing = this.runtime.closeSessionWhenIdle(retained.sessionId);
        this.closingRetainedSessions.set(executionId, closing);
        try {
            await closing;
        } finally {
            if (this.closingRetainedSessions.get(executionId) === closing) {
                this.closingRetainedSessions.delete(executionId);
            }
        }
    }

    preserveTaskOwnerOrClose(sessionId: string, operationId: string) {
        const snapshot = this.runtime.getSessionSnapshot(sessionId);
        const runwieldSessionId = snapshot?.managed?.runwieldSessionId;
        const tasks = this.runtime.getSessionBackgroundTaskState(sessionId);
        if (runwieldSessionId && (snapshot?.busy || tasks?.active || tasks?.pending)) {
            this.retainContinuationSession(runwieldSessionId, sessionId, operationId);
        } else {
            void this.runtime.closeSessionWhenIdle(sessionId);
        }
    }

    retainContinuationSession(runwieldSessionId: string, sessionId: string, operationId: string) {
        const executionId = sessionId;
        const previous = this.retainedSessions.get(executionId);
        if (previous) previous.unsubscribe();
        let currentOperationId = operationId;
        let unsubscribe = () => {};
        const receive = (event: SessionRuntimeEvent) => {
            // Transcript replay describes saved work; it must not reopen background operations.
            if (event.eventId) return;
            if (event.type === "session_replaced" && event.reason === "prompt_template") {
                const nextId = event.newSessionId;
                const oldId = sessionId;
                unsubscribe();
                sessionId = nextId;
                const record = this.operations.get(currentOperationId);
                if (record?.status === "running") {
                    record.runtimeSessionId = nextId;
                    record.events = [];
                    record.runwieldSessionId =
                        this.runtime.getSessionSnapshot(nextId)?.managed?.runwieldSessionId || null;
                }
                this.retainedSessions.set(executionId, { sessionId: nextId, unsubscribe: () => unsubscribe() });
                unsubscribe = this.runtime.subscribeSessionEvents(nextId, receive);
                void this.runtime.closeSessionWhenIdle(oldId);
                return;
            }
            if (event.type === "user_message" && event.origin === "background_task_result") {
                currentOperationId = `background:${executionId}:${event.receiptId ?? event.taskId}`;
                this.setOperation(currentOperationId, {
                    status: "running",
                    projectId: this.operations.get(operationId)?.projectId || "",
                    runwieldSessionId,
                    runtimeSessionId: sessionId,
                    events: [],
                });
                this.runtime.setInteractionAdapter(
                    sessionId,
                    this.createInteractionAdapter({ operationId: currentOperationId }),
                );
            }
            this.appendOperationEvent(currentOperationId, event);
            if (event.type === "busy_changed" && !event.busy && currentOperationId !== operationId) {
                const record = this.operations.get(currentOperationId);
                if (record) this.setOperation(currentOperationId, { ...record, status: "completed" });
            }
            if (
                (event.type === "busy_changed" && !event.busy) ||
                event.type === "background_task_settled" ||
                event.type === "cancellation"
            ) {
                queueMicrotask(() => void this.releaseRetainedIfDrained(executionId));
            }
        };
        unsubscribe = this.runtime.subscribeSessionEvents(sessionId, receive);
        this.retainedSessions.set(executionId, { sessionId, unsubscribe: () => unsubscribe() });
    }

    appendOperationEvent(operationId: string, event: SessionRuntimeEvent) {
        const record = this.operations.get(operationId);
        if (!record || record.status !== "running") return;
        appendLiveSessionEvent(record.events, event);
        if (!record.runwieldSessionId && record.runtimeSessionId) {
            record.runwieldSessionId =
                this.runtime.getSessionSnapshot(record.runtimeSessionId)?.managed?.runwieldSessionId || null;
        }
        if (record.createReceipt && record.runwieldSessionId && !this.store.getOperationReceipt(operationId)) {
            this.store.createOrGetOperationReceipt({
                ...record.createReceipt,
                projectId: record.projectId,
                runwieldSessionId: record.runwieldSessionId,
                kind: "continuation",
                operationId,
            });
            this.store.updateOperationReceipt(operationId, { status: "running" });
        }
        this.notifyAttention(record, event);
        this.notifyOperation(operationId);
    }

    /** Follow a user-approved new Session while retaining the original workflow Session. */
    subscribeOperationSession(operationId: string, sessionId: string) {
        let unsubscribe = () => {};
        const receive = (event: SessionRuntimeEvent) => {
            this.appendOperationEvent(operationId, event);
            if (event.type !== "session_replaced" || event.reason !== "prompt_template") return;
            unsubscribe();
            const record = this.operations.get(operationId);
            if (record?.status === "running") {
                record.runtimeSessionId = event.newSessionId;
                record.runwieldSessionId =
                    this.runtime.getSessionSnapshot(event.newSessionId)?.managed?.runwieldSessionId || null;
                record.events = [];
            }
            unsubscribe = this.runtime.subscribeSessionEvents(event.newSessionId, receive);
        };
        unsubscribe = this.runtime.subscribeSessionEvents(sessionId, receive);
        return () => unsubscribe();
    }

    notifyAttention(record: WorkspaceOperationRecord, event: SessionRuntimeEvent) {
        if (event.type !== "attention_requested" || event.notificationSurface !== "workspace" || event.eventId) return;
        if (!record.runwieldSessionId) return;
        const notification = {
            event,
            url: `/projects/${encodeURIComponent(record.projectId)}/sessions/${encodeURIComponent(
                record.runwieldSessionId,
            )}`,
            policy: this.resolveBrowserNotificationPolicy(record.projectId),
        };
        for (const listener of this.notificationListeners) {
            try {
                listener(notification);
            } catch (error) {
                console.warn("Workspace notification subscriber disconnected:", error);
            }
        }
    }

    subscribeNotifications(listener: (notification: WorkspaceAttentionNotification) => void) {
        this.notificationListeners.add(listener);
        return () => this.notificationListeners.delete(listener);
    }

    async watchRemoteNotifications(operationId: string, operation: WorkspaceOperationRecord | undefined) {
        if (this.closed || !operation?.remote || !operation.runwieldSessionId) return;
        let stream = this.remoteNotificationStreams.get(operationId);
        if (!stream) {
            stream = liveSession.subscribeAttention(operation.runwieldSessionId, operationId, (event) => {
                this.notifyAttention(operation, event);
            });
            this.remoteNotificationStreams.set(operationId, stream);
        }
        try {
            await stream;
            if (this.operations.get(operationId)?.status !== "running") this.closeRemoteNotifications(operationId);
        } catch (error) {
            if (this.remoteNotificationStreams.get(operationId) === stream) {
                this.remoteNotificationStreams.delete(operationId);
            }
            throw error;
        }
    }

    /** Observe state changes without constructing transcript snapshots until the reader asks. */
    subscribeOperationChanges(operationId: string, listener: (status: string) => void) {
        let listeners = this.operationChanges.get(operationId);
        if (!listeners) {
            listeners = new Set();
            this.operationChanges.set(operationId, listeners);
        }
        listeners.add(listener);
        listener(this.operations.get(operationId)?.status || this.getOperation(operationId).status);
        return () => {
            listeners.delete(listener);
            if (!listeners.size) this.operationChanges.delete(operationId);
        };
    }

    resolveBrowserNotificationPolicy(projectId: string) {
        const project = typeof this.store.projects.get === "function" ? this.store.projects.get(projectId) : null;
        const raw = project ? getMergedCustomSetting("notifications", project.currentRoot) : undefined;
        return normalizeBrowserNotificationPolicy(raw as NotificationSettingsRecord | undefined);
    }

    subscribeOperation(operationId: string, listener: OperationSnapshotListener) {
        let listeners = this.operationListeners.get(operationId);
        if (!listeners) {
            listeners = new Set();
            this.operationListeners.set(operationId, listeners);
        }
        listeners.add(listener);
        listener(this.getOperation(operationId));
        return () => {
            const current = this.operationListeners.get(operationId);
            if (!current) return;
            current.delete(listener);
            if (!current.size) this.operationListeners.delete(operationId);
        };
    }

    async listSessionOptions(projectId: string, runwieldSessionId?: string) {
        const projectRoot = requireOwnerProjectRoot(this.store, projectId);
        const commands = async () => {
            if (!runwieldSessionId) {
                const [templates, skills] = await Promise.all([
                    listPromptTemplates({ cwd: projectRoot }),
                    listSkills({ cwd: projectRoot }),
                ]);
                return { templates, skills };
            }
            return await this.runtime.listCatalogedSessionCommands(projectId, runwieldSessionId);
        };
        const agentOptions = await listUserAgentOptions(projectRoot);
        const defaultAgent = await getDefaultUserAgentOption(projectRoot);
        const models = await listUserModelOptions();
        const {
            provider: defaultProvider,
            model: defaultModel,
            thinkingLevel,
        } = modelPreferences.defaults(projectRoot);
        const defaultThinkingLevel = thinkingLevel || "default";
        const { templates, skills } = await commands();
        const builtins = this.commands.list();
        // Options load infrequently, unlike animation renders. Refresh settings
        // edited by another surface/process before publishing visibility.
        refreshNativeSettings();
        const thinkingLevels: WorkspaceThinkingLevels = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
        return {
            mascot: isMascotEnabled(projectRoot),
            defaults: {
                agentName: defaultAgent.name,
                model: defaultAgent.defaults.model || defaultModel || "",
                provider: defaultAgent.defaults.provider || defaultProvider || "",
                thinkingLevel: defaultAgent.defaults.thinkingLevel || defaultThinkingLevel,
            },
            agents: agentOptions,
            commands: [
                ...builtins.map((command) => ({
                    name: command.name,
                    description: command.description,
                    kind: "action" as const,
                })),
                ...templates
                    .filter((template) => !this.commands.isReserved(template.name))
                    .map((template) => ({
                        name: template.name,
                        description: template.description,
                        kind: "prompt" as const,
                    })),
                ...skills.map((skill) => ({
                    name: `skill:${skill.name}`,
                    description: skill.description,
                    kind: "prompt" as const,
                })),
            ],
            models,
            thinkingLevels,
        };
    }

    listSessions(projectId: string, options: SessionListOptions = {}) {
        return listSavedSessions(this.store, projectId, options);
    }

    private requireSavedSession(projectId: string, runwieldSessionId: string) {
        const session = this.store.getSessionById(runwieldSessionId);
        if (!session || !sessionBelongsToOwnerProject(this.store, session, projectId)) {
            throw new Error("Session not found.");
        }
        return session;
    }

    async readVerifiedTimeline(runwieldSessionId: string, options: TimelineOptions = {}) {
        const session = this.store.getSessionById(runwieldSessionId);
        if (!session || (options.projectId && !sessionBelongsToOwnerProject(this.store, session, options.projectId))) {
            throw new Error("Session not found.");
        }
        const manifest = this.store.readSessionManifest(runwieldSessionId, session.projectId);
        if (!manifest) throw new Error("Saved Session history is unavailable.");
        const generation = await savedHistoryGeneration(manifest);
        const projection = await projectAggregateTranscript({
            cwd: session.transcriptCwd,
            runwieldSessionId,
            currentSegmentId: manifest.currentSegmentId,
            segments: manifest.segments,
            cursorEventId: options.cursorEventId,
            limit: options.limit,
            latest: options.latest,
            beforeEventId: options.beforeEventId,
        });
        if (projection.ok) {
            projection.snapshot.name = await readSessionDisplayName(
                manifest.segments.map((segment) => segment.transcriptPath),
            );
            projection.snapshot.planAssociations = manifest.planAssociations || [];
        }
        return {
            artifacts: this.store.listSessionArtifacts(runwieldSessionId, session.projectId),
            ...projection,
            generation,
        };
    }

    async validateAgentSelection(agentName: string | undefined, projectRoot: string) {
        if (typeof agentName !== "string" || !agentName) return;
        await requireUserAgentOption(agentName, projectRoot);
    }

    async validateModelSelection(model: string | undefined, provider: string | undefined) {
        if (typeof model !== "string" || !model) return;
        await requireUserModelOption(model, provider || "");
    }

    validateThinkingSelection(
        thinkingLevel: string | undefined,
        sessionOptions: ThinkingSelectionOptions,
    ): asserts thinkingLevel is WorkspaceThinkingLevel | "" | undefined {
        if (typeof thinkingLevel !== "string" || !thinkingLevel) return;
        if (!sessionOptions.thinkingLevels.includes(thinkingLevel)) {
            throw new Error("Selected thinking level is not supported.");
        }
    }

    async applyPendingConfiguration(runtimeSessionId: string, pendingConfiguration: PendingSessionConfiguration) {
        if (pendingConfiguration.agentName) {
            const result = await applyUserAgentSelection(
                this.runtime,
                runtimeSessionId,
                pendingConfiguration.agentName,
            );
            if (!result.ok) throw new Error(result.error || "Selected Agent could not be applied.");
        }
        if (pendingConfiguration.model) {
            const result = await applyUserModelSelection(
                this.runtime,
                runtimeSessionId,
                pendingConfiguration.model,
                pendingConfiguration.provider || "",
            );
            if (!result.ok) throw new Error(result.error || "Selected model could not be applied.");
        }
    }

    async configureSession(options: ConfigureSessionOptions) {
        const session = this.store.getSessionById(options.runwieldSessionId);
        if (!session || !sessionBelongsToOwnerProject(this.store, session, options.projectId)) {
            throw new Error("Session not found.");
        }
        const projectRoot = requireOwnerProjectRoot(this.store, options.projectId);
        const sessionOptions = await this.listSessionOptions(options.projectId);
        await this.validateAgentSelection(options.agentName, projectRoot);
        await this.validateModelSelection(options.model, options.provider);
        this.validateThinkingSelection(options.thinkingLevel, sessionOptions);
        const record = this.operations.get(options.operationId);
        if (
            record?.projectId !== options.projectId ||
            record.runwieldSessionId !== options.runwieldSessionId ||
            !record.runtimeSessionId ||
            record.remote ||
            record.status !== "running"
        ) {
            throw new Error("Settings are not available for this running agent.");
        }
        this.requireSelectedTarget(record, options.selection);
        const pendingConfiguration = {
            ...(options.agentName ? {} : record.pendingConfiguration || {}),
            ...(options.agentName ? { agentName: options.agentName } : {}),
            ...(options.model ? { model: options.model, provider: options.provider || "" } : {}),
        };
        if (options.thinkingLevel) {
            const result = await this.runtime.setSessionThinkingLevel(record.runtimeSessionId, options.thinkingLevel);
            if (!result?.ok) throw new Error(result?.error || "Selected thinking level could not be applied.");
        }
        const staged = Object.keys(pendingConfiguration).length > 0;
        this.setOperation(options.operationId, {
            ...record,
            pendingConfiguration: staged ? pendingConfiguration : undefined,
        });
        return {
            ok: true,
            status: staged ? "staged" : "applied",
            pendingConfiguration: staged ? pendingConfiguration : null,
        };
    }

    archiveSession(options: WorkspaceSessionArchiveRequest) {
        return Promise.try(() => {
            requireOwnerProjectRoot(this.store, options.projectId);
            this.requireSavedSession(options.projectId, options.runwieldSessionId);
            const archived = this.store.archiveSession(options.runwieldSessionId, options.projectId);
            return { runwieldSessionId: archived.runwieldSessionId, archivedAt: archived.archivedAt };
        });
    }

    unarchiveSession(options: WorkspaceSessionArchiveRequest) {
        requireOwnerProjectRoot(this.store, options.projectId);
        const session = this.store.getSessionById(options.runwieldSessionId);
        if (!session || !sessionBelongsToOwnerProject(this.store, session, options.projectId)) {
            throw new Error("Session not found.");
        }
        const restored = this.store.unarchiveSession(options.runwieldSessionId, options.projectId);
        return { runwieldSessionId: restored.runwieldSessionId, archivedAt: restored.archivedAt };
    }

    private operationTarget(operation: WorkspaceOperationRecord) {
        return (
            operation.target ??
            (operation.runtimeSessionId ? this.runtime.getSessionLiveTarget(operation.runtimeSessionId) : undefined)
        );
    }

    private requireSelectedTarget(operation: WorkspaceOperationRecord, selection?: WorkspaceLiveSelection) {
        const target = this.operationTarget(operation);
        if (
            target &&
            (!selection ||
                target.operationId !== selection.operationId ||
                target.runtimeSessionId !== selection.runtimeSessionId)
        ) {
            throw new Error("The selected running agent has changed. Connect again.");
        }
        if (!target && selection) throw new Error("The selected running agent is no longer available.");
        return target;
    }

    cancelOperation(options: OperationOptions) {
        return Promise.try(() => {
            const operation = this.operations.get(options.operationId);
            if (!operation || operation.status !== "running") throw new Error("No running turn to stop.");
            const target = this.requireSelectedTarget(operation, options.selection);
            if (target) return liveSession.command(target, { action: "stop" });
            if (!operation.runtimeSessionId || operation.remote) throw new Error("No running turn to stop.");
            return this.runtime.cancelSession(operation.runtimeSessionId);
        });
    }

    async submitSteering(options: WorkspaceSteeringSubmission) {
        this.requireSavedSession(options.projectId, options.runwieldSessionId);
        const receipt = this.store.createOrGetOperationReceipt({
            kind: "continuation",
            projectId: options.projectId,
            runwieldSessionId: options.runwieldSessionId,
            requestId: options.requestId,
            requestHash: stableHash({ kind: "steering", text: options.text, images: options.images }),
        });
        if (!receipt.wasCreated) {
            if (receipt.status === "completed") return { ok: true, queued: true };
            if (receipt.status === "failed") return { ok: false, queued: false };
            throw new Error("Session outcome is unknown. Refresh before retrying. Your draft is retained.");
        }
        // Leave an unknown receipt if dispatch throws: the owner may have received the message.
        const result = await this.steerOperation(options);
        const queued = Boolean(result.ok && result.queued);
        this.store.updateOperationReceipt(receipt.operationId, {
            status: queued ? "completed" : "failed",
            resultBody: { ok: queued, queued },
        });
        return result;
    }

    steerOperation(options: WorkspaceSteeringRequest) {
        return Promise.try<SteerSessionResult | LiveSessionCommandResult>(() => {
            const operation = this.operations.get(options.operationId);
            if (
                operation?.projectId !== options.projectId ||
                operation.status !== "running" ||
                !operation.runtimeSessionId
            ) {
                throw new Error("The turn has finished. Send your message as a follow-up.");
            }
            const target = this.requireSelectedTarget(operation, options.selection);
            if (target)
                return liveSession.command(target, {
                    action: "steer",
                    inputSurface: "workspace",
                    requestId: options.requestId,
                    text: options.text,
                    images: options.images,
                });
            return this.runtime.steerSession(operation.runtimeSessionId, options.text, options.images, "workspace");
        });
    }

    registerInteraction(
        operationId: string,
        request: RuntimeInteractionRequest,
        answer: NonNullable<WorkspaceOperationRecord["answer"]>,
    ) {
        const current = this.operations.get(operationId);
        if (!current) throw new Error("The running turn is no longer available.");
        const interactionId = String(request.id);
        const planReview = request.type === "plan_review" ? safePlanReviewReference(request) : null;
        const codeReview = request.type === "code_review" ? safeCodeReviewReference(request) : null;
        const artifactReview = request.type === "artifact_review" ? safeArtifactReviewReference(request) : null;
        if (codeReview) {
            const meta = request._meta && typeof request._meta === "object" ? request._meta : {};
            const executionCwd = typeof meta.executionCwd === "string" ? meta.executionCwd.trim() : "";
            const targetBranch = typeof meta.targetBranch === "string" ? meta.targetBranch.trim() : "";
            if (executionCwd && targetBranch) {
                this.codeReviewRefreshContexts.set(`${operationId}:${interactionId}`, {
                    cwd: executionCwd,
                    targetBranch,
                    planContent: meta.planContent,
                    ...(typeof meta.targetBaseRef === "string" ? { targetBaseRef: meta.targetBaseRef } : {}),
                    ...(typeof meta.initialTargetCommit === "string"
                        ? { initialTargetCommit: meta.initialTargetCommit }
                        : {}),
                    ...(meta.sourceTrees && {
                        display: {
                            trees: meta.sourceTrees,
                            revision: codeReview.documentRevision,
                            rawPatch: codeReview.rawPatch,
                        },
                    }),
                });
            }
        }
        const reviewUrl = planReview
            ? `/projects/${encodeURIComponent(current.projectId)}/plans/${encodeURIComponent(
                  planReview.planId,
              )}?session=${encodeURIComponent(current.runwieldSessionId || "")}&operation=${encodeURIComponent(
                  operationId,
              )}&interaction=${encodeURIComponent(interactionId)}`
            : codeReview
              ? `/projects/${encodeURIComponent(current.projectId)}/sessions/${encodeURIComponent(
                    current.runwieldSessionId || "",
                )}/review/code?operation=${encodeURIComponent(operationId)}&interaction=${encodeURIComponent(interactionId)}`
              : artifactReview
                ? `/projects/${encodeURIComponent(current.projectId)}/sessions/${encodeURIComponent(
                      current.runwieldSessionId || "",
                  )}/artifacts/${encodeURIComponent(artifactReview.artifactId)}`
                : null;
        if ((planReview || codeReview) && reviewUrl) {
            const meta = request._meta && typeof request._meta === "object" ? request._meta : {};
            if (typeof meta.onSurfaceReady === "function") {
                const integrated = (planReview && this.integratedPlans) || (codeReview && this.integratedCodeReview);
                meta.onSurfaceReady({ url: integrated ? "" : reviewUrl, opened: false });
            }
        }
        this.setOperation(operationId, {
            ...current,
            planReviewVersion: planReview ? request._meta?.displayedVersion : undefined,
            liveInteraction: {
                interactionId,
                request: {
                    id: interactionId,
                    type: request.type,
                    prompt: request.prompt,
                    options: Array.isArray(request.options)
                        ? request.options.map((option: RuntimeInteractionOption) => ({
                              value: option.value,
                              label: option.label,
                              description: option.description,
                          }))
                        : [],
                    defaultValue: request.defaultValue,
                    placeholder: request.placeholder,
                    allowEmpty: request.allowEmpty === true,
                    ...(request.otherOptionValue && { otherOptionValue: request.otherOptionValue }),
                    ...(planReview && { planReview, reviewUrl }),
                    ...(codeReview && {
                        codeReview: this.integratedCodeReview ? { ...codeReview, planId: current.planId ||
                            (current.runtimeSessionId ? this.runtime.getSessionSnapshot(current.runtimeSessionId)?.activeExecutionWorkflow?.triageMeta?.planId : undefined) } : codeReview,
                        ...(!this.integratedCodeReview && { reviewUrl }),
                    }),
                    ...(artifactReview && { artifactReview, reviewUrl }),
                },
            },
            answer,
        });
        const projected = this.operations.get(operationId)?.liveInteraction?.request;
        if (projected) this.runtimeInteractions.set(projected, request);
    }

    getRuntimeInteraction(operationId: string, interactionId: string) {
        const interaction = this.operations.get(operationId)?.liveInteraction;
        return interaction?.interactionId === interactionId
            ? this.runtimeInteractions.get(interaction.request)
            : undefined;
    }

    async resolveSubmission(options: SubmissionLookup) {
        const receipt = this.store.readOperationReceiptByRequest({
            projectId: options.projectId,
            runwieldSessionId: options.runwieldSessionId || undefined,
            requestId: options.requestId,
            deviceId: null,
        });
        const pending = this.createRequests.get(`:${options.projectId}:${options.requestId}`);
        const result = receipt?.resultBody;
        return {
            result:
                typeof result?.ok === "boolean"
                    ? { ok: result.ok, ...(typeof result.queued === "boolean" ? { queued: result.queued } : {}) }
                    : null,
            status:
                receipt && ["completed", "failed", "conflict"].includes(receipt.status)
                    ? ("accepted" as const)
                    : receipt || pending
                      ? ("unknown" as const)
                      : ("no_receipt" as const),
            sessionId: receipt?.runwieldSessionId || null,
            operationId: receipt?.operationId || pending?.operationId || null,
            outcome: receipt?.status || null,
            generation: receipt?.runwieldSessionId
                ? await this.historyRevision(receipt.runwieldSessionId, options.projectId)
                : null,
        };
    }

    createInteractionAdapter(options: OperationOptions): RuntimeInteractionAdapter {
        return {
            supportsInteraction: () => true,
            requestInteraction: (request: RuntimeInteractionRequest, signal?: AbortSignal) => {
                if (this.closing) return Promise.resolve({ outcome: "canceled" });
                const interactionId = String(request.id || crypto.randomUUID());
                return new Promise<RuntimeInteractionResponse>((resolve, reject) => {
                    const current = this.operations.get(options.operationId);
                    if (!current || current.status !== "running") {
                        reject(new Error("Workspace operation is not running."));
                        return;
                    }
                    this.registerInteraction(options.operationId, request, { resolve, reject });
                    const abort = () => {
                        const latest = this.operations.get(options.operationId);
                        if (latest?.liveInteraction?.interactionId === interactionId) {
                            this.setOperation(options.operationId, {
                                ...latest,
                                liveInteraction: undefined,
                                planReviewVersion: undefined,
                                answer: null,
                            });
                        }
                        reject(new DOMException("Interaction canceled.", "AbortError"));
                    };
                    signal?.addEventListener("abort", abort, { once: true });
                    if (signal?.aborted) abort();
                });
            },
            cancelAll: () => {
                const current = this.operations.get(options.operationId);
                current?.answer?.reject(new Error("Interaction canceled."));
            },
        };
    }

    async createSession(options: CreateSessionOptions): Promise<CreateSessionResult> {
        if (this.draining) throw new Error("Session connection is draining.");
        if (!options.text?.trim() && !options.images?.length) throw new Error("A message or image is required.");
        await Promise.resolve();
        const project = this.store.projects.get(options.projectId);
        if (!project || project.status !== "active") throw new Error("Project not found.");
        const projectRoot = requireOwnerProjectRoot(this.store, options.projectId);
        const defaultAgent = await getDefaultUserAgentOption(projectRoot);
        const launch = {
            agentName: options.agentName || defaultAgent.name,
            model: options.model || "",
            provider: options.provider || "",
            thinkingLevel: options.thinkingLevel || "default",
        };
        const sessionOptions = await this.listSessionOptions(options.projectId);
        await this.validateAgentSelection(launch.agentName, projectRoot);
        await this.validateModelSelection(launch.model, launch.provider);
        if (launch.thinkingLevel !== "default" && !sessionOptions.thinkingLevels.includes(launch.thinkingLevel)) {
            throw new Error("Selected thinking level is not supported.");
        }
        const requestHash = stableHash({
            kind: "create",
            projectId: options.projectId,
            text: options.text,
            images: options.images || [],
            launch,
        });
        const savedReceipt = this.store.findOperationReceiptByRequest({
            deviceId: options.deviceId || null,
            projectId: options.projectId,
            requestId: options.requestId,
            requestHash,
        });
        if (savedReceipt) {
            return {
                operationId: savedReceipt.operationId,
                status: savedReceipt.status,
                runwieldSessionId: savedReceipt.runwieldSessionId,
            };
        }
        const createKey = `${options.deviceId || ""}:${options.projectId}:${options.requestId}`;
        const existing = this.createRequests.get(createKey);
        if (existing) {
            if (existing.requestHash !== requestHash) {
                throw new Error("Operation request id was reused with different input");
            }
            const operation = this.operations.get(existing.operationId);
            return {
                operationId: existing.operationId,
                status: operation?.status || "running",
                runwieldSessionId: operation?.runwieldSessionId || null,
            };
        }
        const pending = this.pendingCreateRequests.get(createKey);
        if (pending) {
            if (pending.requestHash !== requestHash) {
                throw new Error("Operation request id was reused with different input");
            }
            await pending.settled;
            return await this.createSession(options);
        }
        let releasePending: VoidResolver = () => {};
        const reservation = {
            requestHash,
            settled: new Promise<void>((resolve) => {
                releasePending = resolve;
            }),
        };
        this.pendingCreateRequests.set(createKey, reservation);
        try {
            let preparedSessionId = "";
            let preparedModelOverride = "";
            if ((options.images || []).length > 0) {
                try {
                    const created = await this.runtime.createSession({
                        cwd: project.currentRoot,
                        deferPersistenceUntilFirstMessage: true,
                    });
                    preparedSessionId = created.sessionId;
                    if (launch.model) {
                        const modelResult = await this.runtime.reconfigureSessionModel(
                            preparedSessionId,
                            launch.model,
                            launch.provider,
                        );
                        if (!modelResult?.ok) throw new Error("Selected model could not be applied.");
                    }
                    if (launch.thinkingLevel !== "default") {
                        const thinkingLevel = launch.thinkingLevel as WorkspaceThinkingLevel;
                        const thinkingResult = await this.runtime.setSessionThinkingLevel(
                            preparedSessionId,
                            thinkingLevel,
                        );
                        if (!thinkingResult?.ok) throw new Error("Selected thinking level could not be applied.");
                    }
                    const preflight = await this.runtime.preflightUserTurnImages(preparedSessionId, {
                        initialRequest: options.text,
                        initialImages: options.images || [],
                        agentName: launch.agentName,
                    });
                    if (!preflight.ok) throw new ImageSubmissionValidationError(preflight.message);
                    preparedModelOverride =
                        "preparedModelOverride" in preflight ? preflight.preparedModelOverride || "" : "";
                } catch (error) {
                    if (preparedSessionId) this.runtime.closeSessionWhenIdle(preparedSessionId);
                    throw error;
                }
            }
            const repeated = this.createRequests.get(createKey);
            if (repeated) {
                if (preparedSessionId) this.runtime.closeSessionWhenIdle(preparedSessionId);
                if (repeated.requestHash !== requestHash) {
                    throw new Error("Operation request id was reused with different input");
                }
                const operation = this.operations.get(repeated.operationId);
                return {
                    operationId: repeated.operationId,
                    status: operation?.status || "running",
                    runwieldSessionId: operation?.runwieldSessionId || null,
                };
            }
            const operationId = crypto.randomUUID();
            this.createRequests.set(createKey, { requestHash, operationId });
            this.setOperation(operationId, {
                createReceipt: { requestId: options.requestId, requestHash, deviceId: options.deviceId || null },
                status: "running",
                projectId: options.projectId,
                events: [],
                runwieldSessionId: null,
            });
            this.runBackgroundOperation(async () => {
                let sessionId = preparedSessionId;
                let unsubscribe = () => {};
                try {
                    if (!sessionId) {
                        const created = await this.runtime.createSession({
                            cwd: project.currentRoot,
                            deferPersistenceUntilFirstMessage: true,
                        });
                        sessionId = created.sessionId;
                    }
                    this.setOperation(operationId, {
                        ...(this.operations.get(operationId) || { projectId: options.projectId, events: [] }),
                        status: "running",
                        runtimeSessionId: sessionId,
                        runwieldSessionId:
                            this.runtime.getSessionSnapshot(sessionId)?.managed?.runwieldSessionId || null,
                    });
                    this.runtime.setInteractionAdapter(sessionId, this.createInteractionAdapter({ operationId }));
                    unsubscribe = this.subscribeOperationSession(operationId, sessionId);
                    if (!preparedSessionId) {
                        if (launch.model) {
                            const modelResult = await applyUserModelSelection(
                                this.runtime,
                                sessionId,
                                launch.model,
                                launch.provider,
                            );
                            if (!modelResult.ok) {
                                throw new Error(modelResult.error || "Selected model could not be applied.");
                            }
                        }
                        if (launch.thinkingLevel !== "default") {
                            const thinkingLevel = launch.thinkingLevel as WorkspaceThinkingLevel;
                            const thinkingResult = await this.runtime.setSessionThinkingLevel(sessionId, thinkingLevel);
                            if (!thinkingResult?.ok) throw new Error("Selected thinking level could not be applied.");
                        }
                    }
                    const result = await this.runtime.promptUserTurn(sessionId, {
                        initialRequest: options.text,
                        initialImages: options.images || [],
                        agentName: launch.agentName,
                        preparedModelOverride,
                    });
                    const effectiveId = result.replacementSessionId || sessionId;
                    const pending = this.operations.get(operationId)?.pendingConfiguration;
                    if (result.ok && pending) await this.applyPendingConfiguration(effectiveId, pending);
                    const snapshot = this.runtime.getSessionSnapshot(effectiveId);
                    const runwieldSessionId = snapshot?.managed?.runwieldSessionId || null;
                    this.setOperation(operationId, {
                        ...(this.operations.get(operationId) || { projectId: options.projectId, events: [] }),
                        status: result.ok ? "completed" : "failed",
                        runwieldSessionId,
                        error: result.error,
                    });
                } catch (error) {
                    this.setOperation(operationId, {
                        ...(this.operations.get(operationId) || { projectId: options.projectId, events: [] }),
                        status: "failed",
                        error: codeFromError(error),
                    });
                } finally {
                    unsubscribe();
                    if (sessionId) this.preserveTaskOwnerOrClose(sessionId, operationId);
                }
            });
            return { operationId, status: "running", runwieldSessionId: null };
        } finally {
            if (this.pendingCreateRequests.get(createKey) === reservation) {
                this.pendingCreateRequests.delete(createKey);
            }
            releasePending();
        }
    }

    /**
     * Open the saved Plan review without sending a user turn. A running review keeps its
     * existing operation and interaction; a dormant Session gets a new operation.
     */
    startPlanReview(options: StartPlanReviewOptions) {
        return Promise.try(() => this.openSavedPlanReview(options));
    }

    private openSavedPlanReview(options: StartPlanReviewOptions) {
        const session = this.store.getSessionById(options.runwieldSessionId);
        if (!session || !sessionBelongsToOwnerProject(this.store, session, options.projectId)) {
            throw new Error("Session not found.");
        }
        requireOwnerProjectRoot(this.store, options.projectId);
        const identity = {
            kind: "reopen_plan_review",
            session: options.runwieldSessionId,
        };
        const requestHash = stableHash(identity);
        const legacyRequestHash =
            options.legacyExpectedGeneration === undefined
                ? undefined
                : stableHash({ ...identity, expectedGeneration: options.legacyExpectedGeneration });
        const existing = this.store.findOperationReceiptByRequest({
            deviceId: options.deviceId || null,
            requestId: options.requestId,
            requestHash,
            legacyRequestHash,
            runwieldSessionId: options.runwieldSessionId,
        });
        if (existing && existing.projectId === options.projectId) {
            return {
                kind: "starting",
                operationId: existing.operationId,
                status: this.operations.get(existing.operationId)?.status || existing.status,
                ...(existing.resultBody || {}),
            };
        }
        const reference = this.store.getLastPlanReview(options.runwieldSessionId, options.projectId);
        const review = [...this.operations.entries()].find(
            ([, operation]) =>
                operation.projectId === options.projectId &&
                operation.runwieldSessionId === options.runwieldSessionId &&
                operation.status === "running" &&
                operation.liveInteraction?.request.type === "plan_review" &&
                (!reference || operation.liveInteraction.request.planReview?.planId === reference.planId),
        );
        if (review) {
            const url = review[1].liveInteraction?.request.reviewUrl;
            return { kind: url ? "live" : "starting", operationId: review[0], url: url || undefined };
        }
        if (!reference) return { kind: "no_reference", message: "This Session has no previous Plan review." };
        const receipt = requireReceipt(
            this.store.createOrGetOperationReceipt({
                deviceId: options.deviceId || null,
                requestId: options.requestId,
                requestHash,
                runwieldSessionId: options.runwieldSessionId,
                projectId: options.projectId,
                kind: "plan_action",
            }),
        );
        if (!receipt.wasCreated || receipt.status !== "accepted") {
            return { kind: "starting", operationId: receipt.operationId, status: receipt.status };
        }
        this.store.updateOperationReceipt(receipt.operationId, { status: "running" });
        this.setOperation(receipt.operationId, {
            status: "running",
            projectId: options.projectId,
            events: [],
            runwieldSessionId: options.runwieldSessionId,
        });
        this.runBackgroundOperation(async () => {
            let runtimeSessionId = "";
            let unsubscribe = () => {};
            try {
                const adopted = this.runtime.adoptManagedSession({ session });
                runtimeSessionId = adopted.sessionId;
                this.setOperation(receipt.operationId, {
                    ...(this.operations.get(receipt.operationId) || {
                        projectId: options.projectId,
                        events: [],
                        status: "running",
                    }),
                    runtimeSessionId,
                });
                this.runtime.setInteractionAdapter(
                    runtimeSessionId,
                    this.createInteractionAdapter({
                        operationId: receipt.operationId,
                    }),
                );
                unsubscribe = this.runtime.subscribeSessionEvents(runtimeSessionId, (event) => {
                    this.appendOperationEvent(receipt.operationId, event);
                });
                const result = await this.runtime.reopenPlanReview(runtimeSessionId);
                const status = ["busy", "unanswered", "missing_plan", "identity_mismatch", "not_reviewable"].includes(
                    result.kind,
                )
                    ? "failed"
                    : "completed";
                this.store.updateOperationReceipt(receipt.operationId, {
                    status,
                    resultBody: result,
                    ...(status === "failed" && { errorMessage: result.message }),
                });
                this.setOperation(receipt.operationId, {
                    ...(this.operations.get(receipt.operationId) || { projectId: options.projectId, events: [] }),
                    status,
                    ...(status === "failed" && { error: result.message }),
                });
            } catch (error) {
                const errorCode = codeFromError(error);
                this.store.updateOperationReceipt(receipt.operationId, {
                    status: "failed",
                    errorCode,
                    errorMessage: error instanceof Error ? error.message : String(error),
                });
                this.setOperation(receipt.operationId, {
                    ...(this.operations.get(receipt.operationId) || { projectId: options.projectId, events: [] }),
                    status: "failed",
                    error: error instanceof Error ? error.message : String(error),
                });
            } finally {
                unsubscribe();
                if (runtimeSessionId) this.preserveTaskOwnerOrClose(runtimeSessionId, receipt.operationId);
            }
        });
        return { kind: "starting", operationId: receipt.operationId, status: "running" };
    }

    async startContinuation(options: StartContinuationOptions) {
        if (this.draining) throw new Error("Session connection is draining.");
        const id = options.runwieldSessionId;
        this.openingContinuations.set(id, (this.openingContinuations.get(id) || 0) + 1);
        try {
            return await this.continueSaved(options);
        } finally {
            const remaining = (this.openingContinuations.get(id) || 1) - 1;
            if (remaining) this.openingContinuations.set(id, remaining);
            else this.openingContinuations.delete(id);
        }
    }
    private async continueSaved(options: StartContinuationOptions) {
        if (!options.text.trim() && !options.images?.length) throw new Error("A message or image is required.");
        const session = this.requireSavedSession(options.projectId, options.runwieldSessionId);
        const projectRoot = requireOwnerProjectRoot(this.store, options.projectId);
        const { agentName, model, provider, thinkingLevel, legacyExpectedGeneration, text } = options;
        let promptAgent = agentName;
        const identity = { kind: "continuation", session: options.runwieldSessionId };
        const images = options.images || [];
        // Older continuation hashes did not include agent settings. Match only requests without new settings.
        const legacyRequestHash =
            legacyExpectedGeneration !== undefined && !agentName && !model && !provider && !thinkingLevel
                ? stableHash({ ...identity, expectedGeneration: legacyExpectedGeneration, text, images })
                : undefined;
        const request = {
            deviceId: options.deviceId || null,
            requestId: options.requestId,
            requestHash: stableHash({ ...identity, text, images, agentName, model, provider, thinkingLevel }),
            legacyRequestHash,
            runwieldSessionId: options.runwieldSessionId,
        };
        const prior = this.store.findOperationReceiptByRequest(request);
        if (prior?.projectId === options.projectId) return this.getOperation(prior.operationId);
        await this.validateAgentSelection(agentName, projectRoot);
        await this.validateModelSelection(model, provider);
        if (thinkingLevel)
            this.validateThinkingSelection(thinkingLevel, await this.listSessionOptions(options.projectId));
        const adopted = this.runtime.adoptManagedSession({
            session,
            launch: {
                agentName,
                model,
                provider,
                manualModel: Boolean(model),
                thinkingLevel: thinkingLevel as WorkspaceThinkingLevel | undefined,
            },
        });
        const sessionId = adopted.sessionId;
        let started = false;
        try {
            let preparedModelOverride: string | undefined;
            if (options.images?.length) {
                if (!promptAgent) {
                    const history = await this.readVerifiedTimeline(options.runwieldSessionId, {
                        projectId: options.projectId,
                        limit: 1,
                    });
                    if (!history.ok) throw new Error(history.message);
                    promptAgent = history.snapshot.activeAgent || undefined;
                }
                const preflight = await this.runtime.preflightUserTurnImages(sessionId, {
                    initialRequest: options.text,
                    initialImages: options.images,
                    agentName: promptAgent,
                    modelOverride: model ? `${provider ? `${provider}/` : ""}${model}` : undefined,
                });
                if (!preflight.ok) throw new ImageSubmissionValidationError(preflight.message);
                preparedModelOverride =
                    "preparedModelOverride" in preflight ? preflight.preparedModelOverride : undefined;
            }
            const receipt = requireReceipt(
                this.store.createOrGetOperationReceipt({
                    ...request,
                    projectId: options.projectId,
                    kind: "continuation",
                }),
            );
            const { operationId } = receipt;
            if (!receipt.wasCreated || receipt.status !== "accepted") return this.getOperation(operationId);
            const overlap =
                [...this.operations.values()].some(
                    (operation) =>
                        operation.status === "running" && operation.runwieldSessionId === options.runwieldSessionId,
                ) || Boolean(this.knownTargets.get(options.runwieldSessionId)?.size);
            this.store.updateOperationReceipt(operationId, { status: "running" });
            const record: WorkspaceOperationRecord = {
                status: "running",
                projectId: options.projectId,
                events: [],
                runwieldSessionId: options.runwieldSessionId,
                runtimeSessionId: sessionId,
            };
            this.setOperation(operationId, record);
            this.runtime.setInteractionAdapter(sessionId, this.createInteractionAdapter({ operationId }));
            this.retainContinuationSession(options.runwieldSessionId, sessionId, operationId);
            started = true;
            this.runBackgroundOperation(async () => {
                let status: "completed" | "failed" = "failed";
                let error: string | undefined;
                try {
                    const result = await this.runtime.promptUserTurn(sessionId, {
                        initialRequest: options.text,
                        initialImages: options.images || [],
                        agentName: promptAgent,
                        preparedModelOverride,
                        inputSurface: "workspace",
                    });
                    error = result.error;
                    const pending = this.operations.get(operationId)?.pendingConfiguration;
                    if (result.ok && pending)
                        await this.applyPendingConfiguration(result.replacementSessionId || sessionId, pending);
                    status = result.ok ? "completed" : "failed";
                } catch (failure) {
                    error = failure instanceof Error ? failure.message : String(failure);
                } finally {
                    this.store.updateOperationReceipt(operationId, { status, errorMessage: error ?? null });
                    this.setOperation(operationId, { ...(this.operations.get(operationId) || record), status, error });
                    void this.releaseRetainedIfDrained(sessionId);
                }
            });
            return { operationId, status: "running", overlap };
        } finally {
            if (!started) void this.runtime.closeSessionWhenIdle(sessionId);
        }
    }

    async answerInteraction(options: AnswerInteractionOptions) {
        let operation = this.operations.get(options.operationId);
        if (options.selection) {
            if (!operation) throw new Error("The selected running agent is no longer available.");
            this.requireSelectedTarget(operation, options.selection);
        }
        const durable = this.store.getOperationReceipt(options.operationId);
        const runwieldSessionId =
            operation?.runwieldSessionId || durable?.runwieldSessionId || options.runwieldSessionId;
        const session =
            !operation && !durable && runwieldSessionId ? this.store.getSessionById(runwieldSessionId) : null;
        const operationProjectId = operation?.projectId || durable?.projectId;
        if (
            operationProjectId
                ? operationProjectId !== options.projectId
                : !session || !sessionBelongsToOwnerProject(this.store, session, options.projectId)
        ) {
            throw new Error("Live Workspace interaction is not available for this Project.");
        }
        if (!runwieldSessionId) throw new Error("Live Workspace interaction is missing Session evidence.");
        if (options.runwieldSessionId && options.runwieldSessionId !== runwieldSessionId) {
            throw new Error("Interaction Session does not match the live Workspace operation.");
        }
        const answerResponse = options.codeReviewDecision ? codeReviewAnswer(options.codeReviewDecision) : options.response;
        const requestHash = stableHash({
            kind: "interaction_answer",
            operationId: options.operationId,
            interactionId: options.interactionId,
            response: options.codeReviewDecision ? canonicalJson(JSON.stringify(options.codeReviewDecision)) : answerResponse,
            ...(options.planReviewEvidence && { display: options.planReviewEvidence }),
        });
        const request = {
            deviceId: options.deviceId || null,
            requestId: options.requestId,
            requestHash,
            runwieldSessionId,
        };
        const answerKey = JSON.stringify([request.runwieldSessionId, options.operationId, options.interactionId]);
        if (this.interactionAnswers.has(answerKey))
            throw new Error("Interaction answer request is already in progress.");
        this.interactionAnswers.add(answerKey);
        try {
            const existing = this.store.findOperationReceiptByRequest(request);
            if (existing && existing.projectId !== options.projectId)
                throw new Error("Live Workspace interaction is not available for this Project.");
            if (existing?.status === "completed" && existing.resultBody)
                return readCompletedInteractionAnswer(existing.resultBody);
            if (existing?.status === "conflict" || existing?.status === "failed")
                throw new Error(existing.errorMessage || "Live Workspace interaction is not available.");
            if (existing && (options.planReviewEvidence || options.codeReviewDecision)) return { status: "unknown" };
            if ((!operation?.liveInteraction || operation.remote) && this.store.getSessionById(runwieldSessionId)) {
                if (operation?.remote) await this.refreshOperation(options.operationId);
                else await this.refreshExactRemoteOperation(options.projectId, runwieldSessionId, options.operationId);
                operation = this.operations.get(options.operationId);
            }
            if (
                !operation?.liveInteraction ||
                operation.liveInteraction.interactionId !== options.interactionId ||
                !operation.answer ||
                operation.status !== "running" ||
                operation.projectId !== options.projectId
            ) {
                throw new Error("Live Workspace interaction is not available. Reopen the review to try again.");
            }

            const answerReceipt = () =>
                existing ||
                requireReceipt(
                    this.store.createOrGetOperationReceipt({
                        ...request,
                        projectId: options.projectId,
                        kind: "plan_action",
                    }),
                );
            const reviewIdentity = options.planReviewEvidence && {
                reviewOperationId: options.operationId,
                reviewInteractionId: options.interactionId,
                planId: options.planReviewEvidence.planId,
            };
            let response = acceptedInteractionResponse(answerResponse);
            const { request: interaction } = operation.liveInteraction;
            if (options.codeReviewDecision && interaction.type !== "code_review")
                throw new Error("Live Workspace interaction is not a Code Review.");
            const planReview = interaction.planReview;
            const display = options.planReviewEvidence;
            if (display && (interaction.type !== "plan_review" || planReview?.planId !== display.planId))
                throw new Error("The selected Plan does not match the live review.");
            if (interaction.type === "plan_review" && planReview) {
                const version = operation.planReviewVersion;
                if (!version || version.planId !== planReview.planId)
                    throw new Error("Live review source is missing. Reopen the Plan review.");
                const shown = response._meta?.documentRevision;
                if (options.requirePlanDocumentRevision && !shown)
                    throw new Error("Plan review revision is missing. Refresh the review. Your draft was kept.");
                if (shown !== undefined && shown !== version.documentRevision)
                    throw new Error("The displayed Plan revision changed. Reload the review. Your draft was kept.");

                if (display && (display.stateRevision !== version.stateRevision ||
                    !(planReview.sequenceDocuments ?? [planReview]).some((member) => member.planId === display.memberId)))
                    throw new Error("The displayed Plan revision changed. Reload the review. Your draft was kept.");
                const decision: ReviewDecisionInput | undefined = response._meta;
                if (display && !planReview.sequenceDocuments && decision?.documents !== undefined)
                    throw new Error("The displayed Plan is not a Sequence.");
                if (display && planReview.sequenceDocuments && decision?.approved === true) {
                    const documents = decision.documents;
                    if (documents?.length !== planReview.sequenceDocuments.length ||
                        planReview.sequenceDocuments.some(({ planId }, index) => documents[index]?.planId !== planId))
                        throw new Error("The selected Plan documents do not match the displayed Sequence.");
                }
                const project = openRegisteredWorkspaceProject(options.projectId, this.store.projects);
                response = await workspacePlanReviewAnswer(response, planReview, project.root);
                const { plans } = openPlanStore(project);
                const latest = await capturePlanReview(plans, version.planId, project);
                if (latest.version.documentRevision !== version.documentRevision ||
                    (display && latest.version.stateRevision !== display.stateRevision)) {
                    if (display) throw new Error("The displayed Plan revision changed. Refresh the review. Your draft was kept.");
                    const receipt = answerReceipt();
                    await operation.answer.resolve({ outcome: "selected", _meta: { planReviewChanged: true } });
                    this.clearLiveInteraction(options.operationId, options.interactionId);
                    const result = {
                        status: "review_changed",
                        message: "The Plan changed during review. Review the current text before continuing.",
                    };
                    this.store.updateOperationReceipt(receipt.operationId, { status: "completed", resultBody: { ...result, ...reviewIdentity } });
                    return result;
                }
                if (display && response._meta) {
                    const check = this.getRuntimeInteraction(options.operationId, options.interactionId)?._meta?.checkPlanReviewWriters;
                    if (!check) throw new Error("Plan review writer is unavailable.");
                    await check(latest.documents.map(({ plan }) => plan.id));
                    response._meta.reviewStateRevision = display.stateRevision;
                }
            }
            const receipt = answerReceipt();
            this.store.updateOperationReceipt(receipt.operationId, { status: "running" });
            return await this.deliverInteractionAnswer(
                options,
                interaction,
                operation.answer,
                receipt.operationId,
                response,
            );
        } finally {
            this.interactionAnswers.delete(answerKey);
        }
    }

    private failInteractionAnswer(receiptId: string, error: Error) {
        this.store.updateOperationReceipt(receiptId, {
            status: "failed",
            errorCode: "interaction_answer_failed",
            errorMessage: error.message,
        });
    }

    private clearLiveInteraction(operationId: string, interactionId: string) {
        const active = this.operations.get(operationId);
        if (active?.liveInteraction?.interactionId !== interactionId) return;
        this.setOperation(operationId, {
            ...active,
            liveInteraction: undefined,
            planReviewVersion: undefined,
            answer: null,
        });
    }

    private async deliverInteractionAnswer(
        options: AnswerInteractionOptions,
        request: WorkspaceInteractionRequest,
        answer: NonNullable<WorkspaceOperationRecord["answer"]>,
        receiptId: string,
        response: RuntimeInteractionResponse,
    ) {
        try {
            if (
                request.type === "code_review" &&
                request.codeReview &&
                response.outcome !== "canceled" &&
                response._meta?.exit !== true &&
                response._meta?.canceled !== true
            ) {
                let revision: string;
                try {
                    const context = this.codeReviewRefreshContexts.get(
                        `${options.operationId}:${options.interactionId}`,
                    );
                    if (context) {
                        const snapshot = await captureWorktreeReview(
                            context.cwd,
                            context.targetBranch,
                            context.targetBaseRef,
                            context.initialTargetCommit,
                        );
                        revision = stableHash([snapshot.diff, snapshot.ancestor, snapshot.tree]);
                    } else revision = stableHash(request.codeReview.rawPatch);
                } catch {
                    throw new Error("The current diff is unavailable. Reload Code Review and try again.");
                }
                if (response._meta?.documentRevision !== revision)
                    throw new Error("The diff changed. Reload Code Review and review the latest changes.");
            }
            if (options.codeReviewDecision && response._meta)
                await storeCodeReviewAnswerImages(requireOwnerProjectRoot(this.store, options.projectId), response._meta);
            const display = options.planReviewEvidence;
            const conversation = display && response._meta?.conversationTurn
                ? this.getRuntimeInteraction(options.operationId, options.interactionId)?._meta?.reviewConversation
                : undefined;
            const discussion = conversation && { discussionId: conversation.id, discussionEventOffset: conversation.events.length };
            await answer.resolve(response);
            this.clearLiveInteraction(options.operationId, options.interactionId);
            const result = { status: "accepted" };
            const resultBody = display ? {
                ...result, reviewOperationId: options.operationId, reviewInteractionId: options.interactionId,
                planId: display.planId, conversationTurn: response._meta?.conversationTurn === true, ...discussion,
            } : options.codeReviewDecision ? {
                ...result, reviewOperationId: options.operationId, reviewInteractionId: options.interactionId,
                conversationTurn: response._meta?.conversationTurn === true,
            } : result;
            this.store.updateOperationReceipt(receiptId, { status: "completed", resultBody });
            return result;
        } catch (error) {
            this.failInteractionAnswer(receiptId, error instanceof Error ? error : new Error(String(error)));
            throw error;
        }
    }

    private async refreshLivePlanReview(projectId: string, runwieldSessionId: string, operationId: string) {
        const session = this.store.getSessionById(runwieldSessionId);
        if (!session || !sessionBelongsToOwnerProject(this.store, session, projectId)) return null;
        const prior = this.operations.get(operationId);
        if (prior && (prior.projectId !== projectId || prior.runwieldSessionId !== runwieldSessionId)) return null;
        if (prior && !prior.remote) return this.getOperation(operationId);
        const live = await readLiveOperation(runwieldSessionId, operationId).catch(() => null);
        if (live?.interaction?.type !== "plan_review") {
            if (prior?.liveInteraction) this.clearLiveInteraction(operationId, prior.liveInteraction.interactionId);
            return null;
        }
        this.registerRemoteOperation(projectId, runwieldSessionId, live);
        return this.getOperation(operationId);
    }

    activeIntegratedPlanReview(projectId: string, planId: string) {
        const active = findLocalPlanOperation(this, projectId, planId);
        if (!active?.runwieldSessionId || active.interaction?.request.planReview?.planId !== planId) return null;
        return {
            operationId: active.operationId,
            interactionId: active.interaction.interactionId,
            sessionId: active.runwieldSessionId,
            planId,
        };
    }

    async refreshIntegratedPlanReview(options: GetLivePlanReviewOptions) {
        const current = await this.getLivePlanReview(options);
        if (!current?.stateRevision) return null;
        const project = openRegisteredWorkspaceProject(options.projectId, this.store.projects);
        const latest = await capturePlanReview(openPlanStore(project).plans, options.planId, project);
        if (latest.version.stateRevision === current.stateRevision) return current;
        const operation = this.operations.get(options.operationId);
        if (!operation?.answer || operation.liveInteraction?.interactionId !== options.interactionId) return null;
        const refreshed = Promise.withResolvers<ReturnType<SessionContinuationService["activeIntegratedPlanReview"]>>();
        const unsubscribe = this.subscribeOperation(options.operationId, (updated) => {
            const active = this.activeIntegratedPlanReview(options.projectId, options.planId);
            if (active?.operationId === options.operationId && active.interactionId !== options.interactionId)
                refreshed.resolve(active);
            else if (updated.status !== "running" || (updated.liveInteraction && updated.liveInteraction.interactionId !== options.interactionId))
                refreshed.resolve(null);
        });
        const deadline = setTimeout(() => refreshed.resolve(null), 5000);
        try {
            await operation.answer.resolve({ outcome: "selected", _meta: { planReviewChanged: true } });
            this.clearLiveInteraction(options.operationId, options.interactionId);
            const active = await refreshed.promise;
            return active ? await this.getLivePlanReview({ ...options, interactionId: active.interactionId }) : null;
        } finally {
            clearTimeout(deadline);
            unsubscribe();
        }
    }

    async getLivePlanReview(options: GetLivePlanReviewOptions) {
        if (!(await this.refreshLivePlanReview(options.projectId, options.runwieldSessionId, options.operationId))) {
            return null;
        }
        const operation = this.operations.get(options.operationId);
        if (!operation || operation.status !== "running" || operation.projectId !== options.projectId) return null;
        if (operation.runwieldSessionId !== options.runwieldSessionId) return null;
        if (!operation.liveInteraction || operation.liveInteraction.interactionId !== options.interactionId) {
            return null;
        }
        const request = operation.liveInteraction.request || {};
        if (request.type !== "plan_review") return null;
        const planReview = request.planReview && typeof request.planReview === "object" ? request.planReview : null;
        if (!planReview || planReview.planId !== options.planId) return null;
        const version = operation.planReviewVersion;
        if (!version || version.planId !== planReview.planId) return null;
        return {
            operationId: options.operationId,
            interactionId: options.interactionId,
            stateRevision: version.stateRevision,
            request: { ...request, planReview },
        };
    }

    async liveCodeReviewRequest(options: LiveCodeReviewOptions) {
        if (!this.operations.has(options.operationId) || this.operations.get(options.operationId)?.remote) {
            await this.refreshExactRemoteOperation(options.projectId, options.runwieldSessionId, options.operationId);
        }
        const operation = this.operations.get(options.operationId);
        if (!operation || operation.status !== "running" || operation.projectId !== options.projectId) return null;
        if (operation.runwieldSessionId !== options.runwieldSessionId) return null;
        if (!operation.liveInteraction || operation.liveInteraction.interactionId !== options.interactionId) {
            return null;
        }
        const request = operation.liveInteraction.request || {};
        if (request.type !== "code_review") return null;
        const codeReview = request.codeReview && typeof request.codeReview === "object" ? request.codeReview : null;
        if (!codeReview || typeof codeReview.rawPatch !== "string") return null;
        return { ...request, codeReview: { ...codeReview, rawPatch: codeReview.rawPatch } };
    }

    async getLiveCodeReviewSource(options: LiveCodeReviewOptions): Promise<DisplayedReviewSource | undefined> {
        if (!(await this.liveCodeReviewRequest(options))) return;
        const key = `${options.operationId}:${options.interactionId}`;
        const refresh = this.codeReviewRefreshContexts.get(key);
        const display = refresh?.display;
        if (!refresh || !display) return;
        return {
            cwd: refresh.cwd,
            trees: display.trees,
            patch: display.rawPatch,
            revision: display.revision,
            isCurrent: () =>
                this.codeReviewRefreshContexts.get(key)?.display === display &&
                this.operations.get(options.operationId)?.status === "running",
        };
    }

    async handleCodeReviewWidgetAsset(request: Request, url: URL) {
        // A sandboxed frame cannot send Workspace cookies. An unguessable widget ID grants
        // access only to registered subresources of that live widget, never its document.
        const match = /^\/api\/review\/widgets\/([a-zA-Z0-9_-]+)\/([a-zA-Z0-9._-]+)$/.exec(url.pathname);
        if (!match || match[2] === "index.html") return null;
        for (const { guideAgent } of this.codeReviewRefreshContexts.values()) {
            if (guideAgent?.widgets.widgets.get(match[1])?.assets.has(match[2]))
                return await reviewAgentApi(request, url, guideAgent);
        }
        return null;
    }

    async handleLiveCodeReviewGuide(request: Request, options: LiveCodeReviewOptions) {
        const live = await this.liveCodeReviewRequest(options);
        const refresh = this.codeReviewRefreshContexts.get(`${options.operationId}:${options.interactionId}`);
        const display = refresh?.display;
        if (!live || !refresh || !display) return null;
        const url = new URL(request.url);
        const token = `workspace:${options.operationId}:${options.interactionId}`;
        const reviewPayload = {
            rawPatch: display.rawPatch,
            documentRevision: display.revision,
            gitRef: live.codeReview.gitRef,
            planContent: refresh.planContent,
        };
        const agent = (refresh.guideAgent ??= createReviewAgentState({
            cwd: refresh.cwd,
            token,
            reviewPayload,
            runGuideCommand: getGuideRunner(),
        }));
        agent.reviewPayload = reviewPayload;
        return await reviewAgentApi(request, url, agent);
    }

    async getLiveCodeReview(options: LiveCodeReviewOptions) {
        const key = `${options.operationId}:${options.interactionId}`;
        const request = await this.liveCodeReviewRequest(options);
        if (!request) return null;
        const codeReview = request.codeReview;
        const refresh = this.codeReviewRefreshContexts.get(key);
        let rawPatch = codeReview.rawPatch;
        let documentRevision = stableHash(rawPatch);
        let reviewStatus: CodeReviewStatus | undefined;
        if (refresh) {
            const sequence = (refresh.requestedRefresh ?? 0) + 1;
            refresh.requestedRefresh = sequence;
            const snapshot = await captureWorktreeReview(
                refresh.cwd,
                refresh.targetBranch,
                refresh.targetBaseRef,
                refresh.initialTargetCommit,
            );
            const status = await readReviewWorktreeStatus(refresh.cwd, snapshot.tree);
            const operation = this.operations.get(options.operationId);
            const pending = operation?.liveInteraction;
            if (this.codeReviewRefreshContexts.get(key) !== refresh || operation?.status !== "running" ||
                pending?.interactionId !== options.interactionId || !pending.request.codeReview) return null;
            if (sequence > (refresh.publishedRefresh ?? 0)) {
                const revision = stableHash([snapshot.diff, snapshot.ancestor, snapshot.tree]);
                if (refresh.display?.revision !== revision) {
                    refresh.display = { trees: snapshot, revision, rawPatch: snapshot.diff };
                    Object.assign(pending.request.codeReview, { documentRevision: revision, rawPatch: snapshot.diff, sourceReadable: true });
                    if (refresh.guideAgent)
                        Object.assign(refresh.guideAgent.reviewPayload, {
                            documentRevision: revision,
                            rawPatch: snapshot.diff,
                        });
                }
                refresh.status = status;
                refresh.publishedRefresh = sequence;
            }
            if (refresh.display) {
                rawPatch = refresh.display.rawPatch;
                documentRevision = refresh.display.revision;
                reviewStatus = refresh.status;
            }
        }
        return {
            operationId: options.operationId,
            interactionId: options.interactionId,
            request: {
                ...request,
                codeReview: {
                    ...codeReview,
                    rawPatch,
                    documentRevision,
                    sourceReadable: Boolean(refresh?.display),
                    guideAvailable: Boolean(refresh?.display && rawPatch),
                    planContent: this.getRuntimeInteraction(options.operationId, options.interactionId)?._meta?.planContent,
                    targetBranch: refresh?.targetBranch,
                    reviewStatus,
                },
            },
        };
    }

    /**
     * Open a saved Plan review without requiring the user to create an empty Session first.
     * The request receipt keeps retries attached to the same Session and review.
     */
    async startSavedPlanReview(
        options: Omit<StartPlanWorkflowHandoffOptions, "runwieldSessionId">,
    ): ReturnType<SessionContinuationService["startPlanWorkflowOperation"]> {
        this.assertAcceptingWork();
        const requestHash = stableHash({
            kind: "saved_plan_review",
            projectId: options.projectId,
            planId: options.triageMeta?.planId,
            action: options.action,
        });
        const key = `plan:${options.deviceId || ""}:${options.projectId}:${options.requestId}`;
        const pending = this.pendingCreateRequests.get(key);
        if (pending) {
            if (pending.requestHash !== requestHash) {
                throw new Error("Operation request id was reused with different input");
            }
            await pending.settled;
            return await this.startSavedPlanReview(options);
        }
        const existing = this.store.findOperationReceiptByRequest({
            deviceId: options.deviceId,
            requestId: options.requestId,
            requestHash,
            projectId: options.projectId,
        });
        if (existing) {
            const operation = this.getOperation(existing.operationId);
            return operation.liveInteraction?.request.planReview
                ? await this.waitForPlanReview(existing.operationId)
                : operation;
        }
        if (
            !new Set<string>([PlanStatuses.APPROVED, PlanStatuses.READY_FOR_WORK]).has(
                String(options.triageMeta?.status),
            )
        ) {
            throw new Error("Plan review requires an approved Plan waiting for execution.");
        }
        const ready = Promise.withResolvers<void>();
        this.pendingCreateRequests.set(key, { requestHash, settled: ready.promise });
        try {
            const created = await this.runtime.createSession({
                cwd: requireOwnerProjectRoot(this.store, options.projectId),
            });
            const managed = this.runtime.getSessionSnapshot(created.sessionId)?.managed;
            if (!managed) throw new Error("Plan review Session could not be created.");
            await this.runtime.recordPlanAssociation(created.sessionId, {
                planId: String(options.triageMeta?.planId),
                planName: options.planName,
                purpose: "review",
            });
            await this.runtime.closeSessionWhenIdle(created.sessionId);
            return await this.startPlanWorkflowOperation(
                {
                    ...options,
                    runwieldSessionId: managed.runwieldSessionId,
                },
                true,
                requestHash,
            );
        } finally {
            this.pendingCreateRequests.delete(key);
            ready.resolve();
        }
    }

    async startSavedDraftAction(options: StartSavedDraftActionOptions): Promise<DraftDestination> {
        this.assertAcceptingWork();
        const { projectId, planId, action, expectedRevision, deviceId, requestId } = options;
        const requestHash = stableHash({
            kind: "saved_draft",
            projectId,
            planId,
            action,
            expectedRevision,
            session: options.runwieldSessionId,
        });
        const key = `plan:${deviceId || ""}:${projectId}:${requestId}`;
        const pending = this.pendingCreateRequests.get(key);
        if (pending) {
            if (pending.requestHash !== requestHash)
                throw new Error("Operation request id was reused with different input");
            await pending.settled;
            return await this.startSavedDraftAction(options);
        }
        const existing = this.store.findOperationReceiptByRequest({ deviceId, requestId, requestHash, projectId });
        if (existing) {
            if (action === "resume_planning" && existing.status === "completed" && existing.runwieldSessionId) {
                const session = this.store.getSessionById(existing.runwieldSessionId);
                if (session && !session.archivedAt && sessionBelongsToOwnerProject(this.store, session, projectId)) {
                    return {
                        operationId: existing.operationId,
                        sessionUrl: this.draftSessionUrl(projectId, session.runwieldSessionId, existing.operationId),
                    };
                }
            }
            return await this.waitForDraftDestination(existing.operationId, options.waitForWriterDecision);
        }
        const project = openRegisteredWorkspaceProject(projectId, this.store.projects);
        const planStore = openPlanStore(project);
        const planKey = `${projectId}:${planId}`;
        if (this.startingDraftPlans.has(planKey))
            throw new Error("This Plan already has an action starting. Refresh its progress.");
        const ready = Promise.withResolvers<void>();
        this.startingDraftPlans.add(planKey);
        this.pendingCreateRequests.set(key, { requestHash, settled: ready.promise });
        const requireIdlePlan = () => {
            if (findLocalPlanOperation(this, projectId, planId)) {
                throw new Error("This Plan already has work in progress. Refresh the Plan to open its Session.");
            }
        };
        try {
            const plan = await readWorkspacePlan(planStore, planId);
            const blocker = draftPlanActionBlocker(plan);
            if (blocker) throw new Error(blocker);
            if (planRevision(plan) !== expectedRevision)
                throw new Error("The saved draft changed. Refresh the Plan and try again.");
            requireIdlePlan();
            if (action === "resume_planning" && plan.state.execution?.mode === "worktree") {
                await executionLocation(project, plan).catch((error: Error) => {
                    throw new Error(`${error.message} Check the saved worktree before trying again.`, { cause: error });
                });
            }
            const candidates = await this.runtime.listPlanAssociatedSessions(project.root, planId);
            const currentAssociation = (sessionId: string) =>
                this.store.listSessionPlanAssociations(sessionId, projectId).at(-1)?.planId;
            const requested = options.runwieldSessionId;
            if (
                requested &&
                (!candidates.some((candidate) => candidate.runwieldSessionId === requested && !candidate.archivedAt) ||
                    currentAssociation(requested) !== planId)
            ) {
                throw new Error(
                    "The selected Session is not working on this Plan in this Project. Refresh the Plan and try again.",
                );
            }
            const candidate = candidates.find(
                (entry) =>
                    (!requested || entry.runwieldSessionId === requested) &&
                    !entry.archivedAt &&
                    entry.safePlanningResume &&
                    currentAssociation(entry.runwieldSessionId) === planId,
            );
            const { currentId } = await findAssociatedPlanSessions(this.store, projectId, planId);
            const checkedSessions = new Set([currentId, requested, candidate?.runwieldSessionId]);
            for (const sessionId of checkedSessions) {
                if (!sessionId) continue;
                const projection = await readPlanSessionProjection(this.store, projectId, sessionId);
                const blocker = draftSessionProjectionBlocker(projection);
                if (blocker) throw new Error(blocker);
            }
            let runwieldSessionId = candidate?.runwieldSessionId;
            if (candidate) {
                if (!(await this.runtime.verifyPlanAssociatedSession(candidate)).ok) {
                    throw new Error(
                        "The saved planning Session could not be read. Open it or refresh the Plan and try again.",
                    );
                }
                if (
                    [...this.operations.values()].some(
                        (operation) =>
                            !operation.remote &&
                            operation.runwieldSessionId === candidate.runwieldSessionId &&
                            operation.status === "running",
                    ) ||
                    (await liveSession.discover({ projectId, runwieldSessionId: candidate.runwieldSessionId })).length
                ) {
                    throw new Error("The planning Session is busy. Open it or try again when it is idle.");
                }
                if (currentAssociation(candidate.runwieldSessionId) !== planId) {
                    throw new Error("The planning Session changed Plans. Refresh the Plan and try again.");
                }
            }
            requireIdlePlan();
            this.assertAcceptingWork();
            if (!candidate) {
                const created = await this.runtime.createSession({ cwd: project.root });
                try {
                    runwieldSessionId = this.runtime.getSessionSnapshot(created.sessionId)?.managed?.runwieldSessionId;
                    if (!runwieldSessionId)
                        throw new Error("A working Session could not be created. Refresh and try again.");
                    // The planning turn writes its own association before it starts.
                    if (action === "review_draft") await this.runtime.recordPlanAssociation(created.sessionId, {
                        planId,
                        planName: plan.name,
                        purpose: "review",
                    });
                } finally {
                    await this.runtime.closeSessionWhenIdle(created.sessionId);
                }
                requireIdlePlan();
            }
            if (!runwieldSessionId) throw new Error("No working Session is available. Refresh and try again.");
            const started = await this.startPlanWorkflowOperation(
                {
                    ...options,
                    runwieldSessionId,
                    planName: plan.name,
                    triageMeta: { planId, status: plan.state.status },
                    draft: { expectedRevision, intent: action === "resume_planning" ? "resume" : "review" },
                },
                false,
                requestHash,
            );
            return this.waitForDraftDestination(started.operationId, options.waitForWriterDecision);
        } finally {
            this.startingDraftPlans.delete(planKey);
            this.pendingCreateRequests.delete(key);
            ready.resolve();
        }
    }

    private draftSessionUrl(projectId: string, sessionId: string, operationId: string) {
        return `/projects/${encodeURIComponent(projectId)}/sessions/${encodeURIComponent(sessionId)}?operation=${encodeURIComponent(operationId)}`;
    }

    private async waitForDraftDestination(operationId: string, waitForWriterDecision = false): Promise<DraftDestination> {
        const ready = Promise.withResolvers<DraftDestination>();
        const unsubscribe = this.subscribeOperation(operationId, () => {
            const operation = this.operations.get(operationId);
            const interaction = operation?.liveInteraction;
            // Workflow callers can answer writer admission in the Session while act waits for a destination.
            if (waitForWriterDecision && operation?.status === "running" && !operation.planningReady &&
                interaction && interaction.request.type !== "plan_review") return;
            if (
                operation?.status === "running" &&
                interaction?.request.type === "plan_review" &&
                interaction.request.reviewUrl
            ) {
                ready.resolve({ operationId, reviewUrl: interaction.request.reviewUrl });
            } else if (
                operation?.status !== "failed" &&
                operation?.runwieldSessionId &&
                (operation.planningReady || interaction)
            ) {
                const url = this.draftSessionUrl(operation.projectId, operation.runwieldSessionId, operationId);
                ready.resolve({
                    operationId,
                    sessionUrl: interaction
                        ? `${url}#interaction-${encodeURIComponent(interaction.interactionId)}`
                        : url,
                });
            } else if (operation?.status !== "running") {
                ready.reject(
                    new Error(
                        operation?.error ||
                            "There is no active review or working Session for this request. Refresh the Plan and try again.",
                    ),
                );
            }
        });
        try {
            return await ready.promise;
        } finally {
            unsubscribe();
        }
    }

    async startPlanWorkflowHandoff(options: StartPlanWorkflowHandoffOptions) {
        const session = this.store.getSessionById(options.runwieldSessionId);
        if (!session || !sessionBelongsToOwnerProject(this.store, session, options.projectId)) {
            throw new Error("Session not found.");
        }
        const identity = {
            kind: "plan_workflow",
            action: options.action || "run",
            session: options.runwieldSessionId,
            planId: options.triageMeta?.planId,
        };
        const requestHash = stableHash(identity);
        const legacyRequestHash =
            options.legacyExpectedGeneration === undefined
                ? undefined
                : stableHash({ ...identity, generation: options.legacyExpectedGeneration });
        const existing = this.store.findOperationReceiptByRequest({
            deviceId: options.deviceId || null,
            requestId: options.requestId,
            requestHash,
            legacyRequestHash,
            runwieldSessionId: options.runwieldSessionId,
        });
        if (existing?.projectId === options.projectId) {
            const operation = this.operations.get(existing.operationId);
            if (operation?.liveInteraction?.request.planReview) {
                return await this.waitForPlanReview(existing.operationId);
            }
            return this.getOperation(existing.operationId);
        }
        if (!options.triageMeta) throw new Error("Plan execution handoff requires approval-time Plan action evidence.");
        const status = String(options.triageMeta.status || "");
        if (options.action === "retry_work_record") {
            // The existing retry authority resolves sealed publication evidence. A preserved
            // primary Plan can still say ready_for_work after successful remote delivery.
            return await this.startPlanWorkflowOperation(options, false, requestHash);
        }
        const review = new Set<string>([PlanStatuses.APPROVED, PlanStatuses.READY_FOR_WORK]).has(status);
        if (options.action === "review_plan" && !review) {
            throw new Error("Plan review requires an approved Plan waiting for execution. Refresh its progress.");
        }
        if (
            !review &&
            ![
                PlanStatuses.IN_PROGRESS,
                PlanStatuses.FAILED,
                PlanStatuses.READY_FOR_DECOMPOSITION,
                PlanStatuses.IMPLEMENTED,
                PlanStatuses.REVIEWED,
                "validated_ci",
                "validated",
            ].includes(status)
        ) {
            throw new Error("This Plan has no continuation available. Refresh its progress.");
        }
        return await this.startPlanWorkflowOperation(options, review, requestHash);
    }

    async startPlanWorkflowOperation(
        options: StartPlanWorkflowHandoffOptions & {
            draft?: { expectedRevision: string; intent: "resume" | "review" };
        },
        review: boolean,
        requestHash: string,
    ) {
        this.assertAcceptingWork();
        const planId = String(options.triageMeta?.planId || "");
        const session = this.store.getSessionById(options.runwieldSessionId);
        if (!session || !sessionBelongsToOwnerProject(this.store, session, options.projectId)) {
            throw new Error("Session not found.");
        }
        requireOwnerProjectRoot(this.store, options.projectId);
        const receipt = requireReceipt(
            this.store.createOrGetOperationReceipt({
                deviceId: options.deviceId || null,
                requestId: options.requestId,
                requestHash,
                runwieldSessionId: options.runwieldSessionId,
                projectId: options.projectId,
                kind: "continuation",
            }),
        );
        if (!receipt.wasCreated || receipt.status !== "accepted") {
            return review ? await this.waitForPlanReview(receipt.operationId) : this.getOperation(receipt.operationId);
        }
        const operationId = receipt.operationId;
        this.store.updateOperationReceipt(operationId, { status: "running" });
        this.setOperation(operationId, {
            status: "running",
            projectId: options.projectId,
            planId,
            events: [],
            runwieldSessionId: options.runwieldSessionId,
        });
        this.runBackgroundOperation(async () => {
            let sessionId: string | undefined;
            let unsubscribe = () => {};
            let error: string | undefined;
            try {
                this.assertAcceptingWork();
                sessionId = this.runtime.adoptManagedSession({ session }).sessionId;
                const operation = this.operations.get(operationId);
                if (operation) this.setOperation(operationId, { ...operation, runtimeSessionId: sessionId });
                this.runtime.setInteractionAdapter(sessionId, this.createInteractionAdapter({ operationId }));
                unsubscribe = this.runtime.subscribeSessionEvents(sessionId, (event) =>
                    this.appendOperationEvent(operationId, event),
                );
                if (options.draft) {
                    await this.runtime.continueSavedDraft(sessionId, planId, {
                        intent: options.draft.intent,
                        expectedDraftRevision: options.draft.expectedRevision,
                        onPlanningReady: () => {
                            const running = this.operations.get(operationId);
                            if (running) this.setOperation(operationId, { ...running, planningReady: true });
                        },
                    });
                    return;
                }
                const status = String(options.triageMeta?.status || "");
                if (options.action === "retry_work_record") {
                    const result = await this.runtime.retryWorkRecord(sessionId, options.planName);
                    if (result.status === "failed") throw new Error(result.message);
                    return;
                }
                const { plans } = openPlanStore(openRegisteredWorkspaceProject(options.projectId, this.store.projects));
                const plan = await plans.get(planId);
                if (options.expectedRevision !== undefined && planRevision(plan) !== options.expectedRevision)
                    throw new Error("The saved Plan changed. Refresh before continuing.");
                const triageMeta = planTriage(plan);
                const result = review
                    ? await this.runtime.reviewSavedPlan(sessionId, planId, options.expectedRevision)
                    : status === PlanStatuses.READY_FOR_DECOMPOSITION
                      ? await this.runtime.runSlicerAgent(sessionId, {
                            expectedRevision: options.expectedRevision,
                            planName: options.planName,
                            triageMeta,
                        })
                      : new Set<string>([PlanStatuses.IN_PROGRESS, PlanStatuses.FAILED]).has(status)
                        ? await this.resumePlanExecution(sessionId, options, triageMeta)
                        : await this.runtime.runValidation(sessionId, {
                              expectedRevision: options.expectedRevision,
                              planName: options.planName,
                              planContent: options.planContent || "",
                              triageMeta,
                          });
                if (result?.error) throw new Error(result.error);
                if (result && "kind" in result && result.kind === "failed") {
                    throw new Error(result.reason || "Plan continuation failed. Open the Session for details.");
                }
            } catch (failure) {
                error = failure instanceof Error ? failure.message : String(failure);
            } finally {
                const status = error ? "failed" : "completed";
                this.store.updateOperationReceipt(operationId, {
                    status,
                    errorCode: error ? "plan_workflow_failed" : null,
                    errorMessage: error || null,
                });
                this.setOperation(operationId, {
                    projectId: options.projectId,
                    events: [],
                    ...this.operations.get(operationId),
                    status,
                    error,
                });
                unsubscribe();
                if (sessionId) this.preserveTaskOwnerOrClose(sessionId, operationId);
            }
        });
        return review ? await this.waitForPlanReview(operationId) : { operationId, status: "running" };
    }

    async resumePlanExecution(
        sessionId: string,
        options: Parameters<SessionContinuationService["startPlanWorkflowHandoff"]>[0],
        triageMeta: TriageMeta,
    ) {
        const result = await this.runtime.executePlan(sessionId, {
            expectedRevision: options.expectedRevision,
            planName: options.planName,
            triageMeta,
        });
        if (result.error || !result.executionComplete) return result;
        return await this.runtime.runValidation(sessionId, {
            planName: options.planName,
            planContent: options.planContent || "",
            triageMeta,
            executionContext: result.executionContext,
        });
    }

    async waitForPlanReview(operationId: string) {
        const ready: PromiseWithResolvers<WorkspacePlanReviewStarted> = Promise.withResolvers();
        const unsubscribe = this.subscribeOperation(operationId, () => {
            const operation = this.operations.get(operationId);
            const reviewUrl = operation?.liveInteraction?.request.reviewUrl;
            if (typeof reviewUrl === "string" && reviewUrl) ready.resolve({ operationId, reviewUrl });
            else if (!operation || operation.status !== "running") {
                ready.reject(new Error(operation?.error || "Plan review is no longer active. Refresh and try again."));
            }
        });
        try {
            return await ready.promise;
        } finally {
            unsubscribe();
        }
    }

    /** Restore submissions left by an interrupted Workspace process without opening their review pages. */
    recoverPendingWorkspacePlanReviews() {
        return this.runBackgroundOperation(async () => {
            for (const project of this.store.listSessionProjects()) {
                if (this.closing) return;
                if (this.store.projects.get(project.projectId)?.status !== "active") continue;
                const { sessions } = await this.store.listProjectSessions(project.projectId, {
                    all: true,
                    catalog: false,
                });
                for (const session of sessions) {
                    if (this.closing) return;
                    const reference = this.store.getLastPlanReview(session.runwieldSessionId, project.projectId);
                    if (reference?.workspaceSubmission)
                        await this.recoverPendingWorkspacePlanReview(session, project.projectId).catch((error) => {
                            console.error("[Workspace] Accepted Plan review recovery failed:", error);
                        });
                }
            }
        });
    }

    private async recoverPendingWorkspacePlanReview(
        session: NonNullable<ReturnType<OwnerCoordinationStore["getSessionById"]>>,
        projectId: string,
    ) {
        const { runwieldSessionId } = session;
        if (this.closing) return;
        const reference = this.store.getLastPlanReview(runwieldSessionId, projectId);
        const submission = reference?.submission;
        if (!reference?.workspaceSubmission || !submission || reference.handledOperationId === submission.operationId)
            return;
        if (this.recoveringPlanReviews.has(submission.operationId)) return;
        this.recoveringPlanReviews.add(submission.operationId);
        try {
            const live = await liveSession.discover({ projectId: session.projectId, runwieldSessionId });
            if (live.length) return;
            if (this.closing) return;
            const receipt = requireReceipt(
                this.store.createOrGetOperationReceipt({
                    deviceId: null,
                    requestId: `recover-plan-review-${submission.operationId}`,
                    requestHash: stableHash(submission),
                    runwieldSessionId,
                    projectId,
                    kind: "plan_action",
                }),
            );
            if (this.operations.get(receipt.operationId)?.status === "running") return;
            const { sessionId } = this.runtime.adoptManagedSession({ session });
            const { operationId } = receipt;
            this.store.updateOperationReceipt(operationId, { status: "running" });
            this.setOperation(operationId, {
                status: "running",
                projectId,
                planId: submission.planId,
                events: [],
                runwieldSessionId,
                runtimeSessionId: sessionId,
            });
            this.runtime.setInteractionAdapter(sessionId, this.createInteractionAdapter({ operationId }));
            const unsubscribe = this.runtime.subscribeSessionEvents(sessionId, (event) =>
                this.appendOperationEvent(operationId, event),
            );
            this.runBackgroundOperation(async () => {
                let error: string | undefined;
                try {
                    await this.runtime.recoverAcceptedPlanReview(sessionId);
                } catch (failure) {
                    error = failure instanceof Error ? failure.message : String(failure);
                } finally {
                    const current = this.store.getLastPlanReview(runwieldSessionId, projectId);
                    const handled = current?.handledOperationId === submission.operationId;
                    const status = handled ? "completed" : error ? "failed" : "accepted";
                    this.store.updateOperationReceipt(operationId, {
                        status,
                        errorMessage: handled ? null : error || null,
                    });
                    this.setOperation(operationId, {
                        ...(this.operations.get(operationId) || { projectId, events: [] }),
                        status,
                        error: handled ? undefined : error,
                    });
                    unsubscribe();
                    this.preserveTaskOwnerOrClose(sessionId, operationId);
                }
            });
            return this.getOperation(operationId);
        } finally {
            this.recoveringPlanReviews.delete(submission.operationId);
        }
    }

    historyRevision(sessionId: string, projectId: string) {
        const manifest = this.store.readSessionManifest(sessionId, projectId);
        return manifest ? savedHistoryGeneration(manifest) : null;
    }
    retainedTaskOwner(projectId: string, runwieldSessionId: string) {
        this.requireSavedSession(projectId, runwieldSessionId);
        const owners = [...this.retainedSessions.values()].filter(({ sessionId }) => {
            if (this.runtime.getSessionSnapshot(sessionId)?.managed?.runwieldSessionId !== runwieldSessionId)
                return false;
            const tasks = this.runtime.getSessionBackgroundTaskState(sessionId);
            return tasks && (tasks.active || tasks.pending);
        });
        if (owners.length > 1) throw new Error("Select a running operation.");
        return owners[0]?.sessionId;
    }
    async liveSession(projectId: string, runwieldSessionId: string) {
        this.requireSavedSession(projectId, runwieldSessionId);
        const local = [...this.operations].filter(
            ([, op]) =>
                op.projectId === projectId &&
                op.runwieldSessionId === runwieldSessionId &&
                !op.remote &&
                op.status === "running",
        );
        let id = local[0]?.[0];
        if (local.length > 1) throw new Error("Select a running operation.");
        if (!id) {
            const { targets } = await this.discoverSessionOperations(projectId, runwieldSessionId);
            if (targets.length > 1) throw new Error("Select a running operation.");
            if (targets.length) {
                await this.attachSessionOperation(projectId, runwieldSessionId, targets[0]);
                id = targets[0].operationId;
            }
        }
        const retained = !id && this.retainedTaskOwner(projectId, runwieldSessionId);
        const operation = id
            ? this.getOperation(id)
            : retained
              ? {
                    operationId: "retained:" + runwieldSessionId,
                    runwieldSessionId,
                    projectId,
                    status: "running",
                    events: [],
                    eventSequence: 0,
                    eventEvictedThrough: 0,
                    liveInteraction: null,
                    selection: undefined,
                    sessionInfo: projectLiveSessionInfo(this.runtime.getSessionSnapshot(retained)),
                    queuedMessages: [],
                }
              : null;
        return {
            state: operation ? "active" : "idle",
            generation: await this.historyRevision(runwieldSessionId, projectId),
            operation,
        };
    }

    async discoverSessionOperations(projectId: string, runwieldSessionId: string) {
        const session = this.requireSavedSession(projectId, runwieldSessionId);
        const targets = await liveSession.discover({ projectId: session.projectId, runwieldSessionId });
        this.knownTargets.set(runwieldSessionId, new Map(targets.map((target) => [target.operationId, target])));
        return { targets: targets.map(({ operationId, runtimeSessionId }) => ({ operationId, runtimeSessionId })) };
    }

    async attachSessionOperation(projectId: string, runwieldSessionId: string, selection: WorkspaceLiveSelection) {
        const session = this.requireSavedSession(projectId, runwieldSessionId);
        const known = this.knownTargets.get(runwieldSessionId)?.get(selection.operationId);
        const target =
            known?.runtimeSessionId === selection.runtimeSessionId && known.projectId === session.projectId
                ? known
                : (await liveSession.discover({ projectId: session.projectId, runwieldSessionId, ...selection }))[0];
        if (!target) throw new Error("The selected running agent is no longer available.");
        const local = [...this.operations.entries()].find(([, record]) => {
            const owned = !record.remote && record.status === "running" && this.operationTarget(record);
            return owned && liveSessionTargetKey(owned) === liveSessionTargetKey(target);
        });
        if (local) return this.getOperation(local[0]);
        const { operationId } = target;
        if (this.attachedOperations.has(operationId)) return this.getOperation(operationId);
        const attachment = await liveSession.attach(target).catch((error) => {
            this.knownTargets.get(runwieldSessionId)?.delete(operationId);
            throw error;
        });
        if (this.closed || this.attachedOperations.has(operationId)) {
            attachment.close();
            return this.getOperation(operationId);
        }
        this.attachedOperations.set(operationId, attachment);
        const prior = this.operations.get(operationId);
        if (prior) prior.streamUnavailable = false;
        const { snapshot } = attachment;
        const interaction = snapshot.interactions[0];
        this.registerRemoteOperation(
            projectId,
            runwieldSessionId,
            {
                operationId,
                events: snapshot.events || [],
                sessionInfo: snapshot.sessionInfo,
                queuedMessages: snapshot.queuedMessages,
                interaction: interaction?.request || null,
                canRecordPlanReviewSubmission: interaction?.canRecordPlanReviewSubmission,
                planReviewSegmentId: interaction?.planReviewSegmentId,
            },
            target,
        );
        void this.observeAttachedOperation(operationId, attachment);
        return this.getOperation(operationId);
    }

    private async observeAttachedOperation(operationId: string, attachment: LiveSessionAttachment) {
        try {
            for await (const update of attachment.updates) {
                const operation = this.operations.get(operationId);
                if (!operation || operation.status !== "running") break;
                if (update.type === "terminal") {
                    this.setOperation(operationId, { ...operation, ...update.outcome });
                    break;
                }
                const { event, interaction, contextUsage } = update;
                if (contextUsage && operation.sessionInfo)
                    operation.sessionInfo = { ...operation.sessionInfo, contextUsage };
                if (event.type === "queued_message_changed") {
                    operation.queuedMessages = (operation.queuedMessages || []).filter(
                        ({ id }) => id !== event.message.id,
                    );
                    if (event.status === "queued") operation.queuedMessages.push(event.message);
                }
                if (interaction)
                    this.registerRemoteInteraction(
                        operationId,
                        interaction.request,
                        interaction.canRecordPlanReviewSubmission,
                        interaction.planReviewSegmentId,
                    );
                if (event.type === "interaction_resolved" || event.type === "interaction_canceled") {
                    this.clearLiveInteraction(operationId, event.interactionId);
                }
                this.appendOperationEvent(operationId, event);
            }
        } catch {
            // A dropped stream does not prove the selected operation finished.
            const operation = this.operations.get(operationId);
            if (operation?.status === "running") {
                const live = await readLiveOperation(attachment.snapshot.target.runwieldSessionId, operationId).catch(
                    () => null,
                );
                if (live) {
                    operation.streamUnavailable = true;
                    this.registerRemoteOperation(
                        operation.projectId,
                        attachment.snapshot.target.runwieldSessionId,
                        live,
                        attachment.snapshot.target,
                    );
                } else
                    this.setOperation(operationId, { ...operation, status: "unknown", error: "operation_not_running" });
            }
        } finally {
            if (this.attachedOperations.get(operationId) === attachment) this.attachedOperations.delete(operationId);
            attachment.close();
        }
    }

    private registerRemoteOperation(
        projectId: string,
        runwieldSessionId: string,
        live: LiveOperationSnapshot,
        target?: LiveSessionTarget,
    ) {
        const { operationId } = live;
        const prior = this.operations.get(operationId);
        this.setOperation(operationId, {
            status: "running",
            projectId,
            runwieldSessionId,
            remote: true,
            streamUnavailable: prior?.streamUnavailable,
            target: target ?? prior?.target,
            runtimeSessionId: target?.runtimeSessionId ?? prior?.runtimeSessionId,
            events: live.events,
            sessionInfo: live.sessionInfo,
            queuedMessages: live.queuedMessages,
        });
        if (live.interaction) {
            this.registerRemoteInteraction(
                operationId,
                live.interaction,
                live.canRecordPlanReviewSubmission,
                live.planReviewSegmentId,
            );
        } else if (prior?.liveInteraction) {
            this.clearLiveInteraction(operationId, prior.liveInteraction.interactionId);
        }
    }

    private registerRemoteInteraction(
        operationId: string,
        request: NonNullable<LiveOperationSnapshot["interaction"]>,
        canRecord?: boolean,
        planReviewSegmentId?: string,
    ) {
        const record = this.operations.get(operationId);
        if (!record?.runwieldSessionId) return;
        const interactionId = request.id;
        record.canRecordPlanReviewSubmission = canRecord;
        record.planReviewSegmentId = planReviewSegmentId;
        this.registerInteraction(operationId, request, {
            resolve: async (response) => {
                const result = await this.sendRemoteCommand(record, operationId, {
                    action: "answer",
                    inputSurface: "workspace",
                    interactionId,
                    response,
                });
                if (!result.ok) throw new Error(result.error || "The selected question is no longer available.");
            },
            reject: () => {
                void this.sendRemoteCommand(record, operationId, {
                    action: "answer",
                    inputSurface: "workspace",
                    interactionId,
                    response: { outcome: "canceled" },
                }).catch(() => {});
            },
        });
    }

    private async sendRemoteCommand(
        record: WorkspaceOperationRecord,
        operationId: string,
        command: LiveSessionCommand,
    ) {
        if (record.target) return liveSession.command(record.target, command);
        await this.watchRemoteNotifications(operationId, record);
        return liveSession.read(record.runwieldSessionId!, operationId, command);
    }

    private async refreshExactRemoteOperation(projectId: string, runwieldSessionId: string, operationId: string) {
        this.requireSavedSession(projectId, runwieldSessionId);
        const prior = this.operations.get(operationId);
        if (prior && (prior.projectId !== projectId || prior.runwieldSessionId !== runwieldSessionId || !prior.remote))
            return;
        const live = await readLiveOperation(runwieldSessionId, operationId).catch(() => null);
        if (live) this.registerRemoteOperation(projectId, runwieldSessionId, live);
        else if (prior) this.setOperation(operationId, { ...prior, status: "unknown", error: "operation_not_running" });
    }

    /** Read the operation selected by a Plan review link. Do not look up another operation for the Session. */
    async refreshPlanReviewOperation(operationId: string) {
        const operation = this.operations.get(operationId);
        if (operation?.remote && operation.runwieldSessionId && operation.status === "running") {
            const live = await readLiveOperation(operation.runwieldSessionId, operationId).catch(() => null);
            if (live) {
                this.registerRemoteOperation(operation.projectId, operation.runwieldSessionId, live);
            } else {
                this.setOperation(operationId, { ...operation, status: "unknown", error: "operation_not_running" });
            }
        }
        return this.getOperation(operationId);
    }

    async refreshOperation(operationId: string) {
        const operation = this.operations.get(operationId);
        if (
            operation?.remote &&
            operation.runwieldSessionId &&
            operation.status === "running" &&
            !this.attachedOperations.has(operationId)
        ) {
            await this.refreshExactRemoteOperation(operation.projectId, operation.runwieldSessionId, operationId);
        }
        return this.getOperation(operationId);
    }

    getOperation(operationId: string) {
        const snapshot = this.operationSnapshot(operationId);
        return { ...snapshot, ...liveSessionEventSequence(snapshot.events) };
    }
    private operationSnapshot(operationId: string) {
        const live = this.operations.get(operationId);
        const durable = this.store.getOperationReceipt(operationId);
        const sessionInfo =
            live?.runtimeSessionId && !live.remote
                ? projectLiveSessionInfo(this.runtime.getSessionSnapshot(live.runtimeSessionId))
                : live?.sessionInfo || null;
        const target = live && this.operationTarget(live);
        const selection = target
            ? { operationId: target.operationId, runtimeSessionId: target.runtimeSessionId }
            : undefined;
        if (!durable) {
            if (!live) return { operationId, status: "unknown", events: [] };
            const {
                answer: _answer,
                runtimeSessionId: _runtimeSessionId,
                target: _target,
                planReviewVersion: _planReviewVersion,
                canRecordPlanReviewSubmission: _canRecordPlanReviewSubmission,
                planReviewSegmentId: _planReviewSegmentId,
                ...snapshot
            } = live;
            return {
                operationId,
                ...snapshot,
                selection,
                sessionInfo,
                queuedMessages:
                    live.runtimeSessionId && !live.remote
                        ? this.runtime.getQueuedMessages(live.runtimeSessionId)
                        : live.queuedMessages || [],
            };
        }
        if (!live && (durable.status === "accepted" || durable.status === "running")) {
            return {
                operationId,
                status: "unknown",
                error: "operation_not_running",
                events: [],
            };
        }
        return {
            operationId,
            runwieldSessionId: live?.runwieldSessionId || durable.runwieldSessionId,
            status: durable.status,
            selection,
            remote: live?.remote,
            streamUnavailable: live?.streamUnavailable,
            error: durable.errorMessage || durable.errorCode,
            events: live?.events || [],
            sessionInfo,
            queuedMessages:
                live?.runtimeSessionId && !live.remote
                    ? this.runtime.getQueuedMessages(live.runtimeSessionId)
                    : live?.queuedMessages || [],
            liveInteraction: live?.liveInteraction || null,
            pendingConfiguration: live?.pendingConfiguration || null,
            browserNotificationPolicy:
                live?.browserNotificationPolicy ||
                (live?.projectId ? this.resolveBrowserNotificationPolicy(live.projectId) : undefined),
        };
    }
}

export function createSessionContinuationService(options: SessionContinuationOptions) {
    return new SessionContinuationService(options);
}
export async function listSavedSessions(
    store: OwnerCoordinationStore,
    projectId: string,
    options: SessionListOptions = {},
) {
    const page =
        typeof options.page === "number" && Number.isInteger(options.page) && options.page >= 0 ? options.page : 0;
    const pageSize =
        typeof options.pageSize === "number" && Number.isInteger(options.pageSize) && options.pageSize > 0
            ? Math.min(options.pageSize, 100)
            : 30;
    const start = page * pageSize;
    const excludedSessions = new Set(options.excludedSessionIds || []);
    const excludedPlans = new Set(options.excludedPlanIds || []);
    // Navigation needs one visible page and a lookahead, not a count of every transcript.
    const visibleLimit = options.includeTotal === false ? start + pageSize + 1 : Infinity;
    // One recovered catalog snapshot per request; paging the catalog would rescan
    // and reparse every manifest (and recovery descriptor) for each 100 rows.
    const result = await store.listProjectSessions(projectId, {
        all: true,
        catalog: false,
        archiveState: options.planId ? "all" : options.archiveState,
    });
    const visible = [];
    // Keep transcript reads bounded; never load all large histories in parallel.
    for (const session of result.sessions) {
        // Filter stable identities before opening transcript files. Sidebar expansion
        // needs only five unseen names, regardless of the Project's history size.
        if (excludedSessions.has(session.runwieldSessionId)) continue;
        if (options.planId || excludedPlans.size) {
            const associations = store.listSessionPlanAssociations(session.runwieldSessionId, projectId);
            if (options.planId && !associations.some((entry) => entry.planId === options.planId)) continue;
            if (associations.some((entry) => excludedPlans.has(entry.planId))) continue;
        }
        const segments = store.listSessionTranscriptSegments(session.runwieldSessionId);
        const paths = segments.length
            ? [...segments].sort((a, b) => a.ordinal - b.ordinal).map((segment) => segment.transcriptPath)
            : [session.transcriptPath].filter(Boolean);
        const displayName = await readSessionDisplayName(paths);
        if (!options.includeEmpty && !displayName) continue;
        visible.push({ ...session, displayName });
        if (visible.length >= visibleLimit) break;
    }
    return {
        ...result,
        page,
        pageSize,
        total: options.includeTotal === false ? null : visible.length,
        hasNext: start + pageSize < visible.length,
        hasPrevious: page > 0 && start < visible.length,
        diagnostics: result.diagnostics || [],
        sessions: visible.slice(start, start + pageSize).map((session) => ({
            runwieldSessionId: session.runwieldSessionId,
            projectId,
            displayName: session.displayName,
            archivedAt: session.archivedAt,
            headerTimestamp: session.headerTimestamp,
            lastCatalogedAt: session.lastCatalogedAt,
            generation: Date.parse(
                store.readSessionManifest(session.runwieldSessionId, projectId)?.updatedAt ?? session.lastCatalogedAt,
            ),
        })),
    };
}
