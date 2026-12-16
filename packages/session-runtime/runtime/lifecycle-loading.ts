import { catalogedTranscriptCheckout } from "./cataloged-checkout.ts";
import { approvalHash, openPlanStore, planRevision, type PlanWriter } from "@runwield/plan-store";
import { executionRoles } from "@runwield/workflow/decisions";
import { findLatestSavedSession } from "../persistence/local-root-session.ts";
import { currentResumeSegment, SESSION_CHECKOUT_UNAVAILABLE } from "../persistence/session-checkout.ts";
import { sessionDirForCheckout } from "../persistence/file-session-storage.ts";
import type { ResumedSession, SetInteractionAdapterResult } from "../contract.ts";
import { isRemovedAgyProvider } from "@runwield/pi-ai/models";
import { parseProviderModel } from "@runwield/pi-ai";
import {
    readPersistedManualModelState,
    readPersistedModelState,
    resolveResumeAgentName,
} from "../session-agent-selection.ts";
import {
    classifyRootSessionLocator,
    getRootSessionBranchEntries,
    isPathInside,
    listPersistedRootSessions,
    openPersistedRootSession,
} from "@runwield/session-runtime/persistence/host";
import { createSessionRuntimeEvent, RuntimeEventTypes } from "../events.ts";
import { createReplayEvents as createProjectedReplayEvents } from "../session-transcript-projection.ts";
import { emitSystemStatus } from "../event-publication.ts";
import { recordHostedPlanReviewSubmission, requestHostedSessionInteraction } from "../interaction-broker.ts";

import { recordSegmentLineageEvidence } from "../workflow-context-session.ts";
import { isAbsolute } from "node:path";

import { isRuntimeRootSessionManager } from "./support.ts";
import type { ResumeSessionOptions } from "./types.ts";

import type { HostedSession } from "../host.ts";
import type { RuntimeServices } from "./base.ts";
import type { RuntimeEvents } from "./events.ts";
import type { RuntimeManagedOperations } from "./managed-operations.ts";
import type { RuntimeReads } from "./reads.ts";
import type { RuntimeLifecycle } from "./lifecycle.ts";
import type { RuntimeAgentSettings } from "./agent-settings.ts";
import type { RuntimeManagedSync } from "./managed-sync.ts";
import type { RuntimeWorkflows } from "./workflows.ts";
import type { RuntimeTurns } from "./turns.ts";

type RuntimeEventsDependency = Pick<
    RuntimeEvents,
    | "attachRuntimeEventSink"
    | "consumePendingReplayEvents"
    | "emitSessionEvent"
    | "replacePendingReplayEvents"
    | "beginBusyOperation"
    | "endBusyOperation"
>;
type RuntimeManagedOperationsDependency = Pick<
    RuntimeManagedOperations,
    "currentCapability" | "runManagedStandaloneMutation" | "setPendingCreationProof"
>;
type RuntimeReadsDependency = Pick<RuntimeReads, "getRuntimeActiveAgentName">;
type RuntimeLifecycleDependency = Pick<RuntimeLifecycle, "adoptResumedSession" | "closeSession" | "hasPendingProject">;
type RuntimeAgentSettingsDependency = Pick<
    RuntimeAgentSettings,
    "activateSessionAgent" | "ensureSessionProjectForCwd" | "refreshMcpTools" | "renameSession" | "switchAgent"
>;
type RuntimeManagedSyncDependency = Pick<
    RuntimeManagedSync,
    "ensureInitialSessionGeneration" | "synchronizeManagedSession"
>;
type RuntimeWorkflowsDependency = Pick<RuntimeWorkflows, "recordPlanAssociation" | "recoverAcceptedPlanReview">;
type RuntimeTurnsDependency = Pick<RuntimeTurns, "rollManagedSessionSegment">;

interface ExecutionFollowUpOptions {
    expectedRevision: string;
    confirmTakeover(owner: string): Promise<boolean>;
}

export class RuntimeLifecycleLoading {
    private readonly resumedSessions = new Set<string>();
    private events!: RuntimeEventsDependency;
    private managedOperations!: RuntimeManagedOperationsDependency;
    private reads!: RuntimeReadsDependency;
    private lifecycle!: RuntimeLifecycleDependency;
    private settings!: RuntimeAgentSettingsDependency;
    private sync!: RuntimeManagedSyncDependency;
    private workflows!: RuntimeWorkflowsDependency;
    private turns!: RuntimeTurnsDependency;

    constructor(private readonly services: RuntimeServices) {}

    connect(
        events: RuntimeEventsDependency,
        managedOperations: RuntimeManagedOperationsDependency,
        reads: RuntimeReadsDependency,
        lifecycle: RuntimeLifecycleDependency,
        settings: RuntimeAgentSettingsDependency,
        sync: RuntimeManagedSyncDependency,
        workflows: RuntimeWorkflowsDependency,
        turns: RuntimeTurnsDependency,
    ) {
        this.events = events;
        this.managedOperations = managedOperations;
        this.reads = reads;
        this.lifecycle = lifecycle;
        this.settings = settings;
        this.sync = sync;
        this.workflows = workflows;
        this.turns = turns;
    }
    async replaceSessionForExecutionFollowUp(
        oldSessionId: string,
        workflow: import("@runwield/workflow/state").ActiveExecutionWorkflow,
        options?: ExecutionFollowUpOptions,
    ) {
        const oldSession = this.services.sessionHost.getSession(oldSessionId);
        if (!oldSession) throw new Error("SessionRuntime.replaceSessionForExecutionFollowUp: old session not found");
        const executionCwd = typeof workflow?.executionCwd === "string" ? workflow.executionCwd : "";
        if (!executionCwd || !isAbsolute(executionCwd)) {
            throw new Error("SessionRuntime.replaceSessionForExecutionFollowUp requires an absolute execution cwd");
        }
        const executionAgent = executionRoles.activeRuntimeAgent(workflow);
        if (!executionAgent) {
            throw new Error("SessionRuntime.replaceSessionForExecutionFollowUp requires an execution Agent");
        }
        const originalCwd = oldSession.cwd;
        const originalAgent = this.reads.getRuntimeActiveAgentName(oldSession.id);
        const originalWorkflow = oldSession.getActiveExecutionWorkflow?.() || null;
        const {
            project,
            executionId,
            triageMeta: { planId },
        } = workflow;
        const plans = project && planId && executionId ? openPlanStore(project).plans : undefined;
        const originalWriter = originalWorkflow?.writer;
        let claimedWriter: PlanWriter | undefined;
        let switchingAgent = false;
        let adopted = false;
        try {
            if (plans && planId) {
                let writer =
                    originalWriter?.id === planId && originalWorkflow?.project?.id === project?.id
                        ? originalWriter
                        : undefined;
                let current =
                    writer &&
                    (await plans.checkWriter(writer).catch((error: Error) => {
                        if (error.message !== "Plan lock lost") throw error;
                    }));
                if (!writer || !current) {
                    writer = claimedWriter = await plans.lock(planId, "execution follow-up", options?.confirmTakeover);
                    current = await plans.checkWriter(writer);
                }
                if (
                    current.state.executionId !== executionId ||
                    approvalHash(current.body) !== current.state.approvedHash ||
                    (options && planRevision(current) !== options.expectedRevision)
                )
                    throw new Error("The saved Plan changed. Reopen it before continuing with Engineer.");
                workflow = { ...workflow, writer };
            }
            switchingAgent = true;
            const switched = await this.settings.switchAgent(oldSession.id, {
                agentName: executionAgent,
                cwd: executionCwd,
                mcpRootTools: oldSession.getMcpRootTools?.() || [],
            });
            if (!switched?.ok) throw new Error(switched?.error || "Execution follow-up Agent switch failed");
            oldSession.setActiveExecutionWorkflow(workflow);
            const managed = oldSession.getManagedMetadata?.();
            if (managed) {
                await this.turns.rollManagedSessionSegment(oldSession.id, {
                    kind: "execution",
                    continuation: JSON.parse(
                        JSON.stringify({
                            kind: "execution",
                            activeWorkflow: workflow,
                            executionOwner: executionAgent,
                        }),
                    ),
                    expectedGeneration: managed.generation,
                });
            }
            const planName = typeof workflow?.planName === "string" ? workflow.planName : "";
            if (planId && planName) {
                const recorded = await this.workflows.recordPlanAssociation(oldSession.id, {
                    planId,
                    planName,
                    purpose: "execution",
                });
                if (recorded?.ok === false) throw new Error(recorded.error || "Execution Plan Association failed");
            }
            if (workflow.planName) await this.settings.renameSession(oldSession.id, workflow.planName);
            this.events.emitSessionEvent(oldSession.id, {
                type: RuntimeEventTypes.SESSION_REPLACED,
                oldSessionId: oldSession.id,
                newSessionId: oldSession.id,
                reason: "execution_follow_up",
                planName: workflow.planName || "Plan follow-up",
            });
            adopted = true;
            return oldSession.id;
        } catch (error) {
            if (!switchingAgent) throw error;
            oldSession.rebindProjectRoot(originalCwd);
            oldSession.setActiveExecutionWorkflow(originalWorkflow);
            if (originalAgent && originalAgent !== this.reads.getRuntimeActiveAgentName(oldSession.id)) {
                let restored;
                try {
                    restored = await this.settings.switchAgent(oldSession.id, {
                        agentName: originalAgent,
                        mcpRootTools: oldSession.getMcpRootTools?.() || [],
                        releaseActiveWorkflow: false,
                    });
                } catch (restoreError) {
                    throw new Error(
                        `Execution follow-up failed and the original Agent could not be restored: ${
                            restoreError instanceof Error ? restoreError.message : String(restoreError)
                        }`,
                        { cause: error },
                    );
                }
                if (!restored?.ok) {
                    throw new Error(
                        `Execution follow-up failed and the original Agent could not be restored: ${
                            restored?.error || "restore_failed"
                        }`,
                        { cause: error },
                    );
                }
            }
            throw error;
        } finally {
            const release =
                adopted &&
                originalWorkflow?.project &&
                originalWriter &&
                originalWriter.token !== workflow.writer?.token
                    ? { plans: openPlanStore(originalWorkflow.project).plans, writer: originalWriter }
                    : !adopted && plans && claimedWriter
                      ? { plans, writer: claimedWriter }
                      : undefined;
            await release?.plans.unlock(release.writer).catch((error: Error) => {
                if (error.message !== "Plan lock lost") throw error;
            });
        }
    }

    async resumeSession(options: ResumeSessionOptions): Promise<ResumedSession | null> {
        if (!options?.cwd || !isAbsolute(options.cwd)) {
            throw new Error("SessionRuntime.resumeSession requires an absolute cwd");
        }
        const { cwd, modelOverride, mcpServers } = options;
        let { sessionId, sessionPath } = options;
        if (sessionId !== undefined && (!sessionId || typeof sessionId !== "string")) {
            throw new Error("SessionRuntime.resumeSession requires a valid session id");
        }
        if (sessionId === undefined && sessionPath !== undefined) {
            throw new Error("SessionRuntime.resumeSession requires a session id when given a session path");
        }
        if (this.services.remotePersistence) {
            sessionId ??= (await this.services.remotePersistence.control.list())[0]?.id;
            if (!sessionId) return null;
            const hostedSession = this.services.sessionHost.createSession({
                id: crypto.randomUUID(),
                cwd,
                sessionManager: null,
            });
            this.events.beginBusyOperation(hostedSession.id);
            try {
                const entries = await this.services.remotePersistence.resume(hostedSession, sessionId);
                if (modelOverride) this.setPendingModelOverride(hostedSession, modelOverride);
                if (mcpServers) hostedSession.setMcpRequestServers(mcpServers);
                this.events.attachRuntimeEventSink(hostedSession);
                const replayEvents = createProjectedReplayEvents(hostedSession.id, entries).map((event) =>
                    createSessionRuntimeEvent(hostedSession.id, event),
                );
                this.events.replacePendingReplayEvents(hostedSession.id, replayEvents);
                this.events.emitSessionEvent(hostedSession.id, {
                    type: RuntimeEventTypes.SESSION_LOADED,
                    cwd: hostedSession.cwd,
                });
                this.resumedSessions.add(hostedSession.id);
                return {
                    sessionId: hostedSession.id,
                    cwd: hostedSession.cwd,
                    sessionManagerId: sessionId,
                    replayEvents,
                };
            } catch (error) {
                await this.services.sessionHost.disposeSession(hostedSession.id);
                throw error;
            } finally {
                this.events.endBusyOperation(hostedSession.id);
            }
        }
        const ownerCoordinationStore = this.services.sessionStore;
        if (!ownerCoordinationStore) {
            throw new Error("Session Manager load is blocked: session_store_unavailable");
        }
        const managedProject = this.settings.ensureSessionProjectForCwd(cwd);
        if (!managedProject) throw new Error("Session Manager load is blocked: project_identity_unavailable");
        const cataloged =
            sessionId === undefined ? null : ownerCoordinationStore.getSessionById(sessionId, managedProject.projectId);
        if (cataloged) {
            const saved = ownerCoordinationStore.readSessionManifest(cataloged.runwieldSessionId, cataloged.projectId);
            const selected = saved && currentResumeSegment(saved);
            if (
                saved &&
                selected &&
                (await catalogedTranscriptCheckout(
                    cwd,
                    ownerCoordinationStore.sessionStorageDirectory ?? ownerCoordinationStore.path,
                    saved,
                    selected,
                )) === null
            )
                throw new Error(SESSION_CHECKOUT_UNAVAILABLE);
        }
        if (sessionId === undefined) {
            const checkout = await classifyRootSessionLocator({ cwd, ownerCoordinationStore });
            if (checkout.kind === "blocked") {
                throw new Error(`Session Manager load is blocked: ${checkout.reason}`);
            }
            const latest = await findLatestSavedSession(cwd);
            if (!latest) return null;
            sessionId = latest.locator.piSessionId;
            sessionPath = latest.locator.sessionPath;
        }
        sessionPath ||= cataloged?.transcriptPath;
        if (!sessionPath) {
            const persisted = await listPersistedRootSessions(cwd);
            sessionPath = persisted.find((session) => session.id === sessionId)?.path;
        }
        const classified = await classifyRootSessionLocator({
            cwd,
            sessionId,
            sessionPath,
            ownerCoordinationStore,
            allowCatalog: !cataloged,
        });
        if (classified.kind === "blocked") {
            if (classified.reason === "session_path_required") {
                throw new Error(`Session Manager load is blocked: No saved Session was found with ID ${sessionId}.`);
            }
            throw new Error(`Session Manager load is blocked: ${classified.reason}`);
        }
        if (cataloged && classified.session?.runwieldSessionId !== cataloged.runwieldSessionId) {
            throw new Error("Session Manager load is blocked: locator_conflict");
        }
        if (classified.kind !== "managed" || !classified.session) {
            throw new Error("Session Manager load is blocked: session_identity_unavailable");
        }
        const managedSession = classified.session;
        const manifest = ownerCoordinationStore.readSessionManifest(
            managedSession.runwieldSessionId,
            managedSession.projectId,
        );
        const segment = manifest && currentResumeSegment(manifest);
        const admitted =
            manifest && segment
                ? await catalogedTranscriptCheckout(
                      cwd,
                      ownerCoordinationStore.sessionStorageDirectory ?? ownerCoordinationStore.path,
                      manifest,
                      segment,
                  )
                : undefined;
        if (admitted === null) throw new Error(SESSION_CHECKOUT_UNAVAILABLE);
        const executionCheckout = admitted?.kind === "execution" ? admitted.cwd : undefined;
        let inspected = ownerCoordinationStore.inspectSessionActivation(managedSession.runwieldSessionId);
        if (
            ["uncertain", "reconcile_required"].includes(inspected.activation?.state || "") ||
            (!inspected.generation && inspected.activation?.state === "uninitialized")
        ) {
            await this.sync.ensureInitialSessionGeneration(managedSession.runwieldSessionId);
            inspected = ownerCoordinationStore.inspectSessionActivation(managedSession.runwieldSessionId);
        }
        if (inspected.generation) {
            const adopted = this.lifecycle.adoptResumedSession(
                { session: managedSession, cwd, generation: inspected.generation.generation },
                executionCheckout,
            );
            try {
                const sync = await this.sync.synchronizeManagedSession(adopted.sessionId, { emitEvents: false });
                const hostedSession = this.services.sessionHost.requireSession(adopted.sessionId);
                if (modelOverride) this.setPendingModelOverride(hostedSession, modelOverride);
                const mcpIntegration = await this.settings.refreshMcpTools(hostedSession, mcpServers);
                if (mcpIntegration) await hostedSession.setMcpIntegration(mcpIntegration);
                const setupEvents = this.events.consumePendingReplayEvents(adopted.sessionId);
                const replayEvents = sync.ok
                    ? setupEvents.concat(
                          (sync.events || []).map((event) => createSessionRuntimeEvent(adopted.sessionId, event)),
                      )
                    : setupEvents;
                this.events.replacePendingReplayEvents(adopted.sessionId, replayEvents);
                this.resumedSessions.add(adopted.sessionId);
                return {
                    sessionId: adopted.sessionId,
                    cwd: hostedSession.cwd,
                    replayEvents,
                    sessionManagerId: managedSession.piSessionId,
                    sessionPath: managedSession.transcriptPath,
                };
            } catch (error) {
                await this.lifecycle.closeSession(adopted.sessionId);
                throw error;
            }
        }
        const managedSegment = ownerCoordinationStore.getCurrentSessionSegment(managedSession.runwieldSessionId);
        if (!managedSegment) throw new Error("Session Manager load is blocked: session_segment_unavailable");
        const managedProof = ownerCoordinationStore.acquireSessionActivation({
            runwieldSessionId: managedSession.runwieldSessionId,
            projectId: managedSession.projectId,
            ownerInstanceId: this.services.ownerInstanceId,
            ownerProcessKind: this.services.ownerProcessKind,
            expectedGeneration: null,
            phase: "preparing",
        });
        let opened = null;
        let agentName = "";
        try {
            const transcriptProjectRoot = ownerCoordinationStore.requireSessionProjectRoot(managedSession.projectId);
            const transcriptProjectSessionDir = sessionDirForCheckout(
                ownerCoordinationStore.path,
                transcriptProjectRoot,
            );
            const managedTranscriptPath = sessionPath || managedSession.transcriptPath;
            const managedProjectSessionDir = isPathInside(managedTranscriptPath, transcriptProjectSessionDir)
                ? transcriptProjectSessionDir
                : undefined;
            opened = await openPersistedRootSession({
                cwd,
                sessionId: cataloged ? (classified.locator?.piSessionId ?? managedSession.piSessionId) : sessionId,
                sessionPath: managedTranscriptPath,
                sessionDir: managedProjectSessionDir,
                managedProjectRoot: managedProjectSessionDir ? transcriptProjectRoot : undefined,
                managedSegmentCwd: managedProjectSessionDir ? managedSegment.transcriptCwd : undefined,
            });
            const sessionManager = opened.sessionManager;
            recordSegmentLineageEvidence(sessionManager, {
                segmentId: managedSegment.segmentId,
                runwieldSessionId: managedSession.runwieldSessionId,
                parentSegmentId: managedSegment.lineageParentSegmentId,
                parentPiSessionId: managedSegment.lineageParentPiSessionId,
                lineageGroupKey: managedSegment.lineageGroupKey || managedSegment.segmentId,
                kind:
                    managedSegment.kind === "execution" || managedSegment.kind === "semantic_repair"
                        ? managedSegment.kind
                        : "planning",
            });
            agentName = await resolveResumeAgentName(sessionManager);
        } catch (error) {
            if (isRuntimeRootSessionManager(opened?.sessionManager)) opened?.sessionManager.dispose?.();
            ownerCoordinationStore.releaseUnchangedActivation(managedProof);
            throw error;
        }
        if (!opened) throw new Error("Session coordination was interrupted during load");
        const { sessionManager, resolved } = opened;
        const hostedSession = this.services.sessionHost.createSession({
            id: crypto.randomUUID(),
            sessionManager: sessionManager,
            cwd,
            managed: {
                runwieldSessionId: managedSession.runwieldSessionId,
                projectId: managedSession.projectId,
                piSessionId: managedSession.piSessionId,
                transcriptPath: managedSession.transcriptPath,
                currentSegmentId: managedSegment.segmentId,
                generation: null,
                acknowledgedGeneration: null,
                acknowledgedEventId: null,
                name: managedSession.displayName,
                activeAgent: null,
                workflowContext: null,
                tutorialContext: null,
                syncState: {
                    type: RuntimeEventTypes.MANAGED_SYNC_STATE_CHANGED,
                    status: "syncing",
                    localGeneration: null,
                    latestGeneration: null,
                },
            },
        });
        this.managedOperations.setPendingCreationProof(hostedSession.id, managedProof);
        this.events.attachRuntimeEventSink(hostedSession);
        try {
            if (mcpServers) hostedSession.setMcpRequestServers(mcpServers);
            const savedModel =
                readPersistedManualModelState(sessionManager, agentName) || readPersistedModelState(sessionManager);
            // Load the transcript without replacing or running its retired selection.
            if (!modelOverride && savedModel && isRemovedAgyProvider(savedModel.provider)) {
                hostedSession.setActiveModelState(savedModel.model, savedModel.provider, true);
            } else {
                await this.settings.activateSessionAgent(hostedSession, {
                    agentName,
                    model: modelOverride,
                    mcpServers: mcpServers,
                });
            }
            const setupEvents = this.events.consumePendingReplayEvents(hostedSession.id);
            const replayEvents = setupEvents.concat(
                createProjectedReplayEvents(hostedSession.id, getRootSessionBranchEntries(sessionManager)).map(
                    (event) => createSessionRuntimeEvent(hostedSession.id, event),
                ),
            );
            this.events.replacePendingReplayEvents(hostedSession.id, replayEvents);
            this.events.emitSessionEvent(hostedSession.id, {
                type: RuntimeEventTypes.SESSION_LOADED,
                cwd: hostedSession.cwd,
                _meta: { sessionManagerId: resolved.sessionId, sessionPath: resolved.sessionPath },
            });
            this.resumedSessions.add(hostedSession.id);
            return {
                sessionId: hostedSession.id,
                cwd: hostedSession.cwd,
                replayEvents,
                sessionManagerId: resolved.sessionId,
                sessionPath: resolved.sessionPath,
            };
        } catch (error) {
            await this.lifecycle.closeSession(hostedSession.id);
            throw error;
        }
    }

    private setPendingModelOverride(session: HostedSession, reference: string) {
        const parsed = parseProviderModel(reference);
        session.mergePendingManagedTurnIntent({
            model: parsed.ok ? parsed.id : reference,
            provider: parsed.ok ? parsed.provider : "",
            manualModel: true,
        });
    }

    setInteractionAdapter(
        sessionId: string,
        adapter: import("../interactions.ts").RuntimeInteractionAdapter | null,
    ): SetInteractionAdapterResult {
        const session = this.services.sessionHost.getSession(sessionId);
        if (!session) return { ok: false, error: "not_found" };
        session.setInteractionAdapter(adapter);
        if (adapter && this.resumedSessions.delete(sessionId)) {
            queueMicrotask(() => {
                void this.workflows.recoverAcceptedPlanReview(sessionId).catch((error: Error) => {
                    emitSystemStatus(session, error.message, { level: "error" });
                });
            });
        }
        return { ok: true };
    }

    answerInteraction(
        sessionId: string,
        interactionId: string,
        response: import("../interactions.ts").RuntimeInteractionResponse,
        source?: import("../events.ts").NotificationSurface,
    ) {
        const record = this.services.sessionHost.getSession(sessionId)?.getActiveInteractions().get(interactionId);
        if (!record?.answer || !["select", "text", "approval"].includes(record.request?.type || "")) return false;
        try {
            record.answer(response, source);
            return true;
        } catch {
            return false;
        }
    }

    recordPlanReviewSubmission(
        sessionId: string,
        interactionId: string,
        submission: import("@runwield/plan-lifecycle").ReviewAnswerReference,
        action?: "record" | "release",
        approvalImages?: import("@runwield/session-runtime/persistence").PlanReviewImages,
    ) {
        const session = this.services.sessionHost.getSession(sessionId);
        return session
            ? recordHostedPlanReviewSubmission(session, interactionId, submission, action, approvalImages)
            : false;
    }

    async requestInteraction(
        sessionId: string,
        request: import("../interactions.ts").RuntimeInteractionRequest,
        signal?: AbortSignal,
    ): Promise<import("../interactions.ts").RuntimeInteractionResult> {
        const session = this.services.sessionHost.getSession(sessionId);
        if (!session) return { outcome: "unsupported", message: "Session not found." };
        session.localInputSurface = this.services.ownerProcessKind;
        const capability = this.managedOperations.currentCapability(sessionId);
        if (capability) return await requestHostedSessionInteraction(session, request, signal, capability);
        if (this.lifecycle.hasPendingProject(sessionId) && !session.getManagedMetadata?.()) {
            return await requestHostedSessionInteraction(session, request, signal, null);
        }
        return await this.managedOperations.runManagedStandaloneMutation(
            sessionId,
            "workflow_operation",
            (activeSession, operationCapability) =>
                requestHostedSessionInteraction(activeSession, request, signal, operationCapability),
            { activateAgent: false, hydrate: false },
        );
    }
}
