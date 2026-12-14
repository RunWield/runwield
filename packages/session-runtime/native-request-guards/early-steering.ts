import type { AgentSession } from "@earendil-works/pi-coding-agent";

const installedSessions = new WeakSet<AgentSession>();

export function preserveToolCallHook(session: AgentSession): void {
    if (!session || typeof session !== "object") return;
    if (installedSessions.has(session)) return;
    installedSessions.add(session);

    const agent = session.agent;
    if (!agent || typeof agent !== "object") return;

    const existingBeforeToolCall = agent.beforeToolCall;
    if (typeof existingBeforeToolCall !== "function") return;

    agent.beforeToolCall = async function preserveExistingBeforeToolCall(
        this: AgentSession["agent"],
        ...args: Parameters<typeof existingBeforeToolCall>
    ) {
        return await existingBeforeToolCall.apply(this, args);
    };
}
