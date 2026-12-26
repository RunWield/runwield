/**
 * @module shared/session/agent-switching
 * Adapter-neutral active Agent switch transaction.
 */

import { appendDebugLog } from "@runwield/session-runtime/host/debug-log";
import { createPairCheckpointTool } from "@runwield/session-runtime/host/pair-checkpoint";
import { createAgentHandler } from "./active-agent-handler.ts";
import { readPersistedActiveAgentName, readPersistedManualModelState } from "@runwield/session-runtime/transcript";
import { agentRegistry } from "@runwield/agents";
import { modelPreferences } from "@runwield/pi-ai/model-presets";
import {
    ensureRootAgentSession,
    markRootAgentSwitch,
    runRootTurn,
    shouldReuseExistingRootSession,
} from "@runwield/session-runtime/host/native-session";
import {
    emitHostedSessionRuntimeEvent,
    type AgentHandler,
    type HostedSession,
    type ThinkingLevel,
} from "@runwield/session-runtime/host";
import { emitSystemStatus } from "./event-publication.ts";
import { isPlanningAgent } from "./planning-checkout.ts";
import { RuntimeEventTypes } from "@runwield/session-runtime/events";

import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { SessionManager, ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { ImageAttachment } from "@runwield/session-runtime/events";
import type { TriageMeta } from "@runwield/workflow/state";
import type { McpIntegration } from "@runwield/pi-ai/mcp";
import type { McpRequestServer } from "@runwield/session-runtime/mcp/host";
import type { ManagedOperationCapability } from "@runwield/session-runtime/host";
import type { RequestDispatchKind } from "@runwield/session-runtime/request-attempts";

export interface AgentSwitchOptions {
    agentName: string;
    model?: string;
    thinkingLevelOverride?: ThinkingLevel;
    cwd?: string;
    images?: ImageAttachment[];
    forceRebuild?: boolean;
    reloadMcpTools?: boolean;
    sessionManager?: SessionManager;
    triageMeta?: TriageMeta;
    subAgentDefinition?: Parameters<typeof ensureRootAgentSession>[0]["subAgentDefinition"];
    customTools?: ToolDefinition[];
    usePairCheckpointTool?: boolean;
    mcpRootTools?: ToolDefinition[];
    mcpIntegration?: McpIntegration;
    toolNames?: string[];
    projectStateContext?: string;
    includeEditFallback?: boolean;
    debugLogPath?: string;
    releaseActiveWorkflow?: boolean;
    managedOperationCapability?: ManagedOperationCapability;
    mcpServers?: McpRequestServer[];
}

export interface AgentSwitchResult {
    ok: true;
    agentName: string;
    model?: string;
    changed: boolean;
}

export interface ActiveAgentTurnOptions extends Omit<
    AgentSwitchOptions,
    | "usePairCheckpointTool"
    | "thinkingLevelOverride"
    | "reloadMcpTools"
    | "mcpRootTools"
    | "mcpIntegration"
    | "releaseActiveWorkflow"
    | "managedOperationCapability"
    | "mcpServers"
> {
    hostedSession: HostedSession;
    userRequest: string;
    dispatchKind?: RequestDispatchKind;
    /** True when continuing the preceding failed or interrupted request. */
    resumePreviousRequest?: boolean;
    /** Stable identity for the controller-owned task being continued. */
    taskId?: string;
    signal?: AbortSignal;
}

interface AgentSwitchMetadata {
    agentName: string;
    model?: string;
    cwd?: string;
}

interface AgentHandlerMetadata {
    agentName: string;
}

const switchMetadata = new WeakMap<HostedSession, AgentSwitchMetadata>();

const handlerMetadata = new WeakMap<AgentHandler, AgentHandlerMetadata>();

async function releaseActiveWorkflowAfterUserSwitch(hostedSession: HostedSession, agentName: string) {
    if (!isPlanningAgent(agentName)) await hostedSession.leaveDraft?.();
    const workflow = hostedSession.getActiveExecutionWorkflow?.() || null;
    if (!workflow) return;
    const planName = typeof workflow.planName === "string" && workflow.planName ? workflow.planName : "quick-fix";
    await hostedSession.leaveActiveExecutionWorkflow();
    return planName === "quick-fix"
        ? `RunWield released the QUICK_FIX workflow. There is no resumable Plan, and working-tree edits remain in place.`
        : `RunWield released the workflow for ${planName}. Plan and worktree recovery evidence remain available through /load-plan.`;
}

/**
 * Release the selected Agent for RunWield-owned work without disposing its context.
 *
 */
export function releaseActiveAgent(hostedSession: HostedSession) {
    hostedSession.assertActive();
    hostedSession.setRootAgentName(null);
    while (hostedSession.getActiveAgentInfo()) hostedSession.popAgentInfo();
    emitHostedSessionRuntimeEvent(hostedSession, {
        type: RuntimeEventTypes.AGENT_CHANGED,
        agentName: "",
        busyLines: [],
    });
}

/**
 * Switch a HostedSession's root Agent as one completed transaction.
 * The target root Agent Session is built before the active handler is replaced,
 * so construction failures leave the previous root/handler pair intact.
 *
 */
export async function switchActiveAgent(
    hostedSession: HostedSession,
    options: AgentSwitchOptions,
): Promise<AgentSwitchResult> {
    if (!hostedSession) throw new Error("switchActiveAgent requires a HostedSession");
    hostedSession.assertActive();
    const managedOperationCapability =
        options.managedOperationCapability || hostedSession.getManagedOperationCapability?.() || undefined;
    const requestedAgent = String(options?.agentName || "").trim();
    if (!requestedAgent) throw new Error("switchActiveAgent requires an agentName");
    const agentName = agentRegistry.normalizeName(requestedAgent);
    const customTools = options.usePairCheckpointTool
        ? [createPairCheckpointTool({ hostedSession })]
        : options.customTools;
    const activeTransitionId = hostedSession.getAgentTransitionId?.() || null;
    const ownsTransition = !activeTransitionId;
    const transitionId = activeTransitionId || hostedSession.beginAgentTransition();
    const completeOwnedTransition = () => {
        if (ownsTransition) hostedSession.completeAgentTransition(transitionId);
    };

    const previousAgentName = hostedSession.getRootAgentName();
    const previousHandler = hostedSession.getActiveOnMessage();
    const previousRootSession = hostedSession.getRootAgentSession();
    const activeModelState = hostedSession.getActiveModelState?.() || { model: "" };
    const rootSwitchState = hostedSession.rootAgentState.readSelection();
    const previousSwitch = switchMetadata.get(hostedSession);
    const effectiveModel = rootSwitchState?.model ?? previousSwitch?.model ?? activeModelState.model;
    const sessionManager = options.sessionManager || hostedSession.getRootSessionManager?.() || undefined;
    const persistedAgentName = readPersistedActiveAgentName(sessionManager);
    const selectionAgent = previousAgentName || persistedAgentName || hostedSession.getActiveAgentInfo?.()?.agentName;
    const changesAgent =
        !!selectionAgent && agentRegistry.normalizeName(selectionAgent) !== agentRegistry.normalizeName(agentName);
    const inheritedManualModel = (() => {
        if (!changesAgent && hostedSession.isUserModelOverride?.()) {
            return activeModelState.provider && !activeModelState.model.startsWith(`${activeModelState.provider}/`)
                ? `${activeModelState.provider}/${activeModelState.model}`
                : activeModelState.model;
        }
        const persisted = readPersistedManualModelState(sessionManager, agentName);
        if (!persisted) return undefined;
        return persisted.provider ? `${persisted.provider}/${persisted.model}` : persisted.model;
    })();
    const modelOverride = options.model ?? inheritedManualModel;
    const cwdProvided = Object.hasOwn(options, "cwd") && typeof options.cwd === "string" && options.cwd.length > 0;
    const requestedCwd = cwdProvided ? String(options.cwd) : "";
    const configuredModel =
        modelOverride === undefined
            ? modelPreferences.forAgent(requestedCwd || hostedSession.cwd, agentName).model
            : undefined;
    const requestedModel = modelOverride ?? configuredModel;
    const modelChanged = requestedModel !== undefined && requestedModel !== effectiveModel;
    const effectiveCwd = rootSwitchState?.cwd ?? previousSwitch?.cwd ?? hostedSession.cwd;
    const cwdChanged = cwdProvided && options.cwd !== effectiveCwd;
    const customRootConfigurationProvided = Boolean(
        options.subAgentDefinition ||
        customTools ||
        options.mcpRootTools ||
        options.toolNames ||
        options.triageMeta ||
        options.projectStateContext !== undefined ||
        options.includeEditFallback !== undefined ||
        options.debugLogPath,
    );
    const rootOptions = {
        agentName,
        modelOverride,
        thinkingLevelOverride: options.thinkingLevelOverride,
        cwd: requestedCwd || effectiveCwd,
        sessionManager: options.sessionManager,
        images: options.images,
        triageMeta: options.triageMeta,
        subAgentDefinition: options.subAgentDefinition,
        customTools,
        mcpRootTools: options.mcpRootTools,
        mcpIntegration: options.mcpIntegration,
        toolNames: options.toolNames,
        projectStateContext: options.projectStateContext,
        includeEditFallback: options.includeEditFallback,
        debugLogPath: options.debugLogPath,
        managedOperationCapability,
    };
    const canReuseRoot =
        previousRootSession &&
        !options.forceRebuild &&
        !modelChanged &&
        !cwdChanged &&
        !customRootConfigurationProvided &&
        shouldReuseExistingRootSession({ agentName }, previousAgentName);
    const shouldRebuildRoot = !canReuseRoot;
    const nextMetadata = {
        agentName,
        model: requestedModel ?? effectiveModel,
        cwd: requestedCwd || effectiveCwd,
    };
    const previousHandlerMetadata = typeof previousHandler === "function" ? handlerMetadata.get(previousHandler) : null;
    const canReuseHandler = Boolean(
        previousHandler &&
        previousHandlerMetadata &&
        previousHandlerMetadata.agentName === agentName &&
        !customRootConfigurationProvided,
    );

    if (!shouldRebuildRoot && canReuseHandler) {
        completeOwnedTransition();
        if (options.releaseActiveWorkflow) {
            const message = await releaseActiveWorkflowAfterUserSwitch(hostedSession, agentName);
            if (message) emitSystemStatus(hostedSession, message);
        }
        return { ok: true, agentName, model: options.model, changed: false };
    }

    // Stage the matching handler before the root builder can commit a
    // replacement. A handler-factory failure therefore leaves the previous
    // root/handler pair untouched.
    let handler;
    try {
        handler = createAgentHandler(agentName, {
            hostedSession,
            customTools,
        });
    } catch (error) {
        completeOwnedTransition();
        throw error;
    }
    handlerMetadata.set(handler, {
        agentName,
    });

    if (shouldRebuildRoot) {
        try {
            await ensureRootAgentSession({
                hostedSession,
                ...rootOptions,
                activeHandler: handler,
            });
        } catch (error) {
            completeOwnedTransition();
            throw error;
        }
        if (hostedSession.getActiveOnMessage() !== handler) {
            completeOwnedTransition();
            throw new Error("switchActiveAgent: root builder did not atomically commit the staged Agent handler");
        }
    } else {
        hostedSession.setActiveOnMessage(handler);
    }
    completeOwnedTransition();
    hostedSession.assertActive();
    if (requestedCwd) hostedSession.rebindProjectRoot(requestedCwd);
    // Clear only after a successful switch; a failed build must preserve the
    // previous Agent and its manual model selection.
    if (changesAgent) {
        hostedSession.clearUserModelOverride();
        if (hostedSession.getPendingManagedTurnIntent().manualModel) {
            hostedSession.mergePendingManagedTurnIntent({ model: "", provider: "", manualModel: false });
        }
    }
    switchMetadata.set(hostedSession, nextMetadata);
    const changed = shouldRebuildRoot || previousAgentName !== agentName || !canReuseHandler;
    const releaseMessage =
        options.releaseActiveWorkflow && (await releaseActiveWorkflowAfterUserSwitch(hostedSession, agentName));
    if (changed) {
        appendDebugLog(
            options.debugLogPath,
            [
                "",
                "========================================",
                "Event: AGENT SWITCH",
                `Timestamp: ${new Date().toISOString()}`,
                `From Agent: ${previousAgentName || "(none)"}`,
                `To Agent: ${agentName}`,
                `Root Session: ${shouldRebuildRoot ? "REBUILT" : "REUSED"}`,
                `Handler: ${canReuseHandler ? "REUSED" : "REPLACED"}`,
                "The next user turn is the first turn after this switch.",
                "========================================",
                "",
            ].join("\n"),
        );
        markRootAgentSwitch(hostedSession, {
            agentName,
            debugLogPath: options.debugLogPath,
        });
        const committedAgentName = hostedSession.getRootAgentName() || agentName;
        const committedDisplayName = hostedSession.getActiveAgentInfo?.()?.displayName || committedAgentName;
        // An explicit /agent request can switch away from a prompt-ready shell
        // before it has a durable root. Ordinary first activation stays silent
        // because there is no selected Agent identity yet.
        const previousRootIdentity = previousAgentName || persistedAgentName || selectionAgent || "";
        const rootHandoff =
            Boolean(previousRootIdentity) &&
            agentRegistry.normalizeName(previousRootIdentity) !== agentRegistry.normalizeName(committedAgentName);
        const committedBusyLines = agentRegistry.busyLines(committedAgentName, hostedSession.cwd);
        emitHostedSessionRuntimeEvent(hostedSession, {
            type: RuntimeEventTypes.AGENT_CHANGED,
            agentName: committedAgentName,
            displayName: committedDisplayName,
            model: options.model,
            ...(rootHandoff ? { rootHandoff: true } : {}),
            ...(cwdChanged
                ? {
                      checkoutChange: {
                          from: effectiveCwd,
                          to: requestedCwd,
                          ...(releaseMessage && { releaseMessage }),
                      },
                  }
                : {}),
            ...(committedBusyLines ? { busyLines: committedBusyLines } : {}),
        });
    }
    if (releaseMessage && !cwdChanged) emitSystemStatus(hostedSession, releaseMessage);
    return { ok: true, agentName, model: options.model, changed };
}

/**
 * Activate an Agent and run its root turn without exposing a state where the
 * root session and interactive handler belong to different Agents.
 *
 */
export async function runActiveAgentTurn(options: ActiveAgentTurnOptions): Promise<AgentMessage[]> {
    const {
        hostedSession,
        agentName,
        userRequest,
        images,
        sessionManager,
        triageMeta,
        model,
        cwd,
        forceRebuild,
        subAgentDefinition,
        customTools,
        toolNames,
        projectStateContext,
        includeEditFallback,
        debugLogPath,
        dispatchKind,
        resumePreviousRequest,
        taskId,
        signal,
    } = options;

    const switchOptions = {
        agentName,
        ...(model !== undefined ? { model } : {}),
        ...(cwd ? { cwd } : {}),
        ...(forceRebuild ? { forceRebuild } : {}),
        ...(sessionManager ? { sessionManager } : {}),
        ...(images ? { images } : {}),
        ...(triageMeta ? { triageMeta } : {}),
        ...(subAgentDefinition ? { subAgentDefinition } : {}),
        ...(customTools ? { customTools } : {}),
        ...(toolNames ? { toolNames } : {}),
        ...(projectStateContext !== undefined ? { projectStateContext } : {}),
        ...(includeEditFallback !== undefined ? { includeEditFallback } : {}),
        ...(debugLogPath ? { debugLogPath } : {}),
    };
    signal?.throwIfAborted();
    await switchActiveAgent(hostedSession, switchOptions);
    signal?.throwIfAborted();
    return await runRootTurn({
        hostedSession,
        agentName,
        userRequest,
        images,
        dispatchKind,
        resumePreviousRequest,
        taskId,
        signal,
    });
}

// Keep the legacy module export on the same implementation as planning and interactive turns.
export { createAgentHandler, type AgentHandlerOptions } from "./active-agent-handler.ts";
