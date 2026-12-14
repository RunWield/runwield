import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type {
    InMemoryGuideOptions,
    InMemoryGuideResult,
    RunIsolatedAgentSessionOptions,
} from "@runwield/session-runtime/host/native-session";

export type {
    InMemoryGuideOptions,
    InMemoryGuideResult,
    RunIsolatedAgentSessionOptions,
} from "@runwield/session-runtime/host/native-session";
export {
    createClaudeExecutionSession,
    createPiExecutionSession,
    disposeExecutionSession,
    getExecutionSteeringTarget,
    getRootExecutionMessages,
    isExecutionSession,
    type BuildAgentSessionResult,
    type BuildExecutionSessionResult,
    type ExecutionSession,
    type SessionImageInput,
    type SessionPromptState,
} from "./execution-backend.ts";
export {
    buildAgentTransitionPrompt,
    publishTransitionSteeringConsumption,
    runPrompt,
    type AgentTransitionSteeringEntry,
    type SessionModelContext,
} from "./native-pi-prompt.ts";

/** Native Agent turns load the full Session composition only when invoked. */
function loadNativeAgentComposition() {
    return import("@runwield/session-runtime/host/native-session");
}

/** Run a disposable isolated Agent invocation inside the supplied Hosted Session. */
export async function runIsolatedAgentSession(opts: RunIsolatedAgentSessionOptions): Promise<AgentMessage[]> {
    const composition = await loadNativeAgentComposition();
    return composition.runIsolatedAgentSession(opts);
}

/** Run a disposable Guide prompt and return its output, model and optional usage. */
export async function generateInMemoryGuide(
    prompt: string,
    options: InMemoryGuideOptions,
): Promise<InMemoryGuideResult> {
    const composition = await loadNativeAgentComposition();
    return composition.generateInMemoryGuide(prompt, options);
}
