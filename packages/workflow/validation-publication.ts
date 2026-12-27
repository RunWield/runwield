import { runValidationPhase } from "./validation-engine.ts";
import type { PhaseContext, ValidationLoopArgs } from "./validation-types.ts";

/** Resume publication through the same checks and writer as interactive validation. */
export function runPublicationPhase(
    args: ValidationLoopArgs,
    context: Pick<PhaseContext, "projectRoot">,
    _options?: { skipUserReview?: boolean },
) {
    return runValidationPhase({
        ...args,
        executionContext: {
            ...args.executionContext,
            projectRoot: context.projectRoot,
            planName: args.planName,
            triageMeta: args.triageMeta,
            executionAgent: args.executionContext?.executionAgent ?? "engineer",
        },
    });
}
