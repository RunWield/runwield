import { liveSession, type LiveSessionConnection, type LiveSessionOutcome } from "../live/host.ts";
import type { ManagedOperationCapability as Operation, ManagedOperationName } from "../managed-operation.ts";
import type { HostedSession } from "../hosted-session.ts";
import { linkSavedSessionPlans } from "../persistence/session-plan-registry.ts";
import { manifestPath, projectSessionDirectory, sessionDirForCheckout } from "../persistence/file-session-storage.ts";
import {
    syncTranscriptFileAndParent,
    isPathInside,
    openPersistedRootSession,
} from "@runwield/session-runtime/persistence/host";
import {
    resolvePersistedExecutionRootConfiguration,
    restoreExecutionWorkflow,
} from "../execution-workflow-recovery.ts";
import { projects } from "@runwield/projects";
import { readExecutionWorkflowSnapshot } from "../execution-workflow-snapshot.ts";
import { reconcileLegacyCompletion } from "../workflow-context-recovery.ts";
import {
    readPersistedManualModelState,
    readPersistedModelState,
    recordManualModelSelection,
    resolveResumeAgentName,
} from "../session-agent-selection.ts";

import { RuntimeEventTypes } from "../events.ts";
import { parseProviderModel } from "@runwield/pi-ai";

import { AsyncLocalStorage } from "node:async_hooks";

import {
    isRuntimeRootSessionManager,
    normalizeThinkingLevel,
    resolvePersistedResumeModel,
    resolvePersistedRootConfiguration,
    readPublishedSessionProjectRoot,
    rebindPublishedSessionProjectRoot,
} from "./support.ts";

import type { RuntimeServices } from "./base.ts";
import type { ManagedOperationFailure } from "./types.ts";
import type { RuntimeEvents } from "./events.ts";
import type { RuntimeQueues } from "./queues.ts";
import type { RuntimeReads } from "./reads.ts";
import type { RuntimeTurns } from "./turns.ts";
import type { RuntimeLifecycle } from "./lifecycle.ts";
import type { RuntimeAgentSettings } from "./agent-settings.ts";

type RuntimeEventsDependency = Pick<
    RuntimeEvents,
    | "beginBusyOperation"
    | "beginLiveCapture"
    | "clearPendingReplayEvents"
    | "emitSessionEvent"
    | "endBusyOperation"
    | "endLiveCapture"
    | "subscribeSessionEvents"
>;
type RuntimeQueuesDependency = Pick<
    RuntimeQueues,
    "getQueuedMessages" | "removeAllQueueSourceSubscriptions" | "reconcileQueuedMessageSources" | "steerSession"
>;
type RuntimeReadsDependency = Pick<RuntimeReads, "getSessionSnapshot">;
type RuntimeTurnsDependency = Pick<RuntimeTurns, "cancelSession" | "reconcileBackgroundResultConsumption">;
type RuntimeLifecycleDependency = Pick<RuntimeLifecycle, "clearPendingProject" | "hasPendingProject">;
type RuntimeAgentSettingsDependency = Pick<RuntimeAgentSettings, "activateSessionAgent">;
import { ManagedOperationCapability } from "./managed-operation-capability.ts";

// Only use writers already known in this process. Starting an operation does not discover live Sessions.
const activeWriters = new Map<string, number>();

function failedLiveOperation(error: Error | string): LiveSessionOutcome {
    return { status: "failed", error: error instanceof Error ? error.message : error };
}

function liveResult<T>(result: T, canceled: boolean): LiveSessionOutcome {
    if (canceled) return { status: "canceled" };
    if (typeof result === "object" && result !== null) {
        if ("canceled" in result && result.canceled === true) return { status: "canceled" };
        const error = "error" in result && typeof result.error === "string" ? result.error : undefined;
        if (error || ("ok" in result && result.ok === false)) {
            return failedLiveOperation(error || "The operation failed.");
        }
    }
    return { status: "completed" };
}

export class RuntimeManagedOperations {
    private events!: RuntimeEventsDependency;
    private queues!: RuntimeQueuesDependency;
    private reads!: RuntimeReadsDependency;
    private turns!: RuntimeTurnsDependency;
    private lifecycle!: RuntimeLifecycleDependency;
    private settings!: RuntimeAgentSettingsDependency;

    constructor(private readonly services: RuntimeServices) {}

    connect(
        events: RuntimeEventsDependency,
        queues: RuntimeQueuesDependency,
        reads: RuntimeReadsDependency,
        turns: RuntimeTurnsDependency,
        lifecycle: RuntimeLifecycleDependency,
        settings: RuntimeAgentSettingsDependency,
    ) {
        this.events = events;
        this.queues = queues;
        this.reads = reads;
        this.turns = turns;
        this.lifecycle = lifecycle;
        this.settings = settings;
    }
    private activeManagedOperation = new AsyncLocalStorage<import("./support.ts").ManagedOperationContext>();
    private currentManagedOperations = new Map<string, import("../managed-operation.ts").ManagedOperationCapability>();
    private currentManagedOperationSettlements = new Map<string, Promise<void>>();

    getSessionSnapshot(sessionId: string) {
        return this.reads.getSessionSnapshot(sessionId);
    }

    getQueuedMessages(sessionId: string) {
        return this.queues.getQueuedMessages(sessionId);
    }

    subscribeSessionEvents(sessionId: string, listener: import("./types.ts").SessionRuntimeEventListener) {
        return this.events.subscribeSessionEvents(sessionId, listener);
    }

    steerSession(
        sessionId: string,
        text: string,
        images: import("../events.ts").ImageAttachment[],
        inputSurface?: import("../events.ts").NotificationSurface,
        assertTarget?: () => void,
    ) {
        return this.queues.steerSession(sessionId, text, images, inputSurface, assertTarget);
    }

    cancelSession(sessionId: string) {
        return this.turns.cancelSession(sessionId);
    }

    hasOperation(sessionId: string) {
        return this.currentManagedOperationSettlements.has(sessionId) || this.currentManagedOperations.has(sessionId);
    }

    currentCapability(sessionId: string) {
        return this.currentManagedOperations.get(sessionId) || null;
    }

    isCurrentContext(sessionId: string, capability: import("../managed-operation.ts").ManagedOperationCapability) {
        const context = this.activeManagedOperation.getStore();
        return context?.runtime === this && context.sessionId === sessionId && context.capability === capability;
    }

    async awaitSettlement(sessionId: string) {
        while (this.hasOperation(sessionId)) {
            const settlement = this.currentManagedOperationSettlements.get(sessionId);
            if (settlement) await settlement.catch(() => undefined);
            else await new Promise((resolve) => setTimeout(resolve, 10));
        }
    }

    async withSettledSession<T>(sessionId: string, operation: () => Promise<T>): Promise<T> {
        while (this.hasOperation(sessionId)) {
            const capability = this.currentCapability(sessionId);
            if (capability && this.isCurrentContext(sessionId, capability)) {
                throw new Error("Session rollover requires a settled operation");
            }
            await this.awaitSettlement(sessionId);
        }
        const { promise, resolve } = Promise.withResolvers<void>();
        this.currentManagedOperationSettlements.set(sessionId, promise);
        try {
            return await operation();
        } finally {
            this.currentManagedOperationSettlements.delete(sessionId);
            resolve();
        }
    }

    rejectManagedPublicMutation(
        hostedSession: import("../host.ts").HostedSession | null | undefined,
        operation: string,
        capability: import("../managed-operation.ts").ManagedOperationCapability | null = null,
    ) {
        if (!hostedSession?.getManagedMetadata?.()) return null;
        const currentCapability = this.currentManagedOperations.get(hostedSession.id) || null;
        if (currentCapability && currentCapability !== capability) {
            return { ok: false, error: "managed_operation_in_progress", operation };
        }
        if (capability && currentCapability === capability) return null;
        if (capability && !capability.settled && hostedSession.getManagedOperationCapability?.() === capability) {
            return null;
        }
        return { ok: false, error: "managed_operation_required", operation };
    }

    async runManagedStandaloneMutation<T>(
        sessionId: string,
        name: import("../managed-operation.ts").ManagedOperationName,
        operation: (
            session: import("../host.ts").HostedSession,
            capability: import("../managed-operation.ts").ManagedOperationCapability | null,
        ) => T | Promise<T>,
        options: { activateAgent?: boolean } = {},
    ): Promise<T | ManagedOperationFailure> {
        const session = this.services.sessionHost.getSession(sessionId);
        if (!session) return { ok: false, error: "not_found" };
        const managed = session.getManagedMetadata?.();
        const currentCapability = this.currentManagedOperations.get(sessionId) || null;
        if (currentCapability || this.currentManagedOperationSettlements.has(sessionId)) {
            const context = this.activeManagedOperation.getStore();
            if (
                currentCapability &&
                context?.runtime === this &&
                context.sessionId === sessionId &&
                context.capability === currentCapability
            ) {
                return await operation(session, currentCapability);
            }
            await this.awaitSettlement(sessionId);
            return await this.runManagedStandaloneMutation(sessionId, name, operation, options);
        }
        if (this.lifecycle.hasPendingProject(sessionId) && !managed) {
            return { ok: false, error: "managed_operation_in_progress" };
        }
        if (!managed) {
            return await operation(session, null);
        }
        return await this.runManagedOperation(
            sessionId,
            {
                name,
                options: {
                    emitBusyEvents: name !== "switch_agent",
                },
                activateAgent: options.activateAgent === true,
            },
            async ({ capability }) => await operation(session, capability),
        );
    }

    private trackWriter(session: HostedSession, runwieldSessionId: string, name: ManagedOperationName) {
        const writers = activeWriters.get(runwieldSessionId) ?? 0;
        activeWriters.set(runwieldSessionId, writers + 1);
        if (
            writers > 0 &&
            this.services.ownerProcessKind === "tui" &&
            ["prompt", "submit_user_turn", "local_shell"].includes(name)
        ) {
            this.events.emitSessionEvent(session.id, {
                type: RuntimeEventTypes.SYSTEM_STATUS,
                level: "warning",
                header: "RunWield",
                message:
                    "This Session is also running elsewhere. This turn starts independently and does not receive the other execution's changes.",
            });
        }
        return () => {
            const remaining = (activeWriters.get(runwieldSessionId) ?? 1) - 1;
            if (remaining > 0) activeWriters.set(runwieldSessionId, remaining);
            else activeWriters.delete(runwieldSessionId);
        };
    }

    private liveConnections = new Map<string, LiveSessionConnection>();

    getLiveTarget(sessionId: string) {
        return this.liveConnections.get(sessionId)?.target;
    }

    private async openLiveConnection(session: HostedSession, capability: Operation) {
        const events = this.events.beginLiveCapture(session.id);
        return await liveSession
            .open(this, session, capability, events)
            .then((connection) => {
                this.liveConnections.set(session.id, connection);
                return connection;
            })
            .catch((error) => {
                this.events.emitSessionEvent(session.id, {
                    type: RuntimeEventTypes.SYSTEM_STATUS,
                    level: "warning",
                    message: `Live attachment is unavailable: ${error instanceof Error ? error.message : String(error)}`,
                });
                return undefined;
            });
    }

    private async runRemoteManagedOperation<T>(
        sessionId: string,
        descriptor: import("../managed-operation.ts").ManagedOperationDescriptor,
        body: (context: {
            acceptedTurnId: string;
            hasPendingImages: boolean;
            capability: import("../managed-operation.ts").ManagedOperationCapability;
        }) => Promise<T>,
    ): Promise<T | import("./types.ts").ManagedOperationRunFailure> {
        const persistence = this.services.remotePersistence!;
        const session = this.services.sessionHost.getSession(sessionId)!;
        const { runwieldSessionId } = session.getManagedMetadata()!;
        if (this.currentManagedOperationSettlements.has(sessionId)) {
            return { ok: false, turns: 0, error: "managed_operation_in_progress" };
        }
        let settled = () => {};
        this.currentManagedOperationSettlements.set(
            sessionId,
            new Promise<void>((resolve) => {
                settled = resolve;
            }),
        );
        const options = descriptor.options || {};
        const busy = options.emitBusyEvents !== false;
        if (busy) this.events.beginBusyOperation(sessionId);
        let capability: import("../managed-operation.ts").ManagedOperationCapability | null = null;
        let cleanupTurnStart: (() => void) | undefined;
        const abort = new AbortController();
        let capabilitySettled = false;
        let connection: LiveSessionConnection | undefined;
        let outcome: LiveSessionOutcome = { status: "completed" };
        let saving = false;
        const untrackWriter = this.trackWriter(session, runwieldSessionId, descriptor.name);
        let finish: () => T;
        try {
            await persistence.recoverRollover(session);
            const managed = session.getManagedMetadata()!;
            const channel = persistence.open(session);
            const signal = AbortSignal.any([abort.signal, channel.bridge.signal]);
            capability = {
                runtimeSessionId: sessionId,
                runwieldSessionId: managed.runwieldSessionId,
                operationId: crypto.randomUUID(),
                get settled() {
                    return capabilitySettled;
                },
                signal,
                registerArtifact(options) {
                    this.assertLive();
                    return JSON.parse(channel.bridge.request("artifact", JSON.stringify(options)).contents);
                },
                stagePlanAssociation(entry) {
                    this.assertLive();
                    return JSON.parse(channel.bridge.request("plan-association", JSON.stringify(entry)).contents);
                },
                recordLastPlanReview(review) {
                    this.assertLive();
                    return JSON.parse(channel.bridge.request("plan-review", JSON.stringify(review)).contents);
                },
                getLastPlanReview() {
                    this.assertLive();
                    return persistence.records(session).lastPlanReview;
                },
                async readPlanReviewImages(source) {
                    this.assertLive();
                    const { sessionImageAttachments } = await import("../image-attachments.ts");
                    const manager = session.getRootSessionManager();
                    return sessionImageAttachments.readPlanReview(source, {
                        runwieldSessionId: managed.runwieldSessionId,
                        manager: isRuntimeRootSessionManager(manager) ? manager : undefined,
                    });
                },
                getCurrentSegmentKind() {
                    this.assertLive();
                    return JSON.parse(channel.bridge.request("segment").contents);
                },
                cancel() {
                    abort.abort();
                },
                assertLive() {
                    if (capabilitySettled) throw new Error("Managed operation capability is settled");
                    channel.bridge.assertHealthy();
                },
                settle() {
                    capabilitySettled = true;
                },
            };
            this.currentManagedOperations.set(sessionId, capability);
            session.setManagedOperationCapability(capability);
            if (options.initialTutorialContext !== undefined) {
                session.updateTutorialContext(
                    options.initialTutorialContext,
                    persistence.records(session).planAssociations,
                );
            }
            const releasedProjectRoot = await persistence.restoreWorkflowForOperation(session, managed);
            connection = await this.openLiveConnection(session, capability);
            const pending = session.getPendingManagedTurnIntent();
            const manager = channel.manager;
            const acceptedTurnId = options.turnId || crypto.randomUUID();
            const cleanup = options.onTurnStarted?.({ turnId: acceptedTurnId });
            if (typeof cleanup === "function") cleanupTurnStart = cleanup;
            const hasPendingImages = (options.initialImages || []).some((image) => !image.path && !image.ref);
            if (options.initialRequest !== undefined && descriptor.emitPromptEvents !== false && !hasPendingImages) {
                this.events.emitSessionEvent(sessionId, {
                    type: RuntimeEventTypes.USER_MESSAGE,
                    turnId: acceptedTurnId,
                    ...(options.generatedTask
                        ? {
                              origin: "background_task_result",
                              taskId: options.generatedTask.task_id,
                              receiptId: options.generatedTask.receiptId,
                          }
                        : {}),
                    text: options.initialRequest,
                    images: options.initialImages || [],
                });
                this.events.emitSessionEvent(sessionId, { type: RuntimeEventTypes.TURN_START, turnId: acceptedTurnId });
            }
            const executionRootConfiguration = resolvePersistedExecutionRootConfiguration(session);
            const requestedAgent =
                executionRootConfiguration?.agentName ||
                options.agentName ||
                pending.agentName ||
                (releasedProjectRoot ? await resolveResumeAgentName(manager, releasedProjectRoot) : undefined);
            const cwd = executionRootConfiguration?.cwd || releasedProjectRoot;
            const currentAgent = session.getRootAgentName();
            const preparedModelOverride =
                "preparedModelOverride" in options && typeof options.preparedModelOverride === "string"
                    ? options.preparedModelOverride
                    : undefined;
            if (
                descriptor.activateAgent !== false &&
                (!session.getRootAgentSession() ||
                    (requestedAgent && requestedAgent !== currentAgent) ||
                    (cwd && cwd !== session.rootAgentState.readSelection()?.cwd) ||
                    preparedModelOverride ||
                    pending.model ||
                    options.toolNames ||
                    options.customTools)
            ) {
                const agentName =
                    requestedAgent || currentAgent || (await resolveResumeAgentName(manager, releasedProjectRoot));
                const persistedManual = readPersistedManualModelState(manager, agentName);
                const model =
                    preparedModelOverride ||
                    (pending.model
                        ? pending.provider
                            ? `${pending.provider}/${pending.model}`
                            : pending.model
                        : persistedManual
                          ? persistedManual.provider
                              ? `${persistedManual.provider}/${persistedManual.model}`
                              : persistedManual.model
                          : resolvePersistedResumeModel(manager));
                const configuration = await resolvePersistedRootConfiguration(
                    agentName,
                    manager,
                    session.cwd,
                    session.getManagedMetadata()?.projectId,
                );
                await this.settings.activateSessionAgent(session, {
                    ...configuration,
                    agentName,
                    model,
                    toolNames: options.toolNames,
                    customTools: options.customTools || configuration.customTools,
                    usePairCheckpointTool: !options.customTools && executionRootConfiguration?.usePairCheckpointTool,
                    ...(cwd ? { cwd } : {}),
                    ...(executionRootConfiguration?.projectStateContext
                        ? { projectStateContext: executionRootConfiguration.projectStateContext }
                        : {}),
                    includeEditFallback: options.includeEditFallback,
                    thinkingLevelOverride:
                        pending.thinkingLevel || managed.thinkingLevel
                            ? normalizeThinkingLevel(pending.thinkingLevel || managed.thinkingLevel)
                            : undefined,
                    managedOperationCapability: capability,
                });
                if (pending.manualModel && pending.model) {
                    recordManualModelSelection(manager, pending.provider || "", pending.model);
                }
            }
            if (descriptor.activateAgent !== false) {
                if (pending.thinkingLevel) {
                    const thinking = normalizeThinkingLevel(pending.thinkingLevel);
                    session.setThinkingLevel(thinking);
                    manager.appendThinkingLevelChange(thinking);
                }
                session.consumePendingManagedTurnIntent();
            }
            const result = await this.activeManagedOperation.run({ runtime: this, sessionId, capability }, () =>
                body({ acceptedTurnId, hasPendingImages, capability: capability! }),
            );
            connection?.stopAcceptingCommands();
            saving = true;
            await connection?.drainSteering();
            channel.bridge.assertHealthy();
            this.queues.reconcileQueuedMessageSources(session);
            this.turns.reconcileBackgroundResultConsumption(session);
            persistence.refreshMetadata(session);
            outcome = liveResult(result, abort.signal.aborted || connection?.wasCanceled() === true);
            finish = () => result;
        } catch (error) {
            finish = () => {
                throw error;
            };
            try {
                outcome =
                    !saving && (abort.signal.aborted || connection?.wasCanceled())
                        ? { status: "canceled" }
                        : failedLiveOperation(error instanceof Error ? error : String(error));
            } catch (outcomeError) {
                finish = () => {
                    throw outcomeError;
                };
            }
        } finally {
            connection?.stopAcceptingCommands();
            try {
                await connection?.drainSteering();
                cleanupTurnStart?.();
            } catch (error) {
                outcome = failedLiveOperation(error instanceof Error ? error : String(error));
                // Report the cleanup failure after settlement, even if the operation also failed.
                finish = () => {
                    throw error;
                };
            } finally {
                capability?.settle();
                this.currentManagedOperations.delete(sessionId);
                this.currentManagedOperationSettlements.delete(sessionId);
                settled();
                if (!session.disposed) session.setManagedOperationCapability(null);
                if (busy) this.events.endBusyOperation(sessionId);
                this.events.endLiveCapture(sessionId);
                untrackWriter();
                this.liveConnections.delete(sessionId);
                await connection?.settle(outcome);
            }
        }
        return finish();
    }

    async hydrateSavedExecution(hosted: import("../host.ts").HostedSession) {
        if (hosted.getRootSessionManager()) return;
        const store = this.services.sessionStore;
        const managed = hosted.getManagedMetadata();
        if (!store || !managed) throw new Error("Saved Session metadata is unavailable");
        const segment = store
            .listSessionTranscriptSegments(managed.runwieldSessionId)
            .find((item) => item.segmentId === managed.currentSegmentId);
        if (!segment) throw new Error("Selected Session transcript is unavailable");
        const projectRoot = store.requireSessionProjectRoot(managed.projectId);
        const storage = sessionDirForCheckout(store.path, projectRoot);
        const managedProjectSessionDir = isPathInside(segment.transcriptPath, storage) ? storage : undefined;
        const currentPlanningBinding =
            segment.kind === "planning" &&
            managedProjectSessionDir !== undefined &&
            projects.inspect(hosted.cwd)?.id === managed.projectId;
        const { sessionManager } = await openPersistedRootSession({
            cwd: currentPlanningBinding ? hosted.cwd : segment.transcriptCwd,
            sessionId: segment.piSessionId,
            sessionPath: segment.transcriptPath,
            sessionDir: managedProjectSessionDir,
            managedProjectRoot: managedProjectSessionDir ? projectRoot : undefined,
            managedSegmentCwd: managedProjectSessionDir ? segment.transcriptCwd : undefined,
        });
        hosted.setRootSessionManager(sessionManager);
        hosted.lastSavedPlanReview = store.getLastPlanReview(managed.runwieldSessionId, managed.projectId);
        const releasedProjectRoot = await readPublishedSessionProjectRoot(hosted, store);
        if (releasedProjectRoot) rebindPublishedSessionProjectRoot(hosted, releasedProjectRoot);
        else await restoreExecutionWorkflow(hosted, { persist: false });
        hosted.replaceWorkflowContext(
            await reconcileLegacyCompletion(
                hosted.cwd,
                managed.projectId,
                hosted.getWorkflowContext(),
                readExecutionWorkflowSnapshot(sessionManager)?.workflow,
            ),
            {
                persist: false,
            },
        );
        const agentName = await resolveResumeAgentName(sessionManager, releasedProjectRoot);
        const manual = readPersistedManualModelState(sessionManager, agentName);
        const selection = manual ?? readPersistedModelState(sessionManager);
        if (manual) hosted.setActiveModelState(manual.model, manual.provider, true);
        const thinking = sessionManager.getBranch().findLast((entry) => entry.type === "thinking_level_change");
        if (thinking) hosted.setThinkingLevel(normalizeThinkingLevel(thinking.thinkingLevel));
        hosted.setManagedMetadata({ ...managed, activeAgent: agentName, ...selection });
    }

    async runManagedOperation<T>(
        sessionId: string,
        descriptor: import("../managed-operation.ts").ManagedOperationDescriptor,
        body: (context: {
            acceptedTurnId: string;
            hasPendingImages: boolean;
            capability: import("../managed-operation.ts").ManagedOperationCapability;
        }) => Promise<T>,
    ): Promise<T | import("./types.ts").ManagedOperationRunFailure> {
        const hosted = this.services.sessionHost.requireSession(sessionId);
        const managed = hosted.getManagedMetadata();
        if (!managed) throw new Error("Session is not managed");
        if (this.hasOperation(sessionId)) return { ok: false, turns: 0, error: "managed_operation_in_progress" };
        if (this.services.remotePersistence) return await this.runRemoteManagedOperation(sessionId, descriptor, body);
        const store = this.services.sessionStore;
        if (!store) throw new Error("Session store is unavailable");
        const operationId = crypto.randomUUID();
        const capability = new ManagedOperationCapability(hosted, store, operationId);
        this.currentManagedOperations.set(sessionId, capability);
        let settle = () => {};
        this.currentManagedOperationSettlements.set(
            sessionId,
            new Promise<void>((resolve) => {
                settle = resolve;
            }),
        );
        hosted.setManagedOperationCapability(capability);
        const options = descriptor.options || {};
        const busy = options.emitBusyEvents !== false;
        if (busy) this.events.beginBusyOperation(sessionId);
        let connection: LiveSessionConnection | undefined;
        let outcome: LiveSessionOutcome = { status: "completed" };
        let cleanupTurnStart: void | (() => void) = undefined;
        const untrackWriter = this.trackWriter(hosted, managed.runwieldSessionId, descriptor.name);
        let finish: () => T;
        try {
            await this.hydrateSavedExecution(hosted);
            connection = await this.openLiveConnection(hosted, capability);
            const acceptedTurnId = options.turnId || crypto.randomUUID();
            cleanupTurnStart = options.onTurnStarted?.({ turnId: acceptedTurnId });
            const hasPendingImages = (options.initialImages || []).some((image) => !image.path && !image.ref);
            if (options.initialRequest !== undefined && descriptor.emitPromptEvents !== false && !hasPendingImages) {
                this.events.emitSessionEvent(sessionId, {
                    type: RuntimeEventTypes.USER_MESSAGE,
                    turnId: acceptedTurnId,
                    ...(options.generatedTask
                        ? {
                              origin: "background_task_result",
                              taskId: options.generatedTask.task_id,
                              receiptId: options.generatedTask.receiptId,
                          }
                        : {}),
                    text: options.initialRequest,
                    images: options.initialImages || [],
                });
                this.events.emitSessionEvent(sessionId, { type: RuntimeEventTypes.TURN_START, turnId: acceptedTurnId });
            }
            const manager = hosted.getRootSessionManager();
            if (!isRuntimeRootSessionManager(manager)) throw new Error("Selected Session transcript is unavailable");
            if (options.initialTutorialContext !== undefined) {
                hosted.updateTutorialContext(
                    options.initialTutorialContext,
                    store.listSessionPlanAssociations(managed.runwieldSessionId, managed.projectId),
                );
            }
            const pending = hosted.getPendingManagedTurnIntent();
            const preparedModel =
                "preparedModelOverride" in options && typeof options.preparedModelOverride === "string"
                    ? options.preparedModelOverride
                    : undefined;
            const pendingModel = pending.model
                ? pending.provider
                    ? `${pending.provider}/${pending.model}`
                    : pending.model
                : undefined;
            const execution = resolvePersistedExecutionRootConfiguration(hosted);
            const currentAgent = hosted.getRootAgentName();
            const requestedAgent = execution?.agentName || options.agentName || pending.agentName;
            if (
                descriptor.activateAgent !== false &&
                (!hosted.getRootAgentSession() ||
                    (requestedAgent && requestedAgent !== currentAgent) ||
                    preparedModel ||
                    pendingModel ||
                    options.toolNames ||
                    options.customTools)
            ) {
                const resumeAgent = await resolveResumeAgentName(manager);
                const agentName = requestedAgent || currentAgent || resumeAgent;
                const persistedModel = readPersistedManualModelState(manager, agentName);
                const keepSavedThinkingLevel =
                    agentName === resumeAgent &&
                    manager.getBranch().some((entry) => entry.type === "thinking_level_change");
                const thinkingLevel =
                    pending.thinkingLevel ?? (keepSavedThinkingLevel ? hosted.getThinkingLevel() : undefined);
                const config = await resolvePersistedRootConfiguration(
                    agentName,
                    manager,
                    hosted.cwd,
                    managed.projectId,
                );
                if (pending.manualModel && pendingModel) {
                    const parsed = parseProviderModel(pendingModel);
                    recordManualModelSelection(
                        manager,
                        parsed.ok ? parsed.provider : "",
                        parsed.ok ? parsed.id : pendingModel,
                    );
                    hosted.setActiveModelState(pending.model || "", pending.provider || "", true);
                }
                await this.settings.activateSessionAgent(hosted, {
                    ...config,
                    ...execution,
                    agentName,
                    model:
                        preparedModel ||
                        pendingModel ||
                        (persistedModel
                            ? `${persistedModel.provider}/${persistedModel.model}`
                            : agentName === resumeAgent
                              ? resolvePersistedResumeModel(manager)
                              : undefined),
                    thinkingLevelOverride: thinkingLevel ? normalizeThinkingLevel(thinkingLevel) : undefined,
                    customTools: options.customTools || config.customTools,
                    toolNames: options.toolNames,
                    usePairCheckpointTool: !options.customTools && execution?.usePairCheckpointTool,
                    includeEditFallback: options.includeEditFallback,
                    managedOperationCapability: capability,
                });
                if (pending.model) manager.appendModelChange(pending.provider || "", pending.model);
            }
            if (descriptor.activateAgent !== false) {
                if (pending.thinkingLevel) {
                    const thinking = normalizeThinkingLevel(pending.thinkingLevel);
                    hosted.setThinkingLevel(thinking);
                    manager.appendThinkingLevelChange(thinking);
                }
                hosted.consumePendingManagedTurnIntent();
            }
            const result = await this.activeManagedOperation.run({ runtime: this, sessionId, capability }, () =>
                body({ acceptedTurnId, hasPendingImages, capability }),
            );
            connection?.stopAcceptingCommands();
            await connection?.drainSteering();
            this.queues.reconcileQueuedMessageSources(hosted);
            this.turns.reconcileBackgroundResultConsumption(hosted);
            outcome = liveResult(result, capability.signal.aborted || connection?.wasCanceled() === true);
            finish = () => result;
        } catch (error) {
            finish = () => {
                throw error;
            };
            try {
                outcome =
                    capability.signal.aborted || connection?.wasCanceled()
                        ? { status: "canceled" }
                        : failedLiveOperation(error instanceof Error ? error : String(error));
            } catch (outcomeError) {
                finish = () => {
                    throw outcomeError;
                };
            }
        } finally {
            connection?.stopAcceptingCommands();
            try {
                try {
                    await connection?.drainSteering();
                    const selected = hosted.getManagedMetadata();
                    if (selected && hosted.getRootSessionManager()) {
                        await syncTranscriptFileAndParent(selected.transcriptPath);
                        const manifest = store.readSessionManifest(selected.runwieldSessionId, selected.projectId);
                        const project = projects.byIdSync(selected.projectId);
                        if (manifest && project) {
                            const directory = projectSessionDirectory(project);
                            await linkSavedSessionPlans(manifest, manifestPath(directory, selected.runwieldSessionId));
                        }
                    }
                } finally {
                    cleanupTurnStart?.();
                }
            } catch (error) {
                outcome = failedLiveOperation(error instanceof Error ? error : String(error));
                // Report the cleanup failure after settlement, even if the operation also failed.
                finish = () => {
                    throw error;
                };
            } finally {
                capability.settle();
                if (!hosted.disposed) hosted.setManagedOperationCapability(null);
                this.currentManagedOperations.delete(sessionId);
                this.currentManagedOperationSettlements.delete(sessionId);
                settle();
                if (busy) this.events.endBusyOperation(sessionId);
                this.events.endLiveCapture(sessionId);
                untrackWriter();
                this.liveConnections.delete(sessionId);
                await connection?.settle(outcome);
            }
        }
        return finish();
    }
}
