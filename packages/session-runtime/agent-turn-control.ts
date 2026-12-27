import { codingAgent, type StreamingAgent } from "@runwield/pi-ai/coding-agent";
import type { QueuedTurnInputDisposition, TurnImage, TurnInput } from "@runwield/pi-ai/turn";
import type { DisposableLike, HostedSession } from "./hosted-session.ts";

/** The live turn and queue operations a Session backend can provide. */
export interface AgentTurnTarget extends DisposableLike, StreamingAgent {
    abort?(): void | Promise<void>;
    followUp?(text: string, images?: TurnImage[]): void | Promise<void | QueuedTurnInputDisposition>;
    getSteeringMessages?(): readonly string[];
    getFollowUpMessages?(): readonly string[];
    clearQueue?(): ClearedAgentQueue | void;
    removeSteeringMessage?(index: number): Promise<boolean>;
}

/** Pending backend messages returned when an Agent queue is cleared. */
export interface ClearedAgentQueue {
    steering?: readonly string[];
    followUp?: readonly string[];
}

interface WrappedAgentTurnTarget extends DisposableLike {
    kind: "pi" | "claude-cli";
    session: AgentTurnTarget;
}

function isWrappedAgentTurnTarget(target: DisposableLike): target is WrappedAgentTurnTarget {
    return "kind" in target && (target.kind === "pi" || target.kind === "claude-cli") && "session" in target;
}

function unwrapTarget(target: DisposableLike | null | undefined): AgentTurnTarget | null {
    return target && isWrappedAgentTurnTarget(target) ? target.session : (target ?? null);
}

/** Low-level Agent turn controls for in-process Session hosts. */
export const agentTurnControl = {
    /** Report whether an extension handled the input or the backend queued it. */
    submit: codingAgent.submitSteering,

    /** Deliver prepared input to the supplied streaming Agent and return that same queue source. */
    async steer<T extends AgentTurnTarget>(target: T | null | undefined, input: TurnInput): Promise<T | null> {
        return (await codingAgent.steer(target, input)) ? (target ?? null) : null;
    },

    /** Clear the captured outgoing root's queue after Session Runtime has tracked the handoff. */
    clearOutgoingQueue(root: DisposableLike | null | undefined): void {
        const target = unwrapTarget(root);
        if (typeof target?.clearQueue === "function") target.clearQueue();
    },

    /** Abort the streaming root, clear its queue even at idle, then abort its transient sub-agents. */
    abortActive(session: HostedSession): boolean {
        const root = unwrapTarget(session.getRootAgentSession());
        const rootWasStreaming = Boolean(root?.isStreaming);
        if (rootWasStreaming) {
            try {
                root?.abort?.();
            } catch {
                // Continue to clear the queue and abort delegated Agents.
            }
        }
        try {
            root?.clearQueue?.();
        } catch {
            // An in-flight backend delivery can reject a queue clear.
        }
        let aborted = rootWasStreaming;
        const subAgents: Set<AgentTurnTarget> = session.getSubAgentSessions();
        for (const subAgent of subAgents) {
            try {
                subAgent.abort?.();
            } catch {
                // Continue to the next delegated Agent.
            }
            aborted = true;
        }
        return aborted;
    },
};
