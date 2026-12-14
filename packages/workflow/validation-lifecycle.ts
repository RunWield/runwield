import type { PlanFrontMatter } from "@runwield/plans";
import type { BasicPlanEvent, PlanEventDetails, PlanStatus } from "@runwield/plans/lifecycle";
import { checkoutPlanLifecycle } from "@runwield/plans/project-lifecycle";
import type { ValidationPhaseInput, ValidationSessionPort } from "./host-contract.ts";

type ValidationLifecycleContext = Pick<ValidationPhaseInput, "planName" | "triageMeta" | "executionContext"> & {
    session: Pick<ValidationSessionPort, "cwd" | "getActiveWorkflow">;
};

/** Apply a validation event to the execution Plan when work is isolated. */
export async function recordValidationLifecycleEvent(
    args: ValidationLifecycleContext,
    projectRoot: string,
    event: BasicPlanEvent,
    currentStatus: PlanStatus | undefined,
    failureReason?: string,
    extraDetails: PlanEventDetails = {},
): Promise<PlanFrontMatter> {
    const activeWorkflow = args.session.getActiveWorkflow();
    const lifecycleCwd =
        activeWorkflow?.executionMode === "worktree" && activeWorkflow.executionCwd
            ? activeWorkflow.executionCwd
            : args.executionContext?.executionMode === "worktree" && args.executionContext.executionCwd
              ? args.executionContext.executionCwd
              : projectRoot;
    return await checkoutPlanLifecycle.applyWorkflowEvent({
        cwd: lifecycleCwd,
        planName: args.planName,
        event,
        currentStatus,
        details: { triageMeta: args.triageMeta, failureReason, ...extraDetails },
    });
}
