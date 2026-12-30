import { PlanStatuses } from "@runwield/plan-lifecycle";
import { approvalHash, openPlanStore, planRevision } from "@runwield/plan-store";
import type { ActiveExecutionWorkflow } from "./state.ts";
import type { WorkflowTaskCompletionHost } from "./events.ts";
import type { WorkflowOutcomeSession } from "./host-contract.ts";
import { executionGit } from "./execution-git.ts";
import { executionLocation } from "./workflow-source.ts";
import { workflowMetrics } from "./metrics.ts";
import { commitThroughHooks, HookRejected, resumeHookCommitFold, type HookAdjustment } from "./hook-commit.ts";
import { readValidationCheckpoint, ValidationAttempt } from "./validation-attempt.ts";

export type ImplementationCompletionHost = WorkflowTaskCompletionHost & WorkflowOutcomeSession;

export interface FinalizePlanImplementationOptions {
    executionReport?: string;
    expectedPlanRevision?: string;
    expectedPlanBodyRevision?: string;
    executionContext: Pick<ActiveExecutionWorkflow, "project" | "writer" | "executionId" | "triageMeta">;
    hostedSession?: ImplementationCompletionHost;
    signal?: AbortSignal;
}

export interface PlanImplementationResult {
    implementationCommit?: string;
    adjustment?: HookAdjustment;
    hookRejected?: { output: string };
}

/** Record implementation on the same attempt that produced the report. */
export async function finalizePlanImplementation(
    options: FinalizePlanImplementationOptions,
): Promise<PlanImplementationResult> {
    const { project, writer, executionId, triageMeta } = options.executionContext;
    if (!project || !writer || !executionId || writer.id !== triageMeta.planId)
        throw new Error("Implementation requires the Plan's current execution writer.");
    const { plans } = openPlanStore(project);
    const plan = await plans.checkWriter(writer);
    if (plan.state.executionId !== executionId) throw new Error("The recorded execution attempt changed.");
    if (
        plan.state.status === PlanStatuses.IMPLEMENTED ||
        plan.state.status === PlanStatuses.REVIEWED ||
        plan.state.status === PlanStatuses.VERIFIED ||
        plan.state.status === PlanStatuses.USER_VERIFIED
    ) {
        const execution = plan.state.execution;
        if (execution?.mode !== "worktree" || !execution.implementationCommit) return {};
        return {
            implementationCommit: execution.implementationCommit,
            ...(execution.implementationHookAdjustment && { adjustment: execution.implementationHookAdjustment }),
        };
    }
    if (plan.state.status !== PlanStatuses.IN_PROGRESS)
        throw new Error(`Cannot complete implementation while the Plan is ${plan.state.status}.`);
    const hash = approvalHash(plan.body);
    if (hash !== plan.state.approvedHash) throw new Error("Confirm the changed Plan before completing implementation.");
    if (options.expectedPlanRevision && planRevision(plan) !== options.expectedPlanRevision) {
        // An interrupted Connect completion can leave its checkpoint saved before its receipt.
        const saved = readValidationCheckpoint(plan);
        const checkpoint = saved?.implementationCheckpoint;
        if (
            saved?.step !== "checkpoint" ||
            !checkpoint ||
            checkpoint.report !== options.executionReport ||
            (!checkpoint.fold && checkpoint.hookOutput === undefined) ||
            planRevision({ ...plan, validationCheckpoint: undefined }) !== options.expectedPlanRevision
        )
            throw new Error("The Plan changed after the execution handoff.");
    }
    if (options.expectedPlanBodyRevision && hash !== options.expectedPlanBodyRevision)
        throw new Error("The Plan body changed after the execution handoff.");
    const location = await executionLocation(project, plan);
    const attempt = new ValidationAttempt(project, plan, writer, () => options.signal?.throwIfAborted());
    const saved = attempt.checkpoint;
    const checkpoint = saved.implementationCheckpoint;
    if (checkpoint?.hookOutput !== undefined) return { hookRejected: { output: checkpoint.hookOutput } };
    if (saved.step === "repair" || saved.step === "ci_failed" || saved.step === "validation_follow_up")
        return { hookRejected: { output: saved.repair?.reason ?? saved.ciFailure?.reason ?? "" } };

    const report = checkpoint?.report ?? options.executionReport;
    let implementationCommit: string | undefined;
    let adjustment: HookAdjustment | undefined;
    if (location.executionMode === "worktree") {
        const cwd = location.executionCwd;
        const head = () => executionGit(cwd, "rev-parse", "HEAD^{commit}");
        try {
            if (checkpoint?.fold) {
                const result = await resumeHookCommitFold(cwd, checkpoint.fold, await head(), options.signal);
                ({ commit: implementationCommit, adjustment } = result);
            } else if (await executionGit(cwd, "status", "--porcelain")) {
                await executionGit(cwd, "add", "-A", "--", ".");
                if (await executionGit(cwd, "diff", "--cached", "--name-only")) {
                    const expectedTree = await executionGit(cwd, "write-tree");
                    const result = await commitThroughHooks(
                        cwd,
                        "implementation_checkpoint",
                        expectedTree,
                        ["commit", "-m", `Implement ${plan.name}`],
                        {
                            signal: options.signal,
                            beforeFold: (fold) =>
                                attempt.save({
                                    step: "checkpoint",
                                    implementationCheckpoint: { report, fold },
                                }),
                        },
                    );
                    ({ commit: implementationCommit, adjustment } = result);
                }
            }
            implementationCommit ??= await head();
        } catch (error) {
            if (!(error instanceof HookRejected)) throw error;
            await attempt.save({
                step: "checkpoint",
                implementationCheckpoint: { report, hookOutput: error.output },
            });
            return { hookRejected: { output: error.output } };
        }
    }
    if (report && report !== attempt.plan.state.progress)
        await attempt.advance({ type: "progress", description: report });
    await attempt.advance({ type: "implement", commit: implementationCommit, hookAdjustment: adjustment });
    if (attempt.checkpoint.implementationCheckpoint) await attempt.save({ implementationCheckpoint: undefined });
    await workflowMetrics.outcomes
        .capture(project.root, {
            event: "implementation_finished",
            category: "execution",
            operationId: executionId,
            transitionId: executionId,
            attemptId: executionId,
            planId: plan.id,
            planName: plan.name,
            outcome: "succeeded",
            session: options.hostedSession,
        })
        .catch(() => {});
    return implementationCommit ? { implementationCommit, ...(adjustment && { adjustment }) } : {};
}
