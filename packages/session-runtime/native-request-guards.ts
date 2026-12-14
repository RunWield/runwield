import { preserveToolCallHook } from "./native-request-guards/early-steering.ts";
import { attachRunawayLoopGuard } from "./native-request-guards/runaway-loop-guard.ts";

export { RunawayLoopGuardStoppedError } from "./native-request-guards/runaway-loop-guard.ts";
export type { RunawayLoopGuard, RunawayLoopGuardOptions } from "./native-request-guards/runaway-loop-guard.ts";

/** Request safeguards for hosts that run Pi AgentSessions directly. */
export const nativePiRequestGuards = {
    /**
     * Track the model-turn budget and repeated tool calls for one request. Restore its history from
     * the current transcript branch, and record counters and fingerprints as the request progresses.
     * On a new stop, record the reason and ask Pi to abort. Check the guard before and after a
     * prompt, and dispose it when the request settles.
     */
    attachRunawayLoopGuard,

    /**
     * Wrap the SDK's existing beforeToolCall hook once per Pi session and preserve its receiver,
     * arguments, and result. Pi delivers queued steering after the current tool group finishes;
     * the wrapper leaves decisions about individual calls to the existing hook.
     */
    preserveToolCallHook,
};
