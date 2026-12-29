import type { ValidationLocalCIResult } from "./host-contract.ts";

export function getCiFailureReason(result: Exclude<ValidationLocalCIResult, { kind: "skipped" }>): string {
    if (result.kind !== "completed") return result.output;
    return (
        result.output.trim() ||
        (result.timedOut
            ? "Mechanical Validation timed out."
            : `Validation command exited with code ${result.exitCode}.`)
    );
}
