import { getCurrentSystemMessage, type AssistantMessage, type UserMessage } from "@earendil-works/pi-ai";
import {
    estimateTokens,
    shouldCompact,
    type AgentSession,
    type AgentSessionEvent,
} from "@earendil-works/pi-coding-agent";
import { agentRegistry } from "@runwield/agents";
import { codingAgent } from "@runwield/pi-ai/coding-agent";
import type { RunWieldModel } from "@runwield/pi-ai/models";
import type { TurnInput } from "@runwield/pi-ai/turn";
import { recordExecutionWorkflowSnapshot } from "./execution-workflow-session.ts";
import type { HostedSession } from "./hosted-session.ts";
import { readCurrentPairCheckpoint, recordPairCheckpointSnapshot } from "./pair-checkpoints.ts";
import { readRequestAttemptEntries, recordRequestAttemptSnapshot } from "./request-attempts.ts";

const { primary: primaryAgentIds } = agentRegistry.ids;

/** The new native Pi Session and the Agent and transcript it will serve. */
export interface InstallNativePromptCompactionOptions {
    session: AgentSession;
    agentName: string;
    hostedSession?: HostedSession | null;
}

type ContextCapacityModel = Pick<RunWieldModel, "contextWindow" | "provider" | "id">;

/** Prepared prompt for the next native Pi dispatch. */
export interface PrepareNativePromptContextOptions {
    session: AgentSession;
    prompt: TurnInput;
    agentName: string;
}

/** Prepared prompt for a temporary Pi turn that needs to preserve the current context. */
export interface RequireNativePromptFitOptions {
    session: AgentSession;
    prompt: TurnInput;
    model: ContextCapacityModel | undefined;
}

/** The estimated input and model for a native turn that must fit without compaction. */
export interface RequireContextCapacityOptions {
    model: ContextCapacityModel;
    estimatedInputTokens: number;
}

/** Throw guidance when a backend's estimated input exceeds the selected model window. */
export function requireContextCapacity({ model, estimatedInputTokens }: RequireContextCapacityOptions): void {
    if (
        typeof model.contextWindow !== "number" ||
        model.contextWindow <= 0 ||
        estimatedInputTokens <= model.contextWindow
    )
        return;
    const modelLabel = `${model.provider || ""}/${model.id || ""}`.replace(/^\//, "") || "the selected model";
    throw new Error(
        `The current Session history does not fit ${modelLabel}. Estimated input: ${estimatedInputTokens} tokens; context window: ${model.contextWindow} tokens. Compact the Session, start a fresh Session, or choose a larger model.`,
    );
}

type AutomaticCompactionReason = Exclude<Extract<AgentSessionEvent, { type: "compaction_start" }>["reason"], "manual">;

interface PiCompactionHooks extends Pick<AgentSession, "model"> {
    _checkCompaction?: (assistantMessage: AssistantMessage, skipAbortedCheck?: boolean) => Promise<boolean>;
    _runAutoCompaction?: (reason: AutomaticCompactionReason, willRetry: boolean) => Promise<boolean>;
}

interface EngineerCompactionState {
    armed: boolean;
    postCompactionBaselineTokens: number | null;
}

const ENGINEER_COMPACTION_CONTEXT_RATIO = 0.6;
const ENGINEER_COMPACTION_MAX_TOKENS = 120_000;
const ENGINEER_COMPACTION_REARM_GROWTH_RATIO = 0.05;
const ENGINEER_COMPACTION_REARM_MAX_GROWTH_TOKENS = 8_000;
const ENGINEER_AGENT_NAMES: ReadonlySet<string> = new Set([
    primaryAgentIds.ENGINEER,
    primaryAgentIds.PLAN_ENGINEER,
    primaryAgentIds.FRONTEND_ENGINEER,
    primaryAgentIds.REVIEWER_FEEDBACK_ENGINEER,
]);

const installedSessions = new WeakSet<AgentSession>();
const engineerCompactionStates = new WeakMap<AgentSession, EngineerCompactionState>();

function getEngineerCompactionState(session: AgentSession): EngineerCompactionState {
    let state = engineerCompactionStates.get(session);
    if (!state) {
        state = { armed: true, postCompactionBaselineTokens: null };
        engineerCompactionStates.set(session, state);
    }
    return state;
}

/**
 * Prevent repeated compaction when a summary itself remains above the early
 * threshold. Re-arm immediately below the threshold. Above it, require new
 * context equal to 5% of the window, capped at 8K tokens.
 */
function shouldRunEngineerCompaction(
    session: AgentSession,
    currentTokens: number,
    totalTokens: number,
    threshold: number,
    contextWindow: number,
): boolean {
    const state = getEngineerCompactionState(session);
    if (!state.armed) {
        if (currentTokens < threshold) {
            state.armed = true;
            state.postCompactionBaselineTokens = null;
        } else if (state.postCompactionBaselineTokens === null) {
            state.postCompactionBaselineTokens = currentTokens;
            return false;
        } else {
            const requiredGrowth = Math.min(
                Math.max(1, Math.floor(contextWindow * ENGINEER_COMPACTION_REARM_GROWTH_RATIO)),
                ENGINEER_COMPACTION_REARM_MAX_GROWTH_TOKENS,
            );
            if (currentTokens - state.postCompactionBaselineTokens < requiredGrowth) return false;
            state.armed = true;
            state.postCompactionBaselineTokens = null;
        }
    }
    return totalTokens >= threshold;
}

function markEngineerCompactionComplete(session: AgentSession) {
    const state = getEngineerCompactionState(session);
    state.armed = false;
    state.postCompactionBaselineTokens = null;
}

function engineerCompactionThreshold(agentName: string, contextWindow: number): number | null {
    if (!ENGINEER_AGENT_NAMES.has(agentName) || !Number.isFinite(contextWindow) || contextWindow <= 0) return null;
    return Math.min(Math.floor(contextWindow * ENGINEER_COMPACTION_CONTEXT_RATIO), ENGINEER_COMPACTION_MAX_TOKENS);
}

function piHooks(session: AgentSession): PiCompactionHooks {
    // Pi 1.6 exposes manual compaction publicly. Its private automatic entry points
    // retain the threshold/overflow reason, normal hooks, and retry and queue handling.
    const publicSession: Pick<AgentSession, "model"> = session;
    return publicSession as PiCompactionHooks;
}

function callsTaskCompleted(message: AssistantMessage): boolean {
    return (
        message.role === "assistant" &&
        Array.isArray(message.content) &&
        message.content.some(
            (block) =>
                (block.type === "toolCall" || String(block.type) === "tool_use") &&
                "name" in block &&
                block.name === "task_completed",
        )
    );
}

function preserveCompactedBranchRecords(session: AgentSession, hooks: PiCompactionHooks, hostedSession: HostedSession) {
    const runAutoCompaction = hooks._runAutoCompaction;
    if (!runAutoCompaction) return;
    hooks._runAutoCompaction = async function (reason, willRetry) {
        const manager = hostedSession.getRootSessionManager();
        const checkpoint = readCurrentPairCheckpoint(hostedSession);
        const requestAttempt = manager ? readRequestAttemptEntries(manager).at(-1) : null;
        const unsubscribe = session.subscribe((event) => {
            if (event.type !== "compaction_end" || !event.result || event.aborted) return;
            if (checkpoint) recordPairCheckpointSnapshot(hostedSession, checkpoint);
            recordExecutionWorkflowSnapshot(hostedSession);
            if (manager && requestAttempt?.phase === "started") {
                recordRequestAttemptSnapshot(manager, requestAttempt);
            }
        });
        try {
            return await runAutoCompaction.call(this, reason, willRetry);
        } finally {
            unsubscribe();
        }
    };
}

function install({ session, agentName, hostedSession }: InstallNativePromptCompactionOptions): void {
    if (installedSessions.has(session)) return;
    installedSessions.add(session);
    const hooks = piHooks(session);
    if (hostedSession) preserveCompactedBranchRecords(session, hooks, hostedSession);
    const checkCompaction = hooks._checkCompaction;
    if (!checkCompaction) return;

    const isEngineer = ENGINEER_AGENT_NAMES.has(agentName);
    if (isEngineer) {
        session.subscribe((event) => {
            if (event.type === "compaction_end" && event.result && !event.aborted) {
                markEngineerCompactionComplete(session);
            }
        });
    }

    hooks._checkCompaction = async function (message, skipAbortedCheck = true) {
        if (callsTaskCompleted(message)) return false;

        // Leave Pi's configured threshold, overflow recovery, and continuation handling in place.
        const shouldContinue = await checkCompaction.call(this, message, skipAbortedCheck);
        if (shouldContinue || !isEngineer) return shouldContinue;
        if (skipAbortedCheck && message.stopReason === "aborted") return false;
        if (!session.settingsManager?.getCompactionSettings?.()?.enabled) return false;

        const contextWindow = session.model?.contextWindow ?? 0;
        const threshold = engineerCompactionThreshold(agentName, contextWindow);
        const currentTokens = session.getContextUsage?.()?.tokens;
        if (threshold === null || typeof currentTokens !== "number") return false;
        if (!shouldRunEngineerCompaction(session, currentTokens, currentTokens, threshold, contextWindow)) return false;
        return (await hooks._runAutoCompaction?.call(this, "threshold", false)) ?? false;
    };
}

function estimatePendingPromptTokens(prompt: TurnInput): number {
    const message: UserMessage = {
        role: "user",
        content: [{ type: "text", text: prompt.text }, ...(prompt.images || [])],
        timestamp: Date.now(),
    };
    return estimateTokens(message);
}

function estimateCurrentContextTokens(session: AgentSession): number {
    const usage = session.getContextUsage?.();
    // Pi includes trailing messages and skips aborted usage. Do not override its
    // count with accumulated instructions that the provider does not receive.
    if (typeof usage?.tokens === "number") return usage.tokens;
    const messages = session.sessionManager.buildSessionContext().messages;
    const currentSystem = getCurrentSystemMessage(messages);
    const systemTokens = estimateTokens({
        role: "system",
        content: session.systemPrompt,
        toolsAdded: currentSystem?.toolsAdded,
        timestamp: Date.now(),
    });
    return systemTokens + codingAgent.estimateMessageTokens(messages.filter((message) => message.role !== "system"));
}

function requirePromptFit({ session, prompt, model }: RequireNativePromptFitOptions): void {
    if (typeof model?.contextWindow !== "number" || model.contextWindow <= 0) return;
    requireContextCapacity({
        model,
        estimatedInputTokens: estimateCurrentContextTokens(session) + estimatePendingPromptTokens(prompt),
    });
}

async function preparePrompt({ session, prompt, agentName }: PrepareNativePromptContextOptions): Promise<void> {
    const settings = session.settingsManager?.getCompactionSettings?.();
    if (!settings?.enabled || session.isStreaming || session.isCompacting) return;
    const contextWindow = session.model?.contextWindow ?? 0;
    if (typeof contextWindow !== "number" || contextWindow <= 0) return;

    const currentTokens = estimateCurrentContextTokens(session);
    const totalTokens = currentTokens + estimatePendingPromptTokens(prompt);
    const threshold = engineerCompactionThreshold(agentName, contextWindow);
    const needsCompaction =
        threshold === null
            ? shouldCompact(totalTokens, contextWindow, settings)
            : shouldRunEngineerCompaction(session, currentTokens, totalTokens, threshold, contextWindow);
    if (needsCompaction) await piHooks(session)._runAutoCompaction?.call(session, "threshold", false);
}

/** Compaction policy for hosts that submit prepared prompts to native Pi Sessions. */
export const nativePiPromptCompaction = {
    /**
     * Bind automatic compaction policy once when constructing a Pi Session. Skip checks for
     * assistant messages that call `task_completed`, apply the Engineer threshold, and re-record
     * current Pair, workflow, and started-request evidence after successful automatic compaction.
     */
    install,

    /**
     * Include the prepared prompt in Pi's context budget and await eligible threshold compaction
     * before dispatch. Pi handles the summary, extension hooks, and compaction events.
     */
    preparePrompt,

    /** Throw guidance when a temporary turn and the existing history exceed the model's context window. */
    requirePromptFit,
};
