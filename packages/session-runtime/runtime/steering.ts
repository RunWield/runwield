import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { AgentSession } from "@earendil-works/pi-coding-agent";
import type { TurnInput } from "@runwield/pi-ai/turn";
import { agentTurnControl } from "../agent-turn-control.ts";
import type { RuntimeAgentSession } from "./support.ts";

export interface SteeringEntry {
    text: string;
    native?: Extract<AgentMessage, { role: "user" }>;
}

// Pi's public clearQueue returns only text and also drops follow-ups. Keep the original
// message objects (including Pi's image bookkeeping) and update its display list in sync.
interface PiQueues extends Pick<AgentSession, "getSteeringMessages"> {
    agent: { steeringQueue?: { messages: AgentMessage[] } };
    _steeringMessages: string[];
    _emitQueueUpdate(): void;
}

function piQueues(target: AgentSession) {
    const session: Pick<AgentSession, "getSteeringMessages"> = target;
    return session as PiQueues;
}

function pendingMessages(target: AgentSession) {
    return piQueues(target).agent.steeringQueue?.messages;
}

function userText(message: AgentMessage) {
    if (message.role !== "user") return;
    return typeof message.content === "string"
        ? message.content
        : message.content
              .filter((block) => block.type === "text")
              .map((block) => block.text)
              .join("");
}

/** An input hook can handle a submission or enqueue its own messages before returning. */
export async function submitSteering(
    target: RuntimeAgentSession,
    input: TurnInput,
): Promise<SteeringEntry | "handled" | null> {
    const before = target instanceof AgentSession ? new Set(pendingMessages(target)) : null;
    const result = await agentTurnControl.submit(target, input);
    if (!result) return null;
    if (result === "handled") return result;
    if (target instanceof AgentSession && before) {
        // Do not claim a different submission just because it was the only new item.
        const candidates = pendingMessages(target)?.filter(
            (message) => !before.has(message) && userText(message) === input.text,
        );
        if (candidates?.length === 1 && candidates[0].role === "user") {
            return { text: input.text, native: candidates[0] };
        }
    }
    return { text: input.text };
}

export function isPending(target: RuntimeAgentSession, entry: SteeringEntry, texts = target.getSteeringMessages?.()) {
    if (entry.native && target instanceof AgentSession) return pendingMessages(target)?.includes(entry.native) ?? true;
    return texts?.includes(entry.text) ?? true;
}

/** Remove only an identified pending message. Pi may have drained a batch before updating its display. */
export function removePiSteering(target: AgentSession, entry: SteeringEntry) {
    const queue = piQueues(target);
    const pending = pendingMessages(target);
    const display = queue._steeringMessages;
    if (!entry.native || !pending || !Array.isArray(display) || typeof queue._emitQueueUpdate !== "function")
        return false;
    const index = pending.indexOf(entry.native);
    if (index < 0) return false;
    const users = pending.filter((message) => message.role === "user");
    if (users.length !== display.length || users.some((message, i) => userText(message) !== display[i])) return false;
    const displayIndex = users.indexOf(entry.native);
    if (displayIndex < 0) return false;
    pending.splice(index, 1);
    display.splice(displayIndex, 1);
    queue._emitQueueUpdate();
    return true;
}
