import {
    completeValidationProgress,
    recordedExecutionAttemptId,
    type ActiveExecutionWorkflow,
} from "@runwield/workflow/state";
import type { WorkflowContext } from "./workflow-context-session.ts";
import { checkoutPlanDocuments } from "@runwield/plans/checkout-plan-documents";
import { withProjectRuntimeReadScope } from "@runwield/project-runtime/layout";
import { openCheckoutWorkflow } from "@runwield/workflow/checkout";
import { parseProjectId, projects, type ProjectIdentity } from "@runwield/projects";

/** Check delivery for the attempt saved in the Session, never a replacement found by Plan ID. */
async function confirmRecordedDelivery(
    cwd: string,
    projectId: string,
    planId: string,
    workflow: ActiveExecutionWorkflow | null | undefined,
) {
    const attemptId = recordedExecutionAttemptId(workflow);
    if (!workflow || workflow.triageMeta?.planId !== planId || !attemptId) return false;
    return await withProjectRuntimeReadScope(async () => {
        try {
            const { transitionRecovery } = await import("@runwield/plans/transition-recovery");
            const transitions = await transitionRecovery.reconcile(cwd, { planName: workflow.planName, apply: false });
            if (transitions.remaining.length) return false;
            if (await confirmExecutionDelivery(cwd, projectId, workflow)) return true;
            if (workflow.executionMode === "non_git_in_place" || workflow.nonGitInPlace || workflow.inPlaceAttemptId)
                return false;

            const checkout = projects.checkout.inspect(cwd);
            if (checkout.kind !== "existing" || checkout.identity.projectId !== projectId) return false;
            const { openPublication } = await import("@runwield/workflow/publication-runtime");
            const owner = openPublication(checkout.identity.checkoutRoot);
            const record = await owner.attempt(attemptId).load();
            if (record?.attemptId !== attemptId || record.planId !== planId || record.revalidation) return false;
            return await owner.resume(record).confirmDelivery();
        } catch {
            return false;
        }
    });
}

/** Legacy transcripts may lack progress even when a saved attempt has a current delivery receipt. */
export async function reconcileLegacyCompletion(
    cwd: string,
    projectId: string,
    context: WorkflowContext | null,
    workflow: ActiveExecutionWorkflow | null | undefined,
): Promise<WorkflowContext | null> {
    if (!context?.planId || context.validationProgress || context.status === "verified") return context;
    return (await confirmRecordedDelivery(cwd, projectId, context.planId, workflow))
        ? { ...context, status: "verified" }
        : context;
}

/** Reconnect displays the saved Plan status and confirms completion separately. */
export async function reconcileRemoteWorkflow(
    cwd: string,
    projectId: string,
    context: WorkflowContext | null,
    workflow: ActiveExecutionWorkflow | null | undefined,
): Promise<WorkflowContext | null> {
    if (!context?.planId || !context.validationProgress)
        return await reconcileLegacyCompletion(cwd, projectId, context, workflow);
    const { planId, validationProgress } = context;
    if (!["running", "paused"].includes(validationProgress.outcome)) return context;
    let status = context.status;
    try {
        const plan = await checkoutPlanDocuments.open(cwd).byId(planId);
        status = plan.attrs.status;
    } catch {
        // Preserve the displayed status if the saved Plan cannot be read.
    }
    const verified = await confirmRecordedDelivery(cwd, projectId, planId, workflow);
    return {
        ...context,
        status: verified ? "verified" : status,
        validationProgress: verified
            ? completeValidationProgress(
                  {
                      ...validationProgress,
                      checks: {
                          ...validationProgress.checks,
                          merge: validationProgress.kind === "workflow" ? "passed" : "skipped",
                      },
                  },
                  true,
                  "Publication confirmed from remote delivery evidence. No workflow was repeated.",
              )
            : {
                  ...validationProgress,
                  outcome: "paused",
                  message:
                      "The interrupted result is uncertain. Remote evidence does not prove completion. No workflow was repeated.",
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

export async function confirmExecutionDelivery(
    cwd: string,
    projectId: string,
    workflow: ActiveExecutionWorkflow,
    admitted?: ProjectIdentity,
) {
    const planId = workflow.triageMeta?.planId;
    const attemptId = recordedExecutionAttemptId(workflow);
    if (!planId || !attemptId) return false;
    return await withProjectRuntimeReadScope(async () => {
        try {
            const selected = await openCheckoutWorkflow({
                cwd,
                planId,
                planName: workflow.planName,
                projectId: parseProjectId(projectId),
                admitted,
            });
            const inPlace =
                workflow.executionMode === "non_git_in_place" || workflow.nonGitInPlace || workflow.inPlaceAttemptId;
            const progress = await selected.readProgress({ attemptId, confirmDelivery: !inPlace });
            if (progress?.planId !== planId || progress.attemptId !== attemptId || progress.status !== "verified")
                return false;
            if (!inPlace) return progress.confirmedDelivery?.completionMode === "publication";
            const { state } = await selected.resumeAttempt({ attemptId });
            return (
                state.triageMeta.status === "verified" &&
                state.triageMeta.deliveryEvidence?.mode === "non_git_in_place" &&
                recordedExecutionAttemptId(state) === attemptId
            );
        } catch {
            return false;
        }
    });
}
