import { readValidationPlan } from "./validation-attempt.ts";
import type { PhaseContext, ValidationLoopArgs } from "./validation-types.ts";
import { planTriage } from "./state.ts";
import { executionLocation } from "./workflow-source.ts";

export async function resolvePhaseContext(args: ValidationLoopArgs) {
    const projectRoot =
        args.executionContext?.projectRoot ?? args.session.getActiveWorkflow()?.projectRoot ?? args.session.cwd;
    try {
        const { plan, project } = await readValidationPlan({
            projectRoot,
            planName: args.planName,
            expectedPlanId: args.triageMeta.planId,
            writer: args.writer,
            expectedExecutionId: args.expectedExecutionId,
        });
        const location = await executionLocation(project, plan);
        const executionAgent = args.session.getActiveWorkflow()?.executionAgent ?? "engineer";
        return {
            kind: "ok" as const,
            context: {
                ...location,
                args,
                projectRoot,
                executionAgent,
                workflowBase: { ...location, planName: plan.name, executionAgent, triageMeta: planTriage(plan) },
            },
        };
    } catch (error) {
        return {
            kind: "blocked" as const,
            result: {
                kind: "paused" as const,
                planName: args.planName,
                projectRoot,
                reason: error instanceof Error ? error.message : String(error),
            },
        };
    }
}
