import type { SessionManager } from "@earendil-works/pi-coding-agent";
import { agentRegistry } from "@runwield/agents";
import { PersonalResourcePathError } from "@runwield/resources/personal";
import type { SessionTranscriptReader, TranscriptRecord } from "./transcript-records.ts";

const ACTIVE_AGENT_CUSTOM_TYPE = "runwield.active_agent";
const MANUAL_MODEL_CUSTOM_TYPE = "runwield.manual_model";
const { primary: primaryAgentIds } = agentRegistry.ids;

interface PersistedModelState {
    provider: string;
    model: string;
}

interface PersistedActiveAgentState {
    agentName: string;
    displayName?: string;
}

/** Append the explicit model choice to the selected branch when persistence is available. */
export function recordManualModelSelection(
    sessionManager: SessionManager | undefined,
    provider: string,
    model: string,
) {
    if (!sessionManager?.appendCustomEntry || !model?.trim()) return;

    try {
        sessionManager.appendCustomEntry(MANUAL_MODEL_CUSTOM_TYPE, {
            provider: provider?.trim() || "",
            model: model.trim(),
        });
    } catch (_e) {
        // Manual-model persistence should never block model activation.
    }
}

/** When agentName is supplied, only return a choice owned by that active Agent. */
export function readPersistedManualModelState(
    sessionManager: SessionTranscriptReader | undefined,
    agentName?: string,
): PersistedModelState | null {
    const entries = getSessionEntries(sessionManager);
    let activeAgent = "";
    let selection: PersistedModelState | null = null;
    for (const entry of entries) {
        const recordedAgent = readAgentNameFromEntry(entry);
        if (recordedAgent) {
            const nextAgent = agentRegistry.normalizeName(recordedAgent);
            // A manual choice belongs to one activation, not to the whole
            // transcript. Switching away and back must not resurrect it.
            if (activeAgent && nextAgent !== activeAgent) selection = null;
            activeAgent = nextAgent;
            continue;
        }
        const data = readSelectionMarkerData(entry, MANUAL_MODEL_CUSTOM_TYPE);
        if (!data || !("model" in data) || typeof data.model !== "string" || !data.model.trim()) continue;
        selection = {
            provider: "provider" in data && typeof data.provider === "string" ? data.provider.trim() : "",
            model: data.model.trim(),
        };
    }
    if (agentName && activeAgent && agentRegistry.normalizeName(agentName) !== activeAgent) return null;
    return selection;
}

/** Record the active model and root Agent on the selected branch, skipping unchanged choices. */
export function recordRootAgentSelection(
    sessionManager: SessionManager | undefined,
    agentName: string,
    displayName?: string,
    model?: PersistedModelState,
) {
    if (sessionManager && model) {
        // Pi records the initial model. A replacement root sharing the transcript
        // must also record its choice, including a preset change for the same Agent.
        const persistedModel = readPersistedModelState(sessionManager);
        if (persistedModel?.provider !== model.provider || persistedModel?.model !== model.model) {
            sessionManager.appendModelChange(model.provider, model.model);
        }
    }
    if (!sessionManager?.appendCustomEntry || !agentName) return;

    try {
        const canonicalName = agentRegistry.normalizeName(agentName);
        const latest = readPersistedActiveAgentName(sessionManager);
        if (latest && agentRegistry.normalizeName(latest) === canonicalName) return;
        const trimmedDisplayName = typeof displayName === "string" ? displayName.trim() : "";
        sessionManager.appendCustomEntry(ACTIVE_AGENT_CUSTOM_TYPE, {
            agentName: canonicalName,
            ...(trimmedDisplayName ? { displayName: trimmedDisplayName } : {}),
        });
    } catch (_e) {
        // Active-agent persistence should never block session construction.
    }
}

/** Read the latest usable active Agent marker on the selected branch. */
export function readPersistedActiveAgentName(
    sessionManager: SessionTranscriptReader | null | undefined,
): string | null {
    const entries = getSessionEntries(sessionManager);

    for (let i = entries.length - 1; i >= 0; i--) {
        const agentName = readAgentNameFromEntry(entries[i]);
        if (agentName) return agentName;
    }

    return null;
}

/** Read the latest native Pi model change on the selected branch. */
export function readPersistedModelState(sessionManager: SessionManager | undefined): PersistedModelState | null {
    const entries = getSessionEntries(sessionManager);
    for (let i = entries.length - 1; i >= 0; i--) {
        const entry = entries[i];
        if (!entry || entry.type !== "model_change" || entry.modelId == null) continue;
        if (typeof entry.modelId !== "string") throw new TypeError("Session model_change modelId must be a string");
        const model = entry.modelId.trim();
        if (!model) continue;

        if (entry.provider != null && typeof entry.provider !== "string") {
            throw new TypeError("Session model_change provider must be a string");
        }
        return { provider: entry.provider?.trim() || "", model };
    }
    return null;
}

/** Resolve the latest resumable activation, or the latest selectable Agent after a workflow releases the root. */
export async function resolveResumeAgentName(
    sessionManager: SessionManager | undefined,
    ordinaryProjectRoot?: string,
): Promise<string> {
    const entries = getSessionEntries(sessionManager);
    const projectRoot = ordinaryProjectRoot || sessionManager?.getCwd?.();

    for (let i = entries.length - 1; i >= 0; i--) {
        const agentName = readAgentNameFromEntry(entries[i]);
        if (!agentName) continue;

        // Slicer is a persistent interactive workflow phase, but its definition
        // intentionally lives outside top-level Agent discovery. The Runtime
        // reconstructs its Epic-scoped definition and tools when this marker is
        // resumed, so do not skip back to the preceding Architect marker here.
        if (agentName.trim().toLowerCase() === primaryAgentIds.SLICER) {
            if (ordinaryProjectRoot) continue;
            return primaryAgentIds.SLICER;
        }

        try {
            const agentDefinition = await agentRegistry.get(agentName, projectRoot || undefined);
            if (ordinaryProjectRoot && agentDefinition.workflowOnly) continue;
            return agentDefinition.name;
        } catch (error) {
            if (error instanceof PersonalResourcePathError) throw error;
            // Keep scanning so a corrupt/stale marker does not hide the last
            // valid active agent recorded in this session.
        }
    }

    return primaryAgentIds.ROUTER;
}

function getSessionEntries(sessionManager: SessionTranscriptReader | null | undefined): TranscriptRecord[] {
    const entries = sessionManager?.getBranch?.() || sessionManager?.getEntries?.() || [];
    return Array.isArray(entries) ? entries : [];
}

function readSelectionMarkerData(entry: TranscriptRecord | undefined, customType: string) {
    if (!entry || entry.type !== "custom" || entry.customType !== customType) return null;
    const data = entry.data;
    return data && typeof data === "object" ? data : null;
}

/** Decode the marker for both Session hydration and replay, including historical empty names. */
export function readActiveAgentMarker(entry: TranscriptRecord | undefined): PersistedActiveAgentState | null {
    const data = readSelectionMarkerData(entry, ACTIVE_AGENT_CUSTOM_TYPE);
    if (!data || !("agentName" in data) || typeof data.agentName !== "string") return null;
    const displayName = "displayName" in data && typeof data.displayName === "string" ? data.displayName.trim() : "";
    return { agentName: data.agentName.trim(), ...(displayName ? { displayName } : {}) };
}

function readAgentNameFromEntry(entry: TranscriptRecord | undefined): string {
    return readActiveAgentMarker(entry)?.agentName || "";
}
