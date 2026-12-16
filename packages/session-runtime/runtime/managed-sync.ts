import { RuntimeEventTypes } from "../events.ts";
import { captureTranscriptEvidence, toProjectionFailure } from "../session-transcript-projection.ts";
import { projectAggregateTranscript } from "../session-transcript-manifest.ts";
import { dirname } from "node:path";
import { normalizeTutorialContext } from "../tutorial-context-session.ts";
import { normalizeWorkflowContext, type WorkflowContext } from "../workflow-context-session.ts";
import { reconcileLegacyCompletion } from "../workflow-context-recovery.ts";
import { readCommittedExecutionWorkflow } from "./cataloged-checkout.ts";

import {
    isSameManagedSyncState,
    readPublishedSessionProjectRoot,
    rebindPublishedSessionProjectRoot,
} from "./support.ts";
import type { ManagedSyncOptions } from "./types.ts";

import type { RuntimeServices } from "./base.ts";
import type { RuntimeEvents } from "./events.ts";

type RuntimeEventsDependency = Pick<RuntimeEvents, "emitSessionEvent" | "emitCommandCatalogChanged">;

export class RuntimeManagedSync {
    private events!: RuntimeEventsDependency;

    constructor(private readonly services: RuntimeServices) {}

    connect(events: RuntimeEventsDependency) {
        this.events = events;
    }
    async synchronizeManagedSession(sessionId: string, options: ManagedSyncOptions = {}) {
        const hostedSession = this.services.sessionHost.getSession(sessionId);
        if (!hostedSession) throw new Error("SessionRuntime.synchronizeManagedSession: session not found");
        const initialManaged = hostedSession.getManagedMetadata?.() || null;
        if (!initialManaged) return { ok: true, managed: false, events: [] };
        if (this.services.remotePersistence) {
            if (!hostedSession.getRootSessionManager()) {
                const beforeCwd = hostedSession.getActiveExecutionCwd();
                await this.services.remotePersistence.synchronize(hostedSession);
                if (
                    options.emitEvents !== false &&
                    (beforeCwd !== hostedSession.getActiveExecutionCwd() ||
                        initialManaged.currentSegmentId !== hostedSession.getManagedMetadata()?.currentSegmentId)
                )
                    await this.events.emitCommandCatalogChanged(sessionId, hostedSession);
            }
            return { ok: true, managed: true, events: [], state: hostedSession.getManagedMetadata()?.syncState };
        }
        let managed = initialManaged;
        if (hostedSession.getRootSessionManager()) return { ok: true, managed: true, dormant: false, events: [] };
        const store = this.services.sessionStore;
        if (!store) throw new Error("Session coordination is unavailable");
        const active = hostedSession.getActiveExecutionWorkflow();
        const publishedProjectRoot = await readPublishedSessionProjectRoot(hostedSession, this.services.sessionStore);
        if (!hostedSession.getRootSessionManager() && hostedSession.getActiveExecutionWorkflow() === active)
            rebindPublishedSessionProjectRoot(hostedSession, publishedProjectRoot);
        const emitEvents = options.emitEvents !== false;
        const emitSyncState = (state: NonNullable<import("../host.ts").ManagedSessionMetadata["syncState"]>) => {
            const previousState = managed.syncState;
            hostedSession.setManagedMetadata({ ...managed, syncState: state });
            managed = hostedSession.getManagedMetadata?.() || managed;
            if (!isSameManagedSyncState(previousState, state)) {
                this.events.emitSessionEvent(sessionId, state);
            }
        };
        const sanitizedSurface = (processKind: string | null) => {
            if (processKind === "workspace" || processKind === "tui" || processKind === "acp") return processKind;
            return "unknown";
        };
        let activationState = this.services.sessionStore.inspectSessionActivation(managed.runwieldSessionId);
        if (
            ["uncertain", "reconcile_required"].includes(activationState.activation?.state || "") ||
            (!activationState.generation && activationState.activation?.state === "uninitialized")
        ) {
            await this.ensureInitialSessionGeneration(managed.runwieldSessionId);
            activationState = this.services.sessionStore.inspectSessionActivation(managed.runwieldSessionId);
        }
        const latestGeneration = activationState.generation?.generation ?? null;
        const currentLocalGeneration = managed.acknowledgedGeneration ?? managed.generation ?? null;
        const managedAlreadyCurrent =
            !options.replayFromStart &&
            latestGeneration === currentLocalGeneration &&
            !managed.acknowledgedEventId &&
            !Number.isInteger(managed.acknowledgedEventOrdinal) &&
            managed.syncState?.status === "current" &&
            managed.syncState.localGeneration === currentLocalGeneration &&
            managed.syncState.latestGeneration === latestGeneration;
        const activeOwnerKind = activationState.activation?.ownerProcessKind || null;
        const activeOwnerInstanceId = activationState.activation?.ownerInstanceId || null;
        const activeElsewhere = Boolean(
            activationState.activation?.state === "active" &&
            activeOwnerInstanceId &&
            activeOwnerInstanceId !== this.services.ownerInstanceId,
        );
        const owningSurfaceKind = activeElsewhere ? sanitizedSurface(activeOwnerKind) : undefined;
        const reconcileCompletion = async (savedContext: WorkflowContext | null) => {
            if (
                activeElsewhere ||
                !savedContext?.planId ||
                savedContext.validationProgress ||
                savedContext.status === "verified" ||
                savedContext.status === "user_verified"
            )
                return savedContext;
            const manifest = store.readSessionManifest(managed.runwieldSessionId, managed.projectId);
            if (!manifest?.generation || manifest.generation.generation !== latestGeneration) return savedContext;
            const segment = manifest.segments.find(
                ({ segmentId }) => segmentId === manifest.generation?.currentSegmentId,
            );
            if (!segment) return savedContext;
            try {
                const workflow = await readCommittedExecutionWorkflow(manifest, segment);
                return await reconcileLegacyCompletion(hostedSession.cwd, manifest.projectId, savedContext, workflow);
            } catch {
                return savedContext;
            }
        };
        if (!activeElsewhere && latestGeneration === currentLocalGeneration) {
            const savedContext = managed.workflowContext ?? null;
            const workflowContext = await reconcileCompletion(savedContext);
            if (workflowContext !== savedContext) {
                managed = { ...managed, workflowContext };
                hostedSession.setManagedMetadata(managed);
                hostedSession.replaceWorkflowContext(workflowContext, { persist: false });
            }
        }
        if (
            activationState.activation?.state === "uncertain" ||
            activationState.activation?.state === "reconcile_required"
        ) {
            const state: NonNullable<import("../host.ts").ManagedSessionMetadata["syncState"]> = {
                type: RuntimeEventTypes.MANAGED_SYNC_STATE_CHANGED,
                status: "blocked",
                localGeneration: currentLocalGeneration,
                latestGeneration,
                message: activationState.activation.blockedReason || activationState.activation.state,
            };
            emitSyncState(state);
            return { ok: false, error: activationState.activation.state, state };
        }
        if (!activationState.generation) {
            const state: NonNullable<import("../host.ts").ManagedSessionMetadata["syncState"]> = {
                type: RuntimeEventTypes.MANAGED_SYNC_STATE_CHANGED,
                status: activeElsewhere ? "active_elsewhere" : "current",
                localGeneration: currentLocalGeneration,
                latestGeneration,
                ...(owningSurfaceKind ? { owningSurfaceKind } : {}),
            };
            emitSyncState(state);
            return { ok: true, events: [], state };
        }
        if (
            !options.replayFromStart &&
            latestGeneration === currentLocalGeneration &&
            (managed.acknowledgedEventId ||
                Number.isInteger(managed.acknowledgedEventOrdinal) ||
                latestGeneration === null)
        ) {
            const state: NonNullable<import("../host.ts").ManagedSessionMetadata["syncState"]> = {
                type: RuntimeEventTypes.MANAGED_SYNC_STATE_CHANGED,
                status: activeElsewhere ? "active_elsewhere" : "current",
                localGeneration: currentLocalGeneration,
                latestGeneration,
                ...(owningSurfaceKind ? { owningSurfaceKind } : {}),
            };
            emitSyncState(state);
            if (emitEvents && !activeElsewhere && initialManaged.syncState?.status === "active_elsewhere") {
                await this.events.emitCommandCatalogChanged(sessionId, hostedSession);
            }
            return { ok: true, events: [], state };
        }
        if (!managedAlreadyCurrent) {
            emitSyncState({
                type: RuntimeEventTypes.MANAGED_SYNC_STATE_CHANGED,
                status: "syncing",
                localGeneration: currentLocalGeneration,
                latestGeneration,
                ...(owningSurfaceKind ? { owningSurfaceKind } : {}),
            });
        }
        try {
            const events = [];
            const segments = this.services.sessionStore.listSessionTranscriptSegments(managed.runwieldSessionId);
            const segment = segments.find(
                (segment) => segment.segmentId === activationState.generation?.currentSegmentId,
            );
            if (!segment) throw new Error("Committed generation current segment is absent from manifest");
            let projected;
            let cursorEventId = options.replayFromStart ? null : managed.acknowledgedEventId || null;
            let cursorEventOrdinal = options.replayFromStart
                ? null
                : Number.isInteger(managed.acknowledgedEventOrdinal)
                  ? managed.acknowledgedEventOrdinal
                  : null;
            do {
                projected = await projectAggregateTranscript({
                    cwd: hostedSession.cwd,
                    sessionDir: dirname(managed.transcriptPath),
                    runwieldSessionId: managed.runwieldSessionId,
                    runtimeSessionId: sessionId,
                    generation: activationState.generation,
                    segments,
                    cursorEventId,
                    cursorEventOrdinal,
                    limit: options.limit,
                });
                if (!projected.ok) throw new Error(projected.message);
                events.push(...(projected.events || []));
                cursorEventId = projected.nextCursor || cursorEventId;
                cursorEventOrdinal = Number.isInteger(projected.nextCursorOrdinal)
                    ? projected.nextCursorOrdinal
                    : cursorEventOrdinal;
            } while (!projected.complete);
            const summary = projected.snapshot;
            const savedContext = normalizeWorkflowContext(summary.workflowContext) ?? managed.workflowContext ?? null;
            const workflowContext = await reconcileCompletion(savedContext);
            hostedSession.replaceWorkflowContext(workflowContext, { persist: false });
            const previousSyncState = managed.syncState;
            const nextMetadata: import("../host.ts").ManagedSessionMetadata = {
                ...managed,
                generation: projected.generation,
                currentSegmentId: segment.segmentId,
                transcriptPath: segment.transcriptPath,
                piSessionId: segment.piSessionId,
                acknowledgedGeneration: projected.generation,
                acknowledgedEventId: projected.nextCursor,
                acknowledgedEventOrdinal: projected.nextCursorOrdinal,
                committedSummary: summary,
                name: typeof summary.name === "string" ? summary.name : (managed.name ?? null),
                activeAgent:
                    typeof summary.activeAgent === "string" ? summary.activeAgent : (managed.activeAgent ?? null),
                model: typeof summary.model === "string" ? summary.model : (managed.model ?? null),
                provider: typeof summary.provider === "string" ? summary.provider : (managed.provider ?? null),
                thinkingLevel:
                    typeof summary.thinkingLevel === "string" ? summary.thinkingLevel : (managed.thinkingLevel ?? null),
                workflowContext,
                tutorialContext: normalizeTutorialContext(summary.tutorialContext) ?? managed.tutorialContext ?? null,
                syncState: {
                    type: RuntimeEventTypes.MANAGED_SYNC_STATE_CHANGED,
                    status: activeElsewhere ? "active_elsewhere" : "current",
                    localGeneration: projected.generation,
                    latestGeneration,
                    ...(owningSurfaceKind ? { owningSurfaceKind } : {}),
                },
            };
            hostedSession.setManagedMetadata(nextMetadata);
            managed = hostedSession.getManagedMetadata?.() || nextMetadata;
            if (emitEvents) {
                for (const event of events) this.events.emitSessionEvent(sessionId, event);
                if (summary.name) {
                    this.events.emitSessionEvent(sessionId, {
                        type: RuntimeEventTypes.SESSION_RENAMED,
                        name: summary.name,
                    });
                }
            }
            if (managed.syncState && !isSameManagedSyncState(previousSyncState, managed.syncState)) {
                this.events.emitSessionEvent(sessionId, managed.syncState);
            }
            if (
                emitEvents &&
                (projected.generation !== currentLocalGeneration ||
                    (!activeElsewhere && initialManaged.syncState?.status === "active_elsewhere"))
            ) {
                await this.events.emitCommandCatalogChanged(sessionId, hostedSession);
            }
            return { ok: true, events, state: managed.syncState || null, snapshot: summary };
        } catch (error) {
            const failure = toProjectionFailure(error instanceof Error ? error : String(error));
            const state: NonNullable<import("../host.ts").ManagedSessionMetadata["syncState"]> = {
                type: RuntimeEventTypes.MANAGED_SYNC_STATE_CHANGED,
                status: "degraded",
                localGeneration: currentLocalGeneration,
                latestGeneration,
                message: failure.message,
            };
            emitSyncState(state);
            return { ok: false, error: failure.code, state };
        }
    }

    async ensureInitialSessionGeneration(runwieldSessionId: string) {
        if (!this.services.sessionStore) throw new Error("Session coordination is unavailable");
        const session = this.services.sessionStore.getSessionById(runwieldSessionId);
        if (!session) throw new Error("Session identity is unavailable");
        const state = this.services.sessionStore.inspectSessionActivation(runwieldSessionId);
        const needsRecovery = ["uncertain", "reconcile_required"].includes(state.activation?.state || "");
        if (state.generation && !needsRecovery) return state;
        const segment = this.services.sessionStore.getCurrentSessionSegment(runwieldSessionId);
        if (!segment) throw new Error("The Session transcript is unavailable");
        const evidence = await captureTranscriptEvidence({
            transcriptPath: segment.transcriptPath,
            transcriptCwd: segment.transcriptCwd,
        });
        if (needsRecovery) {
            return this.services.sessionStore.recoverLocalSessionControl({
                runwieldSessionId,
                projectId: session.projectId,
                expectedFence: state.activation?.fence ?? 0,
                expectedGeneration: state.generation?.generation ?? null,
                expectedCurrentSegmentId: segment.segmentId,
                ownerInstanceId: this.services.ownerInstanceId,
                ownerProcessKind: this.services.ownerProcessKind,
                transcriptEvidence: {
                    byteLength: evidence.byteLength,
                    terminalEntryId: evidence.terminalEntryId,
                    digestHex: evidence.digestHex,
                    currentSegmentId: segment.segmentId,
                },
            });
        }
        if (state.activation?.state !== "uninitialized") {
            throw new Error("The Session's initial transcript state is unavailable");
        }
        let proof = this.services.sessionStore.acquireSessionActivation({
            runwieldSessionId,
            projectId: session.projectId,
            ownerInstanceId: this.services.ownerInstanceId,
            ownerProcessKind: this.services.ownerProcessKind,
            expectedGeneration: null,
            expectedCurrentSegmentId: segment.segmentId,
            phase: "bootstrap",
        });
        try {
            proof = this.services.sessionStore.changeSessionActivationPhase(proof, "checkpointing");
            return await this.services.sessionStore.publishLocalSessionGeneration(proof, {
                generation: 0,
                byteLength: evidence.byteLength,
                terminalEntryId: evidence.terminalEntryId,
                digestHex: evidence.digestHex,
                currentSegmentId: segment.segmentId,
            });
        } catch (error) {
            try {
                this.services.sessionStore.markSessionReconcileRequiredWithProof(proof, {
                    reason: error instanceof Error ? error.message : String(error),
                });
            } catch {
                // A failed publication may already have released the writer.
            }
            throw error;
        }
    }
}
