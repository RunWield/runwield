import { projectSegmentReplayEvents, readSavedTranscriptSegments } from "../session-transcript-manifest.ts";
import { catalogedTranscriptCheckout } from "./cataloged-checkout.ts";
import { approvalHash, openPlanStore, planRevision, planTitle, type PlanWriter } from "@runwield/plan-store";
import { executionRoles } from "@runwield/workflow/decisions";
import { findLatestSavedSession } from "../persistence/local-root-session.ts";
import { currentResumeSegment, SESSION_CHECKOUT_UNAVAILABLE } from "../persistence/session-checkout.ts";
import type { ResumedSession, SetInteractionAdapterResult } from "../contract.ts";
import { parseProviderModel } from "@runwield/pi-ai";
import { classifyRootSessionLocator, listPersistedRootSessions } from "@runwield/session-runtime/persistence/host";
import { createSessionRuntimeEvent, RuntimeEventTypes } from "../events.ts";
import { createReplayEvents as createProjectedReplayEvents } from "../session-transcript-projection.ts";
import { emitSystemStatus } from "../event-publication.ts";
import { recordHostedPlanReviewSubmission, requestHostedSessionInteraction } from "../interaction-broker.ts";

import { isAbsolute } from "node:path";
import { realpath } from "node:fs/promises";

import type { ResumeSessionOptions } from "./types.ts";

import type { HostedSession } from "../host.ts";
import type { RuntimeServices } from "./base.ts";
import type { RuntimeEvents } from "./events.ts";
import type { RuntimeManagedOperations } from "./managed-operations.ts";
import type { RuntimeReads } from "./reads.ts";
import type { RuntimeLifecycle } from "./lifecycle.ts";
import type { RuntimeAgentSettings } from "./agent-settings.ts";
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
    "currentCapability" | "runManagedStandaloneMutation" | "hydrateSavedExecution"
>;
type RuntimeReadsDependency = Pick<RuntimeReads, "getRuntimeActiveAgentName">;
type RuntimeLifecycleDependency = Pick<RuntimeLifecycle, "adoptResumedSession" | "closeSession" | "hasPendingProject">;
type RuntimeAgentSettingsDependency = Pick<
    RuntimeAgentSettings,
    | "activateSessionAgent"
    | "clearActiveExecutionWorkflow"
    | "ensureSessionProjectForCwd"
    | "refreshMcpTools"
    | "renameSession"
    | "setActiveExecutionWorkflow"
    | "switchAgent"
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
    private workflows!: RuntimeWorkflowsDependency;
    private turns!: RuntimeTurnsDependency;

    constructor(private readonly services: RuntimeServices) {}

    connect(
        events: RuntimeEventsDependency,
        managedOperations: RuntimeManagedOperationsDependency,
        reads: RuntimeReadsDependency,
        lifecycle: RuntimeLifecycleDependency,
        settings: RuntimeAgentSettingsDependency,
        workflows: RuntimeWorkflowsDependency,
        turns: RuntimeTurnsDependency,
    ) {
        this.events = events;
        this.managedOperations = managedOperations;
        this.reads = reads;
        this.lifecycle = lifecycle;
        this.settings = settings;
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
        let title = workflow.planName;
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
                title = planTitle(current.body, current.name);
                workflow = { ...workflow, writer };
            }
            switchingAgent = true;
            const switched = await this.settings.switchAgent(oldSession.id, {
                agentName: executionAgent,
                cwd: executionCwd,
                mcpRootTools: oldSession.getMcpRootTools?.() || [],
            });
            if (!switched?.ok) throw new Error(switched?.error || "Execution follow-up Agent switch failed");
            const recordedWorkflow = await this.settings.setActiveExecutionWorkflow(oldSession.id, workflow);
            if (!recordedWorkflow.ok) throw new Error("Execution follow-up workflow could not be saved");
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
            if (title) {
                const renamed = await this.settings.renameSession(oldSession.id, title);
                if (!renamed.ok) throw new Error(`Could not name the Session: ${renamed.error}`);
            }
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
            if (originalWorkflow) await this.settings.setActiveExecutionWorkflow(oldSession.id, originalWorkflow);
            else await this.settings.clearActiveExecutionWorkflow(oldSession.id);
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
            sessionId === undefined
                ? null
                : ownerCoordinationStore.getSessionById(sessionId, managedProject.projectId) ||
                  ownerCoordinationStore.findSessionByLocator({
                      projectId: managedProject.projectId,
                      piSessionId: sessionId,
                  });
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
        if (cataloged && !sessionPath) {
            // An old Pi segment ID addresses the saved Session's current history.
            sessionId = cataloged.runwieldSessionId;
            sessionPath = cataloged.transcriptPath;
        }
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
        if (!manifest || !segment || !admitted) throw new Error("Saved Session transcript is unavailable");
        const resumeCwd = admitted.kind === "execution" ? admitted.cwd : await realpath(cwd);
        const adopted = this.lifecycle.adoptResumedSession({ session: managedSession, cwd }, segment, resumeCwd);
        const hostedSession = this.services.sessionHost.requireSession(adopted.sessionId);
        hostedSession.independentOperation = options.independentOperation === true;
        try {
            await this.managedOperations.hydrateSavedExecution(hostedSession);
            if (modelOverride) this.setPendingModelOverride(hostedSession, modelOverride);
            if (mcpServers) hostedSession.setMcpRequestServers(mcpServers);
            const mcpIntegration = await this.settings.refreshMcpTools(hostedSession, mcpServers);
            if (mcpIntegration) await hostedSession.setMcpIntegration(mcpIntegration);
            const replayEvents = projectSegmentReplayEvents(
                await readSavedTranscriptSegments({
                    runwieldSessionId: managedSession.runwieldSessionId,
                    currentSegmentId: manifest.currentSegmentId,
                    segments: manifest.segments,
                }),
                {
                    runtimeSessionId: hostedSession.id,
                    runwieldSessionId: managedSession.runwieldSessionId,
                    cwd: hostedSession.cwd,
                },
            ).map((event) => createSessionRuntimeEvent(hostedSession.id, event));
            this.events.replacePendingReplayEvents(hostedSession.id, replayEvents);
            this.resumedSessions.add(hostedSession.id);
            return {
                sessionId: hostedSession.id,
                cwd: hostedSession.cwd,
                replayEvents,
                sessionManagerId: segment.piSessionId,
                sessionPath: segment.transcriptPath,
            };
        } catch (error) {
            await this.lifecycle.closeSession(adopted.sessionId);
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

    attachInteractionPresenter(sessionId: string, adapter: import("../interactions.ts").RuntimeInteractionAdapter) {
        const session = this.services.sessionHost.requireSession(sessionId);
        this.setInteractionAdapter(sessionId, adapter);
        return () => {
            if (
                this.services.sessionHost.getSession(sessionId) === session &&
                session.getInteractionAdapter() === adapter
            ) {
                session.setInteractionAdapter(null);
            }
        };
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
        );
    }
}
