import { workflowMetrics, type SlashCommandInvocation } from "@runwield/workflow/metrics";
import { restoreSteering } from "./images.ts";
import type { CancelSessionResult } from "../contract.ts";
import { SessionTurnInProgressError } from "../turn-in-progress.ts";
import { RunawayLoopGuardStoppedError } from "../native-request-guards.ts";
import { agentRegistry } from "@runwield/agents";
import { agentTurnControl } from "../agent-turn-control.ts";
import { formatBackgroundTaskDelivery } from "../background-tasks.ts";
import { resolveNamedInvocation } from "../native-commands.ts";
import { extractInvocationCommand } from "../native-commands/named-invocation.ts";
import { hostedCommandDirectory } from "./cataloged-directory.ts";
import { withNamedInvocationDisplayMessage } from "../named-invocation-record.ts";
import { RuntimeEventTypes } from "../events.ts";
import { rollSessionTranscriptSegment, type SegmentRolloverRequest } from "../segment-rollover.ts";
import {
    promptTemplateWorkflowConflict,
    resolvePromptTemplateSettings,
} from "../native-commands/prompt-template-settings.ts";
import { recordManualModelSelection } from "../session-agent-selection.ts";
import { requestHostedSessionInteraction } from "../interaction-broker.ts";
import { RuntimeInteractionTypes } from "../interactions.ts";

import {
    getRuntimeRootAgentSession,
    imageReferencesForNamedInvocation,
    isRuntimeRootSessionManager,
} from "./support.ts";
import { isManagedOperationFailure } from "./types.ts";
import type {
    PromptSessionOptions,
    PromptTurnContext,
    PromptSessionResult,
    UserPromptResult,
    RuntimeSteeringResult,
} from "./types.ts";
import type { TaskTranscriptEntry } from "./types.ts";
import type { RuntimeServices } from "./base.ts";
import type { RuntimeEvents } from "./events.ts";
import type { RuntimeLifecycle } from "./lifecycle.ts";
import type { RuntimeManagedOperations } from "./managed-operations.ts";
import type { RuntimeQueues } from "./queues.ts";
import type { RuntimeImages } from "./images.ts";
import type { RuntimeAgentSettings } from "./agent-settings.ts";
import type { RuntimeWorkflows } from "./workflows.ts";
import { registerBackgroundSteeringOwner } from "./background-steering.ts";

type RuntimeEventsDependency = Pick<RuntimeEvents, "beginBusyOperation" | "emitSessionEvent" | "endBusyOperation">;
type RuntimeLifecycleDependency = Pick<
    RuntimeLifecycle,
    "getPendingProject" | "materializeDeferredManagedShell" | "createSession"
>;
type RuntimeManagedOperationsDependency = Pick<
    RuntimeManagedOperations,
    "currentCapability" | "hasOperation" | "runManagedOperation"
>;
type RuntimeQueuesDependency = Pick<
    RuntimeQueues,
    "clearQueuedMessagesInternal" | "reconcileQueuedMessageSources" | "removeBackgroundSteering"
>;
type RuntimeImagesDependency = Pick<
    RuntimeImages,
    "persistPendingPromptImages" | "preflightSessionImages" | "preflightUserTurnImages"
>;
type RuntimeAgentSettingsDependency = Pick<
    RuntimeAgentSettings,
    "alignActiveExecutionWorkflowOwner" | "activateSessionAgent" | "renameSession" | "setSessionThinkingLevel"
>;
type RuntimeWorkflowsDependency = Pick<
    RuntimeWorkflows,
    "continueEpicAfterValidation" | "runValidationRepairSegmentHandoff" | "executeApprovedPlan"
>;

export class RuntimeTurns {
    private events!: RuntimeEventsDependency;
    private lifecycle!: RuntimeLifecycleDependency;
    private managedOperations!: RuntimeManagedOperationsDependency;
    private queues!: RuntimeQueuesDependency;
    private images!: RuntimeImagesDependency;
    private settings!: RuntimeAgentSettingsDependency;
    private workflows!: RuntimeWorkflowsDependency;

    constructor(private readonly services: RuntimeServices) {}

    connect(
        events: RuntimeEventsDependency,
        lifecycle: RuntimeLifecycleDependency,
        managedOperations: RuntimeManagedOperationsDependency,
        queues: RuntimeQueuesDependency,
        images: RuntimeImagesDependency,
        settings: RuntimeAgentSettingsDependency,
        workflows: RuntimeWorkflowsDependency,
    ) {
        this.events = events;
        this.lifecycle = lifecycle;
        this.managedOperations = managedOperations;
        this.queues = queues;
        this.images = images;
        this.settings = settings;
        this.workflows = workflows;
    }
    private turnSettlements = new Map<string, Promise<void>>();
    private resultDrains = new Map<string, Promise<void>>();
    private resultAcquisitions = new Set<string>();
    private steeringResults = new Map<string, RuntimeSteeringResult>();
    private steeringInFlight = new Map<string, Promise<RuntimeSteeringResult["target"] | null>>();
    private steeringCleanup = new Map<string, Promise<void>>();

    clearBackgroundSteering(session: import("../host.ts").HostedSession): Promise<void> {
        const existing = this.steeringCleanup.get(session.id);
        if (existing) return existing;
        const cleanup = (async () => {
            await this.steeringInFlight.get(session.id)?.catch(() => null);
            const steering = this.steeringResults.get(session.id);
            if (!steering) return;
            steering.unsubscribe();
            if (steering.queueIndex !== null && steering.queueIndex >= 0) {
                await this.queues.removeBackgroundSteering(session, steering.target, steering.queueIndex);
            }
            if (steering.queueIndex === null || steering.queueIndex >= 0) {
                session.getRootSessionManager()?.appendCustomEntry?.("runwield.background_task_steering", {
                    taskId: steering.receipt.task_id,
                    receiptId: steering.receipt.receiptId,
                    text: steering.text,
                    withdrawn: true,
                });
            }
            this.steeringResults.delete(session.id);
        })();
        this.steeringCleanup.set(session.id, cleanup);
        void cleanup
            .finally(() => {
                if (this.steeringCleanup.get(session.id) === cleanup) this.steeringCleanup.delete(session.id);
            })
            .catch(() => {});
        return cleanup;
    }

    /** Remove this task's queued steering if the Agent has not consumed it yet. */
    async withdrawBackgroundSteering(session: import("../host.ts").HostedSession, taskId: string): Promise<void> {
        if (this.steeringResults.get(session.id)?.receipt.task_id !== taskId) return;
        await this.clearBackgroundSteering(session);
    }

    /** Register Background Task delivery on the HostedSession. */
    registerBackgroundDelivery(sessionId: string): void {
        const session = this.services.sessionHost.getSession(sessionId);
        if (!session) return;
        registerBackgroundSteeringOwner(session, this);
        session.backgroundTasks.setUpdateHandler((settled) => {
            if (settled) {
                this.events.emitSessionEvent(sessionId, {
                    type: RuntimeEventTypes.BACKGROUND_TASK_SETTLED,
                    taskId: settled.task_id,
                    state: settled.state,
                });
            }
            this.scheduleBackgroundResultDrain(sessionId);
        });
    }

    private scheduleBackgroundResultDrain(sessionId: string): void {
        if (this.resultDrains.has(sessionId)) return;
        const drain = Promise.resolve().then(() => this.drainBackgroundResults(sessionId));
        this.resultDrains.set(sessionId, drain);
    }

    /** A wake has been consumed once it leaves the queue and appears in the transcript. */
    reconcileBackgroundResultConsumption(session: import("../host.ts").HostedSession): void {
        const steering = this.steeringResults.get(session.id);
        if (!steering || steering.queueIndex === null || steering.queueIndex >= 0) return;
        const manager = session.getRootSessionManager();
        const entries = (manager?.getEntries?.() || []) as TaskTranscriptEntry[];
        const recorded = entries.some(
            (entry) =>
                entry.type === "message" &&
                entry.message?.role === "user" &&
                (typeof entry.message.content === "string"
                    ? entry.message.content === steering.text
                    : Array.isArray(entry.message.content) &&
                      entry.message.content.some((block) => block.type === "text" && block.text === steering.text)),
        );
        if (recorded) {
            session.backgroundTasks.acknowledge(steering.receipt);
            steering.unsubscribe();
            this.steeringResults.delete(session.id);
        }
    }

    private async drainBackgroundResults(sessionId: string): Promise<void> {
        try {
            const session = this.services.sessionHost.getSession(sessionId);
            if (!session) return;
            const tasks = session.backgroundTasks;
            while (!session.disposed) {
                const steering = this.steeringResults.get(sessionId);
                if (steering && !tasks.isPending(steering.receipt)) await this.clearBackgroundSteering(session);
                const result = tasks.pendingDeliveries()[0];
                if (!result) return;
                if (session.getActiveInteractions().size) {
                    await new Promise((resolve) => setTimeout(resolve, 100));
                    continue;
                }
                if (this.managedOperations.hasOperation(sessionId) || session.isTurnActive()) {
                    const root = getRuntimeRootAgentSession(session);
                    if (root?.isStreaming && !this.steeringResults.has(sessionId)) {
                        const text = formatBackgroundTaskDelivery(result);
                        const delivery = (async () => {
                            const steeringTarget = root;
                            if (!steeringTarget.getSteeringMessages) return null;
                            const manager = session.getRootSessionManager();
                            manager?.appendCustomEntry?.("runwield.background_task_steering", {
                                taskId: result.task_id,
                                receiptId: result.receiptId,
                                text,
                            });
                            const initialLength = steeringTarget.getSteeringMessages().length;
                            const unsubscribe = steeringTarget.subscribe((event) => {
                                if (event.type === "message_end") {
                                    // Pi saves the message after notifying message_end listeners.
                                    queueMicrotask(() => this.reconcileBackgroundResultConsumption(session));
                                    return;
                                }
                                if (event.type !== "queue_update") return;
                                const steering = this.steeringResults.get(sessionId);
                                if (!steering || !event.steering) return;
                                if (steering.queueIndex === null && event.steering.length > steering.queueLength) {
                                    steering.queueIndex = event.steering.length - 1;
                                } else if (
                                    steering.queueIndex !== null &&
                                    event.steering.length < steering.queueLength
                                ) {
                                    steering.queueIndex -= steering.queueLength - event.steering.length;
                                }
                                steering.queueLength = event.steering.length;
                                this.reconcileBackgroundResultConsumption(session);
                            });
                            this.steeringResults.set(sessionId, {
                                receipt: result,
                                text,
                                target: steeringTarget,
                                queueIndex: null,
                                queueLength: initialLength,
                                unsubscribe,
                            });
                            return await restoreSteering(steeringTarget, text);
                        })().catch(() => null);
                        this.steeringInFlight.set(sessionId, delivery);
                        const target = await delivery;
                        if (this.steeringInFlight.get(sessionId) === delivery) this.steeringInFlight.delete(sessionId);
                        // Consumption may complete inside steer(), before it returns or emits a queue update.
                        this.reconcileBackgroundResultConsumption(session);
                        if (!target) {
                            this.steeringResults.get(sessionId)?.unsubscribe();
                            this.steeringResults.delete(sessionId);
                        }
                    }
                    await new Promise((resolve) => setTimeout(resolve, 100));
                    continue;
                }
                this.reconcileBackgroundResultConsumption(session);
                await this.clearBackgroundSteering(session);
                if (!tasks.isPending(result)) continue;
                const managed = session.getManagedMetadata();
                if (!managed) return;
                try {
                    this.resultAcquisitions.add(sessionId);
                    const outcome = await this.promptManagedSession(sessionId, {
                        initialRequest: formatBackgroundTaskDelivery(result),
                        initialImages: [],
                        generatedTask: result,
                    });
                    if (outcome.error !== "managed_operation_in_progress") tasks.acknowledge(result);
                } catch (error) {
                    if (!(error instanceof SessionTurnInProgressError) && tasks.acknowledge(result)) {
                        // The turn did not reach its own error handler.
                        const detail = error instanceof Error ? error.message : String(error);
                        this.events.emitSessionEvent(sessionId, {
                            type: RuntimeEventTypes.TERMINAL_ERROR,
                            message: `Could not deliver background task ${result.task_id}: ${detail}`,
                            error: error instanceof Error ? error : detail,
                        });
                    }
                } finally {
                    this.resultAcquisitions.delete(sessionId);
                }
            }
        } finally {
            this.resultDrains.delete(sessionId);
        }
    }

    hasBackgroundWork(sessionId: string): boolean {
        const tasks = this.services.sessionHost.getSession(sessionId)?.backgroundTasks;
        return Boolean(tasks?.activeCount || this.resultDrains.has(sessionId));
    }

    async awaitBackgroundSettlement(sessionId: string): Promise<void> {
        await this.services.sessionHost.getSession(sessionId)?.backgroundTasks.awaitSettlement();
        await this.resultDrains.get(sessionId);
    }

    async awaitSettlement(sessionId: string) {
        await this.turnSettlements.get(sessionId);
    }

    promptUserTurn(sessionId: string, options: PromptSessionOptions): Promise<UserPromptResult> {
        return this.promptUserTurnWithCommand(sessionId, options, null);
    }

    private async promptUserTurnWithCommand(
        sessionId: string,
        options: PromptSessionOptions,
        parentCommandTracker: SlashCommandInvocation | null,
    ): Promise<UserPromptResult> {
        const hostedSession = this.services.sessionHost.getSession(sessionId);
        if (!hostedSession) throw new Error("SessionRuntime.promptUserTurn: session not found");
        let managed = hostedSession.getManagedMetadata?.() || null;
        const pendingCreation = !managed && this.lifecycle.getPendingProject(sessionId);
        const commandCwd = extractInvocationCommand(options.initialRequest)
            ? await hostedCommandDirectory(this.services, hostedSession)
            : hostedSession.getActiveExecutionCwd();
        const namedInvocation = await resolveNamedInvocation({
            cwd: commandCwd,
            text: options.initialRequest,
            images: options.initialImages || [],
        });
        if (namedInvocation.kind === "prompt_template") {
            const pending = hostedSession.getPendingManagedTurnIntent();
            const selectedAgent =
                pending.agentName ||
                hostedSession.getActiveAgentInfo()?.agentName ||
                hostedSession.getManagedMetadata()?.activeAgent;
            if (!namedInvocation.agentName || namedInvocation.agentName === selectedAgent) {
                namedInvocation.thinkingLevel ||= pending.thinkingLevel;
            }
            namedInvocation.agentName ||= pending.agentName;
            if (!namedInvocation.model && !namedInvocation.agentName && pending.manualModel && pending.model) {
                namedInvocation.model = pending.provider ? `${pending.provider}/${pending.model}` : pending.model;
            }
            if (
                !namedInvocation.agentName &&
                options.agentName &&
                options.agentName !== agentRegistry.ids.primary.ROUTER
            ) {
                namedInvocation.agentName = options.agentName;
            }
        }
        const submittedRequest = options.initialRequest;
        let displayRequest = submittedRequest;
        if (namedInvocation.kind === "prompt_template") displayRequest = namedInvocation.expandedRequest;
        if (namedInvocation.kind === "skill") displayRequest = namedInvocation.payload.compactInvocation;
        let preparedModelOverride = options.preparedModelOverride;
        if ((options.initialImages || []).length > 0) {
            const imagePreflight = await this.images.preflightUserTurnImages(sessionId, options);
            if (!imagePreflight.ok) throw new Error(imagePreflight.message);
            if ("preparedModelOverride" in imagePreflight) {
                preparedModelOverride ||= imagePreflight.preparedModelOverride;
            }
        }
        const deferredFirstTurnId = pendingCreation ? crypto.randomUUID() : "";
        let deferredBusyStarted = false;
        if (pendingCreation) {
            if (namedInvocation.kind !== "ordinary" && !pendingCreation.name) {
                const renamed = await this.settings.renameSession(sessionId, namedInvocation.name);
                if (!renamed.ok) throw new Error(`Could not name the Session: ${renamed.error}`);
            }
            const hasInitialImages = (options.initialImages || []).length > 0;
            if (!hasInitialImages && namedInvocation.kind !== "prompt_template") {
                this.events.emitSessionEvent(hostedSession.id, {
                    type: RuntimeEventTypes.USER_MESSAGE,
                    turnId: deferredFirstTurnId,
                    text: displayRequest,
                    images: (options.initialImages || []).map((image) => ({ ...image })),
                });
                this.events.emitSessionEvent(hostedSession.id, {
                    type: RuntimeEventTypes.TURN_START,
                    turnId: deferredFirstTurnId,
                });
                this.events.beginBusyOperation(sessionId, deferredFirstTurnId);
                deferredBusyStarted = true;
            }
            const activeAgentInfo = hostedSession.getActiveAgentInfo?.() || null;
            const agentName = options.agentName || activeAgentInfo?.agentName || agentRegistry.ids.primary.ROUTER;
            if (namedInvocation.kind !== "prompt_template") {
                hostedSession.mergePendingManagedTurnIntent?.({ agentName });
            }
            // Give presentation adapters one event-loop turn to paint the user
            // message and first busy frame before filesystem/session setup begins.
            await new Promise((resolve) => setTimeout(resolve, 0));
            try {
                managed = await this.lifecycle.materializeDeferredManagedShell(hostedSession);
            } catch (error) {
                this.events.emitSessionEvent(hostedSession.id, {
                    type: RuntimeEventTypes.TURN_END,
                    turnId: deferredFirstTurnId,
                    ok: false,
                });
                if (deferredBusyStarted) {
                    this.events.endBusyOperation(sessionId, deferredFirstTurnId);
                    deferredBusyStarted = false;
                }
                throw error;
            }
        }
        if (!managed) throw new Error("SessionRuntime.promptUserTurn: segmented Session metadata is unavailable");
        options = {
            ...options,
            metricsUserInitiated: true,
            inputSurface: options.inputSurface || this.services.ownerProcessKind,
        };
        let cleanupTurnStart: (() => void) | undefined;
        // Keep surface subscriptions alive across a user-approved Session change.
        const onTurnStarted = (context: PromptTurnContext) => {
            const cleanup = options.onTurnStarted?.(context);
            if (typeof cleanup === "function") cleanupTurnStart = cleanup;
        };
        const requestOptions = deferredFirstTurnId
            ? {
                  ...options,
                  onTurnStarted,
                  initialRequest: displayRequest,
                  preparedModelOverride,
                  turnId: deferredFirstTurnId,
                  emitInitialEvents: deferredBusyStarted ? false : undefined,
              }
            : { ...options, onTurnStarted, initialRequest: displayRequest, preparedModelOverride };
        const buildResult = (result: PromptSessionResult) => ({
            ...result,
            managed: true,
            submittedRequest,
            restoreDraft: Boolean(result.error),
            ...(result.ok && submittedRequest.trim() ? { historyText: submittedRequest.trim() } : {}),
        });

        let commandTracker: SlashCommandInvocation | null = null;
        if (!parentCommandTracker && (namedInvocation.kind === "prompt_template" || namedInvocation.kind === "skill")) {
            const rawSurface = options.inputSurface || this.services.ownerProcessKind || "cli";
            const surface = rawSurface === "acp" ? "acp" : rawSurface === "workspace" ? "workspace" : "tui";
            commandTracker = workflowMetrics.commands.track({
                command: namedInvocation.name,
                alias: (namedInvocation as { alias?: string }).alias || undefined,
                kind: namedInvocation.kind === "prompt_template" ? "template" : "skill",
                surface,
                projectRoot: hostedSession.cwd,
                sessionId,
            });
            await commandTracker.recordStart();
        }
        const invocationId = (commandTracker || parentCommandTracker)?.invocationId || null;
        if (invocationId) hostedSession.activeCommandInvocationId = invocationId;
        let commandOutcome: "succeeded" | "failed" | "canceled" = "succeeded";
        let commandErrorReason: string | null = null;
        try {
            const result = await this.promptManagedSession(sessionId, {
                ...requestOptions,
                ...(namedInvocation.kind !== "ordinary"
                    ? {
                          modelRequest: namedInvocation.expandedRequest,
                          namedInvocationPayload: namedInvocation.payload,
                          ...(namedInvocation.kind === "prompt_template" ? { promptTemplate: namedInvocation } : {}),
                      }
                    : {}),
            });
            if (!result.ok) {
                commandOutcome = result.error === "Prompt canceled." ? "canceled" : "failed";
                commandErrorReason = commandOutcome;
            }
            if (result.templateNewSession && namedInvocation.kind === "prompt_template") {
                const created = await this.lifecycle.createSession({
                    cwd: commandCwd,
                    deferPersistenceUntilFirstMessage: true,
                });
                const next = this.services.sessionHost.requireSession(created.sessionId);
                next.inheritInteractionAdapter(hostedSession);
                next.notificationSurface = hostedSession.notificationSurface;
                next.localInputSurface = hostedSession.localInputSurface;
                next.setMcpRequestServers(hostedSession.getMcpRequestServers());
                this.events.emitSessionEvent(sessionId, {
                    type: RuntimeEventTypes.SESSION_REPLACED,
                    oldSessionId: sessionId,
                    newSessionId: next.id,
                    reason: "prompt_template",
                    templateName: namedInvocation.name,
                });
                const nextResult = await this.promptUserTurnWithCommand(
                    next.id,
                    {
                        initialRequest: submittedRequest,
                        initialImages: options.initialImages,
                        inputSurface: options.inputSurface,
                    },
                    commandTracker,
                );
                if (!nextResult.ok) {
                    commandOutcome = nextResult.error === "Prompt canceled." ? "canceled" : "failed";
                    commandErrorReason = commandOutcome;
                }
                return { ...nextResult, replacementSessionId: next.id };
            }
            return buildResult(result);
        } catch (error) {
            commandOutcome = "failed";
            commandErrorReason = "failed";
            if (error instanceof RunawayLoopGuardStoppedError) {
                return {
                    ...buildResult({ ok: false, turns: 0, error: error.message }),
                    restoreDraft: false,
                    historyText: submittedRequest.trim() || undefined,
                };
            }
            throw error;
        } finally {
            if (invocationId && hostedSession.activeCommandInvocationId === invocationId) {
                hostedSession.activeCommandInvocationId = null;
            }
            if (commandTracker && !parentCommandTracker) {
                await commandTracker.recordFinish({
                    outcome: commandOutcome,
                    errorReason: commandErrorReason,
                });
            }
            cleanupTurnStart?.();
            if (deferredBusyStarted) this.events.endBusyOperation(sessionId, deferredFirstTurnId);
        }
    }

    async promptManagedSession(sessionId: string, options: PromptSessionOptions): Promise<PromptSessionResult> {
        const hostedSession = this.services.sessionHost.getSession(sessionId);
        if (!hostedSession) throw new Error("SessionRuntime.promptManagedSession: session not found");
        const managed = hostedSession.getManagedMetadata?.();
        if (!managed) throw new Error("SessionRuntime.promptManagedSession: segmented Session metadata is unavailable");
        let operationOptions = options;
        if ((options.initialImages || []).length > 0 && !options.preparedModelOverride) {
            const imagePreflight = await this.images.preflightUserTurnImages(sessionId, options);
            if (!imagePreflight.ok) throw new Error(imagePreflight.message);
            operationOptions = {
                ...options,
                preparedModelOverride:
                    "preparedModelOverride" in imagePreflight ? imagePreflight.preparedModelOverride : undefined,
            };
        }
        let planningSignal = operationOptions.signal;
        const result = await this.managedOperations.runManagedOperation(
            sessionId,
            {
                name: "prompt",
                options: operationOptions,
                emitPromptEvents:
                    operationOptions.promptTemplate || operationOptions.emitInitialEvents === false ? false : undefined,
                activateAgent: operationOptions.promptTemplate ? false : undefined,
            },
            async ({ acceptedTurnId, hasPendingImages, capability }) => {
                planningSignal = capability.signal;
                const template = operationOptions.promptTemplate;
                if (template) {
                    const profile = await resolvePromptTemplateSettings(hostedSession, {
                        ...template,
                        model: operationOptions.preparedModelOverride || template.model,
                    });
                    const conflict = promptTemplateWorkflowConflict(hostedSession, profile.agentName);
                    if (conflict) {
                        const response = await requestHostedSessionInteraction(
                            hostedSession,
                            {
                                type: RuntimeInteractionTypes.SELECT,
                                prompt: `/${template.name} requires ${agentRegistry.displayName(
                                    profile.agentName,
                                    hostedSession.getActiveExecutionCwd(),
                                )}. This session has ${conflict}.`,
                                options: [
                                    { value: "new_session", label: "Open in new session" },
                                    { value: "cancel", label: "Cancel" },
                                ],
                                defaultValue: "cancel",
                            },
                            capability.signal,
                            capability,
                        );
                        if (response.outcome === "selected" && response.value === "new_session") {
                            return { ok: true, turns: 0, templateNewSession: true };
                        }
                        if (response.outcome === "unsupported" || response.outcome === "blocked") {
                            throw new Error(
                                `/${template.name} requires a different Agent during ${conflict}. Open a new session and run /${template.name} there.`,
                            );
                        }
                        return { ok: false, turns: 0, error: "Prompt canceled." };
                    }
                    const previousModel = hostedSession.getActiveModelState();
                    const previousManual = hostedSession.isUserModelOverride();
                    const slash = profile.model.indexOf("/");
                    hostedSession.setActiveModelState(
                        profile.model.slice(slash + 1),
                        profile.model.slice(0, slash),
                        profile.manualModel,
                    );
                    try {
                        await this.settings.activateSessionAgent(hostedSession, {
                            agentName: profile.agentName,
                            model: profile.model,
                            thinkingLevelOverride: profile.thinkingLevel,
                            forceRebuild: true,
                            managedOperationCapability: capability,
                        });
                    } catch (error) {
                        hostedSession.setActiveModelState(previousModel.model, previousModel.provider, previousManual);
                        if (!previousManual) hostedSession.clearUserModelOverride();
                        throw error;
                    }
                    const state = hostedSession.getActiveModelState();
                    this.events.emitSessionEvent(sessionId, {
                        type: RuntimeEventTypes.MODEL_CHANGED,
                        model: state.model,
                        provider: state.provider,
                    });
                    if (profile.manualModel) {
                        hostedSession.setActiveModelState(state.model, state.provider, true);
                        const manager = hostedSession.getRootSessionManager();
                        if (isRuntimeRootSessionManager(manager)) {
                            recordManualModelSelection(manager, state.provider, state.model);
                        }
                    }
                    await this.settings.setSessionThinkingLevel(sessionId, profile.thinkingLevel);
                    template.payload.profile = {
                        agentName: profile.agentName,
                        model: profile.model,
                        thinkingLevel: profile.thinkingLevel,
                    };
                }
                const invocation = operationOptions.namedInvocationPayload;
                if (invocation && !hostedSession.getRootSessionManager()?.getSessionName?.() && !managed.name) {
                    const renamed = await this.settings.renameSession(sessionId, invocation.source.name);
                    if (!renamed.ok) throw new Error(`Could not name the Session: ${renamed.error}`);
                }
                const result = await this.promptSession(
                    sessionId,
                    {
                        ...operationOptions,
                        turnId: acceptedTurnId,
                        onTurnStarted: undefined,
                        emitInitialEvents: template
                            ? true
                            : operationOptions.emitInitialEvents === false
                              ? false
                              : hasPendingImages,
                        suppressEpicContinuation: true,
                        signal: capability.signal,
                    },
                    capability,
                );
                if (template) {
                    result.namedInvocation = {
                        kind: template.kind,
                        name: template.name,
                        expansionDigest: template.payload.expansionDigest,
                        profile: template.payload.profile,
                        messageCount: result.turns,
                    };
                }
                return result;
            },
        );
        if (isManagedOperationFailure(result)) return { ...result, turns: result.turns ?? 0 };
        const executionToStart = result._executionToStart;
        delete result._executionToStart;
        if (result.ok && executionToStart) {
            planningSignal?.throwIfAborted();
            // Start execution after the planning turn has settled in this agent.
            const executionResult = await this.workflows.executeApprovedPlan(sessionId, executionToStart);
            if (executionResult.error) {
                result.ok = false;
                result.error = executionResult.error;
            }
        }
        const validationResult = result._validationResult;
        if (
            result.ok &&
            validationResult?.kind === "validation_repair_handoff" &&
            validationResult.validationRepairHandoff
        ) {
            const workflow = hostedSession.getActiveExecutionWorkflow?.() || null;
            result._validationResult = await this.workflows.runValidationRepairSegmentHandoff(
                hostedSession.id,
                {
                    planName: validationResult.planName || workflow?.planName || options.planName || "",
                    suppressEpicContinuation: true,
                    planContent: options.planContent,
                    triageMeta: workflow?.triageMeta || options.triageMeta || {},
                },
                validationResult.validationRepairHandoff,
            );
        }
        const settledValidationResult = result._validationResult;
        if (result.ok && settledValidationResult?.epicContinuation) {
            const replacement = await this.workflows.continueEpicAfterValidation(
                hostedSession,
                settledValidationResult,
            );
            if (replacement.sessionId) result.replacementSessionId = replacement.sessionId;
        }
        delete result._validationResult;
        return result;
    }

    async rollManagedSessionSegment(sessionId: string, options: SegmentRolloverRequest) {
        const hostedSession = this.services.sessionHost.getSession(sessionId);
        if (!hostedSession) throw new Error("SessionRuntime.rollManagedSessionSegment: session not found");
        if (this.services.remotePersistence) {
            if (this.managedOperations.hasOperation(sessionId))
                throw new Error("Session rollover requires a settled operation");
            return await this.services.remotePersistence.rollover(hostedSession, options);
        }
        if (!this.services.sessionStore) throw new Error("Session storage is unavailable");
        if (this.managedOperations.hasOperation(sessionId)) throw new Error("This execution is still running");
        return await rollSessionTranscriptSegment({ ...options, hostedSession, store: this.services.sessionStore });
    }

    cancelSession(sessionId: string, intent: "cancel" | "stop" = "cancel"): CancelSessionResult {
        const session = this.services.sessionHost.getSession(sessionId);
        if (!session) return { ok: false, aborted: false, error: "not_found" };
        session.planReviewConversations.canceled = true;
        // Dismissing a review still offers Retry. Explicit Stop ends the whole operation.
        if (intent === "stop") session.signalOperationStop();
        const hasBackgroundWork =
            session.backgroundTasks.activeCount > 0 || session.backgroundTasks.pendingDeliveries().length > 0;
        void session.backgroundTasks.cancelAllAndSuppress();
        session.resetBackgroundCompletionWarning();
        this.steeringResults.get(session.id)?.unsubscribe();
        this.steeringResults.delete(session.id);
        const currentOperation = this.managedOperations.currentCapability(session.id);
        const activeInteractions = session.getActiveInteractions?.() || new Map();
        const onlyReviewInteraction =
            activeInteractions.size > 0 &&
            [...activeInteractions.values()].every(
                (record) =>
                    record.request?.type === RuntimeInteractionTypes.PLAN_REVIEW ||
                    record.request?.type === RuntimeInteractionTypes.CODE_REVIEW,
            );
        if (currentOperation) {
            let aborted = false;
            let operationCanceled = false;
            let agentCanceled = false;
            const turnActive = session.isTurnActive();
            try {
                if (
                    !onlyReviewInteraction &&
                    (session.isAgentTransitioning?.() ||
                        this.resultAcquisitions.has(session.id) ||
                        (activeInteractions.size === 0 &&
                            !session.getActiveExecutionWorkflow?.() &&
                            (!turnActive || !getRuntimeRootAgentSession(session))))
                ) {
                    currentOperation.cancel?.();
                    operationCanceled = Boolean(currentOperation.cancel);
                }
                operationCanceled = Boolean(session.cancelActiveInteractions?.()) || operationCanceled;
                const rootAgentSession = getRuntimeRootAgentSession(session);
                if (rootAgentSession?.isCompacting && rootAgentSession?.abortCompaction) {
                    rootAgentSession.abortCompaction();
                    operationCanceled = true;
                }
                this.queues.clearQueuedMessagesInternal(session, "session_cancel");
                const transitionId = session.getAgentTransitionId?.();
                if (transitionId) session.completeAgentTransition(transitionId);
                if (!onlyReviewInteraction) {
                    agentCanceled = agentTurnControl.abortActive(session);
                    if (agentCanceled || turnActive) session.suppressNextAgentStoppedAttention();
                }
                aborted = operationCanceled || agentCanceled || hasBackgroundWork;
            } finally {
                this.events.emitSessionEvent(session.id, {
                    type: RuntimeEventTypes.CANCELLATION,
                    aborted,
                    reason: "session_cancel",
                    ...(aborted
                        ? {
                              scope: operationCanceled ? "operation" : "agent",
                              message: operationCanceled ? "Operation canceled." : "Agent run canceled.",
                          }
                        : {}),
                });
            }
            return { ok: true, aborted };
        }
        if (session.getManagedMetadata?.()) {
            this.events.emitSessionEvent(session.id, {
                type: RuntimeEventTypes.CANCELLATION,
                aborted: hasBackgroundWork,
                reason: "session_cancel",
            });
            return { ok: true, aborted: hasBackgroundWork };
        }
        let aborted = false;
        let operationCanceled = false;
        let agentCanceled = false;
        const turnActive = session.isTurnActive();
        try {
            operationCanceled = Boolean(session.cancelActiveInteractions?.());
            const rootAgentSession = getRuntimeRootAgentSession(session);
            if (rootAgentSession?.isCompacting && rootAgentSession?.abortCompaction) {
                rootAgentSession.abortCompaction();
                operationCanceled = true;
            }
            this.queues.clearQueuedMessagesInternal(session, "session_cancel");
            const transitionId = session.getAgentTransitionId?.();
            if (transitionId) session.completeAgentTransition(transitionId);
            if (!onlyReviewInteraction) {
                agentCanceled = agentTurnControl.abortActive(session);
                if (agentCanceled || turnActive) session.suppressNextAgentStoppedAttention();
            }
            aborted = operationCanceled || agentCanceled || hasBackgroundWork;
        } finally {
            this.events.emitSessionEvent(session.id, {
                type: RuntimeEventTypes.CANCELLATION,
                aborted,
                reason: "session_cancel",
                ...(aborted
                    ? {
                          scope: operationCanceled ? "operation" : "agent",
                          message: operationCanceled ? "Operation canceled." : "Agent run canceled.",
                      }
                    : {}),
            });
        }
        return { ok: true, aborted };
    }

    async promptSession(
        sessionId: string,
        options: PromptSessionOptions,
        capability: import("../managed-operation.ts").ManagedOperationCapability | null = null,
    ): Promise<PromptSessionResult> {
        const hostedSession = this.services.sessionHost.getSession(sessionId);
        if (!hostedSession) throw new Error("SessionRuntime.promptSession: session not found");
        if (
            (hostedSession.isTurnActive() || this.managedOperations.hasOperation(sessionId)) &&
            capability !== hostedSession.getManagedOperationCapability?.()
        ) {
            throw new SessionTurnInProgressError(hostedSession.id);
        }
        const managed = hostedSession.getManagedMetadata?.() || null;
        if (!managed) throw new Error("SessionRuntime.promptSession: segmented Session metadata is unavailable");
        if (!capability || capability !== hostedSession.getManagedOperationCapability?.()) {
            return await this.promptManagedSession(sessionId, options);
        }
        if (options.generatedTask && !hostedSession.backgroundTasks.isPending(options.generatedTask)) {
            return { ok: false, turns: 0, error: "background_result_cancelled" };
        }
        options.signal?.throwIfAborted();
        const turnId = options.turnId || crypto.randomUUID();
        const emitInitialEvents = options.emitInitialEvents !== false;
        await this.settings.alignActiveExecutionWorkflowOwner(hostedSession);
        if (options.generatedTask && !hostedSession.backgroundTasks.isPending(options.generatedTask)) {
            return { ok: false, turns: 0, error: "background_result_cancelled" };
        }
        if (!hostedSession.beginTurn(turnId)) throw new SessionTurnInProgressError(hostedSession.id);
        if (!options.generatedTask) hostedSession.backgroundTasks.resumeDelivery();
        this.registerBackgroundDelivery(sessionId);
        let cleanupTurn = () => {};
        let settleTurn = () => {};
        const turnSettlement = new Promise<void>((resolve) => {
            settleTurn = () => resolve(undefined);
        });
        this.turnSettlements.set(hostedSession.id, turnSettlement);
        const request = options.initialRequest;
        const modelRequest = options.modelRequest || request;
        let images = options.initialImages || [];
        let turns = 0;
        let ok = false;
        let busyStarted = false;
        let validationResult = null;
        const managedCapability = hostedSession.getManagedOperationCapability?.() || null;
        let result: PromptSessionResult | null = null;

        try {
            const imagePreflight = await this.images.preflightSessionImages(sessionId, images);
            if (!imagePreflight.ok) throw new Error(imagePreflight.message);
            if (!options.generatedTask) {
                hostedSession.localInputSurface = this.services.ownerProcessKind;
                hostedSession.notificationSurface =
                    options.inputSurface || hostedSession.notificationSurface || this.services.ownerProcessKind;
            }
            hostedSession.generatedTaskTurn = options.generatedTask || null;
            hostedSession.metricsHumanInputPending = !options.generatedTask && options.metricsUserInitiated === true;
            const cleanup = options.onTurnStarted?.({ turnId });
            if (typeof cleanup === "function") cleanupTurn = cleanup;
            images = await this.images.persistPendingPromptImages(hostedSession, images);
            if (options.namedInvocationPayload) {
                options.namedInvocationPayload.imageReferences = imageReferencesForNamedInvocation(images);
            }
            if (emitInitialEvents) {
                this.events.emitSessionEvent(hostedSession.id, {
                    type: RuntimeEventTypes.USER_MESSAGE,
                    turnId,
                    ...(options.generatedTask
                        ? {
                              origin: "background_task_result",
                              taskId: options.generatedTask.task_id,
                              receiptId: options.generatedTask.receiptId,
                          }
                        : {}),
                    text: request,
                    images: images.map((image) => ({ ...image })),
                });
                this.events.emitSessionEvent(hostedSession.id, { type: RuntimeEventTypes.TURN_START, turnId });
            }
            this.events.beginBusyOperation(hostedSession.id, turnId);
            busyStarted = true;

            if (!hostedSession.getActiveOnMessage() || !hostedSession.getRootSessionManager()) {
                const message = "Error: No active agent handler or session manager.";
                this.events.emitSessionEvent(hostedSession.id, {
                    type: RuntimeEventTypes.SYSTEM_STATUS,
                    turnId,
                    level: "error",
                    message,
                });
                this.events.emitSessionEvent(hostedSession.id, {
                    type: RuntimeEventTypes.TERMINAL_ERROR,
                    turnId,
                    message,
                    error: "missing_active_handler_or_session_manager",
                });
                result = {
                    ok: false,
                    turns,
                    error: "missing_active_handler_or_session_manager",
                };
                return result;
            }

            const handler = hostedSession.getActiveOnMessage();
            if (!handler) {
                const message = "Error: No active agent handler or session manager.";
                this.events.emitSessionEvent(hostedSession.id, {
                    type: RuntimeEventTypes.SYSTEM_STATUS,
                    turnId,
                    level: "error",
                    message,
                });
                result = {
                    ok: false,
                    turns,
                    error: "missing_active_handler_or_session_manager",
                };
                return result;
            }

            const rootSessionManager = hostedSession.getRootSessionManager() || null;
            if (!isRuntimeRootSessionManager(rootSessionManager)) {
                throw new Error("Runtime session manager is unavailable.");
            }
            options.signal?.throwIfAborted();
            if (options.generatedTask && !hostedSession.backgroundTasks.isPending(options.generatedTask)) {
                result = { ok: false, turns, error: "background_result_cancelled" };
                return result;
            }
            const runHandler = async () =>
                await handler(
                    modelRequest,
                    images,
                    rootSessionManager || undefined,
                    options.signal || managedCapability?.signal,
                );
            const turnResult =
                options.namedInvocationPayload && rootSessionManager
                    ? await withNamedInvocationDisplayMessage(
                          rootSessionManager,
                          options.namedInvocationPayload,
                          runHandler,
                      )
                    : await runHandler();
            turns++;
            validationResult = turnResult?.validationResult || null;
            ok = true;
            result = { ok: true, turns };
            if (turnResult?.executionToStart) result._executionToStart = turnResult.executionToStart;
            return result;
        } catch (error) {
            if (options.generatedTask && error instanceof Error && error.message === "background_result_cancelled") {
                result = { ok: false, turns, error: "background_result_cancelled" };
                return result;
            }
            this.events.emitSessionEvent(hostedSession.id, {
                type: RuntimeEventTypes.TERMINAL_ERROR,
                turnId,
                message: error instanceof Error ? error.message : String(error || "Unknown runtime error"),
                error: error instanceof Error ? error : String(error || "Unknown runtime error"),
                ...(error instanceof RunawayLoopGuardStoppedError ? { messageAlreadyReported: true } : {}),
            });
            throw error;
        } finally {
            // A settled turn does not retry an undelivered receipt after a terminal error.
            if (options.generatedTask) hostedSession.backgroundTasks.acknowledge(options.generatedTask);
            this.queues.reconcileQueuedMessageSources(hostedSession);
            if (
                hostedSession.notificationSurface === "workspace" &&
                hostedSession.agentStoppedAttentionTurnId !== turnId
            ) {
                this.events.emitSessionEvent(hostedSession.id, {
                    type: RuntimeEventTypes.ATTENTION_REQUESTED,
                    reason: "agentStopped",
                    agentName: hostedSession.getRootAgentName() || undefined,
                });
            }
            const turnEndResult = result ? { ...result } : { turns };
            if ("_executionToStart" in turnEndResult) delete turnEndResult._executionToStart;
            this.events.emitSessionEvent(hostedSession.id, {
                type: RuntimeEventTypes.TURN_END,
                turnId,
                ok,
                result: turnEndResult,
            });
            hostedSession.endTurn(turnId);
            hostedSession.metricsHumanInputPending = false;
            if (busyStarted) this.events.endBusyOperation(hostedSession.id, turnId);
            try {
                cleanupTurn();
            } catch {
                // Adapter cleanup must not prevent runtime turn settlement.
            }
            settleTurn();
            if (this.turnSettlements.get(hostedSession.id) === turnSettlement) {
                this.turnSettlements.delete(hostedSession.id);
            }
            if (validationResult && result) {
                result._validationResult = validationResult;
            }
            if (!options.suppressEpicContinuation && ok && validationResult?.epicContinuation && result) {
                const replacement = await this.workflows.continueEpicAfterValidation(hostedSession, validationResult);
                if (replacement.sessionId) result.replacementSessionId = replacement.sessionId;
            }
        }
    }
}
