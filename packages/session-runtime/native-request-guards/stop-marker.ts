export const LOOP_GUARD_STOP_CUSTOM_TYPE = "runwield.loop_guard_stop";

/** Reconstruct the warning for historical stops, including entries with an unrecognized reason. */
export function describeLoopGuardStop(reason: string): string {
    return reason === "model_turn_limit"
        ? "Stopped this request after its model request limit. Your Session is saved; send a new instruction to continue."
        : reason === "repeated_tool_result"
          ? "Stopped this request after the same tool call and result repeated. Your Session is saved; send a new instruction to continue."
          : reason === "repeating_tool_cycle"
            ? "Stopped this request after a tool call and result cycle repeated. Your Session is saved; send a new instruction to continue."
            : "Stopped this request to prevent an unbounded tool loop.";
}
