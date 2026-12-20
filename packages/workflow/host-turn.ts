import { approvalHash, openPlanStore } from "@runwield/plan-store";
import {
    assertHostValidationLive,
    hostValidationPause,
    ValidationHostRejected,
    type HostValidationAttempt,
    type HostValidationOptions,
    type ValidationHostResume,
} from "./host-contract.ts";
import { readSettledHostPublication } from "./host-delivery.ts";
import type { ActiveExecutionWorkflow } from "./state.ts";

export function createHostValidationAttempt(state: ActiveExecutionWorkflow): HostValidationAttempt {
    const { project, writer, executionId } = state;
    if (!project || !writer || !executionId)
        throw new ValidationHostRejected("Validation requires the current execution writer.");
    const { plans } = openPlanStore(project);

    async function planFor(attemptId?: string) {
        if (attemptId !== undefined && attemptId !== executionId)
            throw new ValidationHostRejected("The response belongs to a different execution attempt.");
        const plan = await plans.checkWriter(writer!);
        if (plan.id !== state.triageMeta.planId || plan.state.executionId !== executionId)
            throw new ValidationHostRejected("The recorded execution attempt changed.");
        if (plan.state.approvedHash !== approvalHash(plan.body))
            throw new ValidationHostRejected("Confirm the changed Plan before continuing validation.");
        return plan;
    }

    async function advance(response?: ValidationHostResume, options?: HostValidationOptions) {
        try {
            assertHostValidationLive(options?.signal);
            const plan = await planFor(response?.identity.attemptId);
            const { readValidationHostRequest, runValidationAttempt } = await import("./validation-supervisor.ts");
            const request =
                plan.state.status === "verified" && plan.validationCheckpoint
                    ? await readValidationHostRequest({
                          projectRoot: project!.root,
                          planName: plan.name,
                          expectedPlanId: plan.id,
                          expectedExecutionId: executionId,
                          writer,
                      })
                    : undefined;
            if (plan.state.status === "verified" && request?.kind !== "recorder" && response?.kind !== "recorder") {
                return (
                    (await readSettledHostPublication(project!, plan)) ??
                    hostValidationPause("paused", "The saved publication could not be confirmed in this checkout.")
                );
            }
            const result = await runValidationAttempt({
                projectRoot: project!.root,
                planName: plan.name,
                expectedPlanId: plan.id,
                expectedWorktreeId: state.worktreeId,
                expectedExecutionId: executionId,
                writer,
                hostResume: response,
                runtime: { kind: "host", signal: options?.signal },
            });
            if (result.kind === "host_request" && result.hostRequest)
                return { kind: "host_request" as const, request: result.hostRequest };
            if (result.kind === "verified")
                return {
                    kind: "verified" as const,
                    planName: plan.name,
                    completionMode:
                        plan.state.execution?.mode === "worktree" ? ("publication" as const) : ("in_place" as const),
                    workRecord: result.workRecord,
                };
            return hostValidationPause(result.kind === "failed" ? "failed" : "paused", result.reason, result.recovery);
        } catch (error) {
            if (!(error instanceof ValidationHostRejected)) throw error;
            return hostValidationPause("failed", error.message);
        }
    }

    return {
        advanceHostValidation: (options) => advance(undefined, options),
        continueHostValidation: advance,
        answerInteraction: advance,
        async preflightHostValidation(response, options) {
            assertHostValidationLive(options?.signal);
            const plan = await planFor(response.identity.attemptId);
            const { preflightValidationHostResponse } = await import("./validation-supervisor.ts");
            await preflightValidationHostResponse({
                projectRoot: project.root,
                planName: plan.name,
                expectedPlanId: plan.id,
                expectedExecutionId: executionId,
                writer,
                hostResume: response,
            });
        },
        async readHostRepairDiff(identity) {
            const plan = await planFor(identity.attemptId);
            const { readValidationHostRepairDiff } = await import("./validation-supervisor.ts");
            return readValidationHostRepairDiff({
                projectRoot: project.root,
                planName: plan.name,
                expectedPlanId: plan.id,
                expectedExecutionId: executionId,
                writer,
                identity,
            });
        },
    };
}
