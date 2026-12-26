import { uncatalogedTranscriptDirectory } from "./cataloged-checkout.ts";
import { PlanStatuses } from "@runwield/plan-lifecycle";
import { liveSession } from "../live/host.ts";
import { SessionCheckoutUnavailable } from "../persistence/session-checkout.ts";
import { catalogedCommandDirectory, catalogedResumeDirectory, hostedCommandDirectory } from "./cataloged-directory.ts";
import {
    findPlanAssociatedSessions,
    verifyPlanAssociatedSession,
    type PlanAssociatedSession,
} from "../plan-session-lookup.ts";
import type { RemotePlanSessionQuery } from "../remote/protocol.ts";
import { agentRegistry } from "@runwield/agents";
import { hostedValidationAgents } from "../validation-feedback.ts";
import {
    expandPromptTemplate,
    expandSkillCommand,
    listLoadedAgentMdFiles,
    listPromptTemplates,
    listSkills,
} from "../native-commands.ts";
import {
    classifyRootSessionLocator,
    getRootSessionBranchEntries,
    getRunWieldSessionMemoryBackupDir,
    listCatalogSafeRootSessionLocators,
} from "@runwield/session-runtime/persistence/host";
import {
    buildProjectedSessionContextProjection,
    buildProjectedSessionInfo,
    createReplayEvents as createProjectedReplayEvents,
    getProjectedLastAssistantText,
    inspectProjectedTranscript,
    toProjectionFailure,
} from "../session-transcript-projection.ts";
import { readTranscriptEntries } from "../persistence/read-transcript.ts";
import type { TranscriptEntry } from "../transcript-records.ts";
import { projectAggregateTranscript, type SavedTranscriptSegment } from "../session-transcript-manifest.ts";
import {
    buildSessionExportDocument,
    readSavedSessionExport,
    type SessionExport,
    type SessionExportTimelineEvent,
} from "../session-export.ts";
import { buildSessionContextReport } from "../session-context-report.ts";
import { deriveWorkflowContextFromExecutionWorkflow } from "../workflow-context-session.ts";
import { isAbsolute } from "node:path";
import { createSessionRuntimeEvent } from "../events.ts";

import {
    getRuntimeContextCapacity,
    getRuntimeRootAgentSession,
    isRuntimeRootSessionManager,
    workflowProgressFactsFromActiveMeta,
} from "./support.ts";

import type { RuntimeServices } from "./base.ts";
import type { RuntimeEvents } from "./events.ts";
import type { RuntimeQueues } from "./queues.ts";
import type { RuntimeLifecycle } from "./lifecycle.ts";

interface UnavailableResumeCheckout {
    cwd: null;
    estimatedTokens: 0;
    messageCount: 0;
    model: null;
    ok: false;
    error: "session_checkout_unavailable";
    message: string;
}

function unavailableResumeCheckout(message: string): UnavailableResumeCheckout {
    return {
        cwd: null,
        estimatedTokens: 0,
        messageCount: 0,
        model: null,
        ok: false,
        error: "session_checkout_unavailable",
        message,
    };
}

type ManagedProjection = Awaited<ReturnType<typeof projectAggregateTranscript>>;
type ManagedProjectionSuccess = Extract<ManagedProjection, { ok: true }>;
interface SavedSessionProjection {
    ok: true;
    entries: TranscriptEntry[];
    projection: ManagedProjectionSuccess;
}
interface ManagedProjectionFailure {
    ok: false;
    error: string;
    message: string;
    assistantMessages?: number;
    usedTokens?: number;
    agentDisplayName?: string;
    provider?: string;
    model?: string;
    usageState?: string;
    staticTokens?: number;
    activeMessageTokens?: number;
}
interface ReplayOptions {
    signal?: AbortSignal;
    /** Send history to one reader without publishing it to the live Session. */
    onEvent?: (event: import("../events.ts").SessionRuntimeEvent) => void | Promise<void>;
}
interface SavedProjectionOptions extends ReplayOptions {
    completeHistory?: boolean;
}
type ProjectedSessionInfo = Omit<
    ReturnType<typeof buildProjectedSessionInfo>,
    "compactionSettings" | "contextUsage"
> & {
    ok?: true;
    compactionSettings?: import("./types.ts").RuntimeCompactionSettings | null;
    contextUsage?: import("./types.ts").ContextUsageSnapshot | null;
};
type SessionInfoResult = ProjectedSessionInfo | ManagedProjectionFailure | null;
type SessionContextReportResult =
    (ReturnType<typeof buildSessionContextReport> & { ok?: true }) | ManagedProjectionFailure | null;

type RuntimeEventsDependency = Pick<RuntimeEvents, "consumePendingReplayEvents" | "emitSessionEvent" | "isBusy">;
type RuntimeQueuesDependency = Pick<RuntimeQueues, "getQueuedMessages">;
type RuntimeLifecycleDependency = Pick<RuntimeLifecycle, "getPendingProject">;

export class RuntimeReads {
    private events!: RuntimeEventsDependency;
    private queues!: RuntimeQueuesDependency;
    private lifecycle!: RuntimeLifecycleDependency;

    constructor(private readonly services: RuntimeServices) {}

    connect(events: RuntimeEventsDependency, queues: RuntimeQueuesDependency, lifecycle: RuntimeLifecycleDependency) {
        this.events = events;
        this.queues = queues;
        this.lifecycle = lifecycle;
    }
    private activeSessionInfoCache = new WeakMap<
        import("../host.ts").MinimalSessionManagerLike,
        { leafId: string | null; info: ReturnType<typeof buildProjectedSessionInfo> }
    >();
    getSessionBackgroundTaskState(sessionId: string) {
        const tasks = this.services.sessionHost.getSession(sessionId)?.backgroundTasks;
        return tasks ? { active: tasks.activeCount, pending: tasks.pendingDeliveries().length } : null;
    }
    listSessions() {
        return this.services.sessionHost
            .listSessions()
            .map((session) => this.getSessionSnapshot(session.id))
            .filter((snapshot) => snapshot !== null);
    }

    getActiveSessionInfo(
        session: import("../host.ts").HostedSession,
        sessionManager: import("../host.ts").MinimalSessionManagerLike,
    ) {
        const fallbackEntries = sessionManager.getLeafId ? null : sessionManager.getEntries?.() || [];
        const fallbackLeaf = fallbackEntries?.at(-1);
        const leafId =
            sessionManager.getLeafId?.() ??
            (fallbackLeaf && typeof fallbackLeaf === "object" && "id" in fallbackLeaf
                ? String(fallbackLeaf.id)
                : `entries:${fallbackEntries?.length || 0}`);
        const cached = this.activeSessionInfoCache.get(sessionManager);
        if (cached?.leafId === leafId) return cached.info;
        const info = buildProjectedSessionInfo(fallbackEntries || sessionManager.getEntries?.() || [], {
            sessionId: sessionManager.getSessionId?.() || session.id,
            cwd: session.cwd,
            transcriptPath: sessionManager.getSessionFile?.() || "In-memory",
        });
        this.activeSessionInfoCache.set(sessionManager, { leafId, info });
        return info;
    }

    getSessionSnapshot(sessionId: string) {
        const session = this.services.sessionHost.getSession(sessionId);
        if (!session) return null;
        const managed = session.getManagedMetadata?.() || null;
        const remote = managed ? this.services.remotePersistence : null;
        const sessionManager = remote ? remote.readableManager(session) : session.getRootSessionManager();
        const activeSessionInfo = sessionManager ? this.getActiveSessionInfo(session, sessionManager) : null;
        const pendingCreation = this.lifecycle.getPendingProject(sessionId) || null;
        const managedDormant = Boolean(managed && !sessionManager);
        const pendingManagedIntent = session.getPendingManagedTurnIntent?.() || {};
        const pendingAgentName = pendingManagedIntent.agentName || "";
        const rawSessionManagerId = sessionManager?.getSessionId?.();
        const sessionManagerId = managed
            ? managed.piSessionId
            : typeof rawSessionManagerId === "string" && rawSessionManagerId
              ? rawSessionManagerId
              : null;
        const activeExecutionWorkflow = session.getActiveExecutionWorkflow();
        const baseWorkflowContext =
            session.getWorkflowContext() ||
            (managedDormant ? managed?.workflowContext : null) ||
            deriveWorkflowContextFromExecutionWorkflow(activeExecutionWorkflow) ||
            null;
        const interactions = session.getActiveInteractions();
        const activeInteractions = [...interactions.values()];
        const liveQuestion = activeInteractions.some(
            (record) =>
                record.request && record.request.type !== "plan_review" && record.request.type !== "code_review",
        );
        const livePlanReview = activeInteractions.some((record) => record.request?.type === "plan_review");
        const codeReviewUrl = session.getLiveCodeReviewUrl();
        const liveCodeReview =
            Boolean(codeReviewUrl) || activeInteractions.some((record) => record.request?.type === "code_review");
        const liveReview = activeInteractions.find(
            (record) => record.request?.type === "plan_review" || record.request?.type === "code_review",
        );
        const workflowProgressFacts = activeExecutionWorkflow
            ? workflowProgressFactsFromActiveMeta(activeExecutionWorkflow.triageMeta || {})
            : Array.isArray(baseWorkflowContext?.progressFacts)
              ? baseWorkflowContext.progressFacts.map((fact) => ({ ...fact }))
              : [];
        const activeWorkflowMeta = activeExecutionWorkflow?.triageMeta || {};
        const hasValidationCheckpoint = workflowProgressFacts.some((fact) => fact.kind === "validation_checkpoint");
        const hasRepairCheckpoint = workflowProgressFacts.some(
            (fact) =>
                fact.kind === "validation_checkpoint" && (fact.state === "awaiting_repair" || Boolean(fact.repairKind)),
        );
        const tutorialContext =
            session.getTutorialContext?.() || (managedDormant ? managed?.tutorialContext || null : null);
        const workflowContext = baseWorkflowContext
            ? {
                  ...baseWorkflowContext,
                  ...(typeof activeWorkflowMeta.planId === "string" ? { planId: activeWorkflowMeta.planId } : {}),
                  ...(typeof activeWorkflowMeta.status === "string" ? { status: activeWorkflowMeta.status } : {}),
                  ...(workflowProgressFacts.length ? { progressFacts: workflowProgressFacts } : {}),
                  canReopenPlanReview: Boolean(
                      managed &&
                      (this.services.remotePersistence
                          ? managed.remoteRecords?.lastPlanReview
                          : this.services.sessionStore?.getLastPlanReview(
                                managed.runwieldSessionId,
                                managed.projectId,
                            )),
                  ),
                  liveQuestion,
                  livePlanReview,
                  liveCodeReview,
                  liveReviewUrl: liveReview?.request?.reviewUrl || codeReviewUrl || undefined,
                  ...(baseWorkflowContext.canRun === true || activeWorkflowMeta.status === PlanStatuses.READY_FOR_WORK
                      ? { canRun: true }
                      : {}),
                  ...(baseWorkflowContext.canResume === true || hasValidationCheckpoint ? { canResume: true } : {}),
                  ...(baseWorkflowContext.canRecover === true || hasRepairCheckpoint ? { canRecover: true } : {}),
              }
            : null;
        const contextCapacity =
            remote && !sessionManager
                ? { contextUsage: null, autoCompactionEnabled: false }
                : getRuntimeContextCapacity(session);
        const systemContextTokens = session.rootAgentState.readStaticContextTokens();
        const liveModel = session.getActiveModelState();
        const activeModel =
            liveModel.model || liveModel.provider
                ? liveModel
                : { model: managed?.model || "", provider: managed?.provider || "" };
        const foregroundAgent = session.getActiveAgentInfo();
        const reviewerInfo =
            foregroundAgent?.agentName === agentRegistry.ids.primary.REVIEWER
                ? foregroundAgent
                : hostedValidationAgents.reviewer.isPaused(session)
                  ? { displayName: "Reviewer", model: "", provider: "", agentName: agentRegistry.ids.primary.REVIEWER }
                  : null;
        const activeAgentInfo = reviewerInfo || foregroundAgent;
        const liveSessionName = sessionManager?.getSessionName?.() || "";
        const managedThinkingLevel = managedDormant ? managed?.thinkingLevel || "" : "";
        const artifacts =
            managed && this.services.sessionStore
                ? this.services.sessionStore.listSessionArtifacts(managed.runwieldSessionId, managed.projectId)
                : [];
        const planAssociations =
            activeSessionInfo?.planAssociations ||
            (managedDormant && this.services.remotePersistence
                ? (managed?.planAssociations ?? []).map((association) => ({ ...association }))
                : null) ||
            (managed && this.services.sessionStore
                ? this.services.sessionStore.listSessionPlanAssociations(managed.runwieldSessionId, managed.projectId)
                : []);
        return {
            id: session.id,
            cwd: session.cwd,
            sessionManagerId,
            name: liveSessionName || activeSessionInfo?.name || managed?.name || pendingCreation?.name || null,
            sessionStats: activeSessionInfo
                ? {
                      userMessages: activeSessionInfo.userMessages,
                      assistantMessages: activeSessionInfo.assistantMessages,
                      toolCalls: activeSessionInfo.toolCalls,
                      compactionCount: activeSessionInfo.compactionCount,
                  }
                : null,
            disposed: session.disposed,
            managed: managed
                ? {
                      runwieldSessionId: managed.runwieldSessionId,
                      projectId: managed.projectId,
                      currentSegmentId: managed.currentSegmentId,
                      dormant: managedDormant,
                  }
                : null,
            activeAgent:
                pendingAgentName ||
                reviewerInfo?.agentName ||
                session.getRootAgentName() ||
                activeAgentInfo?.agentName ||
                managed?.activeAgent ||
                null,
            activeAgentInfo:
                pendingAgentName && pendingAgentName !== activeAgentInfo?.agentName
                    ? { displayName: pendingAgentName, model: "", provider: "", agentName: pendingAgentName }
                    : activeAgentInfo,
            activeModel: {
                model: pendingManagedIntent.model || activeModel.model,
                provider: pendingManagedIntent.provider || activeModel.provider,
            },
            thinkingLevel: pendingManagedIntent.thinkingLevel || managedThinkingLevel || session.getThinkingLevel(),
            busy: session.isTurnActive() || this.events.isBusy(session.id),
            pendingInteractions: Array.from(interactions).flatMap(([id, { request }]) =>
                request ? [{ id, type: request.type, prompt: request.prompt }] : [],
            ),
            livePlanReview,
            ...(livePlanReview && liveReview?.request?.reviewUrl
                ? { livePlanReviewUrl: liveReview.request.reviewUrl }
                : {}),
            activeTurnId: session.getActiveTurnId(),
            queuedMessages: this.queues.getQueuedMessages(session.id),
            workflowContext: workflowContext ? { ...workflowContext } : null,
            tutorialContext: tutorialContext
                ? { ...tutorialContext, shownExplanationIds: [...tutorialContext.shownExplanationIds] }
                : null,
            planAssociations,
            artifacts,
            activeExecutionWorkflow: activeExecutionWorkflow ? { ...activeExecutionWorkflow } : null,
            systemContextTokens,
            ...contextCapacity,
        };
    }

    getSessionProjectRoot(sessionId: string) {
        const session = this.services.sessionHost.getSession(sessionId);
        if (!session) return null;
        const managed = session.getManagedMetadata?.();
        if (!managed || !this.services.sessionStore) return session.cwd;
        return this.services.sessionStore.requireSessionProjectRoot(managed.projectId);
    }

    getRuntimeActiveAgentName(sessionId: string) {
        const session = this.services.sessionHost.getSession(sessionId);
        if (!session) return null;
        const pendingAgentName = session.getPendingManagedTurnIntent?.()?.agentName || "";
        if (pendingAgentName) return pendingAgentName;
        if (session.getManagedMetadata?.() && !session.getRootSessionManager?.()) return null;
        return session.getRootAgentName() || null;
    }

    getEffectiveAgentName(sessionId: string) {
        const session = this.services.sessionHost.getSession(sessionId);
        if (!session) return null;
        const pendingAgentName = session.getPendingManagedTurnIntent?.()?.agentName || "";
        if (pendingAgentName) return pendingAgentName;
        const managed = session.getManagedMetadata?.() || null;
        if (managed && !session.getRootSessionManager?.()) return managed.activeAgent || null;
        return session.getRootAgentName() || null;
    }

    getRuntimeActiveExecutionWorkflow(sessionId: string) {
        const session = this.services.sessionHost.getSession(sessionId);
        if (!session) return null;
        const workflow = session.getActiveExecutionWorkflow?.() || null;
        return workflow ? { ...workflow } : null;
    }

    isManagedSessionDormant(sessionId: string) {
        const session = this.services.sessionHost.getSession(sessionId);
        return Boolean(session?.getManagedMetadata?.() && !session.getRootSessionManager?.());
    }

    private async readSavedSessionProjection(
        sessionId: string,
        options: SavedProjectionOptions = {},
    ): Promise<SavedSessionProjection | ManagedProjectionFailure> {
        const session = this.services.sessionHost.getSession(sessionId);
        const managed = session?.getManagedMetadata?.() || null;
        if (!session || !managed) return { ok: false, error: "not_managed", message: "Session is not managed." };
        if (!this.services.sessionStore) {
            return { ok: false, error: "session_store_unavailable", message: "This Session is unavailable." };
        }
        try {
            const manifest = this.services.sessionStore.readSessionManifest(
                managed.runwieldSessionId,
                managed.projectId,
            );
            if (!manifest) throw new Error("Session manifest is unavailable");
            const projectionOptions = {
                cwd: session.cwd,
                runwieldSessionId: managed.runwieldSessionId,
                runtimeSessionId: sessionId,
                currentSegmentId: manifest.currentSegmentId,
                segments: manifest.segments,
            };
            let projection = await projectAggregateTranscript(projectionOptions);
            if (!projection.ok) return { ok: false, error: projection.code, message: projection.message };
            // Read all selected segments before emitting events so damaged history cannot produce a partial replay.
            const events = [...projection.events];
            while (options.completeHistory && !projection.complete) {
                if (
                    options.signal?.aborted ||
                    session.disposed ||
                    this.services.sessionHost.getSession(sessionId) !== session
                ) {
                    return { ok: false, error: "replay_canceled", message: "Session replay was canceled." };
                }
                projection = await projectAggregateTranscript({
                    ...projectionOptions,
                    cursorEventId: projection.nextCursor,
                    cursorEventOrdinal: projection.nextCursorOrdinal,
                });
                if (!projection.ok) return { ok: false, error: projection.code, message: projection.message };
                events.push(...projection.events);
            }
            projection = { ...projection, events };
            const entries = await readTranscriptEntries(managed.transcriptPath);
            return { ok: true, entries, projection };
        } catch (error) {
            const failure = toProjectionFailure(error instanceof Error ? error : String(error));
            return { ok: false, error: failure.code, message: failure.message };
        }
    }

    async replaySession(sessionId: string, options: ReplayOptions = {}) {
        const session = this.services.sessionHost.getSession(sessionId);
        if (!session) return { ok: false, replayed: 0, error: "not_found" };
        const canceled = () =>
            options.signal?.aborted || session.disposed || this.services.sessionHost.getSession(sessionId) !== session;
        if (canceled()) return { ok: false, replayed: 0, error: "replay_canceled" };
        const emit = async (events: Parameters<RuntimeEvents["emitSessionEvent"]>[1][]) => {
            let replayed = 0;
            for (const event of events) {
                if (canceled()) return { ok: false, replayed, error: "replay_canceled" };
                if (options.onEvent) await options.onEvent(createSessionRuntimeEvent(sessionId, event));
                else this.events.emitSessionEvent(sessionId, event);
                replayed += 1;
            }
            return { ok: true, replayed };
        };
        const pendingEvents = this.events.consumePendingReplayEvents(sessionId);
        if (pendingEvents.length > 0) {
            return emit(pendingEvents);
        }
        const managed = session.getManagedMetadata?.() || null;
        if (managed && this.services.remotePersistence) {
            const saved = await this.services.remotePersistence.read(managed.runwieldSessionId);
            const events = createProjectedReplayEvents(sessionId, saved.entries);
            return emit(events);
        }
        if (managed) {
            const projected = await this.readSavedSessionProjection(sessionId, {
                ...options,
                completeHistory: true,
            });
            if (!projected.ok) return { ok: false, replayed: 0, error: projected.error };
            return emit(projected.projection.events);
        }
        const manager = session.getRootSessionManager();
        const events = createProjectedReplayEvents(sessionId, manager ? getRootSessionBranchEntries(manager) : []);
        return emit(events);
    }

    async getLastAssistantText(sessionId: string) {
        const session = this.services.sessionHost.getSession(sessionId);
        const managed = session?.getManagedMetadata?.() || null;
        if (managed && !session?.getRootSessionManager?.() && this.services.remotePersistence) {
            return getProjectedLastAssistantText(
                (await this.services.remotePersistence.read(managed.runwieldSessionId)).entries,
            );
        }
        if (managed && !session?.getRootSessionManager?.()) {
            const projected = await this.readSavedSessionProjection(sessionId);
            return projected.ok
                ? getProjectedLastAssistantText(projected.entries)
                : {
                      ok: false,
                      error: projected.error,
                      message: projected.message,
                  };
        }
        const messages = (session ? getRuntimeRootAgentSession(session) : null)?.agent?.state?.messages || [];
        for (let index = messages.length - 1; index >= 0; index--) {
            const message = messages[index];
            if (message?.role !== "assistant" || !Array.isArray(message.content)) continue;
            const text = message.content
                .map((block) => (block.type === "text" ? block.text : ""))
                .filter(Boolean)
                .join("\n")
                .trim();
            if (text) return text;
        }
        return null;
    }

    async getSessionInfo(sessionId: string): Promise<SessionInfoResult> {
        const session = this.services.sessionHost.getSession(sessionId);
        if (!session) return null;
        const managed = session.getManagedMetadata?.() || null;
        const manager = session.getRootSessionManager();
        if (managed && !manager && this.services.remotePersistence) {
            const saved = await this.services.remotePersistence.read(managed.runwieldSessionId);
            return buildProjectedSessionInfo(saved.entries, {
                sessionId: managed.piSessionId,
                cwd: session.cwd,
                transcriptPath: "",
            });
        }
        if (managed && !manager) {
            const projected = await this.readSavedSessionProjection(sessionId);
            return projected.ok
                ? buildProjectedSessionInfo(projected.entries, {
                      sessionId: managed.piSessionId,
                      cwd: session.cwd,
                      transcriptPath: managed.transcriptPath,
                  })
                : { ok: false, error: projected.error, message: projected.message };
        }
        const info: ProjectedSessionInfo = manager
            ? { ...this.getActiveSessionInfo(session, manager) }
            : buildProjectedSessionInfo([], {
                  sessionId: session.id,
                  cwd: session.cwd,
                  transcriptPath: "In-memory",
              });
        const rootAgentSession = getRuntimeRootAgentSession(session);
        info.compactionSettings = rootAgentSession?.settingsManager?.getCompactionSettings?.() || null;
        info.contextUsage = getRuntimeContextCapacity(session).contextUsage;
        return info;
    }

    async getSessionContextReport(sessionId: string): Promise<SessionContextReportResult> {
        const session = this.services.sessionHost.getSession(sessionId);
        if (!session) return null;
        const projection = session.rootAgentState.readContextProjection();
        if (!projection) {
            const managed = session.getManagedMetadata();
            const manager = session.getRootSessionManager();
            let entries = manager ? getRootSessionBranchEntries(manager) : [];
            if (managed && !manager) {
                const projected = await this.readSavedSessionProjection(sessionId);
                if (!projected.ok) return { ok: false, error: projected.error, message: projected.message };
                entries = projected.entries;
            }
            const info = buildProjectedSessionInfo(entries, {
                sessionId,
                cwd: session.cwd,
                transcriptPath: managed?.transcriptPath,
            });
            return buildSessionContextReport({
                agentName: managed?.activeAgent || "",
                agentDisplayName: managed?.activeAgent
                    ? agentRegistry.displayName(managed.activeAgent, session.cwd)
                    : "",
                model: { provider: managed?.provider || "", model: managed?.model || "" },
                projection: buildProjectedSessionContextProjection(entries),
                contextUsage: null,
                activeMessageTokens:
                    info.inputTokens === null ||
                    info.outputTokens === null ||
                    info.cacheReadTokens === null ||
                    info.cacheWriteTokens === null
                        ? undefined
                        : info.inputTokens + info.outputTokens + info.cacheReadTokens + info.cacheWriteTokens,
                contextWindow: null,
            });
        }
        const rootAgentSession = getRuntimeRootAgentSession(session);
        const snapshot = this.getSessionSnapshot(sessionId);
        return buildSessionContextReport({
            agentName: projection.agentName,
            agentDisplayName: projection.agentDisplayName,
            model: snapshot?.activeModel || undefined,
            projection: projection.projection,
            contextUsage: rootAgentSession?.getContextUsage?.() || null,
            activeMessageTokens: projection.activeMessageTokens,
            contextWindow: rootAgentSession?.model?.contextWindow,
        });
    }

    async listPlanAssociatedSessions(cwd: string, planId: string): Promise<PlanAssociatedSession[]> {
        if (this.services.remotePersistence) {
            const records = await this.remoteProjectRecords({ planId }, cwd);
            return (
                records?.planSessions
                    .filter((entry) => entry.associations.some((association) => association.planId === planId))
                    .map(({ verified: _verified, ...candidate }) => candidate) || []
            );
        }
        if (!this.services.sessionStore) return [];
        return await findPlanAssociatedSessions(this.services.sessionStore, { cwd, planId });
    }

    async verifyPlanAssociatedSession(candidate: PlanAssociatedSession) {
        if (this.services.remotePersistence) {
            const records = await this.remoteProjectRecords({
                planId: candidate.associations.at(-1)?.planId || "",
                sessionId: candidate.runwieldSessionId,
            });
            const current = records?.planSessions.find(
                (entry) =>
                    entry.runwieldSessionId === candidate.runwieldSessionId &&
                    entry.piSessionId === candidate.piSessionId &&
                    entry.associations.some((association) =>
                        candidate.associations.some((claimed) => claimed.planId === association.planId),
                    ),
            );
            return current?.verified ? { ok: true } : { ok: false, reason: "degraded" };
        }
        if (!this.services.sessionStore) return { ok: false, reason: "degraded" };
        return await verifyPlanAssociatedSession(this.services.sessionStore, candidate);
    }

    private async remoteProjectRecords(query: RemotePlanSessionQuery, cwd?: string) {
        const persistence = this.services.remotePersistence!;
        const listed = this.services.sessionHost.listSessions().find((entry) => !cwd || entry.cwd === cwd);
        const session = listed ? this.services.sessionHost.getSession(listed.id) : null;
        if (session?.getManagedMetadata()) return await persistence.readSessionRecords(session, query);
        const id = (await persistence.control.list())[0]?.id;
        return id ? await persistence.readRecords(id, query) : null;
    }

    getSessionMemoryBackupDir(sessionId: string) {
        const session = this.services.sessionHost.getSession(sessionId);
        const managed = session?.getManagedMetadata?.() || null;
        const manager = session?.getRootSessionManager();
        const persistedId = managed?.piSessionId || manager?.getSessionId?.();
        if (!session || !persistedId) throw new Error("Runtime session has no persisted session id.");
        return getRunWieldSessionMemoryBackupDir(session.cwd, persistedId);
    }

    async listResumableSessions(cwd: string) {
        if (!cwd || !isAbsolute(cwd)) {
            throw new Error("SessionRuntime.listResumableSessions requires an absolute cwd");
        }
        if (this.services.remotePersistence) {
            return (await this.services.remotePersistence.control.list()).map((summary) => ({
                ...summary,
                cwd,
                path: "",
            }));
        }
        const sessionStore = this.services.sessionStoreOwner.ensure();
        return await liveSession.listResumable(cwd, sessionStore);
    }

    async inspectUnmanagedResumableSession(options: { cwd: string; sessionId: string; sessionPath?: string }) {
        const { locators } = await listCatalogSafeRootSessionLocators(options.cwd);
        const locator = locators.find(
            (candidate) =>
                candidate.piSessionId === options.sessionId &&
                (!options.sessionPath || candidate.sessionPath === options.sessionPath),
        );
        if (!locator) throw new Error("The Session transcript is unavailable");
        const entries = await readTranscriptEntries(locator.sessionPath);
        try {
            return {
                ...inspectProjectedTranscript(entries),
                cwd: (await uncatalogedTranscriptDirectory(locator, entries)) ?? options.cwd,
            };
        } catch (error) {
            if (!(error instanceof SessionCheckoutUnavailable)) throw error;
            return unavailableResumeCheckout(error.message);
        }
    }

    async inspectResumableSession(options: { cwd: string; sessionId: string; sessionPath?: string }) {
        if (this.services.remotePersistence) {
            // The connection admits a remote checkout. The laptop transcript may name another host's directory.
            return {
                ...inspectProjectedTranscript((await this.services.remotePersistence.read(options.sessionId)).entries),
                cwd: options.cwd,
            };
        }
        if (!this.services.sessionStore) {
            return {
                estimatedTokens: 0,
                messageCount: 0,
                model: null,
                cwd: options.cwd,
                ok: false,
                error: "session_store_unavailable",
            };
        }
        const classified = await classifyRootSessionLocator({
            cwd: options.cwd,
            sessionId: options.sessionId,
            sessionPath: options.sessionPath,
            ownerCoordinationStore: this.services.sessionStore,
            allowCatalog: false,
        });
        if (classified.kind === "managed" && classified.session) {
            try {
                const manifest = this.services.sessionStore.readSessionManifest(
                    classified.session.runwieldSessionId,
                    classified.session.projectId,
                );
                const cwd = manifest
                    ? await catalogedResumeDirectory(this.services.sessionStore, manifest, options.cwd)
                    : options.cwd;
                const entries = await readTranscriptEntries(classified.session.transcriptPath);
                return { ...inspectProjectedTranscript(entries), cwd };
            } catch (error) {
                if (error instanceof SessionCheckoutUnavailable) return unavailableResumeCheckout(error.message);
                return {
                    estimatedTokens: 0,
                    messageCount: 0,
                    model: null,
                    cwd: options.cwd,
                    ok: false,
                    error: toProjectionFailure(error instanceof Error ? error : String(error)).code,
                };
            }
        }
        if (classified.kind === "blocked" && classified.reason !== "session_not_cataloged") {
            return {
                estimatedTokens: 0,
                messageCount: 0,
                model: null,
                cwd: options.cwd,
                ok: false,
                error: classified.reason || "managed_read_blocked",
            };
        }
        return await this.inspectUnmanagedResumableSession(options);
    }

    async listSessionPromptTemplates(sessionId: string) {
        const session = this.services.sessionHost.getSession(sessionId);
        if (!session) throw new Error("SessionRuntime.listSessionPromptTemplates: session not found");
        return await listPromptTemplates({ cwd: await hostedCommandDirectory(this.services, session) });
    }

    async listSessionSkills(sessionId: string) {
        const session = this.services.sessionHost.getSession(sessionId);
        if (!session) throw new Error("SessionRuntime.listSessionSkills: session not found");
        return await listSkills({ cwd: await hostedCommandDirectory(this.services, session) });
    }

    private async readCommandDisplayMetadata(cwd: string) {
        const [templates, skills] = await Promise.all([listPromptTemplates({ cwd }), listSkills({ cwd })]);
        return {
            templates: templates.map(({ name, description }) => ({ name, description })),
            skills: skills.map(({ name, description }) => ({ name, description })),
        };
    }

    /** Read command metadata from the saved Session checkout. */
    async listCatalogedSessionCommands(projectId: string, runwieldSessionId: string) {
        const store = this.services.sessionStore;
        if (!store) throw new Error("Session not found.");
        const saved = store.readSessionManifest(runwieldSessionId, projectId);
        if (!saved) throw new Error("Session not found.");
        return await this.readCommandDisplayMetadata(await catalogedCommandDirectory(store, saved));
    }

    async listSessionContextFiles(sessionId: string) {
        const session = this.services.sessionHost.getSession(sessionId);
        if (!session) throw new Error("SessionRuntime.listSessionContextFiles: session not found");
        return await listLoadedAgentMdFiles(await hostedCommandDirectory(this.services, session));
    }

    async expandSessionSkillCommand(sessionId: string, skillName: string, instructions: string = "") {
        const session = this.services.sessionHost.getSession(sessionId);
        if (!session) throw new Error("SessionRuntime.expandSessionSkillCommand: session not found");
        return await expandSkillCommand(skillName, instructions, await hostedCommandDirectory(this.services, session));
    }

    async expandSessionPromptTemplate(templatePath: string, instructions: string = "") {
        return await expandPromptTemplate(templatePath, instructions);
    }

    async readSessionExport(sessionId: string): Promise<SessionExport> {
        const session = this.services.sessionHost.getSession(sessionId);
        if (!session) throw new Error("SessionRuntime.readSessionExport: session not found");
        const managed = session.getManagedMetadata();
        if (managed) {
            if (this.services.remotePersistence) {
                const exported = await this.services.remotePersistence.control.export(managed.runwieldSessionId);
                return { ...exported, timeline: exported.timeline.map((event) => ({ ...event, sessionId })) };
            }
            const store = this.services.sessionStore;
            if (!store) throw new Error("This Session is unavailable.");
            try {
                const manifest = store.readSessionManifest(managed.runwieldSessionId, managed.projectId);
                if (!manifest) throw new Error("Session Manifest is unavailable.");
                return await readSavedSessionExport(manifest, sessionId);
            } catch (error) {
                throw new Error(toProjectionFailure(error instanceof Error ? error : String(error)).message);
            }
        }
        const manager = session.getRootSessionManager();
        if (manager && !isRuntimeRootSessionManager(manager)) {
            throw new Error("Runtime session has no persistence store.");
        }
        const header = manager?.getHeader() || {
            type: "session",
            id: sessionId,
            timestamp: new Date().toISOString(),
            cwd: session.cwd,
        };
        const entries: TranscriptEntry[] = [header, ...(manager?.getBranch() || [])];
        const verified: SavedTranscriptSegment[] = [
            {
                segmentId: sessionId,
                ordinal: 0,
                kind: "session",
                label: "Session segment 1",
                piSessionId: manager?.getSessionId() || sessionId,
                current: true,
                transcriptCwd: session.cwd,
                entries,
            },
        ];
        return {
            document: buildSessionExportDocument({
                session: {
                    runwieldSessionId: null,
                    name: manager?.getSessionName() || null,
                    cwd: session.cwd,
                    createdAt: header.timestamp,
                    updatedAt: null,
                },
                segments: verified,
                artifacts: [],
                planAssociations: [],
            }),
            timeline: createProjectedReplayEvents(sessionId, entries, { projectRoot: session.cwd }).map(
                (event) =>
                    ({
                        ...event,
                        sessionId,
                        timestamp: event.timestamp,
                        segmentOrdinal: 0,
                        segmentKind: "session",
                    }) as SessionExportTimelineEvent,
            ),
        };
    }
}
