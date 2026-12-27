import type { ValidationLocalCIResult } from "./host-contract.ts";

export function getCiFailureReason(result: ValidationLocalCIResult): string {
    if (result.kind !== "completed") return result.output;
    return (
        result.output.trim() ||
        (result.timedOut
            ? "The Verification Command timed out."
            : `Validation command exited with code ${result.exitCode}.`)
    );
}
