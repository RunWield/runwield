import {
    completeValidationProgress,
    recordedExecutionAttemptId,
    type ActiveExecutionWorkflow,
} from "@runwield/workflow/state";
import type { WorkflowContext } from "./workflow-context-session.ts";
import { projects, type Project } from "@runwield/projects";
import { openPlanStore, type Plan } from "@runwield/plan-store";
import { isComplete, PlanStatuses } from "@runwield/plan-lifecycle";
import { verifyPublication } from "@runwield/workflow/publication";

async function publicationConfirmed(project: Project, plan: Plan) {
    return (
        plan.state.status === PlanStatuses.USER_VERIFIED ||
        (plan.state.status === PlanStatuses.VERIFIED && (await verifyPublication(project, plan.state.publication)))
    );
}

async function readDelivery(
    cwd: string,
    projectId: string,
    planId: string,
    workflow: ActiveExecutionWorkflow | null | undefined,
    mode: "display" | "reconnect",
) {
    try {
        const project = projects.inspect(cwd);
        if (project?.id !== projectId || (workflow?.project && workflow.project.id !== projectId)) return;
        const plan = await openPlanStore(project).plans.get(planId);
        if (plan.id !== planId) return;
        const { status, publication } = plan.state;
        const attemptId = recordedExecutionAttemptId(workflow);
        if (status === PlanStatuses.USER_VERIFIED && !plan.state.executionId && !workflow)
            return { plan, confirmed: true };
        if (!attemptId || workflow?.triageMeta?.planId !== planId || plan.state.executionId !== attemptId) return;
        const confirmed =
            mode === "reconnect"
                ? await publicationConfirmed(project, plan)
                : status === PlanStatuses.USER_VERIFIED ||
                  (status === PlanStatuses.VERIFIED &&
                      (publication.status === "in_place" || publication.status === "published"));
        return { plan, confirmed };
    } catch {
        return;
    }
}

// Passive Session polls display the saved outcome without contacting the remote.
export async function reconcileLegacyCompletion(
    cwd: string,
    projectId: string,
    context: WorkflowContext | null,
    workflow: ActiveExecutionWorkflow | null | undefined,
): Promise<WorkflowContext | null> {
    if (!context?.planId || context.validationProgress || isRecordedComplete(context)) return context;
    const result = await readDelivery(cwd, projectId, context.planId, workflow, "display");
    return result?.confirmed ? { ...context, status: result.plan.state.status, planName: result.plan.name } : context;
}

function isRecordedComplete(context: WorkflowContext) {
    return context.status === PlanStatuses.VERIFIED || context.status === PlanStatuses.USER_VERIFIED;
}

/** Reconnect projects remote authority into memory. It never resumes a workflow or writes its evidence. */
export async function reconcileRemoteWorkflow(
    cwd: string,
    projectId: string,
    context: WorkflowContext | null,
    workflow: ActiveExecutionWorkflow | null,
): Promise<WorkflowContext | null> {
    if (!context?.planId) return context;
    if (!context.validationProgress) {
        if (isRecordedComplete(context)) return context;
        const result = await readDelivery(cwd, projectId, context.planId, workflow, "reconnect");
        return result?.confirmed
            ? { ...context, status: result.plan.state.status, planName: result.plan.name }
            : context;
    }
    if (!["running", "paused"].includes(context.validationProgress.outcome)) return context;
    const delivery = await readDelivery(cwd, projectId, context.planId, workflow, "reconnect");
    const planStatus = delivery?.plan.state.status;
    const status = planStatus && (delivery?.confirmed || !isComplete(planStatus)) ? planStatus : context.status;
    return {
        ...context,
        status,
        validationProgress: delivery?.confirmed
            ? completeValidationProgress(
                  context.validationProgress,
                  true,
                  status === PlanStatuses.USER_VERIFIED
                      ? "The user verified this Plan."
                      : "RunWield verified this Plan.",
              )
            : {
                  ...context.validationProgress,
                  outcome: "paused",
                  message: "The interrupted result is uncertain. Check the Plan before continuing.",
              },
    };
}

/** Release only the active owner covered by the current Plan's settled delivery. */
export async function currentRemoteDeliveryOwnsExecution(
    cwd: string,
    projectId: string,
    context: WorkflowContext | null,
    workflow: ActiveExecutionWorkflow,
): Promise<boolean> {
    if (!context?.planId || context.planId !== workflow.triageMeta?.planId) return false;
    if (context.validationProgress ? context.validationProgress.outcome !== "verified" : !isRecordedComplete(context))
        return false;
    return await confirmExecutionDelivery(cwd, projectId, workflow);
}

export async function confirmExecutionDelivery(cwd: string, projectId: string, workflow: ActiveExecutionWorkflow) {
    const planId = workflow.triageMeta?.planId;
    return !!planId && !!(await readDelivery(cwd, projectId, planId, workflow, "reconnect"))?.confirmed;
}
