import { catalogedSessionDirectory } from "./cataloged-directory.ts";
import { readManagedSessionName, readSessionDisplayName } from "../session-name.ts";
import type { CatalogedSession } from "@runwield/session-runtime/persistence";
import { createRootSessionManager, resolveCreatedRootSessionPath } from "@runwield/session-runtime/persistence/host";
import type { CloseSessionResult, CreatedSession } from "../contract.ts";
import { stat as fsStat } from "node:fs/promises";
import { agentRegistry } from "@runwield/agents";

import { RuntimeEventTypes, type SessionRuntimeEvent } from "../events.ts";
import { recordSegmentLineageEvidence } from "../workflow-context-session.ts";
import { isAbsolute } from "node:path";
import type { CreateSessionOptions } from "./types.ts";

import { isRuntimeRootSessionManager } from "./support.ts";

import type { RuntimeServices } from "./base.ts";
import type { RuntimeEvents } from "./events.ts";
import type { RuntimeQueues } from "./queues.ts";
import type { RuntimeManagedOperations } from "./managed-operations.ts";
import type { RuntimeReads } from "./reads.ts";
import type { RuntimeAgentSettings } from "./agent-settings.ts";
import type { RuntimeTurns } from "./turns.ts";

type RuntimeEventsDependency = Pick<
    RuntimeEvents,
    | "attachRuntimeEventSink"
    | "awaitBusyOperationSettlement"
    | "cleanupSession"
    | "emitSessionEvent"
    | "isBusy"
    | "replacePendingReplayEvents"
    | "subscribeSessionEvents"
>;
type RuntimeQueuesDependency = Pick<RuntimeQueues, "cleanupSession" | "clearQueuedMessagesInternal">;
type RuntimeManagedOperationsDependency = Pick<RuntimeManagedOperations, "awaitSettlement" | "hasOperation">;
type RuntimeReadsDependency = Pick<RuntimeReads, "getSessionSnapshot" | "listSessions">;
type RuntimeAgentSettingsDependency = Pick<
    RuntimeAgentSettings,
    "ensureSessionProjectForCwd" | "markPromptReadyAgent" | "refreshMcpTools" | "switchAgent"
>;
type RuntimeTurnsDependency = Pick<
    RuntimeTurns,
    | "awaitBackgroundSettlement"
    | "awaitSettlement"
    | "cancelSession"
    | "hasBackgroundWork"
    | "withdrawBackgroundSteering"
>;

interface ManagedSessionAdoptionOptions {
    launch?: import("../hosted-session.ts").PendingManagedTurnIntent;
    cwd?: string;
    session: Omit<CatalogedSession, "archivedAt" | "planAssociations">;
    name?: string | null;
    activeAgent?: string | null;
    model?: string | null;
    provider?: string | null;
    thinkingLevel?: string | null;
    workflowContext?: import("../events.ts").WorkflowContext | null;
    tutorialContext?: import("../tutorial-context-session.ts").TutorialContext | null;
}

export class RuntimeLifecycle {
    private events!: RuntimeEventsDependency;
    private queues!: RuntimeQueuesDependency;
    private managedOperations!: RuntimeManagedOperationsDependency;
    private reads!: RuntimeReadsDependency;
    private settings!: RuntimeAgentSettingsDependency;
    private turns!: RuntimeTurnsDependency;

    constructor(private readonly services: RuntimeServices) {}

    connect(
        events: RuntimeEventsDependency,
        queues: RuntimeQueuesDependency,
        managedOperations: RuntimeManagedOperationsDependency,
        reads: RuntimeReadsDependency,
        settings: RuntimeAgentSettingsDependency,
        turns: RuntimeTurnsDependency,
    ) {
        this.events = events;
        this.queues = queues;
        this.managedOperations = managedOperations;
        this.reads = reads;
        this.settings = settings;
        this.turns = turns;
    }
    private pendingManagedCreationProjects = new Map<string, { cwd: string; name?: string }>();

    hasPendingProject(sessionId: string) {
        return this.pendingManagedCreationProjects.has(sessionId);
    }

    getPendingProject(sessionId: string) {
        return this.pendingManagedCreationProjects.get(sessionId) || null;
    }

    setPendingProject(sessionId: string, project: { cwd: string; name?: string }) {
        this.pendingManagedCreationProjects.set(sessionId, project);
    }

    clearPendingProject(sessionId: string) {
        this.pendingManagedCreationProjects.delete(sessionId);
    }

    canArchiveSavedSessions(): boolean {
        return this.services.sessionStore !== null;
    }

    archiveSavedSession(persistedId: string): Promise<void> {
        return Promise.try(() => {
            const store = this.services.sessionStore;
            if (!store) throw new Error("Session Manager archive is blocked: session_store_unavailable");
            const session =
                store.getSessionById(persistedId) || store.findSessionByLocator({ piSessionId: persistedId });
            if (!session) return;
            const { runwieldSessionId, projectId } = session;
            store.archiveSession(runwieldSessionId, projectId);
        });
    }

    async closeSession(id: string): Promise<CloseSessionResult> {
        const hostedSession = this.services.sessionHost.getSession(id);
        if (
            hostedSession &&
            (this.managedOperations.hasOperation(hostedSession.id) || this.events.isBusy(hostedSession.id))
        ) {
            return this.closeSessionAfterActiveOperation(hostedSession.id);
        }
        if (hostedSession) this.queues.clearQueuedMessagesInternal(hostedSession, "session_closed");
        await this.services.remotePersistence?.discard(id);
        let closed = false;
        try {
            closed = await this.services.sessionHost.disposeSession(id);
        } catch {
            closed = Boolean(hostedSession?.disposed || !this.services.sessionHost.getSession(id));
        }
        if (closed) {
            this.events.emitSessionEvent(id, { type: RuntimeEventTypes.SESSION_CLOSED });
            this.events.cleanupSession(id);
            this.queues.cleanupSession(id);
            this.clearPendingProject(id);
        }
        return { ok: true, closed };
    }

    async closeSessionAfterActiveOperation(sessionId: string): Promise<CloseSessionResult> {
        await this.awaitManagedOperationSettlement(sessionId);
        await this.events.awaitBusyOperationSettlement(sessionId);
        return this.closeSession(sessionId);
    }

    async awaitManagedOperationSettlement(sessionId: string) {
        await this.managedOperations.awaitSettlement(sessionId);
    }

    async closeSessionWhenIdle(sessionId: string) {
        const session = this.services.sessionHost.getSession(sessionId);
        if (!session) return { ok: true, closed: false };
        const stoppedTasks = session.backgroundTasks.cancelAllAndSuppress();
        if (session.isTurnActive()) {
            this.turns.cancelSession(session.id);
            await this.turns.awaitSettlement(session.id);
        }
        await stoppedTasks;
        await this.awaitManagedOperationSettlement(session.id);
        await this.events.awaitBusyOperationSettlement(session.id);
        return await this.closeSession(session.id);
    }

    async closeAllSessions() {
        const sessions = this.reads.listSessions();
        try {
            for (const session of sessions) {
                try {
                    const hostedSession = this.services.sessionHost.getSession(session.id);
                    if (hostedSession) this.turns.cancelSession(hostedSession.id);
                } catch {
                    // Shutdown cleanup is best effort.
                }
            }
            for (const session of sessions) await this.closeSession(session.id);
            return { ok: true, closed: sessions.length };
        } finally {
            this.services.sessionStoreOwner.closeOwned();
        }
    }

    async closeAllSessionsWhenIdle() {
        const sessions = this.reads.listSessions();
        try {
            await Promise.all(sessions.map((session) => this.closeSessionWhenIdle(session.id)));
            return { ok: true, closed: sessions.length };
        } finally {
            this.services.sessionStoreOwner.closeOwned();
        }
    }

    async closeAllSessionsAfterDrain(waitForTransport?: Promise<void>) {
        let closed = 0;
        try {
            const stopped = this.services.sessionHost.stopRecurringTimersForDrain();
            await Promise.all(
                stopped.flatMap(({ session, taskIds }) =>
                    taskIds.map((taskId) => this.turns.withdrawBackgroundSteering(session, taskId)),
                ),
            );
            await waitForTransport;
            // A turn can replace its Session while the host is draining.
            for (let sessions = this.reads.listSessions(); sessions.length; sessions = this.reads.listSessions()) {
                const results = await Promise.all(
                    sessions.map(async ({ id }) => {
                        do {
                            await this.turns.awaitSettlement(id);
                            await this.managedOperations.awaitSettlement(id);
                            await this.events.awaitBusyOperationSettlement(id);
                            await this.turns.awaitBackgroundSettlement(id);
                        } while (
                            this.managedOperations.hasOperation(id) ||
                            this.events.isBusy(id) ||
                            this.services.sessionHost.getSession(id)?.isTurnActive() ||
                            this.turns.hasBackgroundWork(id)
                        );
                        return this.closeSession(id);
                    }),
                );
                closed += results.filter((result) => result.closed).length;
            }
            return { ok: true, closed };
        } finally {
            this.services.sessionStoreOwner.closeOwned();
        }
    }

    async prepareDeferredManagedCreation(hostedSession: import("../host.ts").HostedSession) {
        const pendingProject = this.pendingManagedCreationProjects.get(hostedSession.id);
        if (!pendingProject) return null;
        this.services.sessionStoreOwner.ensure();
        const managedProject = this.settings.ensureSessionProjectForCwd(pendingProject.cwd);
        if (!managedProject) throw new Error("Session Manager create is blocked: project_identity_unavailable");
        const existingSessionManager = hostedSession.getRootSessionManager();
        let sessionManager = existingSessionManager ? existingSessionManager : null;
        let createdSessionManager = false;
        try {
            if (!sessionManager) {
                sessionManager = await createRootSessionManager("new", hostedSession.cwd);
                hostedSession.setRootSessionManager(sessionManager);
                createdSessionManager = true;
            }
            if (!isRuntimeRootSessionManager(sessionManager)) throw new Error("The Session could not be opened");
            if (pendingProject.name && sessionManager.getSessionName?.() !== pendingProject.name) {
                sessionManager.appendSessionInfo?.(pendingProject.name);
            }
            const piSessionId = sessionManager.getSessionId?.();
            if (!piSessionId) throw new Error("The Session could not be persisted");
            const transcriptPath = await this.resolveCreatedSessionPath(hostedSession.cwd, sessionManager);
            const managed = await this.catalogNewSession(
                hostedSession,
                managedProject.projectId,
                piSessionId,
                transcriptPath,
                pendingProject.name,
            );
            this.clearPendingProject(hostedSession.id);
            return managed;
        } catch (error) {
            if (createdSessionManager) {
                await sessionManager?.dispose?.();
                hostedSession.setRootSessionManager(null);
            }
            throw error;
        }
    }

    async materializeDeferredWorkflowSession(hostedSession: import("../host.ts").HostedSession) {
        if (!this.pendingManagedCreationProjects.has(hostedSession.id)) return;
        await this.materializeDeferredManagedShell(hostedSession);
    }

    async materializeDeferredManagedShell(hostedSession: import("../host.ts").HostedSession) {
        if (this.services.remotePersistence) {
            const pending = this.pendingManagedCreationProjects.get(hostedSession.id);
            if (!pending) return hostedSession.getManagedMetadata();
            const managed = await this.services.remotePersistence.create(hostedSession, pending.name);
            this.pendingManagedCreationProjects.delete(hostedSession.id);
            return managed;
        }
        return (await this.prepareDeferredManagedCreation(hostedSession)) ?? hostedSession.getManagedMetadata();
    }

    private async catalogNewSession(
        hostedSession: import("../host.ts").HostedSession,
        projectId: string,
        piSessionId: string,
        transcriptPath: string,
        name?: string,
    ) {
        const store = this.services.sessionStoreOwner.ensure();
        const session = await store.ensureSessionCatalogRecord({
            projectId,
            piSessionId,
            transcriptPath,
            transcriptCwd: hostedSession.cwd,
            source: "created",
        });
        const segment = store.getCurrentSessionSegment(session.runwieldSessionId);
        if (!segment) throw new Error("Saved Session transcript is unavailable");
        recordSegmentLineageEvidence(hostedSession.getRootSessionManager()!, {
            segmentId: segment.segmentId,
            runwieldSessionId: session.runwieldSessionId,
            parentSegmentId: null,
            parentPiSessionId: null,
            lineageGroupKey: segment.segmentId,
            kind: "planning",
        });
        const managed = {
            runwieldSessionId: session.runwieldSessionId,
            projectId: session.projectId,
            piSessionId,
            transcriptPath,
            currentSegmentId: segment.segmentId,
            launchCwd: segment.transcriptCwd,
            activeAgent: null,
            workflowContext: null,
            tutorialContext: null,
        };
        hostedSession.setManagedMetadata(managed);
        hostedSession.setSessionName(name ?? null);
        return managed;
    }

    async ensureCreatedSessionTranscriptFile(
        sessionManager: import("../host.ts").MinimalSessionManagerLike,
        transcriptPath: string,
    ) {
        try {
            const stat = await fsStat(transcriptPath);
            if (stat.isFile()) return;
        } catch (error) {
            if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
        }
        const rewriteFile = Reflect.get(sessionManager, "_rewriteFile");
        if (typeof rewriteFile !== "function") {
            throw new Error(`Created Session transcript was not persisted: ${transcriptPath}`);
        }
        rewriteFile.call(sessionManager);
        if ("flushed" in sessionManager) Reflect.set(sessionManager, "flushed", true);
        const stat = await fsStat(transcriptPath);
        if (!stat.isFile()) throw new Error(`Created Session transcript was not persisted: ${transcriptPath}`);
    }

    async resolveCreatedSessionPath(cwd: string, sessionManager: import("../host.ts").MinimalSessionManagerLike) {
        return await resolveCreatedRootSessionPath(cwd, sessionManager);
    }

    adoptManagedSession(options: ManagedSessionAdoptionOptions) {
        return this.adoptSavedSession(options);
    }

    adoptResumedSession(
        options: ManagedSessionAdoptionOptions,
        selected: import("../persistence.ts").SessionTranscriptSegment,
        verifiedCwd: string,
        launchCwd: string,
    ) {
        return this.adoptSavedSession(options, { segment: selected, cwd: verifiedCwd, launchCwd });
    }

    private adoptSavedSession(
        options: ManagedSessionAdoptionOptions,
        resumed?: {
            segment: import("../persistence.ts").SessionTranscriptSegment;
            cwd: string;
            launchCwd: string;
        },
    ) {
        const cataloged = options?.session;
        if (!cataloged) throw new Error("SessionRuntime.adoptManagedSession requires a cataloged Session");
        const store = this.services.sessionStore;
        const manifest = store?.readSessionManifest(cataloged.runwieldSessionId, cataloged.projectId);
        const currentSegment =
            resumed?.segment ?? manifest?.segments.find(({ segmentId }) => segmentId === manifest.currentSegmentId);
        const name =
            (store && manifest && readManagedSessionName(store, manifest.segments)) ??
            readSessionDisplayName([options.name]);
        const hostedSession = this.services.sessionHost.createSession({
            id: crypto.randomUUID(),
            cwd: resumed?.cwd ?? catalogedSessionDirectory(this.services.sessionStore, cataloged, options.cwd),
            sessionManager: null,
            managed: {
                runwieldSessionId: cataloged.runwieldSessionId,
                projectId: cataloged.projectId,
                piSessionId: currentSegment?.piSessionId ?? cataloged.piSessionId,
                transcriptPath: currentSegment?.transcriptPath ?? cataloged.transcriptPath,
                currentSegmentId: currentSegment?.segmentId || "",
                launchCwd: resumed?.launchCwd ?? manifest?.transcriptCwd,
                activeAgent: options.activeAgent ?? null,
                model: options.model ?? null,
                provider: options.provider ?? null,
                thinkingLevel: options.thinkingLevel ?? null,
                workflowContext: options.workflowContext ?? null,
                tutorialContext: options.tutorialContext ?? null,
            },
        });
        hostedSession.setSessionName(name);
        if (options.launch) hostedSession.mergePendingManagedTurnIntent(options.launch);
        this.events.attachRuntimeEventSink(hostedSession);
        this.events.emitSessionEvent(hostedSession.id, {
            type: RuntimeEventTypes.SESSION_LOADED,
            cwd: hostedSession.cwd,
            _meta: { managed: true, runwieldSessionId: cataloged.runwieldSessionId },
        });
        return { sessionId: hostedSession.id, cwd: hostedSession.cwd, runwieldSessionId: cataloged.runwieldSessionId };
    }

    async createSession(options: CreateSessionOptions): Promise<CreatedSession> {
        if (!options?.cwd || !isAbsolute(options.cwd)) {
            throw new Error("SessionRuntime.createSession requires an absolute cwd");
        }
        const deferPersistence =
            options.deferPersistenceUntilFirstMessage === true || Boolean(this.services.remotePersistence);
        const created = await this.createSessionShell(options.cwd, deferPersistence);
        const { agentName: requestedAgentName, mcpServers, selectDefaultAgent } = options;
        const agentName = requestedAgentName ?? (selectDefaultAgent ? agentRegistry.ids.primary.ROUTER : undefined);
        if (!agentName && !mcpServers) return created;
        const hostedSession = this.services.sessionHost.requireSession(created.sessionId);
        const setupEvents: SessionRuntimeEvent[] = [];
        const unsubscribe = this.events.subscribeSessionEvents(hostedSession.id, (event) => {
            if (event.type === RuntimeEventTypes.SYSTEM_STATUS) setupEvents.push(event);
        });
        try {
            if (mcpServers) hostedSession.setMcpRequestServers(mcpServers);
            if (!agentName) return created;
            if (deferPersistence) {
                const mcpIntegration = await this.settings.refreshMcpTools(hostedSession, mcpServers);
                if (mcpIntegration) await hostedSession.setMcpIntegration(mcpIntegration);
            }
            const activated = deferPersistence
                ? this.settings.markPromptReadyAgent(hostedSession.id, { agentName })
                : await this.settings.switchAgent(hostedSession.id, { agentName, mcpServers });
            if (!activated.ok) throw new Error(activated.error || "The Session could not start");
            if (setupEvents.length) this.events.replacePendingReplayEvents(hostedSession.id, setupEvents);
            if (deferPersistence && requestedAgentName)
                hostedSession.mergePendingManagedTurnIntent({ agentName: requestedAgentName });
            return created;
        } catch (error) {
            await this.closeSession(hostedSession.id);
            throw error;
        } finally {
            unsubscribe();
        }
    }

    private async createSessionShell(cwd: string, deferPersistence: boolean): Promise<CreatedSession> {
        const ownerCoordinationStore = this.services.sessionStore;
        if (!ownerCoordinationStore && !deferPersistence) {
            throw new Error("Session Manager access is blocked: session_store_unavailable");
        }
        const managedProject = deferPersistence ? null : this.settings.ensureSessionProjectForCwd(cwd);
        if (!deferPersistence && !managedProject) {
            throw new Error("Session Manager create is blocked: project_identity_unavailable");
        }
        const sessionManager = deferPersistence ? null : await createRootSessionManager("new", cwd);
        const hostedSession = this.services.sessionHost.createSession({ id: crypto.randomUUID(), sessionManager, cwd });
        if (deferPersistence) {
            this.pendingManagedCreationProjects.set(hostedSession.id, { cwd });
        } else if (managedProject && sessionManager) {
            try {
                await this.catalogNewSession(
                    hostedSession,
                    managedProject.projectId,
                    sessionManager.getSessionId(),
                    await this.resolveCreatedSessionPath(cwd, sessionManager),
                );
            } catch (error) {
                await this.services.sessionHost.disposeSession(hostedSession.id);
                throw error;
            }
        }
        this.events.attachRuntimeEventSink(hostedSession);
        this.events.emitSessionEvent(hostedSession.id, {
            type: RuntimeEventTypes.SESSION_CREATED,
            cwd: hostedSession.cwd,
        });
        return {
            sessionId: hostedSession.id,
            cwd: hostedSession.cwd,
            sessionManagerId: sessionManager?.getSessionId?.() || null,
            startedAt: sessionManager?.getHeader?.()?.timestamp || new Date().toISOString(),
        };
    }

    async materializePromptReadySession(sessionId: string) {
        const hostedSession = this.services.sessionHost.getSession(sessionId);
        if (!hostedSession) {
            throw new Error("SessionRuntime.materializePromptReadySession: session not found");
        }
        if (!this.pendingManagedCreationProjects.has(sessionId)) {
            throw new Error("SessionRuntime.materializePromptReadySession: session is not an unpersisted new shell");
        }
        const managed = await this.materializeDeferredManagedShell(hostedSession);
        const snapshot = this.reads.getSessionSnapshot(sessionId);
        if (!managed || !snapshot?.sessionManagerId) {
            throw new Error("SessionRuntime.materializePromptReadySession: session could not be persisted");
        }
        return snapshot;
    }
}
