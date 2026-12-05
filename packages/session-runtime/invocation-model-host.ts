import { agentRegistry } from "@runwield/agents";
import { formatProviderModelReference } from "@runwield/pi-ai";
import {
    invocationModels,
    type InvocationModelObservation,
    type InvocationModelOptions,
} from "@runwield/pi-ai/invocation-models";
import { workflowMetrics } from "@runwield/workflow/metrics";
import { emitSystemStatus } from "./event-publication.ts";
import type { HostedSession } from "./hosted-session.ts";
import { readPersistedActiveAgentName } from "./session-agent-selection.ts";

const emittedFallbacks = new WeakMap<HostedSession, Set<string>>();

/** Retain a manual choice only while constructing the same Agent. */
function manualChoice(session: HostedSession | undefined, agentName?: string, ignore?: boolean): string | undefined {
    const activeModel = session?.getActiveModelState?.();
    const activeAgent =
        session?.getRootAgentName?.() ||
        readPersistedActiveAgentName(session?.getRootSessionManager?.() || undefined) ||
        session?.getActiveAgentInfo?.()?.agentName;
    const sameAgent =
        !activeAgent ||
        !agentName ||
        agentRegistry.normalizeName(activeAgent) === agentRegistry.normalizeName(agentName);
    return !ignore && activeModel?.model && session?.isUserModelOverride?.() && sameAgent
        ? formatProviderModelReference(activeModel)
        : undefined;
}

/** Show the Engineer fallback once per Session, Agent, and model. */
function reportEngineerFallback(session: HostedSession, agentName: string, displayName: string, model: string): void {
    const key = `${agentName}\u0000${model}`;
    let emitted = emittedFallbacks.get(session);
    if (!emitted) {
        emitted = new Set();
        emittedFallbacks.set(session, emitted);
    }
    if (emitted.has(key)) return;
    emitted.add(key);
    const subject =
        agentName === agentRegistry.ids.primary.REVIEWER_FEEDBACK_ENGINEER ? "The repair Engineer" : displayName;
    emitSystemStatus(session, `${subject} is using the Engineer model: ${model}.`, {
        level: "info",
        header: "RunWield",
    });
}

/** Select a native model and await recording of its observations before returning or throwing. */
async function select(
    options: Omit<InvocationModelOptions, "manualModel">,
    hostedSession?: HostedSession,
    ignoreManualModelOverride?: boolean,
) {
    const agentName = options.agentName ?? options.agent.name;
    const selection = await invocationModels.resolve({
        ...options,
        manualModel: manualChoice(hostedSession, agentName, ignoreManualModelOverride),
    });
    if (hostedSession && agentName && selection.engineerFallback) {
        reportEngineerFallback(
            hostedSession,
            agentName,
            options.agent.displayName || agentName,
            selection.engineerFallback,
        );
    }
    for (const observation of selection.observations) {
        await workflowMetrics.recording.record<InvocationModelObservation["details"]>(observation, options.projectRoot);
    }
    if (!selection.ok) throw selection.error;
    return selection;
}

/** Native invocation model selection for hosted Sessions and headless callers. */
export const hostedInvocationModel = Object.freeze({
    select,
    manualChoice,
    reportEngineerFallback,
});
