import {
    completeValidationProgress,
    recordedExecutionAttemptId,
    type ActiveExecutionWorkflow,
} from "@runwield/workflow/state";
import type { WorkflowContext } from "./workflow-context-session.ts";
import { loadPlanActionEvidence } from "@runwield/plans/workflow-observations";
import { withProjectRuntimeReadScope } from "@runwield/project-runtime/layout";
import { openCheckoutWorkflow } from "@runwield/workflow/checkout";
import { parseProjectId, type ProjectIdentity } from "@runwield/projects";

// Legacy transcripts lack accepted progress. Reconcile only confirmed same-Plan delivery,
// including after a metadata-only activation; neither Plan nor transcript is rewritten.
export async function reconcileLegacyCompletion(
    cwd: string,
    context: WorkflowContext | null,
): Promise<WorkflowContext | null> {
    if (!context?.planId || context.validationProgress || context.status === "verified") return context;
    const result = await loadPlanActionEvidence(cwd, context.planId);
    return result.kind === "success" && result.evidence.status === "verified"
        ? { ...context, status: "verified", planName: result.evidence.planName }
        : context;
}

/** Reconnect projects remote authority into memory. It never resumes a workflow or writes its evidence. */
export async function reconcileRemoteWorkflow(
    cwd: string,
    context: WorkflowContext | null,
): Promise<WorkflowContext | null> {
    if (!context?.planId || !context.validationProgress || context.validationProgress.outcome === "verified")
        return await reconcileLegacyCompletion(cwd, context);
    if (!["running", "paused"].includes(context.validationProgress.outcome)) return context;
    return await withProjectRuntimeReadScope(async () => {
        const { transitionRecovery } = await import("@runwield/plans/transition-recovery");
        const { readCheckoutWorktrees } = await import("@runwield/project-runtime/retained-worktrees");
        const { openPublication } = await import("@runwield/workflow/publication-runtime");
        let verified = false;
        let status = context.status;
        try {
            const transitions = await transitionRecovery.reconcile(cwd, {
                planName: context.planName || undefined,
                apply: false,
            });
            const plan = await loadPlanActionEvidence(cwd, context.planId!);
            const attempts = (await readCheckoutWorktrees(cwd)).filter((entry) => entry.planId === context.planId);
            const publication =
                attempts.length === 1 && attempts[0].publication
                    ? await openPublication(cwd).resume(attempts[0].publication).reconcile({ apply: false })
                    : null;
            if (plan.kind === "success") status = plan.evidence.status;
            verified =
                transitions.remaining.length === 0 &&
                ((plan.kind === "success" && plan.evidence.status === "verified") ||
                    publication?.phase === "publication_verified" ||
                    publication?.phase === "cleanup_complete");
        } catch {
            // No permission to infer a result from absent or contradictory evidence.
        }
        return {
            ...context,
            status: verified ? "verified" : status,
            validationProgress: verified
                ? completeValidationProgress(
                      {
                          ...context.validationProgress!,
                          checks: {
                              ...context.validationProgress!.checks,
                              merge: context.validationProgress!.kind === "workflow" ? "passed" : "skipped",
                          },
                      },
                      true,
                      "Publication confirmed from remote delivery evidence. No workflow was repeated.",
                  )
                : {
                      ...context.validationProgress!,
                      outcome: "paused",
                      message:
                          "The interrupted result is uncertain. Remote evidence does not prove completion. No workflow was repeated.",
                  },
        };
    });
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
