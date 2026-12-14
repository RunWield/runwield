import type { AgentTurnTarget } from "../agent-turn-control.ts";
import { isRemovedAgyProvider } from "@runwield/pi-ai/models";
import { agentRegistry } from "@runwield/agents";
import { readPersistedModelState } from "../session-agent-selection.ts";
import { getModelRegistry } from "@runwield/pi-ai";
import type { RunWieldModelRegistry } from "@runwield/pi-ai/models";
import { parseProviderModel } from "@runwield/pi-ai";
import { getSettingsManager } from "@runwield/pi-ai/settings";
import { isGitRepository } from "@runwield/project-runtime/git-probe";
import { executionWorktreePathExists } from "@runwield/project-runtime/retained-worktrees";
import { readPersistedWorkflowContext } from "../workflow-context-session.ts";

import { prepareWorktreeRegistry } from "@runwield/plans/checkout-worktree-registry";
import type { LocalFileSessionStore } from "../persistence.ts";
import type { CommittedTranscriptEvidence } from "../persistence/transcript-evidence.ts";
import { releasedSessionProjectRoot } from "./cataloged-checkout.ts";
import type { HostedSession } from "../host.ts";

/** Read publication release before opening a Session manager that can migrate the transcript. */
export async function readPublishedSessionProjectRoot(
    session: HostedSession,
    store: LocalFileSessionStore,
    captured?: CommittedTranscriptEvidence,
) {
    const managed = session.getManagedMetadata();
    if (!managed) return;
    const segment = store.getCurrentSessionSegment(managed.runwieldSessionId);
    if (!segment) return;
    const manifest = store.readSessionManifest(managed.runwieldSessionId, managed.projectId);
    if (!manifest || segment.segmentId !== manifest.generation?.currentSegmentId) return;
    // Dormant synchronization only needs a release check if its checkout went away.
    // A foreign writer can migrate the committed prefix while its activation is held.
    if (
        !captured &&
        (manifest.activation.state !== "idle" || (await executionWorktreePathExists(session.getActiveExecutionCwd())))
    )
        return;
    return await releasedSessionProjectRoot(store.sessionStorageDirectory ?? store.path, manifest, segment, captured);
}

/** A delivered execution keeps its transcript origin, but runs in the registered project. */
export function rebindPublishedSessionProjectRoot(session: HostedSession, projectRoot: string | undefined) {
    if (!projectRoot) return;
    if (session.cwd !== projectRoot) session.rebindProjectRoot(projectRoot);
    if (session.getActiveExecutionWorkflow()) session.restoreActiveExecutionWorkflow(null, null);
}

export type RuntimeRootSessionManager = import("@earendil-works/pi-coding-agent").SessionManager & {
    dispose?(): void;
};

export async function enterGitProjectRuntime(cwd: string) {
    if (await isGitRepository(cwd)) await prepareWorktreeRegistry(cwd);
}

export function isRuntimeRootSessionManager(
    manager:
        | import("../host.ts").MinimalSessionManagerLike
        | import("@earendil-works/pi-coding-agent").SessionManager
        | null
        | undefined,
): manager is RuntimeRootSessionManager {
    return Boolean(
        manager && "sessionId" in manager && "sessionFile" in manager && typeof manager.getEntries === "function",
    );
}

export interface RuntimeAgentSession extends AgentTurnTarget {
    model: import("@earendil-works/pi-coding-agent").AgentSession["model"];
    settingsManager?: import("@earendil-works/pi-coding-agent").AgentSession["settingsManager"];
    getContextUsage?: import("@earendil-works/pi-coding-agent").AgentSession["getContextUsage"];
    subscribe(listener: (event: { type: string; steering?: readonly string[] }) => void): () => void;
    agent?: import("@earendil-works/pi-coding-agent").AgentSession["agent"];
    modelRegistry?: RunWieldModelRegistry;
    isCompacting?: boolean;
    setAutoCompactionEnabled?(enabled: boolean): void;
    cycleThinkingLevel?(): import("../host.ts").ThinkingLevel | undefined;
    setThinkingLevel?(level: import("../host.ts").ThinkingLevel): void;
    compact?: import("@earendil-works/pi-coding-agent").AgentSession["compact"];
    abortCompaction?(): void;
    recordBashResult?(
        command: string,
        result: {
            output: string;
            exitCode: number;
            cancelled: boolean;
            truncated: boolean;
        },
        options: { excludeFromContext: boolean },
    ): void;
}

export function isRuntimeAgentSession(
    session:
        import("../host.ts").DisposableLike | import("@earendil-works/pi-coding-agent").AgentSession | null | undefined,
): session is RuntimeAgentSession {
    return Boolean(session && "model" in session && "subscribe" in session && typeof session.subscribe === "function");
}

export function getRuntimeRootAgentSession(session: import("../host.ts").HostedSession) {
    const root = session.getRootAgentSession();
    return isRuntimeAgentSession(root) ? root : null;
}

export function imageReferencesForNamedInvocation(
    images: import("../events.ts").ImageAttachment[],
): import("../events.ts").RuntimeMessageImage[] {
    return images.map((image) => ({
        ...(image.ref ? { ref: image.ref } : {}),
        ...(image.path ? { path: image.path } : {}),
        ...(image.base64 ? { base64: image.base64 } : {}),
        ...(image.mimeType ? { mimeType: image.mimeType } : {}),
    }));
}

/**
 * Rebuild the workflow-owned root configuration that an active-agent marker
 * alone cannot describe. Slicer needs both its hidden definition and the
 * finalize tool bound to the current Epic.
 *
 * @param {string} agentName
 * @param {import('@earendil-works/pi-coding-agent').SessionManager} sessionManager
 * @param {string} cwd
 */
export async function resolvePersistedRootConfiguration(
    agentName: string,
    sessionManager: import("@earendil-works/pi-coding-agent").SessionManager,
    cwd: string,
    projectId?: string,
) {
    if (agentName !== agentRegistry.ids.primary.SLICER) return {};
    const planName = readPersistedWorkflowContext(sessionManager)?.planName || "";
    if (!planName) {
        throw new Error("Cannot resume Slicer because its Epic context is missing from the Session transcript.");
    }
    const { createResumedSlicerFinalizeTool } = await import("../slicer.ts");
    return {
        subAgentDefinition: { id: agentRegistry.ids.isolated.SLICER },
        customTools: [createResumedSlicerFinalizeTool(sessionManager, cwd, planName, projectId)],
    };
}

/**
 * @param {import("./types.ts").RuntimeQueuedMessageState} message
 * @returns {import('../events.ts').RuntimeQueuedMessage}
 */
export function toRuntimeQueuedMessage(message: import("./types.ts").RuntimeQueuedMessageState) {
    return {
        id: message.id,
        text: message.text,
        images: message.images.map((image) => ({ ...image })),
        delivery: message.delivery,
        queuedAt: message.queuedAt,
        ...(message.inputSurface ? { inputSurface: message.inputSurface } : {}),
    };
}

function getStreamingAssistantContextTokens(session: RuntimeAgentSession) {
    if (!session.isStreaming) return null;
    const messages = session.agent?.state.messages;
    if (!Array.isArray(messages)) return null;
    for (let index = messages.length - 1; index >= 0; index -= 1) {
        const message = messages[index];
        if (message.role !== "assistant" || message.stopReason === "aborted" || message.stopReason === "error") {
            continue;
        }
        const usage = message.usage;
        if (!usage) return null;
        const tokens = usage.totalTokens || usage.input + usage.output + usage.cacheRead + usage.cacheWrite;
        return tokens > 0 ? tokens : null;
    }
    return null;
}

/**
 * Project the context-capacity state of the Agent currently represented by the
 * Runtime. Transient Agents take precedence while they are active, matching the
 * active-agent information exposed in the footer without leaking AgentSession
 * objects across the Runtime boundary.
 *
 * @param {import('../host.ts').HostedSession} session
 * @returns {RuntimeContextCapacity}
 */
export function getRuntimeContextCapacity(session: import("../host.ts").HostedSession) {
    const sessions = [session.getRootAgentSession(), ...session.getSubAgentSessions()].filter(
        (candidate) => candidate !== null,
    );
    const activeSession = sessions.at(-1);
    if (!activeSession) {
        const compactionSettings = getSettingsManager(session.cwd).getCompactionSettings();
        return { contextUsage: null, autoCompactionEnabled: compactionSettings.enabled !== false };
    }

    const rawUsage = activeSession.getContextUsage?.();
    const streamingTokens = isRuntimeAgentSession(activeSession)
        ? getStreamingAssistantContextTokens(activeSession)
        : null;
    const tokens = typeof streamingTokens === "number" ? streamingTokens : rawUsage?.tokens;
    const contextWindow = Number(rawUsage?.contextWindow ?? activeSession.model?.contextWindow ?? 0) || 0;
    const contextUsage =
        contextWindow > 0
            ? {
                  tokens: typeof tokens === "number" ? tokens : null,
                  contextWindow,
                  percent: typeof tokens === "number" ? (tokens / contextWindow) * 100 : null,
              }
            : null;
    const compactionSettings = activeSession.settingsManager?.getCompactionSettings?.();

    return {
        contextUsage,
        autoCompactionEnabled: compactionSettings?.enabled !== false,
    };
}

/**
 * @param {string | null | undefined} value
 * @returns {import('../host.ts').ThinkingLevel}
 */
export function normalizeThinkingLevel(value: string | null | undefined) {
    switch (value) {
        case "minimal":
        case "low":
        case "medium":
        case "high":
        case "xhigh":
        case "max":
            return value;
        default:
            return "off";
    }
}

/**
 * @param {{ model?: string | null, provider?: string | null }} modelState
 * @param {{ model?: string | null, provider?: string | null }} managed
 * @returns {{ model: string, provider: string }}
 */
export function normalizeManagedActiveModelState(
    modelState: { model?: string | null; provider?: string | null },
    managed: { model?: string | null; provider?: string | null },
) {
    const model = modelState.model || managed.model || "";
    const provider = modelState.provider || managed.provider || "";
    if (model && provider && model.startsWith(`${provider}/`)) {
        const parsed = parseProviderModel(model);
        if (parsed.ok && parsed.provider === provider) return { model: parsed.id, provider };
    }
    return { model, provider };
}

/**
 * @param {import('@earendil-works/pi-coding-agent').SessionManager} sessionManager
 * @returns {string | undefined}
 */
export function resolvePersistedResumeModel(sessionManager: import("@earendil-works/pi-coding-agent").SessionManager) {
    const persisted = readPersistedModelState(sessionManager);
    if (!persisted?.provider || !persisted.model) return undefined;
    if (isRemovedAgyProvider(persisted.provider)) return `${persisted.provider}/${persisted.model}`;
    try {
        const registry = getModelRegistry();
        const model = registry.find(persisted.provider, persisted.model);
        return model && registry.isSelectable(model) ? `${model.provider}/${model.id}` : undefined;
    } catch {
        return undefined;
    }
}

/**
 * @param {NonNullable<import('../host.ts').ManagedSessionMetadata['syncState']> | null | undefined} previous
 * @param {NonNullable<import('../host.ts').ManagedSessionMetadata['syncState']>} next
 * @returns {boolean}
 */
export function isSameManagedSyncState(
    previous: NonNullable<import("../host.ts").ManagedSessionMetadata["syncState"]> | null | undefined,
    next: NonNullable<import("../host.ts").ManagedSessionMetadata["syncState"]>,
) {
    return (
        previous?.status === next.status &&
        previous.localGeneration === next.localGeneration &&
        previous.latestGeneration === next.latestGeneration &&
        previous.owningSurfaceKind === next.owningSurfaceKind &&
        previous.message === next.message
    );
}

interface SemanticRepairSource {
    triageMeta?: SemanticTriageMeta;
    semanticRound?: number;
    ciState?: SemanticCiState;
}
interface SemanticTriageMeta {
    status?: string;
    validationCiAttempts?: number;
    validationSemanticRounds?: number;
}
interface SemanticCiState {
    status?: string;
    validationCiAttempts?: number;
    validationSemanticRounds?: number;
    semanticRound?: number;
    lastCompletedPhase?: string;
    currentPhase?: string;
}
interface SemanticWorkflowMeta {
    validationCheckpoint?: SemanticProgressSource | null;
    publication?: SemanticProgressSource | null;
    worktreeStatus?: string | null;
}
interface SemanticProgressSource {
    nextPhase?: string;
    state?: string;
    repairKind?: string;
    updatedAt?: string;
    phase?: string;
    failure?: boolean;
}

export function buildSemanticRepairCiState(
    options: SemanticRepairSource,
    workflow: SemanticRepairSource,
    handoff: SemanticRepairSource,
) {
    const triageMeta = workflow?.triageMeta || options?.triageMeta || {};
    const state = {
        status: typeof triageMeta.status === "string" ? triageMeta.status : "",
        validationCiAttempts: typeof triageMeta.validationCiAttempts === "number" ? triageMeta.validationCiAttempts : 0,
        validationSemanticRounds:
            typeof triageMeta.validationSemanticRounds === "number"
                ? triageMeta.validationSemanticRounds
                : (handoff.semanticRound ?? 0),
        semanticRound: handoff.semanticRound ?? 0,
        lastCompletedPhase: "ci",
        currentPhase: "semantic_review",
    };
    return handoff.ciState ? { ...state, ...handoff.ciState } : state;
}

/**
 * @param {SemanticWorkflowMeta} activeWorkflowMeta
 * @returns {Array<import("@runwield/workflow/state").WorkflowProgressFact>}
 */
export function workflowProgressFactsFromActiveMeta(
    activeWorkflowMeta: Partial<import("@runwield/plans").PlanFrontMatter> & SemanticWorkflowMeta,
): import("@runwield/workflow/state").WorkflowProgressFact[] {
    const facts: import("@runwield/workflow/state").WorkflowProgressFact[] = [];
    const checkpoint = activeWorkflowMeta.validationCheckpoint;
    if (checkpoint && typeof checkpoint === "object" && !Array.isArray(checkpoint)) {
        const source = checkpoint;
        facts.push({
            kind: "validation_checkpoint",
            phase: typeof source.nextPhase === "string" ? source.nextPhase : null,
            state: typeof source.state === "string" ? source.state : null,
            repairKind: typeof source.repairKind === "string" ? source.repairKind : null,
            updatedAt: typeof source.updatedAt === "string" ? source.updatedAt : null,
        });
    }
    const publication = activeWorkflowMeta.publication;
    if (publication && typeof publication === "object" && !Array.isArray(publication)) {
        const source = publication;
        facts.push({
            kind: "publication",
            phase: typeof source.phase === "string" ? source.phase : null,
            failure: Boolean(source.failure),
            updatedAt: typeof source.updatedAt === "string" ? source.updatedAt : null,
        });
    }
    const worktreeStatus =
        typeof activeWorkflowMeta.worktreeStatus === "string" ? activeWorkflowMeta.worktreeStatus : "";
    if (worktreeStatus) facts.push({ kind: "registry", status: worktreeStatus });
    return facts;
}

export interface ManagedOperationContext {
    runtime: import("./managed-operations.ts").RuntimeManagedOperations;
    sessionId: string;
    capability: import("../managed-operation.ts").ManagedOperationCapability;
}
