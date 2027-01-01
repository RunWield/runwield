import { readSessionDisplayName } from "../session-name.ts";
import { executionRoles } from "@runwield/workflow/decisions";
import { mkdirSync } from "node:fs";
import { agentRegistry } from "@runwield/agents";
import { drainSessionCompactionMetrics } from "../recording/pi.ts";
import { recordManualModelSelection } from "../session-agent-selection.ts";
import { switchActiveAgent, type AgentSwitchOptions } from "../active-agent.ts";
import { isPlanningAgent, withSelectedPlanningCheckout } from "../planning-checkout.ts";
import { selectLaunchCheckout } from "../persistence/session-checkout.ts";
import { runIsolatedAgentSession } from "@runwield/session-runtime/host/native-agent-turns";
import { emitSystemStatus } from "../event-publication.ts";
import { RuntimeEventTypes, type RuntimeKeyboardHelpItem } from "../events.ts";
import { createReplayEvents } from "../session-transcript-projection.ts";
import { assertModelExecutionBackendSupported, getModelRegistry, parseProviderModel } from "@runwield/pi-ai";
import { modelPreferences } from "@runwield/pi-ai/model-presets";
import {
    getSettingsDir,
    getSettingsManager,
    refreshNativeSettings,
    setGlobalCompactionSetting,
} from "@runwield/pi-ai/settings";
import { type McpRequestServer, resolveMcpConfig } from "../mcp/host.ts";
import { type McpIntegration, startMcpIntegration } from "@runwield/pi-ai/mcp";
import { readCurrentPairCheckpoint, recordPairCheckpointSnapshot } from "../pair-checkpoints.ts";
import { recordExecutionWorkflowSnapshot } from "../execution-workflow-session.ts";
import { readSavedRepairSegment } from "../execution-workflow-recovery.ts";
import { workflowSegmentHandoffs } from "@runwield/workflow/segment-handoff";
import { readValidationPlan } from "@runwield/workflow/validation-attempt";
import { withValidationWriter } from "../interactive-validation.ts";
import { sessionExecutionSetupInteraction } from "../execution-setup.ts";

import { getRuntimeRootAgentSession, isRuntimeRootSessionManager } from "./support.ts";
import { SessionTurnInProgressError } from "../turn-in-progress.ts";

import type { ManagedOperationFailure } from "./types.ts";
import type { RuntimeServices } from "./base.ts";
import type { RuntimeEvents } from "./events.ts";
import type { RuntimeLifecycle } from "./lifecycle.ts";
import type { RuntimeManagedOperations } from "./managed-operations.ts";

const { primary: primaryAgentIds } = agentRegistry.ids;

const KEYBOARD_HELP_ITEMS: readonly Readonly<RuntimeKeyboardHelpItem>[] = [
    { key: "esc", description: "to interrupt" },
    { key: "ctrl+c", description: "to clear input" },
    { key: "ctrl+c twice", description: "to exit" },
    { key: "ctrl+l", description: "to redraw the terminal" },
    { key: "shift+tab", description: "to cycle thinking level" },
    { key: "ctrl+o", description: "to expand/collapse tool groups" },
    { key: "ctrl+]", description: "to switch Session sidebar tabs" },
    { key: "alt+]", description: "to open a Session artifact in the Markdown reader" },
    { key: "ctrl+t", description: "to toggle thinking block visibility" },
    { key: "ctrl+g", description: "for external editor (not-implemented)" },
    { key: "ctrl+v", description: "to paste image" },
    { key: "shift+enter", description: "to insert newline" },
    { key: "/", description: "for commands" },
    { key: "!", description: "to run bash" },
    { key: "!!", description: "to run bash (no context)" },
];

interface RuntimeMutationResult {
    ok: boolean;
    error?: string;
    deferred?: boolean;
    enabled?: boolean;
    thinkingLevel?: import("../host.ts").ThinkingLevel;
    agentName?: string;
    model?: string;
    provider?: string;
    changed?: boolean;
}
interface TutorialContextMutationResult {
    ok: boolean;
    error?: string;
    tutorialContext?: import("../tutorial-context-session.ts").TutorialContext | null;
}

interface RuntimeThinkingResult {
    ok: boolean;
    error?: string;
    thinkingLevel?: import("../host.ts").ThinkingLevel;
}

type RuntimeCompactionResult = Awaited<
    ReturnType<import("@earendil-works/pi-coding-agent").AgentSession["compact"]>
> & { error?: undefined };

type RuntimeEventsDependency = Pick<
    RuntimeEvents,
    "appendPendingReplayEvents" | "emitCommandCatalogChanged" | "emitSessionEvent" | "runBusyOperation"
>;
type RuntimeLifecycleDependency = Pick<
    RuntimeLifecycle,
    "clearPendingProject" | "getPendingProject" | "hasPendingProject" | "prepareDeferredManagedCreation"
>;
type RuntimeManagedOperationsDependency = Pick<
    RuntimeManagedOperations,
    "hasOperation" | "runManagedStandaloneMutation"
>;

export class RuntimeAgentSettings {
    private events!: RuntimeEventsDependency;
    private lifecycle!: RuntimeLifecycleDependency;
    private managedOperations!: RuntimeManagedOperationsDependency;

    constructor(private readonly services: RuntimeServices) {}

    connect(
        events: RuntimeEventsDependency,
        lifecycle: RuntimeLifecycleDependency,
        managedOperations: RuntimeManagedOperationsDependency,
    ) {
        this.events = events;
        this.lifecycle = lifecycle;
        this.managedOperations = managedOperations;
    }
    markPromptReadyAgent(
        sessionId: string,
        options: { agentName?: string; model?: string } = {},
    ): RuntimeMutationResult {
        const hostedSession = this.services.sessionHost.getSession(sessionId);
        if (!hostedSession) return { ok: false, error: "not_found" };
        if (!this.lifecycle.hasPendingProject(sessionId) || hostedSession.getManagedMetadata?.()) {
            return { ok: false, error: "not_unpersisted_new_session" };
        }
        const agentName = options.agentName || primaryAgentIds.ROUTER;
        const displayName = agentRegistry.displayName(agentName, hostedSession.cwd);
        const currentModel = hostedSession.getActiveModelState?.() || { model: "", provider: "" };
        const configuredModelRef = options.model ?? modelPreferences.forAgent(hostedSession.cwd, agentName).model ?? "";
        const defaults = modelPreferences.defaults(hostedSession.cwd);
        let model = currentModel.model || defaults.model?.trim() || "";
        let provider = currentModel.provider || defaults.provider?.trim() || "";
        if (configuredModelRef) {
            const parsedModel = parseProviderModel(configuredModelRef);
            if (parsedModel.ok) {
                model = parsedModel.id;
                provider = parsedModel.provider;
            } else {
                model = configuredModelRef;
                provider = "";
            }
        }
        hostedSession.resetAgentInfoStack(displayName, model, provider, agentName);
        const busyLines = agentRegistry.busyLines(agentName, hostedSession.cwd);
        this.events.emitSessionEvent(sessionId, {
            type: RuntimeEventTypes.AGENT_CHANGED,
            agentName,
            model: model || undefined,
            ...(busyLines ? { busyLines } : {}),
        });
        return { ok: true, agentName, model };
    }

    async renameSession(sessionId: string, name: string) {
        const normalizedName = readSessionDisplayName([name]);
        if (!normalizedName) return { ok: false, error: "invalid_name" };
        const pendingCreation = this.lifecycle.getPendingProject(sessionId);
        const pendingSession = this.services.sessionHost.getSession(sessionId);
        if (pendingCreation && pendingSession && !pendingSession.getManagedMetadata?.()) {
            pendingSession.setSessionName(normalizedName);
            this.events.emitSessionEvent(sessionId, {
                type: RuntimeEventTypes.SESSION_RENAMED,
                name: normalizedName,
            });
            return { ok: true, name: normalizedName };
        }
        return await this.managedOperations.runManagedStandaloneMutation(
            sessionId,
            "rename",
            (session) => {
                session.getRootSessionManager()?.appendSessionInfo?.(normalizedName);
                session.setSessionName(normalizedName);
                this.events.emitSessionEvent(session.id, {
                    type: RuntimeEventTypes.SESSION_RENAMED,
                    name: normalizedName,
                });
                return { ok: true, name: normalizedName };
            },
            { activateAgent: false },
        );
    }

    async setSessionModel(sessionId: string, model: string, provider: string = "", userOverride: boolean = true) {
        return await this.managedOperations.runManagedStandaloneMutation(
            sessionId,
            "set_model",
            (session) => {
                session.setActiveModelState(model, provider, userOverride);
                this.events.emitSessionEvent(session.id, { type: RuntimeEventTypes.MODEL_CHANGED, model, provider });
                return { ok: true, model, provider };
            },
            { activateAgent: false },
        );
    }

    async reconfigureSessionModel(
        sessionId: string,
        model: string,
        provider: string = "",
    ): Promise<RuntimeMutationResult> {
        const registry = getModelRegistry();
        const parsedModel = provider ? { ok: true, provider, id: model } : parseProviderModel(model);
        if (parsedModel.ok)
            assertModelExecutionBackendSupported({ provider: parsedModel.provider, id: parsedModel.id });
        const targetModel = parsedModel.ok ? registry.find(parsedModel.provider, parsedModel.id) : undefined;
        assertModelExecutionBackendSupported(targetModel);

        const promptReadySession = this.services.sessionHost.getSession(sessionId);
        if (
            promptReadySession &&
            this.lifecycle.hasPendingProject(sessionId) &&
            !promptReadySession.getManagedMetadata?.()
        ) {
            promptReadySession.setActiveModelState(model, provider, true);
            promptReadySession.mergePendingManagedTurnIntent?.({ model, provider, manualModel: true });
            this.events.emitSessionEvent(sessionId, { type: RuntimeEventTypes.MODEL_CHANGED, model, provider });
            return { ok: true, model, provider };
        }
        return await this.managedOperations.runManagedStandaloneMutation(
            sessionId,
            "set_model",
            async (session, capability) => {
                const previousUserOverride = session.isUserModelOverride?.() === true;
                const previousModelState = session.getActiveModelState();
                session.setActiveModelState(model, provider, true);
                const agentName = session.getRootAgentName();
                try {
                    if (agentName) {
                        await this.activateSessionAgent(session, {
                            agentName,
                            model: provider ? `${provider}/${model}` : model,
                            forceRebuild: true,
                            ...(capability ? { managedOperationCapability: capability } : {}),
                        });
                    }
                    session.getRootSessionManager?.()?.appendModelChange?.(provider, model);
                    const sessionManager = session.getRootSessionManager?.();
                    if (isRuntimeRootSessionManager(sessionManager)) {
                        recordManualModelSelection(sessionManager, provider, model);
                    }
                } catch (error) {
                    if (previousUserOverride) {
                        session.setActiveModelState(previousModelState.model, previousModelState.provider || "", true);
                    } else {
                        session.clearUserModelOverride?.();
                    }
                    throw error;
                }
                this.events.emitSessionEvent(sessionId, { type: RuntimeEventTypes.MODEL_CHANGED, model, provider });
                return { ok: true, model, provider };
            },
            { activateAgent: false },
        );
    }

    async setProjectStateContext(sessionId: string, context: string) {
        return await this.managedOperations.runManagedStandaloneMutation(
            sessionId,
            "workflow_operation",
            (session) => {
                session.setProjectStateContext(context);
                return { ok: true };
            },
            { activateAgent: false },
        );
    }

    async updateTutorialContext(
        sessionId: string,
        update: import("../tutorial-context-session.ts").TutorialContextUpdate,
    ): Promise<TutorialContextMutationResult> {
        const session = this.services.sessionHost.getSession(sessionId);
        const managed = session?.getManagedMetadata?.() || null;
        if (!session || !managed) return { ok: false, error: "not_managed" };
        if (!this.services.sessionStore && !this.services.remotePersistence)
            return { ok: false, error: "session_store_unavailable" };
        try {
            return await this.managedOperations.runManagedStandaloneMutation(
                sessionId,
                "workflow_operation",
                (activeSession) => {
                    const committedPlanAssociations = this.services.remotePersistence
                        ? this.services.remotePersistence.records(activeSession).planAssociations
                        : this.services.sessionStore!.listSessionPlanAssociations(
                              managed.runwieldSessionId,
                              managed.projectId,
                          );
                    return {
                        ok: true,
                        tutorialContext: activeSession.updateTutorialContext(update, committedPlanAssociations),
                    };
                },
                { activateAgent: false },
            );
        } catch (error) {
            return { ok: false, error: error instanceof Error ? error.message : String(error) };
        }
    }

    async runIsolatedAgent(
        sessionId: string,
        options: {
            agentName: string;
            userRequest: string;
            cwd?: string;
            subAgentDefinition?: {
                id: import("@runwield/agents").SubAgentDefinitionId;
                options?: import("@runwield/agents").LoadSubAgentDefinitionOptions;
            };
            images?: import("../events.ts").ImageAttachment[];
            toolNames?: string[];
            customTools?: import("@earendil-works/pi-coding-agent").ToolDefinition[];
            modelOverride?: string;
            thinkingLevelOverride?: import("../host.ts").ThinkingLevel;
            temperatureOverride?: number;
        },
    ): Promise<Awaited<ReturnType<typeof runIsolatedAgentSession>> | RuntimeMutationResult | ManagedOperationFailure> {
        const session = this.services.sessionHost.getSession(sessionId);
        if (!session) throw new Error("SessionRuntime.runIsolatedAgent: session not found");
        if (this.lifecycle.hasPendingProject(sessionId)) {
            const pendingAgent =
                session.getPendingManagedTurnIntent?.()?.agentName ||
                session.getRootAgentName?.() ||
                primaryAgentIds.ROUTER;
            const activated = await this.activateSessionAgent(session, { agentName: pendingAgent });
            if (!activated?.ok) return activated;
            return await this.runIsolatedAgent(sessionId, options);
        }
        return await this.managedOperations.runManagedStandaloneMutation(
            sessionId,
            "workflow_operation",
            (activeSession, capability) =>
                this.events.runBusyOperation(activeSession.id, () =>
                    runIsolatedAgentSession({
                        hostedSession: activeSession,
                        ...(capability ? { managedOperationCapability: capability } : {}),
                        agentName: options.agentName,
                        userRequest: options.userRequest,
                        cwd: options.cwd,
                        images: options.images || [],
                        toolNames: options.toolNames,
                        customTools: options.customTools,
                        modelOverride: options.modelOverride,
                        thinkingLevelOverride: options.thinkingLevelOverride,
                        temperatureOverride: options.temperatureOverride,
                        subAgentDefinition: options.subAgentDefinition,
                    }),
                ),
            { activateAgent: false },
        );
    }

    async setActiveExecutionWorkflow(
        sessionId: string,
        workflow: import("@runwield/workflow/state").ActiveExecutionWorkflow,
    ) {
        return await this.managedOperations.runManagedStandaloneMutation(
            sessionId,
            "workflow_operation",
            (session) => {
                session.setActiveExecutionWorkflow(workflow);
                return { ok: true };
            },
            { activateAgent: false },
        );
    }

    async clearActiveExecutionWorkflow(sessionId: string) {
        return await this.managedOperations.runManagedStandaloneMutation(
            sessionId,
            "workflow_operation",
            async (session) => {
                await session.leaveActiveExecutionWorkflow();
                return { ok: true };
            },
            { activateAgent: false },
        );
    }

    async setSessionAutoCompaction(sessionId: string, enabled: boolean): Promise<RuntimeMutationResult> {
        const session = this.services.sessionHost.getSession(sessionId);
        if (!session) return { ok: false, error: "not_found" };
        await setGlobalCompactionSetting("enabled", enabled);
        const managed = session.getManagedMetadata?.();
        if (managed && !session.getRootSessionManager?.()) {
            return { ok: true, enabled, deferred: true };
        }
        const rootAgentSession = getRuntimeRootAgentSession(session);
        if (!rootAgentSession?.setAutoCompactionEnabled) return { ok: false, error: "unsupported" };
        rootAgentSession.setAutoCompactionEnabled(enabled);
        await rootAgentSession.settingsManager?.flush?.();
        return { ok: true, enabled };
    }

    requestSessionHelp(sessionId: string) {
        const session = this.services.sessionHost.getSession(sessionId);
        if (!session) return { ok: false, error: "not_found" };
        this.events.emitSessionEvent(sessionId, {
            type: RuntimeEventTypes.KEYBOARD_HELP,
            title: "Keyboard shortcuts",
            items: KEYBOARD_HELP_ITEMS.map((item) => ({ ...item })),
        });
        return { ok: true };
    }

    cycleSessionThinkingLevel(
        sessionId: string,
    ): RuntimeThinkingResult | Promise<RuntimeThinkingResult | ManagedOperationFailure> {
        /** @param {import('../host.ts').HostedSession} session */
        const run = (session: import("../host.ts").HostedSession): RuntimeThinkingResult => {
            const rootAgentSession = getRuntimeRootAgentSession(session);
            const levels: import("../host.ts").ThinkingLevel[] = [
                "off",
                "minimal",
                "low",
                "medium",
                "high",
                "xhigh",
                "max",
            ];
            const currentLevel = session.getThinkingLevel();
            const next =
                rootAgentSession?.cycleThinkingLevel?.() ?? levels[(levels.indexOf(currentLevel) + 1) % levels.length];
            if (next === undefined) {
                this.events.emitSessionEvent(sessionId, {
                    type: RuntimeEventTypes.SYSTEM_STATUS,
                    message: "Current model does not support thinking",
                });
                return { ok: false, error: "unsupported", thinkingLevel: currentLevel };
            }
            session.setThinkingLevel(next);
            session.getRootSessionManager()?.appendThinkingLevelChange?.(next);
            const managed = this.services.remotePersistence && session.getManagedMetadata();
            if (managed) session.setManagedMetadata({ ...managed, thinkingLevel: next });
            this.events.emitSessionEvent(sessionId, {
                type: RuntimeEventTypes.THINKING_LEVEL_CHANGED,
                thinkingLevel: next,
            });
            return { ok: true, thinkingLevel: next };
        };
        const session = this.services.sessionHost.getSession(sessionId);
        if (!session) return { ok: false, error: "not_found", thinkingLevel: "off" };
        const managed = session.getManagedMetadata?.();
        if (managed && !session.getRootSessionManager?.()) {
            return this.managedOperations.runManagedStandaloneMutation(sessionId, "set_thinking_level", run, {
                activateAgent: true,
            });
        }
        return run(session);
    }

    async compactSession(
        sessionId: string,
        instructions?: string,
        commandInvocationId?: string,
    ): Promise<RuntimeCompactionResult | ManagedOperationFailure> {
        return await this.managedOperations.runManagedStandaloneMutation(
            sessionId,
            "compact",
            async (session) => {
                const rootAgentSession = getRuntimeRootAgentSession(session);
                const compact = rootAgentSession?.compact;
                if (!compact) throw new Error("Runtime session cannot be compacted.");
                const manager = session.getRootSessionManager();
                const latestCompaction = () => manager?.getBranch?.().findLast((entry) => entry.type === "compaction");
                const previousCompactionId = latestCompaction()?.id;
                const checkpoint = readCurrentPairCheckpoint(session);
                const previousCommandId = session.activeCommandInvocationId;
                if (commandInvocationId) session.activeCommandInvocationId = commandInvocationId;
                try {
                    const compacted = await this.events.runBusyOperation(session.id, () =>
                        compact.call(rootAgentSession, instructions),
                    );
                    if (checkpoint) recordPairCheckpointSnapshot(session, checkpoint);
                    recordExecutionWorkflowSnapshot(session);
                    const entry = latestCompaction();
                    if (entry && entry.id !== previousCompactionId) {
                        this.events.appendPendingReplayEvents(
                            sessionId,
                            createReplayEvents(sessionId, [entry], {
                                segmentId: session.getManagedMetadata()?.currentSegmentId,
                            }),
                        );
                    }
                    return compacted;
                } finally {
                    await drainSessionCompactionMetrics(rootAgentSession);
                    session.activeCommandInvocationId = previousCommandId;
                }
            },
            { activateAgent: true },
        );
    }

    async reloadSession(sessionId: string): Promise<RuntimeMutationResult> {
        const promptReadySession = this.services.sessionHost.getSession(sessionId);
        if (
            promptReadySession &&
            this.lifecycle.hasPendingProject(sessionId) &&
            !promptReadySession.getManagedMetadata?.()
        ) {
            await getSettingsManager(promptReadySession.cwd).reload();
            promptReadySession.clearUserModelOverride?.();
            promptReadySession.mergePendingManagedTurnIntent?.({ model: "", provider: "" });
            const activeAgentInfo = promptReadySession.getActiveAgentInfo?.() || null;
            const agentName = activeAgentInfo?.agentName || primaryAgentIds.ROUTER;
            promptReadySession.resetAgentInfoStack(
                agentRegistry.displayName(agentName, promptReadySession.cwd),
                "",
                "",
                agentName,
            );
            const refreshed = this.markPromptReadyAgent(sessionId, { agentName });
            if (refreshed.ok) refreshNativeSettings();
            if (refreshed.ok) await this.events.emitCommandCatalogChanged(sessionId, promptReadySession);
            return refreshed.ok ? { ok: true, deferred: true } : refreshed;
        }
        return await this.managedOperations.runManagedStandaloneMutation(
            sessionId,
            "reload",
            async (session, capability) => {
                const agentName = session.getRootAgentName();
                if (!agentName) return { ok: false };
                const rebuildOptions = session.rootAgentState.readRebuildOptions();
                await getSettingsManager(session.cwd).reload();
                await this.activateSessionAgent(session, {
                    ...rebuildOptions,
                    agentName,
                    forceRebuild: true,
                    reloadMcpTools: true,
                    ...(capability ? { managedOperationCapability: capability } : {}),
                });
                refreshNativeSettings();
                await this.events.emitCommandCatalogChanged(sessionId, session);
                return { ok: true };
            },
            { activateAgent: true },
        );
    }

    setSessionThinkingLevel(
        sessionId: string,
        thinkingLevel: import("../host.ts").ThinkingLevel,
    ): RuntimeMutationResult | Promise<RuntimeMutationResult> {
        const run = (session: import("../host.ts").HostedSession) => {
            const root = getRuntimeRootAgentSession(session);
            root?.setThinkingLevel?.(thinkingLevel);
            session.setThinkingLevel(thinkingLevel);
            session.getRootSessionManager()?.appendThinkingLevelChange?.(thinkingLevel);
            const managed = this.services.remotePersistence && session.getManagedMetadata();
            if (managed) session.setManagedMetadata({ ...managed, thinkingLevel });
            this.events.emitSessionEvent(session.id, { type: RuntimeEventTypes.THINKING_LEVEL_CHANGED, thinkingLevel });
            return { ok: true, thinkingLevel };
        };
        const session = this.services.sessionHost.getSession(sessionId);
        if (!session) return { ok: false, error: "not_found" };
        const managed = session.getManagedMetadata?.();
        if (!managed && this.lifecycle.hasPendingProject(sessionId)) {
            session.mergePendingManagedTurnIntent?.({ thinkingLevel });
        }
        if (managed && !session.getRootSessionManager?.()) {
            return this.managedOperations.runManagedStandaloneMutation(sessionId, "set_thinking_level", run, {
                activateAgent: false,
            });
        }
        return run(session);
    }

    async refreshMcpTools(
        hostedSession: import("../host.ts").HostedSession,
        requestServers?: McpRequestServer[],
        forceReload = false,
    ) {
        if (requestServers) hostedSession.setMcpRequestServers(requestServers);
        if (!forceReload && !requestServers && hostedSession.getMcpIntegration?.()) return null;
        const resolved = await resolveMcpConfig({
            cwd: hostedSession.cwd,
            requestServers: hostedSession.getMcpRequestServers?.() || [],
        });
        for (const item of resolved.warnings) {
            emitSystemStatus(
                hostedSession,
                `[RunWield] MCP warning (${item.stage}${
                    item.serverName ? `/${item.serverName}` : ""
                }): ${item.message}`,
                { level: "warning" },
            );
        }
        const started = await startMcpIntegration({
            cwd: hostedSession.cwd,
            agentDir: getSettingsDir("global"),
            servers: resolved.servers,
            settingsManager: resolved.servers.length ? getSettingsManager(hostedSession.cwd) : undefined,
            createTransport: resolved.createTransport,
        });
        for (const item of started.warnings) {
            emitSystemStatus(
                hostedSession,
                `[RunWield] MCP warning (${item.stage}${
                    item.serverName ? `/${item.serverName}` : ""
                }): ${item.message}`,
                { level: "warning" },
            );
        }
        return started.integration;
    }

    async runMcpCommand(sessionId: string, args: string) {
        const session = this.services.sessionHost.getSession(sessionId);
        if (!session) return { ok: false, error: "not_found", notifications: [] };
        if (session.isTurnActive()) throw new SessionTurnInProgressError(session.id);
        const started = await this.refreshMcpTools(session);
        if (started) await session.setMcpIntegration(started);
        const notifications = (await session.getMcpIntegration()?.runCommand(args)) ?? [];
        return { ok: true, notifications };
    }

    async activateSessionAgent(
        hostedSession: import("../host.ts").HostedSession,
        options: import("../active-agent.ts").AgentSwitchOptions,
    ) {
        if (this.lifecycle.hasPendingProject(hostedSession.id)) {
            await this.lifecycle.prepareDeferredManagedCreation(hostedSession);
        }
        const mcpIntegration = options.mcpRootTools
            ? null
            : await this.refreshMcpTools(hostedSession, options.mcpServers, options.reloadMcpTools === true);
        const activationOptions = mcpIntegration
            ? { ...options, mcpRootTools: mcpIntegration.getTools(), mcpIntegration }
            : options;
        try {
            const capability = options.managedOperationCapability || hostedSession.getManagedOperationCapability();
            capability?.signal?.throwIfAborted();
            const result = await switchActiveAgent(hostedSession, activationOptions);
            if (mcpIntegration) await hostedSession.setMcpIntegration(mcpIntegration);
            return result;
        } catch (error) {
            if (mcpIntegration) await mcpIntegration.close().catch(() => {});
            throw error;
        }
    }

    async alignActiveExecutionWorkflowOwner(hostedSession: import("../host.ts").HostedSession) {
        const workflow = hostedSession.getActiveExecutionWorkflow();
        const saved = readSavedRepairSegment(hostedSession)?.repair;
        const kind = hostedSession.getManagedOperationCapability()?.getCurrentSegmentKind?.();
        const repairAgentActive = hostedSession.getRootAgentName() === primaryAgentIds.REVIEWER_FEEDBACK_ENGINEER;
        if (
            !saved &&
            (kind === "semantic_repair" || kind === "validation_repair") &&
            (workflow?.validationRepairGeneration || repairAgentActive)
        )
            throw new Error("This Session's repair record is unavailable. Load the Plan to continue.");
        // A finished repair leaves its transcript marker behind after the Plan workflow is released.
        if (saved && (workflow?.validationRepairGeneration || (!workflow && repairAgentActive))) {
            if (
                !workflow ||
                saved.repair.repairGeneration !== workflow.validationRepairGeneration ||
                saved.session.runwieldSessionId !== hostedSession.getManagedMetadata()?.runwieldSessionId ||
                !workflowSegmentHandoffs.matchesExecutionAttempt(saved.activeWorkflow, workflow)
            )
                throw new Error("This Session no longer owns the saved repair. Load the Plan to continue.");
            const projectRoot = workflow.projectRoot || hostedSession.cwd;
            const { project, plan } = await readValidationPlan({
                projectRoot,
                planName: saved.plan.planName,
                expectedPlanId: saved.plan.planId,
                expectedExecutionId: workflow.executionId,
            });
            await withValidationWriter(hostedSession, project, plan, workflow.writer, async (writer) => {
                const cwd = await workflowSegmentHandoffs.prepareRepairTurn(projectRoot, saved, writer, {
                    signal: hostedSession.operationStopSignal,
                    setupInteraction: sessionExecutionSetupInteraction(hostedSession),
                    assertLive: () => hostedSession.getManagedOperationCapability()?.assertLive(),
                });
                hostedSession.getManagedOperationCapability()?.assertLive();
                await this.activateSessionAgent(hostedSession, {
                    agentName: primaryAgentIds.REVIEWER_FEEDBACK_ENGINEER,
                    cwd,
                });
                if (writer !== workflow.writer)
                    hostedSession.setActiveExecutionWorkflow({ ...workflow, project, writer });
            });
            return;
        }
        const executionAgent = executionRoles.activeRuntimeAgent(workflow) || "";
        if (!executionAgent) return;
        const executionCwd = typeof workflow?.executionCwd === "string" ? workflow.executionCwd : "";
        await this.activateSessionAgent(hostedSession, {
            agentName: executionAgent,
            ...(executionCwd ? { cwd: executionCwd } : {}),
        });
    }

    ensureSessionProjectForCwd(cwd: string) {
        if (!this.services.sessionStore) return null;
        try {
            mkdirSync(cwd, { recursive: true });
        } catch (error) {
            if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;
        }
        return this.services.sessionStore.ensureRuntimeProject({ root: cwd });
    }

    private async activateSelectedAgent(
        hostedSession: import("../host.ts").HostedSession,
        options: AgentSwitchOptions,
    ) {
        if (this.lifecycle.hasPendingProject(hostedSession.id)) {
            await this.lifecycle.prepareDeferredManagedCreation(hostedSession);
        }
        let cwd = options.cwd;
        if (!cwd && (!hostedSession.getActiveExecutionWorkflow() || options.releaseActiveWorkflow)) {
            const agentName = agentRegistry.normalizeName(options.agentName);
            if (agentName === primaryAgentIds.ENGINEER) cwd = selectLaunchCheckout(hostedSession);
            if (options.releaseActiveWorkflow && isPlanningAgent(agentName)) {
                return withSelectedPlanningCheckout(hostedSession, agentName, (planningCwd) =>
                    this.activateSessionAgent(hostedSession, { ...options, cwd: planningCwd }),
                );
            }
        }
        return this.activateSessionAgent(hostedSession, { ...options, cwd });
    }

    async switchAgent(
        sessionId: string,
        options: {
            agentName: string;
            model?: string;
            cwd?: string;
            forceRebuild?: boolean;
            releaseActiveWorkflow?: boolean;
            customTools?: import("@earendil-works/pi-coding-agent").ToolDefinition[];
            mcpRootTools?: import("@earendil-works/pi-coding-agent").ToolDefinition[];
            mcpIntegration?: McpIntegration;
            toolNames?: string[];
            reloadMcpTools?: boolean;
            mcpServers?: McpRequestServer[];
        },
    ): Promise<RuntimeMutationResult> {
        const session = this.services.sessionHost.getSession(sessionId);
        if (!session) return { ok: false, error: "not_found" };
        if (session.isTurnActive()) throw new SessionTurnInProgressError(session.id);
        let result;
        if (this.lifecycle.hasPendingProject(sessionId)) {
            if (this.services.remotePersistence) {
                result = this.markPromptReadyAgent(sessionId, options);
                if (result.ok) await this.events.emitCommandCatalogChanged(sessionId, session);
            } else {
                if (this.managedOperations.hasOperation(sessionId)) {
                    return { ok: false, error: "managed_operation_in_progress" };
                }
                result = await this.activateSelectedAgent(session, options);
            }
        } else {
            result = await this.managedOperations.runManagedStandaloneMutation(
                sessionId,
                "switch_agent",
                async (activeSession, capability) => {
                    return await this.activateSelectedAgent(activeSession, {
                        ...options,
                        ...(capability ? { managedOperationCapability: capability } : {}),
                    });
                },
                { activateAgent: false },
            );
        }
        if (result.ok && (options.releaseActiveWorkflow || session.getPendingManagedTurnIntent().agentName)) {
            session.mergePendingManagedTurnIntent({ agentName: result.agentName });
        }
        return result;
    }
}
