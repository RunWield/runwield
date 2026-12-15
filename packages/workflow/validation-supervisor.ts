import { checkoutWorkflowPreparation } from "@runwield/plans/checkout-workflow-preparation";
import { StalePlanWriteError } from "@runwield/plans/store";
import { projects } from "@runwield/projects";
import { checkoutPlanAccess } from "@runwield/plans/checkout-access";
import { PlanAccessMismatchError, StaleControllerWriteError } from "@runwield/plans/store-errors";
import { readLegacyActiveCheckoutWorktree } from "@runwield/project-runtime/retained-worktrees";
import { validationHostEvidence } from "./validation-host-evidence.ts";
import {
    validationAttempt,
    ValidationAlreadyRunningError,
    ValidationStateError,
    type ValidationAttemptClaim,
    type ValidationAttemptLiveness,
    type ValidationAttemptOptions,
} from "./validation-attempt.ts";
import { readValidationReviewState, renderOpenItems } from "./state.ts";
import { runValidationLoop } from "./validation-engine.ts";
import type { ValidationLoopArgs, ValidationLoopPorts } from "./validation-types.ts";
import type { ValidationCheckpoint } from "@runwield/plans/controller-state";
import { logValidationFailure } from "./validation-state-errors.ts";
import { executionRoles, validationUserMessage } from "./decisions.ts";
import { validationRecovery } from "./validation-recovery.ts";
import { resolvePhaseContext } from "./validation-context.ts";
import { createHostTurnValidationPorts } from "./validation-host-composition.ts";
import { getWorktreeReviewDiff } from "@runwield/project-runtime/git-snapshot";
import {
    assertHostValidationLive,
    hostReportReceipt,
    hostValidationPause,
    ValidationHostRejected,
    ValidationHostShutdown,
    ValidationHostWait,
    type ValidationSessionPort,
    type WorkflowValidationResult,
} from "./host-contract.ts";

type ValidationRuntime =
    | {
          kind: "core";
          session: Pick<ValidationSessionPort, "assertLive">;
          bindPorts(): ValidationLoopPorts;
      }
    | { kind: "host"; signal?: AbortSignal };

type RunValidationAttemptArgs = ValidationAttemptOptions & {
    runtime: ValidationRuntime;
};

async function rebuildSemanticRepairHandoff(
    args: RunValidationAttemptArgs,
    checkpoint: ValidationCheckpoint,
    engineArgs: ValidationLoopArgs,
): Promise<WorkflowValidationResult> {
    const reviewState = readValidationReviewState(checkpoint);
    if (!reviewState || !checkpoint.repairGeneration) {
        return pausedResult(args, "validation_repair_evidence_missing", "mechanical");
    }
    const phase = await resolvePhaseContext(engineArgs);
    if (phase.kind === "blocked") return phase.result;
    const context = phase.context;
    const diffText = await getWorktreeReviewDiff(
        context.executionCwd,
        context.worktreeBaseBranch || "",
        context.worktreeBaseRef,
    );
    const activeWorkflow = {
        ...context.workflowBase,
        semanticRound: reviewState.semanticRound,
        reviewLedger: reviewState.reviewLedger,
        repairBaselineTree: reviewState.repairBaselineTree,
        lastRepairReport: reviewState.lastRepairReport,
        validationRepairGeneration: checkpoint.repairGeneration,
    };
    engineArgs.session.setActiveWorkflow(activeWorkflow);
    if (engineArgs.hostTurn) {
        try {
            return await validationHostEvidence.repair.wait(
                engineArgs,
                context,
                validationHostEvidence.repair.semanticPrompt(
                    context,
                    diffText,
                    renderOpenItems(reviewState.reviewLedger),
                ),
                "semantic",
            );
        } catch (error) {
            if (!(error instanceof ValidationHostWait)) throw error;
            return {
                kind: "host_request",
                planName: args.planName,
                projectRoot: context.projectRoot,
                hostRequest: error.request,
            };
        }
    }
    return {
        kind: "semantic_repair_handoff",
        planName: args.planName,
        projectRoot: context.projectRoot,
        reason: "Resuming the saved code-review repair.",
        semanticRepairHandoff: {
            semanticRound: reviewState.semanticRound,
            repairGeneration: checkpoint.repairGeneration,
            reviewLedger: reviewState.reviewLedger,
            repairBaselineTree: reviewState.repairBaselineTree,
            lastRepairReport: reviewState.lastRepairReport,
            diffText,
            findingsSection: renderOpenItems(reviewState.reviewLedger),
            activeWorkflow,
        },
    };
}

function operationalFailureResult(
    args: RunValidationAttemptArgs,
    error: Error,
    phase?: ValidationCheckpoint["nextPhase"],
): WorkflowValidationResult {
    const canceled = error.name === "AbortError";
    const message = canceled
        ? "Validation stopped at your request. Load this Plan to continue."
        : error instanceof ValidationStateError && error.code === "plan_missing"
          ? "The Plan file could not be found. Restore it, then load the Plan to continue."
          : error instanceof ValidationStateError && error.code === "unknown_plan_status"
            ? "The saved Plan needs attention before validation can continue. Open the Plan and check its status."
            : error.name === "PermissionDenied" ||
                ("code" in error && (error.code === "EACCES" || error.code === "EPERM"))
              ? "Validation could not access the project files. Check folder permissions, then retry."
              : "Validation paused before it could finish. Your changes are safe. Load this Plan to retry from the saved step.";
    return {
        kind: "paused",
        planName: args.planName,
        projectRoot: args.projectRoot,
        reason: message,
        retainTaskCompletionClaim: true,
        recovery: validationRecovery.retryLater(
            canceled ? "validation_canceled" : "validation_operation_interrupted",
            message,
            phase,
        ),
    };
}

function pausedResult(
    args: RunValidationAttemptArgs,
    code: string,
    phase?: ValidationCheckpoint["nextPhase"],
): WorkflowValidationResult {
    const message = validationUserMessage("retry_pause");
    return {
        kind: "paused",
        planName: args.planName,
        projectRoot: args.projectRoot,
        reason: message,
        recovery: validationRecovery.retryLater(code, message, phase),
    };
}

/** Reconcile canonical Plan state, claim one owner, run, and durably settle. */
export async function runValidationAttempt(args: RunValidationAttemptArgs): Promise<WorkflowValidationResult> {
    if (args.runtime.kind === "host") assertHostValidationLive(args.runtime.signal);
    try {
        return await checkoutPlanAccess.withExecution(
            args.projectRoot,
            args.planName,
            () => runSelectedValidationAttempt(args),
            args.expectedPlanId,
        );
    } catch (error) {
        if (!(error instanceof PlanAccessMismatchError)) throw error;
        await logValidationFailure(error, "validation admission");
        return operationalFailureResult(args, error);
    }
}

async function runSelectedValidationAttempt(args: RunValidationAttemptArgs): Promise<WorkflowValidationResult> {
    const input = await checkoutWorkflowPreparation.prepareValidationInput(args.projectRoot, args.planName);
    if (input.kind === "missing") {
        const recovery = validationRecovery.importedInputMissing();
        return {
            kind: "paused",
            planName: args.planName,
            projectRoot: args.projectRoot,
            reason: recovery.message,
            recovery,
            retainTaskCompletionClaim: true,
        };
    }
    const runtime = args.runtime;
    const liveness: ValidationAttemptLiveness =
        runtime.kind === "host"
            ? runtime
            : {
                  kind: "core",
                  session: runtime.session,
              };
    return await continueValidationAttempt(
        { ...args, projectRoot: projects.checkout.primaryRoot(args.projectRoot) },
        liveness,
        0,
        input.kind === "frozen" ? input.markdown : undefined,
    );
}

async function continueValidationAttempt(
    args: RunValidationAttemptArgs,
    liveness: ValidationAttemptLiveness,
    retry: number,
    frozenImportedPlan: string | undefined,
): Promise<WorkflowValidationResult> {
    validationAttempt.assertLive(liveness);
    let claim: ValidationAttemptClaim | undefined;
    try {
        const projectRoot = args.projectRoot;
        const resume = await validationAttempt.resumeHostResponse(args, liveness);
        if ("result" in resume) return resume.result;
        if (resume.taskCompletionId) args = { ...args, taskCompletionId: resume.taskCompletionId };
        const claimed = await validationAttempt.claim(args, liveness);
        if (claimed.kind === "active") {
            const message = validationUserMessage("already_running");
            return {
                kind: "paused",
                planName: args.planName,
                projectRoot: claimed.projectRoot,
                reason: message,
                recovery: validationRecovery.retryLater("validation_owner_active", message),
            };
        }
        if (claimed.kind === "settled_completion") {
            return {
                kind: "paused",
                planName: args.planName,
                projectRoot: claimed.projectRoot,
                reason: validationUserMessage("completion_already_used"),
                recovery: {
                    kind: "terminal",
                    code: "task_completion_already_settled",
                    message: validationUserMessage("completion_already_used"),
                    action: "none",
                },
            };
        }
        claim = claimed;
        const composition =
            args.runtime.kind === "core"
                ? { ...args.runtime.bindPorts(), hostTurn: undefined }
                : createHostTurnValidationPorts({
                      projectRoot: args.projectRoot,
                      resume: args.hostResume,
                      signal: args.runtime.signal,
                  });
        const engineArgs: ValidationLoopArgs = {
            ...composition,
            planName: args.planName,
            planContent: frozenImportedPlan ?? claim.planContent,
            frozenImportedPlan,
            triageMeta: claim.triageMeta,
            continuationPhase: claim.checkpoint.nextPhase,
            validationCheckpoint: claim.checkpoint,
        };
        if (claim.pendingRepairCompletionId) args = { ...args, taskCompletionId: claim.pendingRepairCompletionId };
        const cachedWorkflow = engineArgs.session.getActiveWorkflow();
        const activeWorkflow =
            cachedWorkflow?.planName === args.planName && cachedWorkflow.worktreeId === claim.triageMeta.worktreeId
                ? cachedWorkflow
                : null;
        const durableReview = readValidationReviewState(claim.checkpoint);
        const registryEntry = await readLegacyActiveCheckoutWorktree(projectRoot, args.planName);
        engineArgs.session.setActiveWorkflow({
            ...(activeWorkflow || {}),
            planName: args.planName,
            triageMeta: {
                ...claim.triageMeta,
                ...(registryEntry?.status && registryEntry.status !== "validated"
                    ? { worktreeStatus: registryEntry.status }
                    : {}),
                ...(registryEntry?.publication ? { publication: registryEntry.publication } : {}),
            },
            executionAgent: executionRoles.recoverPolicyOwner(claim.triageMeta),
            ...(registryEntry
                ? {
                      projectRoot,
                      executionMode: "worktree",
                      executionCwd: claim.planCwd,
                      baselineTree:
                          registryEntry?.baseTree ||
                          claim.triageMeta.executionBaselineTree ||
                          engineArgs.executionContext?.baselineTree,
                      worktreeId:
                          registryEntry?.id || claim.triageMeta.worktreeId || engineArgs.executionContext?.worktreeId,
                      worktreeBranch:
                          registryEntry?.branch ||
                          claim.triageMeta.worktreeBranch ||
                          engineArgs.executionContext?.worktreeBranch,
                      worktreeBaseBranch:
                          registryEntry?.baseBranch ||
                          claim.triageMeta.worktreeBaseBranch ||
                          engineArgs.executionContext?.worktreeBaseBranch,
                      worktreeBaseRef:
                          registryEntry.baseRef ||
                          activeWorkflow?.worktreeBaseRef ||
                          engineArgs.executionContext?.worktreeBaseRef,
                  }
                : { executionMode: "non_git_in_place", executionCwd: claim.planCwd }),
            validationGeneration: claim.checkpoint.generation,
            ...(durableReview
                ? {
                      semanticRound: durableReview.semanticRound,
                      reviewLedger: durableReview.reviewLedger,
                      repairBaselineTree: durableReview.repairBaselineTree,
                      lastRepairReport: durableReview.lastRepairReport,
                  }
                : {}),
            ...(claim.checkpoint.repairGeneration
                ? { validationRepairGeneration: claim.checkpoint.repairGeneration }
                : {}),
        });
        if (claim.claimedFromState === "awaiting_repair" && !args.taskCompletionId) {
            if (engineArgs.hostTurn && claim.checkpoint.pendingRepair) {
                const result: WorkflowValidationResult = {
                    kind: "host_request",
                    planName: args.planName,
                    projectRoot,
                    hostRequest: claim.checkpoint.pendingRepair,
                };
                await validationAttempt.settle(args, claim, result, liveness);
                return result;
            }
            // A CI repair whose process ended has no review handoff to rebuild.
            // The validation loop below reruns CI on the current files.
            if (claim.checkpoint.repairKind !== "ci") {
                const result = await rebuildSemanticRepairHandoff(args, claim.checkpoint, engineArgs);
                await validationAttempt.settle(args, claim, result, liveness);
                return result;
            }
        }
        let result: WorkflowValidationResult;
        try {
            result = await runValidationLoop({ ...engineArgs, executionContext: undefined });
        } catch (error) {
            if (error instanceof ValidationHostWait) {
                result = { kind: "host_request", planName: args.planName, projectRoot, hostRequest: error.request };
            } else if (error instanceof ValidationHostRejected) {
                result = { kind: "failed", planName: args.planName, projectRoot, reason: error.message };
            } else throw error;
        }
        const report = engineArgs.hostTurn?.consumed ? args.hostResume : undefined;
        const receipt =
            report?.kind === "reviewer" || report?.kind === "recorder" ? await hostReportReceipt(report) : undefined;
        if (receipt && (result.kind === "paused" || result.kind === "failed")) {
            receipt.outcome = hostValidationPause(result.kind, result.reason, result.recovery);
        }
        await validationAttempt.settle(args, claim, result, liveness, receipt);
        return result;
    } catch (error) {
        if (liveness.kind === "core") liveness.session.assertLive();
        if (error instanceof ValidationHostShutdown) throw error;
        const failure = error instanceof Error ? error : new Error(String(error));
        if (error instanceof ValidationAlreadyRunningError) {
            const message = validationUserMessage("already_running");
            return {
                kind: "paused",
                planName: args.planName,
                projectRoot: args.projectRoot,
                reason: message,
                recovery: validationRecovery.retryLater("validation_owner_active", message),
            };
        }
        const result = operationalFailureResult(args, failure, claim?.checkpoint.nextPhase);
        let released = !claim;
        if (claim) {
            try {
                await validationAttempt.settle(args, claim, result, liveness);
                released = true;
            } catch (settlementError) {
                await logValidationFailure(
                    settlementError instanceof Error ? settlementError : new Error(String(settlementError)),
                    "pause",
                );
            }
        }
        await logValidationFailure(failure, "validation");
        // Only revision contention is safe to retry automatically. Reload the
        // canonical phase, never replay an Agent turn from its transcript.
        if (
            released &&
            retry < 2 &&
            (error instanceof StalePlanWriteError || error instanceof StaleControllerWriteError)
        ) {
            return await continueValidationAttempt(args, liveness, retry + 1, frozenImportedPlan);
        }
        return result;
    }
}
