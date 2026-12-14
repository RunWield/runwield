import {
    RetainedPlanReviewWriteInterruptedError,
    checkoutPlanReview,
    type ReviewDecision,
} from "@runwield/plans/checkout-plan-review";
import { listPromptTemplates, listSkills } from "@runwield/session-runtime/native-commands";
import { liveSession } from "@runwield/session-runtime/live/host";
import type { ReviewAnswerReference } from "@runwield/plans/lifecycle";
import type { PlanReviewImages } from "@runwield/session-runtime/persistence";
import { savePlanReviewImages } from "@runwield/session-runtime/persistence";
import { readPlanApprovalAction } from "@runwield/plans/plan-approval";
import type {
    RuntimeInteractionAdapter,
    RuntimeInteractionOption,
    RuntimeInteractionRequest,
    RuntimeInteractionResponse,
} from "@runwield/session-runtime/interactions";
import type {
    RuntimeAttentionRequestedEvent,
    RuntimeQueuedMessage,
    SessionRuntimeEvent,
    ImageAttachment,
} from "@runwield/session-runtime/events";
import type { LiveSessionInfo } from "@runwield/session-runtime/live/projection";
import type { BrowserNotificationPolicy } from "@runwield/session-runtime/notification-content";
import type { OwnerCoordinationStore } from "./index.ts";
import type { OwnedWorkSettlement, SubmissionLookup } from "@runwield/session-runtime/session-submission-contract";
import type { PlanReviewVersion } from "@runwield/plans/lifecycle";
import { plans, type PlanFrontMatter } from "@runwield/plans";
import type { JsonRecord } from "@runwield/parsing/jsonc";
import type { ReviewImageDecision } from "@runwield/plans/lifecycle";
import type { ThinkingLevel } from "@runwield/session-runtime/host";
export interface CodeReviewRefreshContext {
    cwd: string;
    targetBranch: string;
    targetBaseRef?: string;
}
import { checkoutPlanLifecycle } from "@runwield/plans/project-lifecycle";
import {
    createPlanReviewSubmission,
    getPlanReviewSubmissionSource,
    planReviewDocumentRevision,
    refreshPlanReviewVersion,
    PlanReviewRecoveryRequiredError,
    SupersededPlanReviewError,
    validatePlanReviewSequence,
} from "@runwield/plans/retained-plan-review";

import fs, { stat as fsStat } from "node:fs/promises";
export interface LiveCodeReviewOptions {
    projectId: string;
    operationId: string;
    interactionId: string;
    runwieldSessionId: string;
}
/* @module @runwield/owner-coordination/session-continuation */

import { mergePlanAssociations } from "@runwield/session-runtime/events";
import {
    appendLiveSessionEvent,
    clearLiveSessionEvents,
    liveSessionEventSequence,
    projectLiveSessionInfo,
} from "@runwield/session-runtime/live/projection";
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
import { loadReviewFeedbackImages } from "@runwield/plans/review-images";
import { getWorktreeReviewDiff } from "@runwield/project-runtime/git-snapshot";
import {
    createInteractiveSessionRuntime as createSessionRuntime,
    deriveManagedSessionContinuationDecision,
} from "@runwield/session-runtime/services";
import { getRunWieldSessionDir } from "@runwield/session-runtime/persistence/host";
import { projectAggregateTranscript } from "@runwield/session-runtime/transcript";
import {
    captureTranscriptEvidence,
    getCommittedTranscriptAuthorityFacts,
    summarizeProjectedEntries,
    summarizeResumableTranscript,
    validateExpiredControlTranscriptEvidence,
} from "@runwield/session-runtime/transcript";
import { requireOwnerProjectRoot, sessionBelongsToOwnerProject } from "./owner-projects.ts";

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
    requireReadableHistory?: boolean;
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
    generation: number | null;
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

function activeCatalogKey(operationId: string | null | undefined, sessionInfo?: LiveSessionInfo | null) {
    return operationId
        ? stableHash([operationId, Boolean(sessionInfo), sessionInfo?.activeExecutionWorkflow?.executionCwd])
        : undefined;
}

function codeFromError<ErrorValue>(error: ErrorValue) {
    const message = error instanceof Error ? error.message : String(error);
    if (message.includes("not enabled")) return "rollout_disabled";
    if (message.includes("reconcile")) return "reconcile_required";
    if (message.includes("activation")) return "activation_unavailable";
    return "invalid_state";
}

function requireReceipt<T>(receipt: T | null): T {
    if (!receipt) throw new Error("Operation receipt was not created.");
    return receipt;
}

function safePlanReviewReference(request: RuntimeInteractionRequest) {
    const meta = request._meta && typeof request._meta === "object" ? request._meta : {};
    const triageMeta =
        meta.triageMeta && typeof meta.triageMeta === "object" ? (meta.triageMeta as Record<string, unknown>) : {};
    const planId =
        typeof meta.planId === "string" && meta.planId.trim()
            ? meta.planId.trim()
            : typeof triageMeta.planId === "string" && triageMeta.planId.trim()
              ? triageMeta.planId.trim()
              : typeof meta.planName === "string" && meta.planName.trim()
                ? meta.planName.trim()
                : "";
    if (!planId) return null;
    const planName = typeof meta.planName === "string" && meta.planName.trim() ? meta.planName.trim() : planId;
    const classification =
        typeof meta.classification === "string" && meta.classification.trim()
            ? meta.classification.trim()
            : typeof triageMeta.classification === "string"
              ? triageMeta.classification
              : "PLANNED_CHANGE";
    return {
        planId,
        planName,
        sequenceDocuments: meta.sequenceDocuments?.map(({ body: _body, ...document }) => document),
        agentLabel: typeof meta.agentLabel === "string" && meta.agentLabel.trim() ? meta.agentLabel.trim() : "Planner",
        classification,
        expectedRevision: meta.displayedVersion?.revision ?? meta.expectedRevision ?? null,
        documentRevision: meta.displayedVersion && planReviewDocumentRevision(meta.displayedVersion),
        previousPlan: typeof meta.previousPlan === "string" && meta.previousPlan.trim() ? meta.previousPlan : null,
        planVersions: Array.isArray(meta.planVersions)
            ? meta.planVersions.flatMap((entry) =>
                  entry && typeof entry === "object" && typeof entry.plan === "string"
                      ? [
                            {
                                plan: entry.plan,
                                timestamp: typeof entry.timestamp === "string" ? entry.timestamp : "",
                            },
                        ]
                      : [],
              )
            : [],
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
        documentRevision: stableHash(rawPatch),
        conversationEvents,
        gitRef: `RunWield workflow diff: ${planName}`,
        planName,
        planTitle,
        agentLabel:
            typeof meta.agentLabel === "string" && meta.agentLabel.trim()
                ? meta.agentLabel.trim()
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

// Browser answers reach the service as raw payloads and are checked by the review handlers.
function readPlanReviewDecisionMeta(response: unknown) {
    if (!response || typeof response !== "object") return {};
    const source = response as Record<string, unknown>;
    const decision =
        source._meta && typeof source._meta === "object" ? (source._meta as Record<string, unknown>) : source;
    // Feedback and review chat may omit approved, but an explicit decision must be boolean.
    if (Object.hasOwn(decision, "approved") && typeof decision.approved !== "boolean") {
        throw new Error("Plan review approved must be a boolean.");
    }
    const { documentRevision: _displayed, ...content } = decision;
    return content;
}

function readPlanReviewDocumentRevision(response: RuntimeInteractionResponse): string | undefined {
    const revision = response._meta?.documentRevision;
    return typeof revision === "string" && revision.length > 0 ? revision : undefined;
}

function readReviewAnswerReference(body: JsonRecord | null | undefined) {
    const source = body?.planReview;
    if (!source || Array.isArray(source) || typeof source !== "object") return undefined;
    const planId = plans.identity.parse(source.planId);
    const { operationId, documentRevision, decisionDigest, reviewKind } = source;
    if (!planId || typeof operationId !== "string") return undefined;
    if (
        documentRevision !== undefined &&
        (typeof documentRevision !== "string" || !/^[a-f0-9]{64}$/.test(documentRevision))
    )
        return undefined;
    return {
        planId,
        operationId,
        ...(documentRevision && { documentRevision }),
        ...(typeof decisionDigest === "string" && /^[a-f0-9]{64}$/.test(decisionDigest) && { decisionDigest }),
        ...(reviewKind === "sequence" && { reviewKind }),
    };
}

/** Older Workspace receipts recorded delivery alone. Their original, hash-checked answer can identify a Sequence. */
function isLegacySequenceReviewAnswer(response: RuntimeInteractionResponse): boolean {
    if (response.outcome !== "accepted" || !response._meta || !("documents" in response._meta)) return false;
    const { documents } = response._meta;
    return (
        Array.isArray(documents) &&
        documents.length > 0 &&
        documents.every((document) => typeof document?.planId === "string" && typeof document?.plan === "string")
    );
}

function readCompletedInteractionAnswer(body: JsonRecord) {
    // Earlier Workspace versions saved recovery responses inside an extra result property.
    const previous = body.result;
    if (previous && !Array.isArray(previous) && typeof previous === "object" && previous.status === "recovery_required")
        return previous;
    const { planReview: _retained, ...result } = body;
    return result;
}

function canStillApplySequenceAnswer(
    events: readonly SessionRuntimeEvent[],
    activeInteractionId: string | undefined,
    interactionId: string,
): boolean {
    if (activeInteractionId) return activeInteractionId === interactionId;
    const last = events.findLast(
        (event) =>
            event.type === "interaction_requested" ||
            event.type === "interaction_resolved" ||
            event.type === "interaction_canceled",
    );
    return last?.type === "interaction_resolved" && last.interactionId === interactionId && last.outcome === "accepted";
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

async function readSessionListInfo(transcriptPath: string, requireReadableHistory: boolean) {
    try {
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
                // Use complete records while the active writer appends its next entry.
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
    } catch (error) {
        if (requireReadableHistory) throw error;
        return { name: "", firstMessage: "" };
    }
}

export async function readSessionName(transcriptPath: string) {
    const info = await readSessionListInfo(transcriptPath, false);
    return info.name || info.firstMessage;
}

async function readSessionDisplayName(paths: string[], requireReadableHistory = false) {
    const infos = await Promise.all(paths.map((path) => readSessionListInfo(path, requireReadableHistory)));
    const savedName = infos.findLast((info) => info.name)?.name || "";
    const name = savedName && !/^untitled(?: session)?$/i.test(savedName) ? savedName : "";
    return name || infos.find((info) => info.firstMessage)?.firstMessage || "";
}

export interface WorkspaceInteractionFields {
    type?: string;
    prompt?: string;
    reviewUrl?: string | null;
    planReview?: NonNullable<ReturnType<typeof safePlanReviewReference>>;
    codeReview?: ReturnType<typeof safeCodeReviewReference> & { planId?: string };
}

export type WorkspaceInteractionRequest = WorkspaceInteractionFields & Record<string, unknown>;

export interface WorkspaceLiveInteraction {
    interactionId: string;
    request: WorkspaceInteractionRequest;
}

export interface WorkspaceOperationRecord {
    status: string;
    projectId: string;
    events: SessionRuntimeEvent[];
    remote?: boolean;
    eventSequence?: number;
    eventEvictedThrough?: number;
    createReceipt?: { requestId: string; requestHash: string; deviceId: string | null };
    sessionInfo?: LiveSessionInfo | null;
    queuedMessages?: RuntimeQueuedMessage[];
    error?: string;
    generation?: number | null;
    runwieldSessionId?: string | null;
    runtimeSessionId?: string;
    planId?: string;
    expectedGeneration?: number;
    pendingConfiguration?: PendingSessionConfiguration;
    liveInteraction?: WorkspaceLiveInteraction;
    planReviewVersion?: PlanReviewVersion;
    canRecordPlanReviewSubmission?: boolean;
    browserNotificationPolicy?: BrowserNotificationPolicy;
    answer?: {
        resolve: (value: RuntimeInteractionResponse) => void | Promise<void>;
        reject: (error: Error) => void;
    } | null;
}

interface SessionOperationSnapshot extends Omit<
    WorkspaceOperationRecord,
    | "projectId"
    | "answer"
    | "runtimeSessionId"
    | "planReviewVersion"
    | "canRecordPlanReviewSubmission"
    | "createReceipt"
    | "pendingConfiguration"
    | "liveInteraction"
    | "error"
> {
    operationId: string;
    projectId?: string;
    eventsAfterGeneration?: number;
    pendingConfiguration?: PendingSessionConfiguration | null;
    liveInteraction?: WorkspaceLiveInteraction | null;
    error?: string | null;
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
    confirmed?: boolean;
}

export interface WorkspaceSteeringRequest {
    projectId: string;
    operationId: string;
    requestId: string;
    text: string;
    images: ImageAttachment[];
}

type OperationSnapshotListener = (snapshot: ReturnType<SessionContinuationService["getOperation"]>) => void;

interface OperationOptions {
    operationId: string;
}

export interface SessionCommandCatalog {
    list(): { name: string; description: string }[];
    isReserved(name: string): boolean;
}

interface SessionContinuationOptions {
    store: OwnerCoordinationStore;
    commands: SessionCommandCatalog;
    ownerProcessKind?: "workspace" | "acp";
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
    requestId?: string;
    runwieldSessionId: string;
    expectedGeneration: number;
    agentName?: string;
    model?: string;
    provider?: string;
    thinkingLevel?: string;
}

interface BootstrapOptions {
    deviceId?: string | null;
    projectId: string;
    runwieldSessionId: string;
    requestId: string;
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

interface StartPlanReviewOptions {
    deviceId?: string | null;
    projectId: string;
    runwieldSessionId: string;
    requestId: string;
    expectedGeneration: number;
}

interface StartContinuationOptions {
    deviceId?: string | null;
    projectId: string;
    runwieldSessionId: string;
    requestId: string;
    expectedGeneration: number;
    text: string;
    images?: ImageAttachment[];
}

interface AnswerInteractionOptions {
    deviceId?: string | null;
    projectId: string;
    operationId: string;
    interactionId: string;
    runwieldSessionId?: string | null;
    requestId: string;
    response: unknown;
    requirePlanDocumentRevision?: boolean;
}

interface GetLivePlanReviewOptions {
    projectId: string;
    operationId: string;
    interactionId: string;
    runwieldSessionId: string;
    planId: string;
}

interface ForceRecoverSessionControlOptions {
    projectId: string;
    runwieldSessionId: string;
    expectedGeneration: number;
    expectedCurrentSegmentId?: string | null;
}

interface StartPlanWorkflowHandoffOptions {
    requestId: string;
    deviceId?: string | null;
    action?: string;
    runwieldSessionId: string;
    projectId: string;
    expectedGeneration: number;
    planName: string;
    planContent?: string;
    triageMeta?: Partial<PlanFrontMatter>;
    reviewFeedback?: string;
    reviewImages?: ImageAttachment[];
}

export class SessionContinuationService {
    readonly commands: SessionCommandCatalog;
    readonly ownerProcessKind: "workspace" | "acp";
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
    private readonly runtimeInteractions = new WeakMap<WorkspaceInteractionRequest, RuntimeInteractionRequest>();
    private readonly interactionAnswers = new Set<string>();
    private readonly recoveringPlanReviews = new Set<string>();
    declare retainedSessions: Map<string, { sessionId: string; unsubscribe: () => void }>;
    declare closingRetainedSessions: Map<
        string,
        ReturnType<SessionContinuationService["runtime"]["closeSessionWhenIdle"]>
    >;
    declare openingContinuations: Map<string, number>;
    declare backgroundOperations: Set<Promise<void>>;
    declare closed: boolean;
    declare closing: Promise<void> | null;
    private draining = false;
    private drainPromise: Promise<OwnedWorkSettlement> | null = null;
    private readonly drainedSessionIds = new Set<string>();
    private readonly steeringSubmissions = new Map<string, Promise<{ ok: boolean; queued: boolean }>>();

    constructor(options: SessionContinuationOptions) {
        this.store = options.store;
        this.commands = options.commands;
        this.ownerProcessKind = options.ownerProcessKind ?? "workspace";
        this.ownerInstanceId = crypto.randomUUID();
        this.runtime = createSessionRuntime({
            sessionStore: this.store,
            ownerProcessKind: this.ownerProcessKind,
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
        this.openingContinuations = new Map();
        this.backgroundOperations = new Set();
        this.closed = false;
        this.closing = null;
    }

    runBackgroundOperation(work: () => Promise<void>) {
        const operation = Promise.resolve().then(work);
        this.backgroundOperations.add(operation);
        // Attach both handlers now so a failure cannot become an unhandled rejection
        // while shutdown waits for all in-flight operations to settle.
        void operation.then(
            () => this.backgroundOperations.delete(operation),
            (error) => {
                this.backgroundOperations.delete(operation);
                console.error("[Workspace] Background operation failed:", error);
            },
        );
    }

    /** Stop only Runtime instances held by this continuation owner. Never forward remote cancellation. */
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
            await Promise.allSettled(
                [...this.steeringSubmissions]
                    .filter(
                        ([operationId]) =>
                            !runwieldSessionId ||
                            this.store.getOperationReceipt(operationId)?.runwieldSessionId === runwieldSessionId,
                    )
                    .map(([, submission]) => submission),
            );
            if (runwieldSessionId) await this.closingRetainedSessions.get(runwieldSessionId);
            else await Promise.all(this.closingRetainedSessions.values());
            const evidence = [...owned].map((sessionId) => ({
                sessionId,
                ...this.store.inspectSessionActivation(sessionId),
            }));
            const sessions = evidence.map((item) => ({
                sessionId: item.sessionId,
                state: item.activation?.state || "unknown",
                generation: item.generation?.generation ?? null,
            }));
            const settled = evidence.every(
                (item) =>
                    item.generation &&
                    (item.activation?.state === "idle" ||
                        (item.activation?.state === "active" &&
                            item.activation.ownerInstanceId &&
                            item.activation.ownerInstanceId !== this.ownerInstanceId)),
            );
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
        this.closing = (async () => {
            // Accepted operations can wait for a model or a browser answer. Cancel
            // those waits before draining them, while their store is still open.
            for (const session of this.runtime.listSessions()) this.runtime.cancelSession(session.id);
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
            this.openingContinuations.clear();
            this.codeReviewRefreshContexts.clear();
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
        if (record.status !== "running" && previous?.createReceipt && this.store.getOperationReceipt(operationId)) {
            this.store.updateOperationReceipt(operationId, {
                status: record.status === "completed" ? "completed" : "failed",
                resultGeneration: record.generation ?? null,
                errorMessage: record.error || null,
            });
        }
        if (record.status === "running") {
            this.operations.set(operationId, {
                ...record,
                browserNotificationPolicy: this.resolveBrowserNotificationPolicy(record.projectId),
            });
        } else {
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
                generation: record.generation ?? null,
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
    async releaseRetainedIfDrained(runwieldSessionId: string) {
        const retained = this.retainedSessions.get(runwieldSessionId);
        if (!retained || this.openingContinuations.has(runwieldSessionId)) return;
        if (
            [...this.operations.values()].some(
                (operation) => operation.runwieldSessionId === runwieldSessionId && operation.status === "running",
            )
        )
            return;
        const tasks = this.runtime.getSessionBackgroundTaskState(retained.sessionId);
        if (tasks && (tasks.active > 0 || tasks.pending > 0)) return;
        // Remove ownership synchronously before awaiting disposal; a new submission
        // waits on this promise rather than adopting a duplicate live owner.
        this.retainedSessions.delete(runwieldSessionId);
        retained.unsubscribe();
        const closing = this.runtime.closeSessionWhenIdle(retained.sessionId);
        this.closingRetainedSessions.set(runwieldSessionId, closing);
        try {
            await closing;
        } finally {
            if (this.closingRetainedSessions.get(runwieldSessionId) === closing) {
                this.closingRetainedSessions.delete(runwieldSessionId);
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
        const previous = this.retainedSessions.get(runwieldSessionId);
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
                    clearLiveSessionEvents(record.events);
                    record.runwieldSessionId =
                        this.runtime.getSessionSnapshot(nextId)?.managed?.runwieldSessionId || null;
                }
                this.retainedSessions.set(runwieldSessionId, { sessionId: nextId, unsubscribe: () => unsubscribe() });
                unsubscribe = this.runtime.subscribeSessionEvents(nextId, receive);
                void this.runtime.closeSessionWhenIdle(oldId);
                return;
            }
            if (event.type === "user_message" && event.origin === "background_task_result") {
                currentOperationId = `background:${runwieldSessionId}:${event.taskId}`;
                this.setOperation(currentOperationId, {
                    status: "running",
                    projectId: this.operations.get(operationId)?.projectId || "",
                    runwieldSessionId,
                    runtimeSessionId: sessionId,
                    events: [],
                    // The generated turn has its own commit boundary, after the foreground turn.
                    expectedGeneration:
                        this.runtime.getSessionSnapshot(sessionId)?.managed?.acknowledgedGeneration ?? undefined,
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
                queueMicrotask(() => void this.releaseRetainedIfDrained(runwieldSessionId));
            }
        };
        unsubscribe = this.runtime.subscribeSessionEvents(sessionId, receive);
        this.retainedSessions.set(runwieldSessionId, { sessionId, unsubscribe: () => unsubscribe() });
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
                clearLiveSessionEvents(record.events);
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

    async adoptIdleManagedSession(runwieldSessionId: string, expectedGeneration: number) {
        const session = this.store.getSessionById(runwieldSessionId);
        if (!session) throw new Error("Session not found.");
        const inspected = this.store.inspectSessionActivation(runwieldSessionId);
        if (inspected.activation?.state !== "idle") {
            throw new Error("This Session is still busy. Wait for it to finish, then try again.");
        }
        if (!inspected.generation || inspected.generation.generation !== expectedGeneration) {
            throw new Error("Configuration requires the exact committed generation.");
        }
        const retainedId = this.retainedSessions.get(runwieldSessionId)?.sessionId;
        if (retainedId && this.runtime.getSessionSnapshot(retainedId)) return { sessionId: retainedId };
        const projection = await projectAggregateTranscript({
            cwd: session.transcriptCwd,
            sessionDir: getRunWieldSessionDir(session.transcriptCwd),
            runwieldSessionId,
            generation: inspected.generation,
            segments: this.store.listSessionTranscriptSegments(runwieldSessionId),
            limit: 500,
        });
        if (!projection.ok) throw new Error(projection.message);
        const committedFacts = getCommittedTranscriptAuthorityFacts(projection);
        return this.runtime.adoptManagedSession({
            session,
            generation: expectedGeneration,
            activeAgent: committedFacts.activeAgent,
            model: committedFacts.model,
            provider: committedFacts.provider,
            thinkingLevel: committedFacts.thinkingLevel,
            workflowContext: committedFacts.workflowContext || null,
        });
    }

    async readVerifiedTimeline(runwieldSessionId: string, options: TimelineOptions = {}) {
        const session = this.store.getSessionById(runwieldSessionId);
        if (!session || (options.projectId && !sessionBelongsToOwnerProject(this.store, session, options.projectId))) {
            throw new Error("Session not found.");
        }
        let inspected = this.store.inspectSessionActivation(runwieldSessionId);
        if (
            ["uncertain", "reconcile_required"].includes(inspected.activation?.state || "") ||
            (!inspected.generation && inspected.activation?.state === "uninitialized")
        ) {
            await this.runtime.ensureInitialSessionGeneration(runwieldSessionId);
            inspected = this.store.inspectSessionActivation(runwieldSessionId);
        }
        const state = inspected.activation?.state || "uninitialized";
        const activeSurface = state === "active" ? inspected.activation?.ownerProcessKind || null : null;
        if (!inspected.generation) {
            return {
                state,
                activeSurface,
                recoveryCategory: state,
                bootstrapRequired: true,
                generation: null,
                complete: true,
                events: [],
                artifacts: this.store.listSessionArtifacts(runwieldSessionId),
            };
        }
        const projection = await projectAggregateTranscript({
            cwd: session.transcriptCwd,
            sessionDir: getRunWieldSessionDir(session.transcriptCwd),
            runwieldSessionId,
            generation: inspected.generation,
            segments: this.store.listSessionTranscriptSegments(runwieldSessionId),
            cursorEventId: options.cursorEventId,
            limit: options.limit,
            latest: options.latest,
            beforeEventId: options.beforeEventId,
        });
        let commandCatalogKey: string | undefined;
        if (projection.ok) {
            let liveInfo: LiveSessionInfo | null | undefined = projectLiveSessionInfo(
                this.runtime
                    .listSessions()
                    .find((item) => item.managed?.runwieldSessionId === runwieldSessionId && !item.managed.dormant) ||
                    null,
            );
            if (!liveInfo && state === "active" && inspected.activation?.operationId) {
                try {
                    liveInfo = (await liveSession.read(runwieldSessionId, inspected.activation.operationId))
                        .sessionInfo;
                } catch {
                    // Committed information remains available when the running surface cannot be reached.
                }
            }
            if (state === "active") {
                commandCatalogKey = activeCatalogKey(inspected.activation?.operationId, liveInfo);
            }
            const segments = this.store.listSessionTranscriptSegments(runwieldSessionId);
            const paths = segments.length
                ? [...segments].sort((a, b) => a.ordinal - b.ordinal).map((segment) => segment.transcriptPath)
                : [session.transcriptPath].filter(Boolean);
            if (liveInfo) {
                const planAssociations = mergePlanAssociations(
                    getCommittedTranscriptAuthorityFacts(projection).planAssociations,
                    liveInfo.planAssociations,
                );
                const sessionStats = liveInfo.sessionStats || projection.snapshot.sessionStats;
                Object.assign(projection.snapshot, liveInfo, { planAssociations, sessionStats });
            }
            projection.snapshot.name = liveInfo?.name || (await readSessionDisplayName(paths));
            projection.snapshot.contextUsage = liveInfo?.contextUsage || null;
            projection.snapshot.systemContextTokens = liveInfo?.systemContextTokens ?? null;
        }
        return {
            state: state || "idle",
            activeSurface,
            commandCatalogKey,
            recoveryCategory: state || "idle",
            bootstrapRequired: false,
            artifacts: this.store.listSessionArtifacts(runwieldSessionId),
            ...projection,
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

    findActiveWorkspaceOperation(
        runwieldSessionId: string,
        expectedGeneration: number,
    ): { operationId: string; record: WorkspaceOperationRecord } | null {
        for (const [operationId, record] of this.operations.entries()) {
            if (
                record.runwieldSessionId === runwieldSessionId &&
                record.expectedGeneration === expectedGeneration &&
                record.runtimeSessionId &&
                (record.status === "running" || record.status === "accepted")
            ) {
                return { operationId, record };
            }
        }
        return null;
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
        await this.validateAgentSelection(options.agentName, projectRoot);
        await this.validateModelSelection(options.model, options.provider);
        const requestHash = options.requestId
            ? stableHash({
                  kind: "configuration",
                  session: options.runwieldSessionId,
                  generation: options.expectedGeneration,
                  agentName: options.agentName,
                  provider: options.provider,
                  model: options.model,
                  thinkingLevel: options.thinkingLevel,
              })
            : null;
        if (!options.requestId || !requestHash) return await this.applySessionConfiguration(options);
        const prior = this.store.findOperationReceiptByRequest({
            projectId: options.projectId,
            runwieldSessionId: options.runwieldSessionId,
            requestId: options.requestId,
            requestHash,
        });
        if (prior) return this.readConfigurationReceipt(prior);
        const receipt = this.store.createOrGetOperationReceipt({
            projectId: options.projectId,
            runwieldSessionId: options.runwieldSessionId,
            requestId: options.requestId,
            expectedGeneration: options.expectedGeneration,
            requestHash,
            kind: "plan_action",
        });
        if (!receipt.wasCreated) return this.readConfigurationReceipt(receipt);
        try {
            const result = await this.applySessionConfiguration(options);
            this.store.updateOperationReceipt(receipt.operationId, {
                status: "completed",
                resultGeneration: result.generation,
                resultBody: {
                    ok: result.ok,
                    status: result.status,
                    generation: result.generation,
                    operationId: result.operationId ?? null,
                    pendingConfiguration: result.pendingConfiguration ?? null,
                },
            });
            return result;
        } catch (error) {
            this.store.updateOperationReceipt(receipt.operationId, {
                status: "failed",
                errorMessage: error instanceof Error ? error.message : String(error),
            });
            throw error;
        }
    }

    private readConfigurationReceipt(receipt: NonNullable<ReturnType<OwnerCoordinationStore["getOperationReceipt"]>>) {
        const result = receipt.resultBody;
        if (
            receipt.status !== "completed" ||
            result?.ok !== true ||
            typeof result.generation !== "number" ||
            (result.status !== "applied" && result.status !== "staged")
        ) {
            throw new Error("Configuration outcome requires refresh; it was not replayed.");
        }
        const pending = result.pendingConfiguration;
        const pendingConfiguration =
            pending && typeof pending === "object" && !Array.isArray(pending)
                ? {
                      ...(typeof pending.agentName === "string" && { agentName: pending.agentName }),
                      ...(typeof pending.model === "string" && { model: pending.model }),
                      ...(typeof pending.provider === "string" && { provider: pending.provider }),
                  }
                : null;
        return {
            ok: result.ok,
            generation: result.generation,
            status: result.status,
            operationId: typeof result.operationId === "string" ? result.operationId : undefined,
            pendingConfiguration,
        };
    }

    private async applySessionConfiguration(options: ConfigureSessionOptions) {
        const { thinkingLevel } = options;
        this.validateThinkingSelection(thinkingLevel, await this.listSessionOptions(options.projectId));
        const activeOperation = this.findActiveWorkspaceOperation(
            options.runwieldSessionId,
            options.expectedGeneration,
        );
        if (activeOperation) {
            const pendingConfiguration = {
                ...(options.agentName ? {} : activeOperation.record.pendingConfiguration || {}),
                ...(options.agentName ? { agentName: options.agentName } : {}),
                ...(options.model ? { model: options.model, provider: options.provider || "" } : {}),
            };
            if (thinkingLevel) {
                const runtimeSessionId = activeOperation.record.runtimeSessionId;
                if (!runtimeSessionId) throw new Error("Active Runtime Session is not available.");
                const result = await this.runtime.setSessionThinkingLevel(runtimeSessionId, thinkingLevel);
                if (!result?.ok) throw new Error(result?.error || "Selected thinking level could not be applied.");
            }
            const hasPendingConfiguration = Object.keys(pendingConfiguration).length > 0;
            this.setOperation(activeOperation.operationId, {
                ...activeOperation.record,
                pendingConfiguration: hasPendingConfiguration ? pendingConfiguration : undefined,
            });
            return {
                ok: true,
                status: hasPendingConfiguration ? "staged" : "applied",
                operationId: activeOperation.operationId,
                pendingConfiguration: hasPendingConfiguration ? pendingConfiguration : null,
                generation: options.expectedGeneration,
            };
        }
        const adopted = await this.adoptIdleManagedSession(options.runwieldSessionId, options.expectedGeneration);
        try {
            if (typeof options.agentName === "string" && options.agentName) {
                const result = await applyUserAgentSelection(this.runtime, adopted.sessionId, options.agentName);
                if (!result.ok) throw new Error(result.error || "Selected Agent could not be applied.");
            }
            if (typeof options.model === "string" && options.model) {
                const result = await applyUserModelSelection(
                    this.runtime,
                    adopted.sessionId,
                    options.model,
                    options.provider || "",
                );
                if (!result.ok) throw new Error(result.error || "Selected model could not be applied.");
            }
            if (thinkingLevel) {
                const result = await this.runtime.setSessionThinkingLevel(adopted.sessionId, thinkingLevel);
                if (!result?.ok) throw new Error(result?.error || "Selected thinking level could not be applied.");
            }
            const snapshot = this.runtime.getSessionSnapshot(adopted.sessionId);
            return {
                ok: true,
                status: "applied",
                generation: snapshot?.managed?.generation ?? options.expectedGeneration,
            };
        } finally {
            if (adopted.sessionId !== this.retainedSessions.get(options.runwieldSessionId)?.sessionId) {
                void this.runtime.closeSession(adopted.sessionId);
            }
        }
    }

    async archiveSession(options: WorkspaceSessionArchiveRequest) {
        requireOwnerProjectRoot(this.store, options.projectId);
        const session = this.store.getSessionById(options.runwieldSessionId);
        if (!session || !sessionBelongsToOwnerProject(this.store, session, options.projectId)) {
            throw new Error("Session not found.");
        }
        const retained = this.retainedSessions.get(options.runwieldSessionId);
        const tasks = retained && this.runtime.getSessionBackgroundTaskState(retained.sessionId);
        const local = [...this.operations.values()].some(
            (operation) =>
                !operation.remote &&
                operation.status === "running" &&
                operation.runwieldSessionId === options.runwieldSessionId,
        );
        if (local || tasks?.active || tasks?.pending) {
            if (options.confirmed !== true)
                throw new Error("This Session is busy. Confirm to stop its work and archive it.");
            const settlement = await this.drainOwnedWork(options.runwieldSessionId);
            if (settlement.status !== "settled") throw new Error("Could not stop this Session. Try again.");
        }
        const inspected = this.store.inspectSessionActivation(options.runwieldSessionId);
        if (inspected.activation?.state === "active") {
            if (options.confirmed !== true) {
                throw new Error("This Session is busy. Confirm to stop its work and archive it.");
            }
            try {
                const live = await this.liveSession(options.projectId, options.runwieldSessionId);
                if (!live.operation) throw new Error("No running turn to stop. Refresh and try again.");
                const current = this.store.inspectSessionActivation(options.runwieldSessionId).activation;
                if (
                    current?.fence !== inspected.activation.fence ||
                    current?.operationId !== inspected.activation.operationId
                ) {
                    throw new Error("This Session started different work. Refresh and confirm again.");
                }
                const canceled = await this.cancelOperation({ operationId: live.operation.operationId });
                if (!canceled?.ok) throw new Error("Could not stop this Session. Try again.");
            } catch (error) {
                const current = this.store.inspectSessionActivation(options.runwieldSessionId).activation;
                const finishing =
                    current?.state === "active" &&
                    current.phase === "checkpointing" &&
                    current.operationId === inspected.activation.operationId;
                // A disappearing live connection is not proof of settlement. Only the same writer's
                // durable idle/checkpointing state permits continuing this confirmed archive.
                if (current?.fence !== inspected.activation.fence || (current?.state !== "idle" && !finishing)) {
                    throw error;
                }
            }
            await liveSession.waitForSettlement(this.store, options.runwieldSessionId);
            const settled = this.store.inspectSessionActivation(options.runwieldSessionId).activation;
            if (settled?.state !== "idle" || settled.fence !== inspected.activation.fence) {
                throw new Error("This Session changed before it could be archived. Refresh and try again.");
            }
        }
        const archived = this.store.archiveSession(options.runwieldSessionId, options.projectId);
        return { runwieldSessionId: archived.runwieldSessionId, archivedAt: archived.archivedAt };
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

    async cancelOperation(options: OperationOptions) {
        if (options.operationId.startsWith("retained:")) {
            const retained = this.retainedSessions.get(options.operationId.slice("retained:".length));
            if (!retained) throw new Error("No retained work to stop.");
            return this.runtime.cancelSession(retained.sessionId);
        }
        const operation = this.operations.get(options.operationId);
        if (operation?.remote && operation.runwieldSessionId) {
            await liveSession.read(operation.runwieldSessionId, options.operationId, { action: "cancel" });
            return { ok: true };
        }
        if (!operation?.runtimeSessionId) throw new Error("No running turn to stop.");
        return this.runtime.cancelSession(operation.runtimeSessionId);
    }

    async steerOperation(options: WorkspaceSteeringRequest) {
        if (this.draining) throw new Error("Session connection is draining.");
        const operation = this.operations.get(options.operationId);
        if (
            operation?.projectId !== options.projectId ||
            operation.status !== "running" ||
            !operation.runwieldSessionId
        ) {
            throw new Error("The turn has finished. Send your message as a follow-up.");
        }
        const activation = this.store.inspectSessionActivation(operation.runwieldSessionId).activation;
        if (activation?.state !== "active" || !activation.operationId) return { ok: true, queued: false };
        await this.watchRemoteNotifications(activation.operationId, operation);
        const receipt = this.store.createOrGetOperationReceipt({
            projectId: options.projectId,
            runwieldSessionId: operation.runwieldSessionId,
            requestId: options.requestId,
            kind: "continuation",
            requestHash: stableHash({
                kind: "steering",
                session: operation.runwieldSessionId,
                text: options.text,
                images: options.images,
            }),
        });
        if (!receipt.wasCreated) {
            const pending = this.steeringSubmissions.get(receipt.operationId);
            if (pending) return await pending;
            const result = receipt.resultBody;
            if (receipt.status === "completed" && typeof result?.ok === "boolean") {
                return { ok: result.ok, queued: result.queued === true };
            }
            throw new Error("Steering outcome requires refresh; it was not replayed.");
        }
        const submission = liveSession
            .read(operation.runwieldSessionId, activation.operationId, {
                action: "steer",
                inputSurface: this.ownerProcessKind,
                requestId: options.requestId,
                text: options.text,
                images: options.images,
            })
            .then((result) => {
                this.store.updateOperationReceipt(receipt.operationId, {
                    status: "completed",
                    resultBody: { ok: result.ok, queued: result.queued === true },
                });
                return { ok: result.ok, queued: result.queued === true };
            });
        this.steeringSubmissions.set(receipt.operationId, submission);
        try {
            return await submission;
        } finally {
            this.steeringSubmissions.delete(receipt.operationId);
        }
    }

    async bootstrap(options: BootstrapOptions) {
        const session = this.store.getSessionById(options.runwieldSessionId);
        if (!session || !sessionBelongsToOwnerProject(this.store, session, options.projectId)) {
            throw new Error("Session not found.");
        }
        const receipt = requireReceipt(
            this.store.createOrGetOperationReceipt({
                deviceId: options.deviceId || null,
                requestId: options.requestId,
                requestHash: stableHash({ kind: "bootstrap", session: options.runwieldSessionId }),
                runwieldSessionId: options.runwieldSessionId,
                projectId: options.projectId,
                expectedGeneration: null,
                kind: "bootstrap",
            }),
        );
        const existing = this.store.inspectSessionActivation(options.runwieldSessionId);
        if (existing.generation) {
            return {
                operationId: receipt.operationId,
                generation: existing.generation.generation,
                status: "completed",
            };
        }
        if (["uncertain", "reconcile_required"].includes(existing.activation?.state || "")) {
            const recovered = await this.runtime.ensureInitialSessionGeneration(options.runwieldSessionId);
            const generation = recovered.generation?.generation ?? 0;
            this.store.updateOperationReceipt(receipt.operationId, {
                status: "completed",
                resultGeneration: generation,
            });
            return { operationId: receipt.operationId, generation, status: "completed" };
        }
        const proof = this.store.acquireSessionActivation({
            runwieldSessionId: options.runwieldSessionId,
            projectId: options.projectId,
            ownerInstanceId: this.ownerInstanceId,
            ownerProcessKind: this.ownerProcessKind,
            operationId: receipt.operationId,
            expectedGeneration: null,
            phase: "bootstrap",
        });
        try {
            const evidence = await captureTranscriptEvidence({
                transcriptPath: session.transcriptPath,
                transcriptCwd: session.transcriptCwd,
            });
            const checkpointProof = this.store.changeSessionActivationPhase(proof, "checkpointing");
            this.store.publishGenerationAndRelease(checkpointProof, {
                generation: 0,
                byteLength: evidence.byteLength,
                terminalEntryId: evidence.terminalEntryId,
                digestHex: evidence.digestHex,
            });
            this.store.updateOperationReceipt(receipt.operationId, { status: "completed", resultGeneration: 0 });
            return { operationId: receipt.operationId, generation: 0, status: "completed" };
        } catch (error) {
            const errorCode = codeFromError(error);
            this.store.markSessionReconcileRequired(
                {
                    runwieldSessionId: options.runwieldSessionId,
                    projectId: options.projectId,
                },
                { reason: errorCode },
            );
            this.store.updateOperationReceipt(receipt.operationId, {
                status: "failed",
                errorCode,
                errorMessage: error instanceof Error ? error.message : String(error),
            });
            throw error;
        }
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
                    ...(typeof meta.targetBaseRef === "string" ? { targetBaseRef: meta.targetBaseRef } : {}),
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
            if (typeof meta.onSurfaceReady === "function") meta.onSurfaceReady({ url: reviewUrl, opened: false });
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
                    otherOptionValue: request.otherOptionValue,
                    allowEmpty: request.allowEmpty === true,
                    ...(planReview && { planReview, reviewUrl }),
                    ...(codeReview && { codeReview, reviewUrl }),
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

    createInteractionAdapter(options: OperationOptions): RuntimeInteractionAdapter {
        return {
            supportsInteraction: () => true,
            requestInteraction: (request: RuntimeInteractionRequest, signal?: AbortSignal) => {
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

    resolveSubmission(options: SubmissionLookup) {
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
            generation: receipt?.resultGeneration ?? null,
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
                generation: savedReceipt.resultGeneration,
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
                generation: operation?.generation ?? null,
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
                    generation: operation?.generation ?? null,
                };
            }
            const operationId = crypto.randomUUID();
            this.createRequests.set(createKey, { requestHash, operationId });
            this.setOperation(operationId, {
                status: "running",
                projectId: options.projectId,
                events: [],
                runwieldSessionId: null,
                expectedGeneration: 0,
                createReceipt: { requestId: options.requestId, requestHash, deviceId: options.deviceId || null },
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
                    const pending = this.operations.get(operationId)?.pendingConfiguration;
                    if (result.ok && pending) {
                        await this.applyPendingConfiguration(result.replacementSessionId || sessionId, pending);
                    }
                    const snapshot = this.runtime.getSessionSnapshot(result.replacementSessionId || sessionId);
                    const runwieldSessionId = snapshot?.managed?.runwieldSessionId || null;
                    const generation = snapshot?.managed?.generation ?? (result.ok ? 1 : 0);
                    this.setOperation(operationId, {
                        ...(this.operations.get(operationId) || { projectId: options.projectId, events: [] }),
                        status: result.ok ? "completed" : "failed",
                        generation,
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
            return { operationId, status: "running", runwieldSessionId: null, generation: null };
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
    async startPlanReview(options: StartPlanReviewOptions) {
        const session = this.store.getSessionById(options.runwieldSessionId);
        if (!session || !sessionBelongsToOwnerProject(this.store, session, options.projectId)) {
            throw new Error("Session not found.");
        }
        const requestHash = stableHash({
            kind: "reopen_plan_review",
            session: options.runwieldSessionId,
            expectedGeneration: options.expectedGeneration,
        });
        const existing = this.store.findOperationReceiptByRequest({
            deviceId: options.deviceId || null,
            requestId: options.requestId,
            requestHash,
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
        const live = await this.liveSession(options.projectId, options.runwieldSessionId);
        const running = live.operation;
        if (running?.status === "running") {
            const review = running.liveInteraction?.request;
            if (review?.type === "plan_review") {
                return {
                    kind: review.reviewUrl ? "live" : "starting",
                    operationId: running.operationId,
                    url: review.reviewUrl || undefined,
                };
            }
            // The runtime can see a review before the Workspace operation receives it.
            const local = this.operations.get(running.operationId);
            if (local?.runtimeSessionId) {
                const result = await this.runtime.reopenPlanReview(local.runtimeSessionId);
                if (result.kind === "live" || result.kind === "starting") {
                    return { ...result, operationId: running.operationId };
                }
            }
            return { kind: "busy", message: "This Session is busy with other work." };
        }
        if (!this.store.getLastPlanReview(options.runwieldSessionId, options.projectId)) {
            return { kind: "no_reference", message: "This Session has no previous Plan review." };
        }
        let inspected = this.store.inspectSessionActivation(options.runwieldSessionId);
        if (!inspected.generation || inspected.generation.generation !== options.expectedGeneration) {
            throw new Error("Plan review requires the exact committed generation.");
        }
        if (inspected.activation?.state !== "idle") {
            try {
                await this.forceRecoverSessionControl({
                    projectId: options.projectId,
                    runwieldSessionId: options.runwieldSessionId,
                    expectedGeneration: options.expectedGeneration,
                });
            } catch (error) {
                if (error instanceof Error && error.message.includes("still open in another RunWield surface")) {
                    return { kind: "busy", message: "This Session is busy with other work." };
                }
                throw error;
            }
            inspected = this.store.inspectSessionActivation(options.runwieldSessionId);
            if (inspected.activation?.state !== "idle") {
                throw new Error("This Session needs recovery before it can open a Plan review.");
            }
        }
        const receipt = requireReceipt(
            this.store.createOrGetOperationReceipt({
                deviceId: options.deviceId || null,
                requestId: options.requestId,
                requestHash,
                runwieldSessionId: options.runwieldSessionId,
                projectId: options.projectId,
                expectedGeneration: options.expectedGeneration,
                kind: "plan_action",
            }),
        );
        if (receipt.status !== "accepted" || this.operations.has(receipt.operationId)) {
            return { kind: "starting", operationId: receipt.operationId, status: receipt.status };
        }
        // Recovery can commit the killed owner's transcript as a newer generation.
        // Keep the caller's generation in the receipt, but adopt the recovered one.
        if (!inspected.generation) throw new Error("Recovered Session generation is missing.");
        const recoveredGeneration = inspected.generation.generation;
        this.store.updateOperationReceipt(receipt.operationId, { status: "running" });
        this.setOperation(receipt.operationId, {
            status: "running",
            projectId: options.projectId,
            events: [],
            runwieldSessionId: options.runwieldSessionId,
            expectedGeneration: recoveredGeneration,
        });
        this.runBackgroundOperation(async () => {
            let runtimeSessionId = "";
            let unsubscribe = () => {};
            try {
                await this.closingRetainedSessions.get(options.runwieldSessionId);
                const retainedId = this.retainedSessions.get(options.runwieldSessionId)?.sessionId;
                const adopted =
                    retainedId && this.runtime.getSessionSnapshot(retainedId)
                        ? { sessionId: retainedId }
                        : this.runtime.adoptManagedSession({ session, generation: recoveredGeneration });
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
                const generation =
                    this.runtime.getSessionSnapshot(runtimeSessionId)?.managed?.generation ??
                    options.expectedGeneration;
                const status = ["busy", "unanswered", "missing_plan", "identity_mismatch", "not_reviewable"].includes(
                    result.kind,
                )
                    ? "failed"
                    : "completed";
                this.store.updateOperationReceipt(receipt.operationId, {
                    status,
                    resultGeneration: generation,
                    resultBody: result,
                    ...(status === "failed" && { errorMessage: result.message }),
                });
                this.setOperation(receipt.operationId, {
                    ...(this.operations.get(receipt.operationId) || { projectId: options.projectId, events: [] }),
                    status,
                    generation,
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

    releasePreflightSession(runwieldSessionId: string, adopted: { sessionId: string } | null) {
        if (adopted?.sessionId && adopted.sessionId !== this.retainedSessions.get(runwieldSessionId)?.sessionId) {
            void this.runtime.closeSession(adopted.sessionId);
        }
    }

    async startContinuation(options: StartContinuationOptions) {
        if (this.draining) throw new Error("Session connection is draining.");
        if (!options.text?.trim() && !options.images?.length) throw new Error("A message or image is required.");
        this.openingContinuations.set(
            options.runwieldSessionId,
            (this.openingContinuations.get(options.runwieldSessionId) || 0) + 1,
        );
        try {
            await this.closingRetainedSessions.get(options.runwieldSessionId);
            const requestHash = stableHash({
                kind: "continuation",
                session: options.runwieldSessionId,
                expectedGeneration: options.expectedGeneration,
                text: options.text,
                images: options.images || [],
            });
            const existingReceipt = this.store.findOperationReceiptByRequest({
                deviceId: options.deviceId || null,
                requestId: options.requestId,
                requestHash,
                runwieldSessionId: options.runwieldSessionId,
            });
            if (existingReceipt && existingReceipt.projectId === options.projectId) {
                return {
                    operationId: existingReceipt.operationId,
                    status: this.operations.get(existingReceipt.operationId)?.status || existingReceipt.status,
                    generation: existingReceipt.resultGeneration,
                };
            }
            const session = this.store.getSessionById(options.runwieldSessionId);
            if (!session || !sessionBelongsToOwnerProject(this.store, session, options.projectId)) {
                throw new Error("Session not found.");
            }
            const inspected = this.store.inspectSessionActivation(options.runwieldSessionId);
            if (!inspected.generation || inspected.generation.generation !== options.expectedGeneration) {
                throw new Error("Continuation requires the exact committed generation.");
            }
            if (inspected.activation?.state === "active") {
                throw new Error(
                    "This Session is still busy. Keep the message queued in this browser until it finishes.",
                );
            }
            if (inspected.activation?.state !== "idle") {
                throw new Error("This Session needs recovery before it can accept messages.");
            }
            const projection = await projectAggregateTranscript({
                cwd: session.transcriptCwd,
                sessionDir: getRunWieldSessionDir(session.transcriptCwd),
                runwieldSessionId: options.runwieldSessionId,
                generation: inspected.generation,
                segments: this.store.listSessionTranscriptSegments(options.runwieldSessionId),
                limit: 500,
            });
            if (!projection.ok) throw new Error(projection.message);
            const committedFacts = getCommittedTranscriptAuthorityFacts(projection);
            const decision = deriveManagedSessionContinuationDecision({
                activation: inspected.activation,
                generation: inspected.generation,
                projection,
                expectedGeneration: options.expectedGeneration,
            });
            if (!decision.ok) throw new Error(decision.message);
            let preflightAdopted = null;
            let preparedModelOverride = "";
            if ((options.images || []).length > 0) {
                try {
                    const retained = this.retainedSessions.get(options.runwieldSessionId)?.sessionId;
                    preflightAdopted =
                        retained && this.runtime.getSessionSnapshot(retained)
                            ? { sessionId: retained }
                            : this.runtime.adoptManagedSession({
                                  session,
                                  generation: options.expectedGeneration,
                                  activeAgent: committedFacts.activeAgent,
                                  model: committedFacts.model,
                                  provider: committedFacts.provider,
                                  thinkingLevel: committedFacts.thinkingLevel,
                                  workflowContext: committedFacts.workflowContext || null,
                              });
                    const preflight = await this.runtime.preflightUserTurnImages(preflightAdopted.sessionId, {
                        initialRequest: options.text,
                        initialImages: options.images || [],
                        agentName: decision.agentName,
                    });
                    if (!preflight.ok) throw new ImageSubmissionValidationError(preflight.message);
                    preparedModelOverride =
                        "preparedModelOverride" in preflight ? preflight.preparedModelOverride || "" : "";
                } catch (error) {
                    this.releasePreflightSession(options.runwieldSessionId, preflightAdopted);
                    throw error;
                }
            }
            const matchingReceipt = this.store.findOperationReceiptByRequest({
                deviceId: options.deviceId || null,
                requestId: options.requestId,
                requestHash,
                runwieldSessionId: options.runwieldSessionId,
            });
            if (matchingReceipt && matchingReceipt.projectId === options.projectId) {
                this.releasePreflightSession(options.runwieldSessionId, preflightAdopted);
                return {
                    operationId: matchingReceipt.operationId,
                    status: this.operations.get(matchingReceipt.operationId)?.status || matchingReceipt.status,
                    generation: matchingReceipt.resultGeneration,
                };
            }
            const currentSession = this.store.getSessionById(options.runwieldSessionId);
            if (!currentSession || !sessionBelongsToOwnerProject(this.store, currentSession, options.projectId)) {
                this.releasePreflightSession(options.runwieldSessionId, preflightAdopted);
                throw new Error("Session not found.");
            }
            const currentState = this.store.inspectSessionActivation(options.runwieldSessionId);
            if (!currentState.generation || currentState.generation.generation !== options.expectedGeneration) {
                this.releasePreflightSession(options.runwieldSessionId, preflightAdopted);
                throw new Error("Continuation requires the exact committed generation.");
            }
            if (currentState.activation?.state === "active") {
                this.releasePreflightSession(options.runwieldSessionId, preflightAdopted);
                throw new Error(
                    "This Session is still busy. Keep the message queued in this browser until it finishes.",
                );
            }
            if (currentState.activation?.state !== "idle") {
                this.releasePreflightSession(options.runwieldSessionId, preflightAdopted);
                throw new Error("This Session needs recovery before it can accept messages.");
            }
            let receipt;
            try {
                receipt = requireReceipt(
                    this.store.createOrGetOperationReceipt({
                        deviceId: options.deviceId || null,
                        requestId: options.requestId,
                        requestHash,
                        runwieldSessionId: options.runwieldSessionId,
                        projectId: options.projectId,
                        expectedGeneration: options.expectedGeneration,
                        kind: "continuation",
                    }),
                );
            } catch (error) {
                this.releasePreflightSession(options.runwieldSessionId, preflightAdopted);
                throw error;
            }
            if (this.operations.has(receipt.operationId)) {
                this.releasePreflightSession(options.runwieldSessionId, preflightAdopted);
                return {
                    operationId: receipt.operationId,
                    status: this.operations.get(receipt.operationId)?.status || "running",
                };
            }
            if (receipt.status !== "accepted") {
                this.releasePreflightSession(options.runwieldSessionId, preflightAdopted);
                return {
                    operationId: receipt.operationId,
                    status: receipt.status,
                    generation: receipt.resultGeneration,
                };
            }
            this.store.updateOperationReceipt(receipt.operationId, { status: "running" });
            this.setOperation(receipt.operationId, {
                status: "running",
                projectId: options.projectId,
                events: [],
                runwieldSessionId: options.runwieldSessionId,
                expectedGeneration: options.expectedGeneration,
            });
            const retainedId = this.retainedSessions.get(options.runwieldSessionId)?.sessionId;
            const retainedSessionId = retainedId && this.runtime.getSessionSnapshot(retainedId) ? retainedId : null;
            const adopted =
                preflightAdopted ||
                (retainedSessionId
                    ? { sessionId: retainedSessionId }
                    : this.runtime.adoptManagedSession({
                          session,
                          generation: options.expectedGeneration,
                          activeAgent: committedFacts.activeAgent,
                          model: committedFacts.model,
                          provider: committedFacts.provider,
                          thinkingLevel: committedFacts.thinkingLevel,
                          workflowContext: committedFacts.workflowContext || null,
                      }));
            this.setOperation(receipt.operationId, {
                ...(this.operations.get(receipt.operationId) || { projectId: options.projectId, events: [] }),
                status: "running",
                runtimeSessionId: adopted.sessionId,
            });
            this.runtime.setInteractionAdapter(
                adopted.sessionId,
                this.createInteractionAdapter({ operationId: receipt.operationId }),
            );
            this.retainContinuationSession(options.runwieldSessionId, adopted.sessionId, receipt.operationId);
            this.runBackgroundOperation(async () => {
                try {
                    const result = await this.runtime.promptUserTurn(adopted.sessionId, {
                        initialRequest: options.text,
                        initialImages: options.images || [],
                        agentName: decision.agentName,
                        preparedModelOverride,
                    });
                    const effectiveSessionId = result.replacementSessionId || adopted.sessionId;
                    const effectiveSnapshot = this.runtime.getSessionSnapshot(effectiveSessionId);
                    let generation = effectiveSnapshot?.managed?.generation ?? options.expectedGeneration;
                    let status: "completed" | "failed" = result.ok ? "completed" : "failed";
                    let error = result.error;
                    const pendingConfiguration = this.operations.get(receipt.operationId)?.pendingConfiguration || null;
                    if (result.ok && pendingConfiguration && Object.keys(pendingConfiguration).length) {
                        try {
                            await this.applyPendingConfiguration(effectiveSessionId, pendingConfiguration);
                            const snapshot = this.runtime.getSessionSnapshot(effectiveSessionId);
                            generation = snapshot?.managed?.generation ?? generation;
                        } catch (configurationError) {
                            status = "failed";
                            error =
                                configurationError instanceof Error
                                    ? configurationError.message
                                    : String(configurationError || "Configuration change failed.");
                        }
                    }
                    this.store.updateOperationReceipt(receipt.operationId, {
                        status,
                        resultGeneration: generation,
                        errorCode: error || null,
                        errorMessage: error || null,
                    });
                    this.setOperation(receipt.operationId, {
                        ...(this.operations.get(receipt.operationId) || { projectId: options.projectId, events: [] }),
                        status,
                        generation,
                        error,
                        pendingConfiguration: status === "completed" ? undefined : pendingConfiguration || undefined,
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
                        error: errorCode,
                    });
                } finally {
                    void this.releaseRetainedIfDrained(options.runwieldSessionId);
                }
            });
            return { operationId: receipt.operationId, status: "running" };
        } finally {
            const remaining = (this.openingContinuations.get(options.runwieldSessionId) || 1) - 1;
            if (remaining) this.openingContinuations.set(options.runwieldSessionId, remaining);
            else this.openingContinuations.delete(options.runwieldSessionId);
        }
    }

    async answerInteraction(options: AnswerInteractionOptions) {
        let operation = this.operations.get(options.operationId);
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
        const requestHash = stableHash({
            kind: "interaction_answer",
            operationId: options.operationId,
            interactionId: options.interactionId,
            response: options.response,
        });
        const request = {
            deviceId: options.deviceId || null,
            requestId: options.requestId,
            requestHash,
            runwieldSessionId,
        };
        const shownRevision = readPlanReviewDocumentRevision(acceptedInteractionResponse(options.response));
        const browserReviewAnswer =
            options.requirePlanDocumentRevision && !!shownRevision && /^[a-f0-9]{64}$/.test(shownRevision);
        const answerKey = JSON.stringify([request.runwieldSessionId, options.operationId, options.interactionId]);
        if (this.interactionAnswers.has(answerKey))
            throw new Error("Interaction answer request is already in progress.");
        this.interactionAnswers.add(answerKey);
        try {
            const existing = this.store.findOperationReceiptByRequest(request);
            if (existing && existing.projectId !== options.projectId)
                throw new Error("Live Workspace interaction is not available for this Project.");
            const retainedReference = readReviewAnswerReference(existing?.resultBody);
            if (existing?.status === "completed" && existing.resultBody) {
                if (
                    existing.resultBody.status === "accepted" &&
                    (retainedReference?.reviewKind === "sequence" ||
                        isLegacySequenceReviewAnswer(acceptedInteractionResponse(options.response))) &&
                    (!retainedReference || !(await this.isReviewAnswerCommitted(options, retainedReference, true))) &&
                    (readPlanReviewDecisionMeta(options.response).approved === true ||
                        !(await this.isReviewSessionLive(
                            options.projectId,
                            runwieldSessionId,
                            options.operationId,
                            options.interactionId,
                            operation,
                        )))
                )
                    throw new Error("Live Workspace interaction ended. Reopen the review to try again.");
                return readCompletedInteractionAnswer(existing.resultBody);
            }
            if (existing?.status === "conflict" || (existing?.status === "failed" && !retainedReference))
                throw new Error(existing.errorMessage || "Live Workspace interaction is not available.");
            if (
                (!operation?.liveInteraction ||
                    (operation.remote &&
                        (existing?.status === "running" ||
                            (existing?.status === "failed" && retainedReference) ||
                            (!existing &&
                                browserReviewAnswer &&
                                operation.liveInteraction?.interactionId === options.interactionId)))) &&
                this.store.getSessionById(runwieldSessionId)
            ) {
                if (operation?.remote) await this.refreshOperation(options.operationId);
                else await this.liveSession(options.projectId, runwieldSessionId);
                operation = this.operations.get(options.operationId);
            }
            if (
                !operation?.liveInteraction ||
                operation.liveInteraction.interactionId !== options.interactionId ||
                !operation.answer
            ) {
                if (
                    existing &&
                    retainedReference &&
                    (existing.status === "running" || existing.status === "failed") &&
                    (await this.isReviewAnswerCommitted(options, retainedReference, existing.status === "running"))
                )
                    return this.completeInteractionAnswer(existing.operationId);
                if (existing?.status === "running" || (existing?.status === "failed" && retainedReference)) {
                    const message = retainedReference
                        ? "Live Workspace interaction ended. Reopen the review to try again."
                        : "Live Workspace interaction is not available.";
                    this.failInteractionAnswer(existing.operationId, new Error(message));
                    throw new Error(message);
                }
                if (browserReviewAnswer)
                    throw new Error(
                        "Live Workspace interaction is not available. If this was a review, reopen the review to try again.",
                    );
                if (operation?.liveInteraction)
                    throw new Error("Interaction id does not match the live Workspace operation.");
                throw new Error("Live Workspace interaction is not available.");
            }
            if (operation.status !== "running" || operation.projectId !== options.projectId)
                throw new Error("Live Workspace interaction is not available.");

            const answerReceipt = () =>
                existing ||
                requireReceipt(
                    this.store.createOrGetOperationReceipt({
                        ...request,
                        projectId: options.projectId,
                        expectedGeneration: null,
                        kind: "plan_action",
                    }),
                );
            let version = operation.planReviewVersion;
            if (existing?.status === "failed" && !version)
                throw new Error(existing.errorMessage || "Live Workspace interaction is not available.");
            let recoveredPlanDecision: Awaited<ReturnType<typeof checkoutPlanReview.recoverResult>>;
            let recoveredSubmission: ReviewAnswerReference | undefined;
            if (version) {
                const root = requireOwnerProjectRoot(this.store, options.projectId);
                const shown = readPlanReviewDocumentRevision(acceptedInteractionResponse(options.response));
                if (options.requirePlanDocumentRevision && !shown) {
                    throw new Error("Plan review revision is missing. Refresh the review; your draft was kept.");
                }
                if (retainedReference) {
                    const decision = readPlanReviewDecisionMeta(options.response);
                    if (retainedReference.planId === version.planId) {
                        const { documentRevision, decisionDigest, planId, operationId } = retainedReference;
                        if (documentRevision && decisionDigest && (!shown || shown === documentRevision)) {
                            const submission = { planId, operationId, documentRevision, decisionDigest };
                            recoveredPlanDecision = await checkoutPlanReview.recoverSubmitted(
                                root,
                                submission,
                                decision,
                            );
                            if (recoveredPlanDecision) recoveredSubmission = submission;
                        }
                        if (!recoveredPlanDecision) {
                            recoveredPlanDecision = await checkoutPlanReview.recoverResult(
                                root,
                                retainedReference,
                                decision,
                                {
                                    original: version,
                                    documentRevision: shown,
                                },
                            );
                        }
                    }
                }
                if (!recoveredPlanDecision) {
                    if (existing?.status === "failed")
                        throw new Error(existing.errorMessage || "Live Workspace interaction is not available.");
                    const refreshed = await refreshPlanReviewVersion(root, version, {
                        legacyDocumentRevision: shown ?? planReviewDocumentRevision(version),
                    }).catch((error) => {
                        if (error instanceof PlanReviewRecoveryRequiredError) return error;
                        if (error instanceof SupersededPlanReviewError) {
                            operation?.answer?.reject(error);
                            this.clearLiveInteraction(options.operationId, options.interactionId);
                        }
                        throw error;
                    });
                    if (refreshed instanceof PlanReviewRecoveryRequiredError) {
                        return this.completeInteractionRecovery(
                            answerReceipt().operationId,
                            refreshed.evidence.message,
                            true,
                        );
                    }
                    if ((shown ?? planReviewDocumentRevision(version)) !== refreshed.documentRevision) {
                        throw new Error("Plan documents changed. Refresh the review; your draft was kept.");
                    }
                    version = refreshed.displayedVersion;
                }
            }
            const currentReference = recoveredPlanDecision
                ? retainedReference
                : version && getPlanReviewSubmissionSource(version);
            if (
                retainedReference &&
                (currentReference?.operationId !== retainedReference.operationId ||
                    currentReference?.planId !== retainedReference.planId)
            ) {
                const message = "Live review source changed. Reload the Plan and review again.";
                if (existing) this.failInteractionAnswer(existing.operationId, new Error(message));
                throw new Error(message);
            }
            const decision = version && readPlanReviewDecisionMeta(options.response);
            if (
                decision?.approved === true &&
                decision.conversationTurn !== true &&
                operation.remote &&
                !operation.canRecordPlanReviewSubmission &&
                !recoveredPlanDecision
            ) {
                throw new Error("Update the RunWield host to approve this Plan. Then reconnect and reopen the review.");
            }
            const receipt = answerReceipt();
            const submission =
                recoveredSubmission ??
                (version && decision?.approved === true ? createPlanReviewSubmission(version, decision) : undefined);
            const documentRevision = currentReference?.documentRevision;
            this.store.updateOperationReceipt(receipt.operationId, {
                status: "running",
                ...(currentReference && {
                    resultBody: {
                        planReview: {
                            planId: currentReference.planId,
                            operationId: currentReference.operationId,
                            ...(Array.isArray(operation.liveInteraction.request.planReview?.sequenceDocuments) && {
                                reviewKind: "sequence",
                            }),
                            ...(documentRevision && { documentRevision }),
                            ...(submission &&
                                (!operation.remote || operation.canRecordPlanReviewSubmission) && {
                                    decisionDigest: submission.decisionDigest,
                                }),
                        },
                    },
                }),
            });
            return await this.deliverInteractionAnswer(
                options,
                { ...operation, planReviewVersion: version },
                operation.liveInteraction,
                operation.answer,
                receipt.operationId,
                recoveredPlanDecision,
                recoveredSubmission,
            );
        } finally {
            this.interactionAnswers.delete(answerKey);
        }
    }

    /** A live Sequence can still be handling this answer after the runtime accepted it. */
    private async isReviewSessionLive(
        projectId: string,
        runwieldSessionId: string,
        operationId: string,
        interactionId: string,
        operation?: WorkspaceOperationRecord,
    ): Promise<boolean> {
        if (operation?.status === "running" && !operation.remote)
            return canStillApplySequenceAnswer(
                operation.events,
                operation.liveInteraction?.interactionId,
                interactionId,
            );
        if (!this.store.getSessionById(runwieldSessionId)) return false;
        const live = (await this.liveSession(projectId, runwieldSessionId)).operation;
        return (
            live?.operationId === operationId &&
            live.status === "running" &&
            canStillApplySequenceAnswer(live.events, live.liveInteraction?.interactionId, interactionId)
        );
    }

    private async isReviewAnswerCommitted(
        options: AnswerInteractionOptions,
        {
            planId,
            operationId,
            documentRevision,
            decisionDigest,
        }: NonNullable<ReturnType<typeof readReviewAnswerReference>>,
        allowLocalReceipt: boolean,
    ): Promise<boolean> {
        const root = requireOwnerProjectRoot(this.store, options.projectId);
        const decision = readPlanReviewDecisionMeta(options.response);
        const shown = readPlanReviewDocumentRevision(acceptedInteractionResponse(options.response));
        const reference = { planId, operationId };
        return Boolean(
            (documentRevision &&
                decisionDigest &&
                (!shown || shown === documentRevision) &&
                (await checkoutPlanReview.recoverSubmitted(
                    root,
                    { ...reference, documentRevision, decisionDigest },
                    decision,
                ))) ||
            (documentRevision &&
                shown === documentRevision &&
                (await checkoutPlanReview.hasCommittedAnswer(
                    root,
                    options.projectId,
                    reference,
                    documentRevision,
                    decision,
                ))) ||
            (allowLocalReceipt &&
                (!documentRevision || !shown || shown === documentRevision) &&
                (await checkoutPlanReview.recoverResult(root, reference, decision))),
        );
    }

    private completeInteractionAnswer(receiptId: string) {
        const result = { status: "accepted" };
        const planReview = readReviewAnswerReference(this.store.getOperationReceipt(receiptId)?.resultBody);
        this.store.updateOperationReceipt(receiptId, {
            status: "completed",
            resultBody: { ...result, ...(planReview && { planReview }) },
        });
        return result;
    }

    private completeInteractionRecovery(receiptId: string, message: string, reloadReview = false) {
        const result = { status: "recovery_required", message, ...(reloadReview && { reloadReview }) };
        this.store.updateOperationReceipt(receiptId, { status: "completed", resultBody: result });
        return result;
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

    private async recordPlanReviewSubmission(
        options: AnswerInteractionOptions,
        operation: WorkspaceOperationRecord,
        submission: ReviewAnswerReference,
        action: "record" | "release" = "record",
        approvalImages?: PlanReviewImages,
    ) {
        if (operation.remote && operation.canRecordPlanReviewSubmission) {
            await liveSession.read(operation.runwieldSessionId!, options.operationId, {
                action: action === "record" ? "record_plan_review_submission" : "release_plan_review_submission",
                interactionId: options.interactionId,
                submission,
                approvalImages,
            });
        } else if (operation.runtimeSessionId && !operation.remote) {
            if (
                !this.runtime.recordPlanReviewSubmission(
                    operation.runtimeSessionId,
                    options.interactionId,
                    submission,
                    action,
                    approvalImages,
                )
            )
                throw new Error("The Session Plan review is no longer available.");
        }
    }

    private async stageApprovalImages(
        runwieldSessionId: string,
        projectId: string,
        submission: ReviewAnswerReference,
        decision: ReviewImageDecision,
        cwd: string,
    ) {
        const prior = this.store.getLastPlanReview(runwieldSessionId, projectId);
        if (
            prior?.submission?.operationId === submission.operationId &&
            prior.submission.documentRevision === submission.documentRevision &&
            prior.submission.decisionDigest === submission.decisionDigest
        ) {
            return prior.approvalImages;
        }
        const images = await loadReviewFeedbackImages(decision, cwd);
        if (!images.length) return undefined;
        const segment = this.store.getCurrentSessionSegment(runwieldSessionId);
        if (!segment) throw new Error("The original Plan review attachment segment is missing.");
        return savePlanReviewImages(images, segment);
    }

    private async deliverInteractionAnswer(
        options: AnswerInteractionOptions,
        operation: WorkspaceOperationRecord,
        interaction: WorkspaceLiveInteraction,
        answer: NonNullable<WorkspaceOperationRecord["answer"]>,
        receiptId: string,
        recoveredPlanDecision: Awaited<ReturnType<typeof checkoutPlanReview.recoverResult>>,
        recoveredSubmission?: ReviewAnswerReference,
    ) {
        let committedPlanDecision = false;
        try {
            let runtimeResponse = acceptedInteractionResponse(options.response);
            const request = interaction.request;
            const planReview =
                request?.planReview && typeof request.planReview === "object" ? request.planReview : null;
            if (
                request?.type === "code_review" &&
                request.codeReview &&
                runtimeResponse.outcome !== "canceled" &&
                runtimeResponse._meta?.exit !== true &&
                runtimeResponse._meta?.canceled !== true
            ) {
                let patch: string;
                try {
                    patch = await this.readLiveCodeReviewPatch(
                        options.operationId,
                        options.interactionId,
                        request.codeReview.rawPatch,
                    );
                } catch {
                    throw new Error("The current diff is unavailable. Reload Code Review and try again.");
                }
                if (runtimeResponse._meta?.documentRevision !== stableHash(patch))
                    throw new Error("The diff changed. Reload Code Review and review the latest changes.");
            }
            if (request?.type === "plan_review" && planReview) {
                const root = requireOwnerProjectRoot(this.store, options.projectId);
                const displayedVersion = operation.planReviewVersion;
                if (!displayedVersion || displayedVersion.planId !== planReview.planId) {
                    throw new Error("Live review source is missing. Reload the Plan and review again.");
                }
                const decision = readPlanReviewDecisionMeta(options.response) as ReviewDecision & ReviewImageDecision;
                const sequence = Array.isArray(planReview.sequenceDocuments);
                const documentRevision =
                    readPlanReviewDocumentRevision(runtimeResponse) ?? planReviewDocumentRevision(displayedVersion);
                const submission =
                    recoveredSubmission ??
                    (decision.approved === true ? createPlanReviewSubmission(displayedVersion, decision) : undefined);
                const legacyRemoteReview = operation.remote && !operation.canRecordPlanReviewSubmission;
                let newlyAccepted = false;
                if (!recoveredPlanDecision) {
                    if (sequence && !submission) {
                        await validatePlanReviewSequence(root, displayedVersion, decision);
                    } else {
                        const lifecycle = checkoutPlanLifecycle.open(root);
                        if (!lifecycle) throw new Error("The review Project is no longer available.");
                        if (submission) {
                            const approvalImages = sequence
                                ? undefined
                                : await this.stageApprovalImages(
                                      operation.runwieldSessionId!,
                                      options.projectId,
                                      submission,
                                      decision,
                                      root,
                                  );
                            await this.recordPlanReviewSubmission(
                                options,
                                operation,
                                submission,
                                "record",
                                approvalImages,
                            );
                        }
                        const actionResult = submission
                            ? await checkoutPlanReview.accept(root, displayedVersion, decision, submission)
                            : decision.conversationTurn === true
                              ? await checkoutPlanReview.converse(root, displayedVersion, decision)
                              : await lifecycle.applyEvent(displayedVersion.planId, {
                                    ...decision,
                                    event: "review_feedback",
                                    displayedVersion,
                                });
                        if (actionResult.recoveryRequired) {
                            return this.completeInteractionRecovery(receiptId, actionResult.recoveryRequired.message);
                        }
                        if (actionResult.cancellationReason) {
                            if (submission)
                                await this.recordPlanReviewSubmission(options, operation, submission, "release").catch(
                                    () => {},
                                );
                            throw new Error(
                                actionResult.feedback ||
                                    "Plan review evidence is stale. Reload the Plan and review again.",
                            );
                        }
                        recoveredPlanDecision = actionResult;
                        newlyAccepted = Boolean(submission);
                    }
                }
                committedPlanDecision = Boolean(recoveredPlanDecision);
                const committed =
                    submission && !legacyRemoteReview
                        ? recoveredSubmission
                            ? recoveredPlanDecision
                            : await checkoutPlanReview.recoverAccepted(root, submission, planReview.planName)
                        : undefined;
                if (newlyAccepted && !legacyRemoteReview && !committed)
                    throw new Error("The accepted Plan review is awaiting recovery.");
                const disposition = committed ?? recoveredPlanDecision;
                const images = sequence || committed ? [] : await loadReviewFeedbackImages(decision, root);
                runtimeResponse = {
                    outcome: "accepted",
                    _meta: {
                        ...(disposition && {
                            planId: disposition.planId,
                            planAttrs: disposition.planAttrs,
                            revision: disposition.revision,
                        }),
                        approved: disposition?.approved ?? decision.approved === true,
                        approvalAction:
                            disposition?.approvalAction ??
                            (typeof decision.approvalAction === "string"
                                ? readPlanApprovalAction(decision.approvalAction)
                                : undefined),
                        feedback:
                            disposition?.feedback ??
                            (typeof decision.feedback === "string" ? decision.feedback : undefined),
                        ...(sequence && { sequenceDecision: decision, documentRevision }),
                        ...(decision.conversationTurn === true && { conversationTurn: true }),
                        ...(committed && { committedPlanReview: submission }),
                        ...(images.length > 0 && { images }),
                    },
                };
            }
            await answer.resolve(runtimeResponse);
            this.codeReviewRefreshContexts.delete(`${options.operationId}:${options.interactionId}`);
            this.clearLiveInteraction(options.operationId, options.interactionId);
            return this.completeInteractionAnswer(receiptId);
        } catch (error) {
            if (!committedPlanDecision && !(error instanceof RetainedPlanReviewWriteInterruptedError))
                this.failInteractionAnswer(receiptId, error instanceof Error ? error : new Error(String(error)));
            throw error;
        }
    }

    async getLivePlanReview(options: GetLivePlanReviewOptions) {
        if (!this.operations.has(options.operationId) || this.operations.get(options.operationId)?.remote) {
            await this.liveSession(options.projectId, options.runwieldSessionId);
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
        const root = requireOwnerProjectRoot(this.store, options.projectId);
        const refreshed = await refreshPlanReviewVersion(root, version).catch((error) => {
            if (error instanceof PlanReviewRecoveryRequiredError) return error;
            throw error;
        });
        if (refreshed instanceof PlanReviewRecoveryRequiredError) {
            return {
                operationId: options.operationId,
                interactionId: options.interactionId,
                request: { ...request, planReview: undefined },
                recovery: { message: refreshed.evidence.message },
            };
        }
        const { displayedVersion: _version, sequenceDocuments, ...source } = refreshed;
        return {
            operationId: options.operationId,
            interactionId: options.interactionId,
            request: {
                ...request,
                planReview: {
                    ...planReview,
                    ...source,
                    classification: source.frontmatter.classification,
                    sequenceDocuments: sequenceDocuments?.map(({ body: _body, ...document }) => ({
                        ...document,
                        planVersions: planReview.sequenceDocuments?.find(({ planId }) => planId === document.planId)
                            ?.planVersions,
                    })),
                },
            },
        };
    }

    async liveCodeReviewRequest(options: LiveCodeReviewOptions) {
        if (!this.operations.has(options.operationId) || this.operations.get(options.operationId)?.remote) {
            await this.liveSession(options.projectId, options.runwieldSessionId);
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

    async getLiveCodeReviewCheckout(options: LiveCodeReviewOptions) {
        if (!(await this.liveCodeReviewRequest(options))) return null;
        const refresh = this.codeReviewRefreshContexts.get(`${options.operationId}:${options.interactionId}`);
        return refresh ? { ...refresh } : null;
    }

    async getLiveCodeReview(options: LiveCodeReviewOptions) {
        const request = await this.liveCodeReviewRequest(options);
        if (!request) return null;
        const codeReview = request.codeReview;
        const rawPatch = await this.readLiveCodeReviewPatch(
            options.operationId,
            options.interactionId,
            codeReview.rawPatch,
        );
        return {
            operationId: options.operationId,
            interactionId: options.interactionId,
            request: { ...request, codeReview: { ...codeReview, rawPatch, documentRevision: stableHash(rawPatch) } },
        };
    }

    private async readLiveCodeReviewPatch(operationId: string, interactionId: string, displayedPatch: string) {
        const refresh = this.codeReviewRefreshContexts.get(`${operationId}:${interactionId}`);
        return refresh
            ? await getWorktreeReviewDiff(refresh.cwd, refresh.targetBranch, refresh.targetBaseRef)
            : displayedPatch;
    }

    async forceRecoverSessionControl(options: ForceRecoverSessionControlOptions) {
        const session = this.store.getSessionById(options.runwieldSessionId);
        if (!session || !sessionBelongsToOwnerProject(this.store, session, options.projectId)) {
            throw new Error("Session not found.");
        }
        const inspected = this.store.inspectSessionActivation(options.runwieldSessionId);
        if (!inspected.generation) {
            return await this.runtime.ensureInitialSessionGeneration(options.runwieldSessionId);
        }
        const projection = await projectAggregateTranscript({
            cwd: session.transcriptCwd,
            sessionDir: getRunWieldSessionDir(session.transcriptCwd),
            runwieldSessionId: options.runwieldSessionId,
            generation: inspected.generation,
            segments: this.store.listSessionTranscriptSegments(options.runwieldSessionId),
            limit: 1,
        });
        if (!projection.ok) throw new Error(projection.message);
        const currentSegment = this.store
            .listSessionTranscriptSegments(options.runwieldSessionId)
            .find((segment) => segment.segmentId === inspected.generation?.currentSegmentId);
        if (!currentSegment) throw new Error("Current transcript segment is missing.");
        const evidence = await validateExpiredControlTranscriptEvidence({
            transcriptPath: currentSegment.transcriptPath,
            transcriptCwd: currentSegment.transcriptCwd,
            committedGeneration: inspected.generation,
        });
        return this.store.recoverSessionControl({
            runwieldSessionId: options.runwieldSessionId,
            projectId: options.projectId,
            expectedFence: inspected.activation?.fence ?? 0,
            expectedGeneration: options.expectedGeneration,
            expectedCurrentSegmentId: options.expectedCurrentSegmentId ?? inspected.generation.currentSegmentId,
            ownerInstanceId: this.ownerInstanceId,
            ownerProcessKind: this.ownerProcessKind,
            transcriptEvidence: { ...evidence, currentSegmentId: inspected.generation.currentSegmentId },
        });
    }

    /**
     * Open a saved Plan review without requiring the user to create an empty Session first.
     * The request receipt keeps retries attached to the same Session and review.
     */
    async startSavedPlanReview(
        options: Omit<
            Parameters<SessionContinuationService["startPlanWorkflowHandoff"]>[0],
            "runwieldSessionId" | "expectedGeneration"
        >,
    ): ReturnType<SessionContinuationService["startPlanWorkflowOperation"]> {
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
        if (!["approved", "ready_for_work"].includes(String(options.triageMeta?.status))) {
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
            const generation = this.store.inspectSessionActivation(managed.runwieldSessionId).generation?.generation;
            if (generation === undefined) throw new Error("Plan review Session generation is unavailable.");
            await this.runtime.closeSessionWhenIdle(created.sessionId);
            return await this.startPlanWorkflowOperation(
                {
                    ...options,
                    runwieldSessionId: managed.runwieldSessionId,
                    expectedGeneration: generation,
                },
                true,
                requestHash,
            );
        } finally {
            this.pendingCreateRequests.delete(key);
            ready.resolve();
        }
    }

    async startPlanWorkflowHandoff(options: StartPlanWorkflowHandoffOptions) {
        const session = this.store.getSessionById(options.runwieldSessionId);
        if (!session || !sessionBelongsToOwnerProject(this.store, session, options.projectId)) {
            throw new Error("Session not found.");
        }
        const requestHash = stableHash({
            kind: "plan_workflow",
            action: options.action || "run",
            session: options.runwieldSessionId,
            planId: options.triageMeta?.planId,
            generation: options.expectedGeneration,
        });
        const existing = this.store.findOperationReceiptByRequest({
            deviceId: options.deviceId || null,
            requestId: options.requestId,
            requestHash,
            runwieldSessionId: options.runwieldSessionId,
        });
        if (existing?.projectId === options.projectId) {
            const operation = this.operations.get(existing.operationId);
            if (operation?.liveInteraction?.request.planReview) {
                return await this.waitForPlanReview(existing.operationId);
            }
            return this.getOperation(existing.operationId);
        }
        const inspected = this.store.inspectSessionActivation(options.runwieldSessionId);
        if (!inspected.generation || inspected.generation.generation !== options.expectedGeneration) {
            throw new Error("Plan execution requires the exact committed generation.");
        }
        if (!options.triageMeta) throw new Error("Plan execution handoff requires approval-time Plan action evidence.");
        const status = String(options.triageMeta.status || "");
        if (options.action === "retry_work_record") {
            // The existing retry authority resolves sealed publication evidence. A preserved
            // primary Plan can still say ready_for_work after successful remote delivery.
            return await this.startPlanWorkflowOperation(options, false, requestHash);
        }
        const review = ["approved", "ready_for_work"].includes(status);
        if (options.action === "review_plan" && !review) {
            throw new Error("Plan review requires an approved Plan waiting for execution. Refresh its progress.");
        }
        if (
            !review &&
            ![
                "in_progress",
                "failed",
                "ready_for_decomposition",
                "implemented",
                "reviewed",
                "validated_ci",
                "reviewed",
                "validated",
            ].includes(status)
        ) {
            throw new Error("This Plan has no continuation available. Refresh its progress.");
        }
        return await this.startPlanWorkflowOperation(options, review, requestHash);
    }

    async startPlanWorkflowOperation(
        options: Parameters<SessionContinuationService["startPlanWorkflowHandoff"]>[0],
        review: boolean,
        requestHash: string,
    ) {
        const planId = String(options.triageMeta?.planId || "");
        const live = [...this.operations.entries()].find(
            ([, operation]) =>
                operation.projectId === options.projectId &&
                operation.runwieldSessionId === options.runwieldSessionId &&
                operation.status === "running",
        );
        if (live) {
            const existingReview = live[1].liveInteraction?.request.planReview;
            if (!review || existingReview?.planId !== planId) {
                throw new Error("This Session is busy.");
            }
            return await this.waitForPlanReview(live[0]);
        }
        const state = this.store.inspectSessionActivation(options.runwieldSessionId);
        if (state.activation?.state !== "idle") throw new Error("This Session is busy.");
        const receipt = requireReceipt(
            this.store.createOrGetOperationReceipt({
                deviceId: options.deviceId || null,
                requestId: options.requestId,
                requestHash,
                runwieldSessionId: options.runwieldSessionId,
                projectId: options.projectId,
                expectedGeneration: options.expectedGeneration,
                kind: "continuation",
            }),
        );
        if (!receipt.wasCreated || receipt.status !== "accepted") {
            return review ? await this.waitForPlanReview(receipt.operationId) : this.getOperation(receipt.operationId);
        }
        const session = this.store.getSessionById(options.runwieldSessionId);
        if (!session) throw new Error("Session not found.");
        await this.closingRetainedSessions.get(options.runwieldSessionId);
        const retainedId = this.retainedSessions.get(options.runwieldSessionId)?.sessionId;
        const adopted =
            retainedId && this.runtime.getSessionSnapshot(retainedId)
                ? { sessionId: retainedId }
                : this.runtime.adoptManagedSession({ session, generation: options.expectedGeneration });
        const operationId = receipt.operationId;
        this.store.updateOperationReceipt(operationId, { status: "running" });
        this.setOperation(operationId, {
            status: "running",
            projectId: options.projectId,
            planId,
            events: [],
            runwieldSessionId: options.runwieldSessionId,
            runtimeSessionId: adopted.sessionId,
            expectedGeneration: options.expectedGeneration,
        });
        this.runtime.setInteractionAdapter(adopted.sessionId, this.createInteractionAdapter({ operationId }));
        const unsubscribe = this.runtime.subscribeSessionEvents(adopted.sessionId, (event) =>
            this.appendOperationEvent(operationId, event),
        );
        this.runBackgroundOperation(async () => {
            let error;
            try {
                const status = String(options.triageMeta?.status || "");
                if (options.action === "retry_work_record") {
                    const result = await this.runtime.retryWorkRecord(adopted.sessionId, options.planName);
                    if (result.status === "failed") throw new Error(result.message);
                    return;
                }
                const result = review
                    ? await this.runtime.reviewSavedPlan(adopted.sessionId, planId)
                    : status === "ready_for_decomposition"
                      ? await this.runtime.runSlicerAgent(adopted.sessionId, {
                            planName: options.planName,
                            triageMeta: options.triageMeta,
                        })
                      : ["in_progress", "failed"].includes(status)
                        ? await this.resumePlanExecution(adopted.sessionId, options)
                        : await this.runtime.runValidation(adopted.sessionId, {
                              planName: options.planName,
                              planContent: options.planContent || "",
                              triageMeta: options.triageMeta,
                              trigger: options.action === "recover" ? "repair" : "session_resume",
                              expectedGeneration: options.expectedGeneration,
                          });
                if (result?.error) throw new Error(result.error);
                if (result && "kind" in result && result.kind === "failed") {
                    throw new Error(result.reason || "Plan continuation failed. Open the Session for details.");
                }
            } catch (failure) {
                error = failure instanceof Error ? failure.message : String(failure);
            } finally {
                const generation = this.store.inspectSessionActivation(options.runwieldSessionId).generation
                    ?.generation;
                const status = error ? "failed" : "completed";
                this.store.updateOperationReceipt(operationId, {
                    status,
                    resultGeneration: generation,
                    errorCode: error ? "plan_workflow_failed" : null,
                    errorMessage: error || null,
                });
                this.setOperation(operationId, {
                    projectId: options.projectId,
                    events: [],
                    ...this.operations.get(operationId),
                    status,
                    generation,
                    error,
                });
                unsubscribe();
                this.preserveTaskOwnerOrClose(adopted.sessionId, operationId);
            }
        });
        return review ? await this.waitForPlanReview(operationId) : { operationId, status: "running" };
    }

    async resumePlanExecution(
        sessionId: string,
        options: Parameters<SessionContinuationService["startPlanWorkflowHandoff"]>[0],
    ) {
        const result = await this.runtime.executePlan(sessionId, {
            planName: options.planName,
            triageMeta: options.triageMeta,
            expectedGeneration: options.expectedGeneration,
        });
        if (result.error || !result.executionComplete) return result;
        return await this.runtime.runValidation(sessionId, {
            planName: options.planName,
            planContent: options.planContent || "",
            triageMeta: options.triageMeta,
            executionContext: result.executionContext,
            trigger: "execution_completion",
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
        this.runBackgroundOperation(async () => {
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
                        await this.liveSession(project.projectId, session.runwieldSessionId).catch((error) => {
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
        if (this.closing || this.recoveringPlanReviews.has(runwieldSessionId)) return;
        const reference = this.store.getLastPlanReview(runwieldSessionId, projectId);
        const submission = reference?.submission;
        if (!reference?.workspaceSubmission || !submission || reference.handledOperationId === submission.operationId)
            return;
        this.recoveringPlanReviews.add(runwieldSessionId);
        try {
            const root = requireOwnerProjectRoot(this.store, projectId);
            if (!(await checkoutPlanReview.recoverAccepted(root, submission, reference.planName))) return;
            let inspected = this.store.inspectSessionActivation(runwieldSessionId);
            if (!inspected.generation) return;
            if (inspected.activation?.state !== "idle") {
                try {
                    await this.forceRecoverSessionControl({
                        projectId,
                        runwieldSessionId,
                        expectedGeneration: inspected.generation.generation,
                    });
                } catch (error) {
                    if (error instanceof Error && error.message.includes("still open in another RunWield surface"))
                        return;
                    throw error;
                }
                inspected = this.store.inspectSessionActivation(runwieldSessionId);
            }
            if (!inspected.generation || inspected.activation?.state !== "idle" || this.closing) return;
            const generation = inspected.generation.generation;
            const receipt = requireReceipt(
                this.store.createOrGetOperationReceipt({
                    deviceId: null,
                    requestId: `recover-plan-review-${submission.operationId}`,
                    requestHash: stableHash(submission),
                    runwieldSessionId,
                    projectId,
                    expectedGeneration: null,
                    kind: "plan_action",
                }),
            );
            if (this.operations.get(receipt.operationId)?.status === "running") return;
            await this.closingRetainedSessions.get(runwieldSessionId);
            if (this.closing) return;
            const retained = this.retainedSessions.get(runwieldSessionId)?.sessionId;
            const { sessionId } =
                retained && this.runtime.getSessionSnapshot(retained)
                    ? { sessionId: retained }
                    : this.runtime.adoptManagedSession({ session, generation });
            const { operationId } = receipt;
            this.store.updateOperationReceipt(operationId, { status: "running" });
            this.setOperation(operationId, {
                status: "running",
                projectId,
                planId: submission.planId,
                events: [],
                runwieldSessionId,
                runtimeSessionId: sessionId,
                expectedGeneration: generation,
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
                    const generation = this.store.inspectSessionActivation(runwieldSessionId).generation?.generation;
                    this.store.updateOperationReceipt(operationId, {
                        status,
                        resultGeneration: generation,
                        errorMessage: handled ? null : error || null,
                    });
                    this.setOperation(operationId, {
                        ...(this.operations.get(operationId) || { projectId, events: [] }),
                        status,
                        generation,
                        error: handled ? undefined : error,
                    });
                    unsubscribe();
                    this.preserveTaskOwnerOrClose(sessionId, operationId);
                }
            });
            return this.getOperation(operationId);
        } finally {
            this.recoveringPlanReviews.delete(runwieldSessionId);
        }
    }

    async liveSession(projectId: string, runwieldSessionId: string) {
        const session = this.store.getSessionById(runwieldSessionId);
        if (!session || !sessionBelongsToOwnerProject(this.store, session, projectId)) {
            throw new Error("Session not found.");
        }
        const inspected = this.store.inspectSessionActivation(runwieldSessionId);
        const state = inspected.activation?.state || "uninitialized";
        const generation = inspected.generation?.generation ?? null;
        // Canonical activation supersedes a projection without stopping its Runtime.
        for (const [id, record] of this.operations) {
            if (
                record.remote &&
                record.runwieldSessionId === runwieldSessionId &&
                record.status === "running" &&
                (state !== "active" || inspected.activation?.operationId !== id)
            ) {
                this.setOperation(id, { ...record, status: "completed", generation });
            }
        }
        const local = [...this.operations.entries()].find(
            ([, operation]) =>
                !operation.remote &&
                operation.runwieldSessionId === runwieldSessionId &&
                operation.status === "running",
        );
        if (local) {
            const operation = this.getOperation(local[0]);
            return {
                state,
                generation,
                operation: {
                    ...operation,
                    eventsAfterGeneration: local[1].createReceipt ? -1 : local[1].expectedGeneration,
                },
                commandCatalogKey: activeCatalogKey(inspected.activation?.operationId, operation.sessionInfo),
            };
        }
        const operationId = inspected.activation?.operationId;
        if (state !== "active" || !operationId) {
            const retained = this.retainedSessions.get(runwieldSessionId);
            const tasks = retained && this.runtime.getSessionBackgroundTaskState(retained.sessionId);
            if (retained && (tasks?.active || tasks?.pending)) {
                const operation: SessionOperationSnapshot = {
                    operationId: `retained:${runwieldSessionId}`,
                    status: "running",
                    projectId,
                    runwieldSessionId,
                    generation,
                    events: [],
                    sessionInfo: projectLiveSessionInfo(this.runtime.getSessionSnapshot(retained.sessionId)),
                    queuedMessages: [],
                    liveInteraction: null,
                    pendingConfiguration: null,
                    error: null,
                };
                return { state: "active", generation, operation };
            }
            const recovered = await this.recoverPendingWorkspacePlanReview(session, projectId);
            return { state, generation, operation: recovered ?? null };
        }
        let live;
        try {
            live = await liveSession.read(runwieldSessionId, operationId);
        } catch {
            // The writer lock distinguishes an opening Session from an interrupted one.
            const recovered = await this.recoverPendingWorkspacePlanReview(session, projectId);
            return {
                state,
                generation,
                operation: recovered ?? null,
                commandCatalogKey: activeCatalogKey(operationId),
            };
        }
        const prior = this.operations.get(operationId);
        this.setOperation(operationId, {
            status: "running",
            projectId,
            runwieldSessionId,
            remote: true,
            generation,
            events: live.events,
            eventSequence: live.eventSequence,
            eventEvictedThrough: live.eventEvictedThrough,
            sessionInfo: live.sessionInfo,
            queuedMessages: live.queuedMessages,
            canRecordPlanReviewSubmission: live.canRecordPlanReviewSubmission,
        });
        if (live.interaction) {
            const interactionId = live.interaction.id;
            if (
                prior?.planReviewVersion &&
                prior.liveInteraction?.interactionId === interactionId &&
                live.interaction._meta?.displayedVersion?.revision === prior.planReviewVersion.revision
            ) {
                live.interaction._meta.displayedVersion = prior.planReviewVersion;
            }
            this.registerInteraction(operationId, live.interaction, {
                resolve: async (response) => {
                    await this.watchRemoteNotifications(operationId, this.operations.get(operationId));
                    await liveSession.read(runwieldSessionId, operationId, {
                        action: "answer",
                        inputSurface: this.ownerProcessKind,
                        interactionId,
                        response,
                    });
                },
                reject: () => {
                    void liveSession
                        .read(runwieldSessionId, operationId, {
                            action: "answer",
                            inputSurface: this.ownerProcessKind,
                            interactionId,
                            response: { outcome: "canceled" },
                        })
                        .catch(() => {});
                },
            });
        }
        return {
            state,
            generation,
            operation: this.getOperation(operationId),
            commandCatalogKey: activeCatalogKey(operationId, live.sessionInfo),
        };
    }

    async refreshOperation(operationId: string) {
        const operation = this.operations.get(operationId);
        if (operation?.remote && operation.runwieldSessionId && operation.status === "running") {
            const live = await this.liveSession(operation.projectId, operation.runwieldSessionId);
            if (
                live.operation?.operationId !== operationId &&
                (live.state !== "active" || live.operation || live.generation !== operation.generation)
            ) {
                this.setOperation(operationId, {
                    ...operation,
                    status: live.state === "idle" || live.generation !== operation.generation ? "completed" : "unknown",
                    liveInteraction: undefined,
                    planReviewVersion: undefined,
                    answer: null,
                });
            } else if (!live.operation) {
                this.setOperation(operationId, {
                    ...operation,
                    liveInteraction: undefined,
                    planReviewVersion: undefined,
                    answer: null,
                });
            }
        }
        return this.getOperation(operationId);
    }

    getOperation(operationId: string): SessionOperationSnapshot {
        const live = this.operations.get(operationId);
        const durable = this.store.getOperationReceipt(operationId);
        const sessionInfo = live?.runtimeSessionId
            ? projectLiveSessionInfo(this.runtime.getSessionSnapshot(live.runtimeSessionId))
            : live?.sessionInfo || null;
        if (!durable) {
            if (!live) return { operationId, status: "unknown", events: [] };
            const {
                answer: _answer,
                createReceipt: _createReceipt,
                runtimeSessionId: _runtimeSessionId,
                planReviewVersion: _planReviewVersion,
                canRecordPlanReviewSubmission: _canRecordPlanReviewSubmission,
                ...snapshot
            } = live;
            return {
                operationId,
                ...snapshot,
                ...(live.remote ? {} : liveSessionEventSequence(live.events)),
                sessionInfo,
                queuedMessages: live.runtimeSessionId
                    ? this.runtime.getQueuedMessages(live.runtimeSessionId)
                    : live.queuedMessages || [],
            };
        }
        if (!live && (durable.status === "accepted" || durable.status === "running")) {
            return {
                operationId,
                status: "unknown",
                generation: durable.resultGeneration,
                error: "operation_not_running",
                events: [],
            };
        }
        return {
            operationId,
            runwieldSessionId: live?.runwieldSessionId || durable.runwieldSessionId,
            status: durable.status,
            generation: durable.resultGeneration,
            error: durable.errorMessage || durable.errorCode,
            events: live?.events || [],
            ...(live &&
                (live.remote
                    ? { eventSequence: live.eventSequence, eventEvictedThrough: live.eventEvictedThrough }
                    : liveSessionEventSequence(live.events))),
            sessionInfo,
            queuedMessages: live?.runtimeSessionId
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

type SessionCatalog = Pick<
    OwnerCoordinationStore,
    "listProjectSessions" | "listSessionPlanAssociations" | "listSessionTranscriptSegments" | "inspectSessionActivation"
>;

export async function listSavedSessions(store: SessionCatalog, projectId: string, options: SessionListOptions = {}) {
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
            const associations = store
                .listSessionPlanAssociations(session.runwieldSessionId, projectId)
                .filter((entry) => entry.committedGeneration !== null);
            if (options.planId && !associations.some((entry) => entry.planId === options.planId)) continue;
            if (associations.some((entry) => excludedPlans.has(entry.planId))) continue;
        }
        const segments = store.listSessionTranscriptSegments(session.runwieldSessionId);
        const paths = segments.length
            ? [...segments].sort((a, b) => a.ordinal - b.ordinal).map((segment) => segment.transcriptPath)
            : [session.transcriptPath].filter(Boolean);
        const displayName = await readSessionDisplayName(paths, options.requireReadableHistory);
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
        sessions: visible.slice(start, start + pageSize).map((session) => {
            const inspected = store.inspectSessionActivation(session.runwieldSessionId);
            return {
                runwieldSessionId: session.runwieldSessionId,
                projectId,
                displayName: session.displayName,
                archivedAt: session.archivedAt,
                headerTimestamp: session.headerTimestamp,
                lastCatalogedAt: session.lastCatalogedAt,
                state: inspected.activation?.state || "missing_activation",
                generation: inspected.generation?.generation ?? null,
                activeSurface: inspected.activation?.state === "active" ? inspected.activation.ownerProcessKind : null,
                recoveryCategory:
                    inspected.activation?.state === "active" ? "wait_for_owner" : inspected.activation?.state || "idle",
                bootstrapRequired: inspected.activation?.state === "uninitialized",
            };
        }),
    };
}
