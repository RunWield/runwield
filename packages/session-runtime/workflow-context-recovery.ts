import {
    completeValidationProgress,
    recordedExecutionAttemptId,
    type ActiveExecutionWorkflow,
} from "@runwield/workflow/state";
import type { WorkflowContext } from "./workflow-context-session.ts";
import { projects, type Project } from "@runwield/projects";
import { openPlanStore, type Plan } from "@runwield/plan-store";
import { isComplete } from "@runwield/plan-lifecycle";
import { verifyPublication } from "@runwield/workflow/publication";

async function publicationConfirmed(project: Project, plan: Plan) {
    return (
        plan.state.status === "user_verified" ||
        (plan.state.status === "verified" && (await verifyPublication(project, plan.state.publication)))
    );
}

async function readDelivery(cwd: string, id: string, mode: "display" | "reconnect") {
    try {
        const project = projects.inspect(cwd);
        if (!project) return;
        const plan = await openPlanStore(project).plans.get(id);
        if (plan.id !== id) return;
        if (mode === "reconnect") return { plan, confirmed: await publicationConfirmed(project, plan) };
        const { status, publication } = plan.state;
        const confirmed =
            status === "user_verified" ||
            (status === "verified" && (publication.status === "in_place" || publication.status === "published"));
        return { plan, confirmed };
    } catch {
        return;
    }
}

// Passive Session polls display the saved outcome without contacting the remote.
export async function reconcileLegacyCompletion(
    cwd: string,
    context: WorkflowContext | null,
): Promise<WorkflowContext | null> {
    if (!context?.planId || context.validationProgress || context.status === "verified") return context;
    const result = await readDelivery(cwd, context.planId, "display");
    return result?.confirmed ? { ...context, status: result.plan.state.status, planName: result.plan.name } : context;
}

/** Reconnect projects remote authority into memory. It never resumes a workflow or writes its evidence. */
export async function reconcileRemoteWorkflow(
    cwd: string,
    context: WorkflowContext | null,
): Promise<WorkflowContext | null> {
    if (!context?.planId || !context.validationProgress || context.validationProgress.outcome === "verified")
        return await reconcileLegacyCompletion(cwd, context);
    if (!["running", "paused"].includes(context.validationProgress.outcome)) return context;
    const delivery = await readDelivery(cwd, context.planId, "reconnect");
    const status = delivery?.plan.state.status ?? context.status;
    return {
        ...context,
        status,
        validationProgress: delivery?.confirmed
            ? completeValidationProgress(
                  context.validationProgress,
                  true,
                  status === "user_verified" ? "The user verified this Plan." : "RunWield verified this Plan.",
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
    if (context?.planId !== workflow.triageMeta?.planId || context?.validationProgress?.outcome !== "verified")
        return false;
    return await confirmExecutionDelivery(cwd, projectId, workflow);
}

export async function confirmExecutionDelivery(cwd: string, projectId: string, workflow: ActiveExecutionWorkflow) {
    const planId = workflow.triageMeta?.planId;
    const attemptId = recordedExecutionAttemptId(workflow);
    if (!planId || !attemptId) return false;
    try {
        const project = projects.inspect(cwd);
        if (project?.id !== projectId) return false;
        const plan = await openPlanStore(project).plans.get(planId);
        if (plan.id !== planId || plan.state.executionId !== attemptId || !isComplete(plan.state.status)) return false;
        return await publicationConfirmed(project, plan);
    } catch {
        return false;
    }
}
