import { ValidationHostWait } from "@runwield/workflow/host-contract";
import { validationHostEvidence, type HostRepairOptions } from "@runwield/workflow/validation-host-evidence";
import { recordLifecycleEvent } from "./validation-context.ts";
import type { PhaseContext, ValidationLoopArgs } from "./validation-types.ts";

/** Run the app lifecycle event when a host repair starts as a validation failure. */
export async function requestHostRepair(
    args: ValidationLoopArgs,
    context: PhaseContext,
    prompt: string,
    repairKind: string,
    failureReason?: string,
    options: HostRepairOptions = {},
): Promise<never> {
    const { request, repairCheckpoint } = validationHostEvidence.repair.prepare(
        args.validationCheckpoint || args.triageMeta.validationCheckpoint,
        context.executionCwd,
        prompt,
        repairKind,
        options,
    );
    if (failureReason !== undefined) {
        await recordLifecycleEvent(
            args,
            context.projectRoot,
            "validation_failed",
            args.triageMeta.status === "reviewed"
                ? "reviewed"
                : args.triageMeta.status === "implemented"
                  ? "implemented"
                  : "validated_ci",
            failureReason,
            { validationCheckpoint: repairCheckpoint },
        );
        args.validationCheckpoint = repairCheckpoint;
    } else await validationHostEvidence.saveCheckpoint(args, repairCheckpoint);
    throw new ValidationHostWait(request);
}
