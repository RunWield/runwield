import process from "node:process";
import type { PlanFrontMatter } from "@runwield/plans";
import { checkoutPlanAccess } from "@runwield/plans/checkout-access";
import { checkoutPlanDocuments } from "@runwield/plans/checkout-plan-documents";
import { ensurePlanIdentity } from "@runwield/plans/checkout-plan-identity";
import { checkoutPlanLocations } from "@runwield/plans/checkout-plan-locations";
import { checkoutPlanUpdates } from "@runwield/plans/checkout-plan-updates";
import { checkoutWorkflowPreparation } from "@runwield/plans/checkout-workflow-preparation";
import {
    isValidationCheckpoint,
    type ValidationCheckpoint,
    type ValidationHostReportReceipt,
} from "@runwield/plans/controller-state";
import { PLAN_STATUSES } from "@runwield/plans/lifecycle";
import { StalePlanWriteError } from "@runwield/plans/store";
import { StaleControllerWriteError } from "@runwield/plans/store-errors";
import { pruneMissingSettledAttempt, repairRegistryPlanIdentity } from "@runwield/project-runtime/registry-maintenance";
import { readCheckoutWorktrees, readLegacyActiveCheckoutWorktree } from "@runwield/project-runtime/retained-worktrees";
import { getLockHostname } from "@runwield/resources/locks";
import {
    acknowledgeTaskCompletion,
    releaseTaskCompletion,
    type PendingTaskCompletionClaim,
} from "./completion-outbox.ts";
import type { WorkflowTaskCompletionHost } from "./events.ts";
import {
    assertHostValidationLive,
    hostValidationPause,
    sameHostIdentity,
    ValidationHostRejected,
    type ValidationHostResume,
    type ValidationSessionPort,
    type WorkflowOutcomeSession,
    type WorkflowValidationResult,
} from "./host-contract.ts";
import { hostDecisionResponseDigest } from "./interactions.ts";
import { workflowMetrics } from "./metrics.ts";
import { isRecordedProcessAlive, readProcessIdentity } from "./process-identity.ts";
import { claimReviewFixes } from "./review-ledger.ts";
import { makeValidationCheckpoint, readValidationReviewState } from "./validation-checkpoint.ts";
import { validationUserMessage } from "./validation-user-messages.ts";
import { validationCheckpointCanResume, validationPhaseForStatus, type TriageMeta } from "./state.ts";

type ValidationStateProblem = "plan_missing" | "unknown_plan_status";

export class ValidationStateError extends Error {
    constructor(readonly code: ValidationStateProblem) {
        super(code);
        this.name = "ValidationStateError";
    }
}

/** Canonical Plan state owned by the claimed validation attempt. */
export type ValidationAttemptClaim = {
    kind: "claimed";
    checkpoint: ValidationCheckpoint;
    planCwd: string;
    claimedFromState?: ValidationCheckpoint["state"];
    pendingRepairCompletionId?: string;
    planContent: string;
    triageMeta: TriageMeta;
};

/** Host cancellation capability used at the validation ownership boundary. */
export type ValidationAttemptLiveness =
    { kind: "core"; session: Pick<ValidationSessionPort, "assertLive"> } | { kind: "host"; signal?: AbortSignal };

export type ValidationAttemptOptions = {
    hostResume?: ValidationHostResume;
    projectRoot: string;
    planName: string;
    expectedPlanId?: string;
    expectedWorktreeId?: string;
    taskCompletionId?: string;
};

function assertValidationLive(liveness: ValidationAttemptLiveness): void {
    if (liveness.kind === "host") assertHostValidationLive(liveness.signal);
    else liveness.session.assertLive();
}

export class ValidationAlreadyRunningError extends Error {}

type ClaimResult =
    | ValidationAttemptClaim
    | { kind: "active"; projectRoot: string }
    | { kind: "settled_completion"; projectRoot: string };

function checkpointRecord(value: PlanFrontMatter["validationCheckpoint"]): ValidationCheckpoint | undefined {
    if (!value || !isValidationCheckpoint(value)) return undefined;
    return value;
}

async function ownerIsAlive(checkpoint: ValidationCheckpoint): Promise<boolean> {
    if (!checkpoint.ownerPid || checkpoint.ownerHostname !== getLockHostname()) return false;
    return await isRecordedProcessAlive(checkpoint.ownerPid, checkpoint.updatedAt, checkpoint.ownerIdentity);
}

async function validationPlanSource(args: ValidationAttemptOptions) {
    const projectRoot = args.projectRoot;
    // Validation's execution-context boundary verifies Git and repairs legacy
    // Plan IDs. Select its registered directory here without rejecting those
    // repairable IDs first, and never substitute a cached Session directory.
    const attempt =
        (await checkoutPlanAccess.readImportedExecutionAttempt(args.planName)) ??
        (await readLegacyActiveCheckoutWorktree(projectRoot, args.planName)) ??
        (await renameRecordedAttempt(args));
    if (args.expectedWorktreeId && attempt?.id !== args.expectedWorktreeId)
        throw new ValidationHostRejected("The recorded execution attempt changed.");
    if (attempt) return { cwd: attempt.path, worktreeId: attempt.id, worktreePlanId: attempt.planId };
    return { cwd: (await checkoutPlanLocations.resolve(projectRoot, args.planName)).documentRoot };
}

/**
 * A renamed Plan's attempt can keep its old name in the registry. Its Plan ID
 * proves the owner, so update that one entry and nothing else.
 */
async function renameRecordedAttempt(args: ValidationAttemptOptions) {
    const { projectRoot, planName, expectedPlanId, expectedWorktreeId } = args;
    if (!expectedPlanId || !expectedWorktreeId) return null;
    const entry = (await readCheckoutWorktrees(projectRoot)).find(({ id }) => id === expectedWorktreeId);
    if (!entry || entry.planId !== expectedPlanId || entry.planName === planName) return null;
    await repairRegistryPlanIdentity(projectRoot, entry, { name: planName, attrs: { planId: expectedPlanId } });
    return await readLegacyActiveCheckoutWorktree(projectRoot, planName);
}

/** Drop this Plan's settled attempts whose worktrees are gone, such as the one a recovery reset replaced. */
async function pruneSettledAttempts(projectRoot: string, planId: string | undefined) {
    if (!planId) return;
    for (const entry of await readCheckoutWorktrees(projectRoot)) {
        if (entry.planId === planId) await pruneMissingSettledAttempt(projectRoot, entry);
    }
}

async function claimValidation(
    args: ValidationAttemptOptions,
    liveness: ValidationAttemptLiveness,
): Promise<ClaimResult> {
    const projectRoot = args.projectRoot;
    assertValidationLive(liveness);
    await checkoutWorkflowPreparation.prepareController(projectRoot, args.planName);
    const { cwd: planCwd, worktreeId, worktreePlanId } = await validationPlanSource(args);
    await pruneSettledAttempts(projectRoot, args.expectedPlanId ?? worktreePlanId);
    const canonical = checkoutPlanAccess.hasCanonicalAccess();
    const selected = await checkoutPlanDocuments.open(planCwd).load(args.planName);
    if (selected && !selected.attrs.planId) {
        assertValidationLive(liveness);
        await ensurePlanIdentity(planCwd, args.planName);
    }
    for (let attempt = 0; attempt < 3; attempt += 1) {
        const plan = await checkoutPlanDocuments.open(planCwd).load(args.planName);
        if (!plan) throw new ValidationStateError("plan_missing");
        if (
            (args.expectedPlanId && plan.attrs.planId !== args.expectedPlanId) ||
            (canonical && worktreePlanId && plan.attrs.planId !== worktreePlanId) ||
            (!canonical && args.expectedWorktreeId && plan.attrs.worktreeId !== args.expectedWorktreeId)
        ) {
            throw new ValidationHostRejected("The recorded execution attempt changed.");
        }
        let phase = validationPhaseForStatus(plan.attrs.status, plan.attrs.validationPhase);
        if (!phase && plan.attrs.status === "validated" && planCwd !== projectRoot) {
            const pendingPublication = await readLegacyActiveCheckoutWorktree(projectRoot, args.planName);
            if (pendingPublication) phase = "delivery";
        }
        if (!phase) {
            if (!PLAN_STATUSES.includes(plan.attrs.status)) {
                throw new ValidationStateError("unknown_plan_status");
            }
            return { kind: "settled_completion", projectRoot };
        }
        // The managed owner cannot project an execution checkout from its laptop filesystem.
        const attemptId =
            plan.attrs.executionMode === "non_git_in_place"
                ? "in-place"
                : worktreeId || plan.attrs.worktreeId || "in-place";
        const prior = checkpointRecord(plan.attrs.validationCheckpoint);
        const compatible = validationCheckpointCanResume(
            prior,
            attemptId,
            plan.attrs.status,
            plan.attrs.validationPhase,
        );
        if (compatible && args.taskCompletionId && prior.lastSettledOperationId === args.taskCompletionId) {
            return { kind: "settled_completion", projectRoot };
        }
        if (compatible && (await ownerIsAlive(prior))) {
            return { kind: "active", projectRoot };
        }
        const checkpoint = makeValidationCheckpoint({
            ...(compatible ? prior : {}),
            attemptId,
            generation: compatible ? prior.generation : crypto.randomUUID(),
            status: plan.attrs.status,
            phase: compatible ? prior.nextPhase : phase,
            state: "running",
            ownerPid: process.pid,
            ownerHostname: getLockHostname(),
            ownerIdentity: await readProcessIdentity(process.pid),
            repairGeneration: compatible ? prior.repairGeneration : undefined,
            repairKind: compatible ? prior.repairKind : undefined,
            repairCompletedOperationId: compatible ? prior.repairCompletedOperationId : undefined,
            lastSettledOperationId: compatible ? prior.lastSettledOperationId : undefined,
            reviewState: compatible ? prior.reviewState : undefined,
        });
        try {
            assertValidationLive(liveness);
            await checkoutPlanUpdates.saveValidationCheckpoint(planCwd, args.planName, checkpoint, {
                expectedPlanId: plan.attrs.planId,
                expectedRevision: plan.revision,
                expectedControllerRevision: plan.controllerRevision,
            });
            // A worker can consume a ready receipt after restart without another Agent report.
            const pendingRepairCompletionId =
                liveness.kind === "host" &&
                checkpoint.repairCompletedOperationId &&
                checkpoint.repairCompletedOperationId === checkpoint.repairGeneration &&
                checkpoint.repairCompletedOperationId !== checkpoint.lastSettledOperationId
                    ? checkpoint.repairCompletedOperationId
                    : undefined;
            return {
                kind: "claimed",
                checkpoint,
                pendingRepairCompletionId,
                planCwd,
                claimedFromState: compatible ? prior.state : undefined,
                planContent: plan.markdown,
                triageMeta: plan.attrs,
            };
        } catch (error) {
            if (!(error instanceof StalePlanWriteError || error instanceof StaleControllerWriteError) || attempt === 2)
                throw error;
        }
    }
    throw new Error("Could not claim validation.");
}

async function settleValidation(
    args: ValidationAttemptOptions,
    claim: ValidationAttemptClaim,
    result: WorkflowValidationResult,
    liveness: ValidationAttemptLiveness,
    hostReport?: ValidationHostReportReceipt,
): Promise<void> {
    // Publication can remove the execution checkout before controller settlement.
    // Canonical controller state remains owned by the admitted Project.
    const planCwd = checkoutPlanAccess.controllerRoot(result.kind === "verified" ? args.projectRoot : claim.planCwd);
    const checkpoint = claim.checkpoint;
    const decision =
        args.hostResume?.kind === "decision" && (result.kind === "paused" || result.kind === "failed")
            ? {
                  ...args.hostResume,
                  digest: await hostDecisionResponseDigest(args.hostResume.answer),
                  outcome: hostValidationPause(result.kind, result.reason, result.recovery),
              }
            : undefined;
    for (let attempt = 0; attempt < 3; attempt += 1) {
        const plan = await checkoutPlanDocuments.open(planCwd).load(args.planName);
        if (!plan) return;
        const current = checkpointRecord(plan.attrs.validationCheckpoint);
        if (
            current?.generation !== checkpoint.generation ||
            current.ownerPid !== checkpoint.ownerPid ||
            current.ownerHostname !== checkpoint.ownerHostname
        )
            return;
        const phase = validationPhaseForStatus(plan.attrs.status, plan.attrs.validationPhase);
        const acceptedDecision =
            decision &&
            current.attemptId === decision.identity.attemptId &&
            current.generation === decision.identity.generation &&
            current.hostDecisionResponses?.[decision.identity.key] === decision.digest;
        const validationCheckpoint =
            result.kind === "verified" || !phase
                ? null
                : makeValidationCheckpoint({
                      ...current,
                      ownerPid: undefined,
                      ownerHostname: undefined,
                      ownerIdentity: undefined,
                      attemptId: plan.attrs.worktreeId || current.attemptId,
                      generation: current.generation,
                      status: plan.attrs.status,
                      phase,
                      state:
                          result.kind === "semantic_repair_handoff" || result.hostRequest?.kind === "repair"
                              ? "awaiting_repair"
                              : "paused",
                      repairKind: result.kind === "semantic_repair_handoff" ? "semantic" : current.repairKind,
                      repairGeneration:
                          result.kind === "semantic_repair_handoff"
                              ? current.repairGeneration || crypto.randomUUID()
                              : current.repairGeneration,
                      repairCompletedOperationId: current.repairCompletedOperationId,
                      lastSettledOperationId: result.retainTaskCompletionClaim
                          ? current.lastSettledOperationId
                          : args.taskCompletionId || current.lastSettledOperationId,
                      reviewState: current.reviewState,
                      lastHostReport: hostReport ?? current.lastHostReport,
                      ...(acceptedDecision && {
                          hostDecisionOutcomes: {
                              ...current.hostDecisionOutcomes,
                              [decision.identity.key]: decision.outcome,
                          },
                      }),
                  });
        try {
            // A worker can settle an outcome it already computed after its connection closes.
            if (liveness.kind === "core") liveness.session.assertLive();
            await checkoutPlanUpdates.saveValidationCheckpoint(planCwd, args.planName, validationCheckpoint, {
                expectedPlanId: plan.attrs.planId,
                expectedRevision: plan.revision,
                expectedControllerRevision: plan.controllerRevision,
            });
            return;
        } catch (error) {
            if (!(error instanceof StalePlanWriteError || error instanceof StaleControllerWriteError) || attempt === 2)
                throw error;
        }
    }
}

type ValidationRepairCompletionOwner = {
    pid: number;
    hostname: string;
};

export type ValidationRepairCompletionArgs = {
    session?: WorkflowOutcomeSession | null;
    projectRoot: string;
    planName: string;
    repairGeneration: string;
    report: string;
    /** An inline Session repair runs under the supervisor's existing claim. */
    owner?: ValidationRepairCompletionOwner;
};

/**
 * Commit a semantic repair's Agent claim before validation consumes it.
 *
 * The Agent report is evidence, not authority. This receipt only proves that the
 * exact checkpoint-owned repair turn called task_completed; CI and the Reviewer
 * still decide whether the work resolved anything.
 */
async function recordValidationRepairCompletion(args: ValidationRepairCompletionArgs): Promise<void> {
    for (let attempt = 0; attempt < 3; attempt += 1) {
        const plan = await checkoutPlanDocuments.open(args.projectRoot).load(args.planName);
        if (!plan) throw new Error(`Plan not found: ${args.planName}`);
        const checkpoint = checkpointRecord(plan.attrs.validationCheckpoint);
        if (!checkpoint || checkpoint.repairGeneration !== args.repairGeneration) {
            throw new Error("Semantic repair completion does not match the saved validation attempt.");
        }
        const ownedRepair =
            args.owner?.pid === process.pid &&
            args.owner.hostname === getLockHostname() &&
            checkpoint.ownerPid === args.owner.pid &&
            checkpoint.ownerHostname === args.owner.hostname;
        if ((await ownerIsAlive(checkpoint)) && !ownedRepair) throw new ValidationAlreadyRunningError();
        if (
            checkpoint.repairCompletedOperationId === args.repairGeneration ||
            checkpoint.lastSettledOperationId === args.repairGeneration
        )
            return;
        const reviewState = readValidationReviewState(checkpoint);
        const completed = makeValidationCheckpoint({
            ...checkpoint,
            ownerPid: ownedRepair ? checkpoint.ownerPid : undefined,
            ownerHostname: ownedRepair ? checkpoint.ownerHostname : undefined,
            ownerIdentity: ownedRepair ? checkpoint.ownerIdentity : undefined,
            pendingRepair: undefined,
            pendingCiDecision: undefined,
            pendingHostDecision: undefined,
            hostDecisionChoices: undefined,
            attemptId: checkpoint.attemptId,
            generation: checkpoint.generation,
            status: plan.attrs.status,
            phase: checkpoint.repairKind === "publication" ? checkpoint.nextPhase : "mechanical",
            state: "ready",
            repairKind: checkpoint.repairKind,
            repairGeneration: checkpoint.repairGeneration,
            repairCompletedOperationId: args.repairGeneration,
            lastSettledOperationId: checkpoint.lastSettledOperationId,
            reviewState:
                reviewState && checkpoint.repairKind !== "publication"
                    ? {
                          ...reviewState,
                          reviewLedger: claimReviewFixes(reviewState.reviewLedger),
                          lastRepairReport: args.report,
                      }
                    : reviewState,
        });
        try {
            await checkoutPlanUpdates.saveValidationCheckpoint(args.projectRoot, args.planName, completed, {
                expectedPlanId: plan.attrs.planId,
                expectedRevision: plan.revision,
                expectedControllerRevision: plan.controllerRevision,
            });
            await workflowMetrics.outcomes.capture(args.projectRoot, {
                category: "recovery",
                event: "repair_round_finished",
                operationId: args.repairGeneration,
                roundId: args.repairGeneration,
                attemptId: plan.attrs.worktreeId || undefined,
                planName: args.planName,
                outcome: "succeeded",
                session: args.session,
                phase: checkpoint.repairKind === "semantic" ? "semantic" : "mechanical",
            });
            return;
        } catch (error) {
            if (!(error instanceof StalePlanWriteError || error instanceof StaleControllerWriteError) || attempt === 2)
                throw error;
        }
    }
}

/** Settle only the claimed report after its repair checkpoint has been recorded. */
async function settleClaimedValidationRepair(
    args: Omit<ValidationRepairCompletionArgs, "report">,
    hostedSession: WorkflowTaskCompletionHost,
    completion: PendingTaskCompletionClaim,
): Promise<void> {
    try {
        if (completion.workflow?.validationRepairGeneration !== args.repairGeneration)
            throw new Error("Semantic repair completion does not match the saved validation attempt.");
        await recordValidationRepairCompletion({ ...args, report: completion.report });
    } catch (error) {
        releaseTaskCompletion(hostedSession, completion);
        throw error;
    }
    acknowledgeTaskCompletion(hostedSession, completion);
}

type HostResumeAdmission = { result: WorkflowValidationResult } | { taskCompletionId?: string };

async function resumeHostResponse(
    args: ValidationAttemptOptions,
    liveness: ValidationAttemptLiveness,
): Promise<HostResumeAdmission> {
    const projectRoot = args.projectRoot;
    if (args.hostResume?.kind === "decision") {
        const plan = await checkoutPlanDocuments.open((await validationPlanSource(args)).cwd).load(args.planName);
        const pending = plan?.attrs.validationCheckpoint?.pendingHostDecision;
        if (!pending || !sameHostIdentity(pending.identity, args.hostResume.identity)) {
            return {
                result: {
                    kind: "failed",
                    planName: args.planName,
                    projectRoot,
                    reason: "Decision does not match the saved request.",
                },
            };
        }
    }
    if (args.hostResume?.kind === "task_completed") {
        const { cwd } = await validationPlanSource(args);
        const plan = await checkoutPlanDocuments.open(cwd).load(args.planName);
        const checkpoint = plan?.attrs.validationCheckpoint;
        const resume = args.hostResume;
        if (
            !checkpoint ||
            !sameHostIdentity(resume.identity, {
                attemptId: checkpoint.attemptId,
                generation: checkpoint.generation,
                repairGeneration: checkpoint.repairGeneration || "",
            })
        ) {
            return {
                result: {
                    kind: "failed",
                    planName: args.planName,
                    projectRoot,
                    reason: "Repair completion does not match the saved validation attempt.",
                },
            };
        }
        if (await ownerIsAlive(checkpoint)) throw new ValidationAlreadyRunningError();
        if (checkpoint.lastSettledOperationId !== resume.identity.repairGeneration) {
            // The receipt proves the repair reported completion, not that validation
            // consumed it. A crash between receipt and claim must still run CI.
            assertValidationLive(liveness);
            await recordValidationRepairCompletion({
                projectRoot: cwd,
                planName: args.planName,
                repairGeneration: resume.identity.repairGeneration,
                report: resume.report,
            });
            return { taskCompletionId: resume.identity.repairGeneration };
        } else if (checkpoint.pendingHostDecision) {
            return {
                result: {
                    kind: "host_request",
                    planName: args.planName,
                    projectRoot,
                    hostRequest: checkpoint.pendingHostDecision,
                },
            };
        } else if (checkpoint.nextPhase === "mechanical") {
            const message = validationUserMessage("completion_already_used");
            return {
                result: {
                    kind: "paused",
                    planName: args.planName,
                    projectRoot,
                    reason: message,
                    recovery: { kind: "terminal", code: "task_completion_already_settled", message, action: "none" },
                },
            };
        }
    }
    return {};
}

/** Own validation admission, process claims, checkpoint settlement, and repair completion. */
export const validationAttempt = {
    assertLive: assertValidationLive,
    resumeHostResponse,
    claim: claimValidation,
    settle: settleValidation,
    recordRepairCompletion: recordValidationRepairCompletion,
    settleClaimedRepair: settleClaimedValidationRepair,
};
