import { checkoutWorkRecords } from "@runwield/plans/checkout-work-records";
import { checkoutPlanPublication } from "@runwield/plans/checkout-publication";
import { checkoutPlanLocations } from "@runwield/plans/checkout-plan-locations";
import { checkoutPlanAccess } from "@runwield/plans/checkout-access";
import { checkoutWorkflowPreparation } from "@runwield/plans/checkout-workflow-preparation";

import { SYSTEM_WORK_RECORD_MNEMOTECA_PORT } from "@runwield/plans/work-record-mnemoteca";
import { readLegacyActiveCheckoutWorktree } from "@runwield/project-runtime/retained-worktrees";
import { getWorktreeReviewDiff } from "@runwield/project-runtime/git-snapshot";
import { resolveReviewTarget } from "./review-target.ts";
import {
    assertHostValidationLive,
    hostReportReceipt,
    hostValidationPause,
    sameHostIdentity,
    ValidationHostRejected,
    type HostValidationAttempt,
    type HostValidationOptions,
    type HostTurnValidationResult,
    type ValidationHostResume,
} from "./host-contract.ts";
import {
    assertHostReviewerCandidate,
    hostReviewerReportWasConsumed,
    requireDisplayedPlan,
} from "./host-checkpoint-evidence.ts";
import { validationRecovery } from "./validation-recovery.ts";
import { runValidationAttempt } from "./validation-supervisor.ts";
import { tryCleanupConfirmedPublication } from "./publication-machine.ts";
import { isPublicationCleanupPending } from "./publication-attempt.ts";
import type { WorkflowLocation } from "./workflow-source.ts";
import type { PlanFrontMatter } from "@runwield/plans";
import { hostDecisionResponseDigest } from "./interactions.ts";
import { readSettledHostPublication } from "./host-delivery.ts";
import type { ActiveExecutionWorkflow } from "./state.ts";

type ContinueHostTurnValidationArgs = {
    projectRoot: string;
    planName: string;
    expectedPlanId?: string;
    expectedWorktreeId?: string;
    expectedInPlaceAttemptId?: string;
    resume?: ValidationHostResume;
    signal?: AbortSignal;
};

async function continueHostTurnValidation(args: ContinueHostTurnValidationArgs): Promise<HostTurnValidationResult> {
    assertHostValidationLive(args.signal);
    if (checkoutPlanAccess.requiresWorkflow(args.projectRoot))
        return await checkoutPlanAccess.withWorkflow(
            args.projectRoot,
            args.planName,
            () => continueHostTurnValidation(args),
            args.expectedPlanId,
        );
    const source = await checkoutPlanLocations.inspect(args.projectRoot, args.planName);
    if (args.expectedPlanId && source.plan && source.plan.attrs.planId !== args.expectedPlanId)
        throw new ValidationHostRejected("Plan selection does not match the requested Plan.");

    if (source.plan?.attrs.status === "verified" && source.plan.attrs.deliveryEvidence?.mode === "non_git_in_place") {
        assertHostValidationLive(args.signal);
        const workRecord = await checkoutWorkRecords.settleInPlace(
            source.documentRoot,
            args.planName,
            SYSTEM_WORK_RECORD_MNEMOTECA_PORT,
            { expectedPlanId: args.expectedPlanId, expectedAttemptId: args.expectedInPlaceAttemptId },
        );
        return {
            kind: "verified",
            planName: args.planName,
            completionMode: "in_place",
            workRecord,
        };
    }
    const registered =
        (await checkoutPlanAccess.readImportedExecutionAttempt(args.planName)) ??
        (await readLegacyActiveCheckoutWorktree(args.projectRoot, args.planName));
    if (registered && args.expectedWorktreeId && registered.id !== args.expectedWorktreeId)
        throw new ValidationHostRejected("The recorded execution attempt changed.");
    const publication = registered?.publication;
    if (args.expectedPlanId && publication && publication.planId !== args.expectedPlanId)
        throw new ValidationHostRejected("Publication does not match the requested Plan.");

    // Cleanup can remove the execution document before saving its final receipt.
    // Resume with the recorded authority and the sealed delivery artifacts.
    assertHostValidationLive(args.signal);
    const publicationRecovery =
        publication && isPublicationCleanupPending(publication)
            ? await checkoutPlanAccess.withExecution(
                  args.projectRoot,
                  args.planName,
                  () =>
                      tryCleanupConfirmedPublication(
                          args.projectRoot,
                          publication,
                          SYSTEM_WORK_RECORD_MNEMOTECA_PORT,
                          args.signal,
                      ),
                  args.expectedPlanId,
              )
            : undefined;
    if (publicationRecovery?.kind === "unavailable")
        return hostValidationPause(
            "paused",
            publicationRecovery.reason,
            validationRecovery.retryLater("remote_unavailable", publicationRecovery.reason, "delivery"),
        );
    if (publicationRecovery?.kind === "cleanup") {
        return {
            kind: "verified",
            planName: args.planName,
            completionMode: "publication",
            workRecord: publicationRecovery.workRecord,
        };
    }
    if (source.plan?.attrs.publicationReceipt && !registered) {
        const delivered = await readSettledHostPublication(
            args.projectRoot,
            args.planName,
            source.plan.attrs,
            await checkoutPlanPublication.readReference(args.projectRoot, args.planName, source.plan.attrs.planId),
        );
        if (delivered) return delivered;
    }
    const result = await runValidationAttempt({
        projectRoot: args.projectRoot,
        planName: args.planName,
        expectedPlanId: args.expectedPlanId,
        expectedWorktreeId: args.expectedWorktreeId,
        hostResume: args.resume,
        runtime: { kind: "host", signal: args.signal },
    });
    if (result.kind === "host_request" && result.hostRequest) {
        return { kind: "host_request", request: result.hostRequest };
    }
    if (result.kind === "verified") {
        const delivered = await checkoutPlanLocations.inspect(args.projectRoot, args.planName);
        return {
            kind: "verified",
            planName: args.planName,
            completionMode:
                delivered.plan?.attrs.deliveryEvidence?.mode === "non_git_in_place" ? "in_place" : "publication",
            workRecord: result.workRecord,
        };
    }
    return hostValidationPause(result.kind === "failed" ? "failed" : "paused", result.reason, result.recovery);
}

/** Reconcile a durable host claim after Core ran but the carrier lost its final write.
 * Only checkpoint evidence of consumption permits dropping the old outcome.
 */
interface HostResponseContinuation {
    resume?: ValidationHostResume;
    outcome?: HostTurnValidationResult;
}

async function resolveHostResponse(
    attrs: PlanFrontMatter | undefined,
    resume: ValidationHostResume | undefined,
    recover?: boolean,
): Promise<HostResponseContinuation> {
    if (!resume) return {};
    const checkpoint = attrs?.validationCheckpoint;
    if ((resume.kind === "reviewer" || resume.kind === "recorder") && checkpoint?.lastHostReport) {
        const receipt = await hostReportReceipt(resume);
        if (receipt.request === checkpoint.lastHostReport.request) {
            if (receipt.reportHash !== checkpoint.lastHostReport.reportHash)
                throw new ValidationHostRejected("A different report already settled this request.");
            const outcome = checkpoint.lastHostReport.outcome;
            return { outcome: outcome && hostValidationPause(outcome.kind, outcome.reason, outcome.recovery) };
        }
    }
    if (resume.kind === "decision" && checkpoint?.hostDecisionResponses) {
        if (
            checkpoint.attemptId === resume.identity.attemptId &&
            checkpoint.generation === resume.identity.generation &&
            checkpoint.hostDecisionResponses[resume.identity.key] === (await hostDecisionResponseDigest(resume.answer))
        ) {
            const settled = checkpoint.hostDecisionOutcomes?.[resume.identity.key];
            if (settled) return { outcome: hostValidationPause(settled.kind, settled.reason, settled.recovery) };
            const pending = checkpoint.pendingHostDecision;
            if (pending) {
                // A valid replay can recover the next wait. An old answer submitted as a new
                // decision must not operate on that wait, even if it displays the same choices.
                return recover ? { outcome: { kind: "host_request", request: pending } } : { resume };
            }
            return {};
        }
        return { resume };
    }
    if (!recover) return { resume };
    if (resume.kind === "recorder" && checkpoint?.hostRecorder) {
        const recorder = checkpoint.hostRecorder;
        if (recorder.sections || recorder.failure || !sameHostIdentity(recorder.request.identity, resume.identity)) {
            return {};
        }
    }
    if (
        !checkpoint ||
        checkpoint.attemptId !== resume.identity.attemptId ||
        checkpoint.generation !== resume.identity.generation
    )
        return { resume };
    if (resume.kind === "reviewer" && hostReviewerReportWasConsumed(checkpoint, attrs?.status, resume)) return {};
    if (
        resume.kind === "task_completed" &&
        checkpoint.lastSettledOperationId === resume.identity.repairGeneration &&
        !checkpoint.pendingHostDecision
    ) {
        return {};
    }
    if (
        resume.kind === "decision" &&
        (!checkpoint.pendingHostDecision || !sameHostIdentity(checkpoint.pendingHostDecision.identity, resume.identity))
    )
        return {};
    return { resume };
}

export function createHostValidationAttempt(
    { cwd, planName, planId }: WorkflowLocation,
    state: ActiveExecutionWorkflow,
): HostValidationAttempt {
    const projectRoot = state.projectRoot ?? cwd;
    const validationAttemptId = state.worktreeId ?? (state.nonGitInPlace ? "in-place" : state.packageAttemptId);
    const expectedPlanId = planId ?? state.triageMeta.planId;

    async function validateBinding(response?: ValidationHostResume) {
        if (response && validationAttemptId && response.identity.attemptId !== validationAttemptId)
            throw new ValidationHostRejected("The response belongs to a different execution attempt.");
        const source = await checkoutPlanLocations.inspect(projectRoot, planName);
        const attrs = source.plan?.attrs;
        if (expectedPlanId && attrs && attrs.planId !== expectedPlanId)
            throw new ValidationHostRejected("Plan selection does not match the requested Plan.");
        if (state.nonGitInPlace && !state.packageAttemptId && attrs) {
            const recorded = attrs.inPlaceAttemptId ?? attrs.retainedReviewExecution?.attemptId;
            if ((state.inPlaceAttemptId || recorded) && state.inPlaceAttemptId !== recorded)
                throw new ValidationHostRejected("The recorded in-place attempt changed.");
        }
        const entry =
            (await checkoutPlanAccess.readImportedExecutionAttempt(planName)) ??
            (await readLegacyActiveCheckoutWorktree(projectRoot, planName));
        if (entry && validationAttemptId && entry.id !== validationAttemptId)
            throw new ValidationHostRejected("The recorded execution attempt changed.");
        if (state.packageAttemptId && expectedPlanId) {
            const recorded = await checkoutPlanAccess.readExecutionAttemptId(projectRoot, expectedPlanId);
            if (recorded && recorded !== state.packageAttemptId)
                throw new ValidationHostRejected("The recorded execution attempt changed.");
        }
        return { source, attrs, entry };
    }

    async function advance(response?: ValidationHostResume, options?: HostValidationOptions) {
        assertHostValidationLive(options?.signal);
        try {
            const { source, attrs } = await validateBinding(response);
            const input = response && (await checkoutWorkflowPreparation.readImportedValidationInput(planName));
            if (input?.kind === "missing") {
                const recovery = validationRecovery.importedInputMissing();
                return hostValidationPause("paused", recovery.message, recovery);
            }
            const { resume, outcome } = await resolveHostResponse(attrs, response, options?.recover);
            if (outcome) return outcome;
            const markdown = input?.kind === "frozen" ? input.markdown : source.plan?.markdown;
            await requireDisplayedPlan(attrs?.validationCheckpoint, markdown, resume);
            return await continueHostTurnValidation({
                projectRoot,
                planName,
                expectedPlanId,
                expectedWorktreeId: state.worktreeId,
                expectedInPlaceAttemptId: state.packageAttemptId ?? state.inPlaceAttemptId,
                resume,
                signal: options?.signal,
            });
        } catch (error) {
            if (!(error instanceof ValidationHostRejected)) throw error;
            return { kind: "failed" as const, reason: error.message };
        }
    }

    return {
        advanceHostValidation: (options) => advance(undefined, options),
        continueHostValidation: advance,
        answerInteraction: advance,
        async preflightHostValidation(response, options) {
            const { source, attrs, entry } = await validateBinding(response);
            const input = await checkoutWorkflowPreparation.readImportedValidationInput(planName);
            if (input.kind === "missing")
                throw new ValidationHostRejected(validationRecovery.importedInputMissing().message);
            const { resume } = await resolveHostResponse(attrs, response, options?.recover);
            const markdown = input.kind === "frozen" ? input.markdown : source.plan?.markdown;
            await requireDisplayedPlan(attrs?.validationCheckpoint, markdown, resume);
            if (resume?.kind !== "reviewer") return;
            if (markdown === undefined || !attrs?.validationCheckpoint)
                throw new ValidationHostRejected("The validation checkpoint is missing.");
            await assertHostReviewerCandidate({
                projectRoot,
                cwd: entry?.path ?? source.documentRoot,
                baseBranch: entry?.baseBranch || attrs.worktreeBaseBranch || "",
                baseRef: entry?.baseRef,
                checkpoint: attrs.validationCheckpoint,
                triageMeta: attrs,
                planContent: markdown,
                resume,
            });
        },
        async readHostRepairDiff(identity) {
            const { attrs, entry } = await validateBinding();
            const pending = attrs?.validationCheckpoint?.pendingRepair;
            if (!attrs || !pending || !sameHostIdentity(pending.identity, identity))
                throw new ValidationHostRejected("This repair action is no longer pending.");
            const target = await resolveReviewTarget(projectRoot, attrs, {
                branch: entry?.baseBranch || attrs.worktreeBaseBranch || "",
                baseRef: entry?.baseRef,
            });
            return await getWorktreeReviewDiff(pending.cwd, target.branch, target.baseRef);
        },
    };
}
