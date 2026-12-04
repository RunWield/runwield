import { agentRegistry } from "@runwield/agents";
import { formatProviderModelReference } from "@runwield/pi-ai";
import { emitSystemStatus } from "./event-publication.ts";
import type { HostedSession } from "./hosted-session.ts";
import { readPersistedActiveAgentName } from "./session-agent-selection.ts";

const emittedFallbacks = new WeakMap<HostedSession, Set<string>>();

/** Hosted model scope and presentation for callers of the Pi-AI invocation policy. */
export const hostedInvocationModel = Object.freeze({
    /** Retain a manual choice only while constructing the same Agent. */
    manualChoice(session: HostedSession | undefined, agentName?: string, ignore?: boolean): string | undefined {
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
    },

    /** Show the Engineer fallback once per Session, Agent, and model. */
    reportEngineerFallback(session: HostedSession, agentName: string, displayName: string, model: string): void {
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
    },
});
