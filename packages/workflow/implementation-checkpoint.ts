import { PlanStatuses } from "@runwield/plan-lifecycle";
import { approvalHash, openPlanStore, planRevision } from "@runwield/plan-store";
import type { ActiveExecutionWorkflow } from "./state.ts";
import type { WorkflowTaskCompletionHost } from "./events.ts";
import type { WorkflowOutcomeSession } from "./host-contract.ts";
import { executionGit } from "./execution-git.ts";
import { executionLocation } from "./workflow-source.ts";
import { workflowMetrics } from "./metrics.ts";

export type ImplementationCompletionHost = WorkflowTaskCompletionHost & WorkflowOutcomeSession;

export interface FinalizePlanImplementationOptions {
    executionReport?: string;
    expectedPlanRevision?: string;
    expectedPlanBodyRevision?: string;
    executionContext: ActiveExecutionWorkflow;
    hostedSession?: ImplementationCompletionHost;
}

export interface PlanImplementationResult {
    implementationCommit?: string;
}

/** Record implementation on the same attempt that produced the report. */
export async function finalizePlanImplementation(
    options: FinalizePlanImplementationOptions,
): Promise<PlanImplementationResult> {
    const { project, writer, executionId, triageMeta } = options.executionContext;
    if (!project || !writer || !executionId || writer.id !== triageMeta.planId)
        throw new Error("Implementation requires the Plan's current execution writer.");
    const { plans } = openPlanStore(project);
    let plan = await plans.checkWriter(writer);
    if (plan.state.executionId !== executionId) throw new Error("The recorded execution attempt changed.");
    if (
        plan.state.status === PlanStatuses.IMPLEMENTED ||
        plan.state.status === PlanStatuses.REVIEWED ||
        plan.state.status === PlanStatuses.VERIFIED ||
        plan.state.status === PlanStatuses.USER_VERIFIED
    ) {
        const execution = plan.state.execution;
        if (execution?.mode !== "worktree") return {};
        return execution.implementationCommit ? { implementationCommit: execution.implementationCommit } : {};
    }
    if (plan.state.status !== PlanStatuses.IN_PROGRESS)
        throw new Error(`Cannot complete implementation while the Plan is ${plan.state.status}.`);
    const hash = approvalHash(plan.body);
    if (hash !== plan.state.approvedHash) throw new Error("Confirm the changed Plan before completing implementation.");
    if (options.expectedPlanRevision && planRevision(plan) !== options.expectedPlanRevision)
        throw new Error("The Plan changed after the execution handoff.");
    if (options.expectedPlanBodyRevision && hash !== options.expectedPlanBodyRevision)
        throw new Error("The Plan body changed after the execution handoff.");
    const location = await executionLocation(project, plan);
    let implementationCommit: string | undefined;
    if (location.executionMode === "worktree") {
        const cwd = location.executionCwd;
        if (await executionGit(cwd, "status", "--porcelain")) {
            await executionGit(cwd, "add", "-A", "--", ".");
            if (await executionGit(cwd, "diff", "--cached", "--name-only"))
                await executionGit(cwd, "commit", "-m", `Implement ${plan.name}`);
        }
        implementationCommit = await executionGit(cwd, "rev-parse", "HEAD^{commit}");
    }
    if (options.executionReport && options.executionReport !== plan.state.progress)
        plan = await plans.advance(
            writer,
            { type: "progress", description: options.executionReport },
            planRevision(plan),
        );
    await plans.advance(writer, { type: "implement", commit: implementationCommit }, planRevision(plan));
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
    return implementationCommit ? { implementationCommit } : {};
}
