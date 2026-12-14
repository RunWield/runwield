import type { PlanFrontMatter } from "@runwield/plans";
import type { ValidationCheckpoint } from "@runwield/plans/controller-state";
import { checkoutPlanUpdates } from "@runwield/plans/checkout-plan-updates";
import { checkoutPlanDocuments } from "@runwield/plans/checkout-plan-documents";
import { getWorktreeReviewDiff, getWorkflowDiff } from "@runwield/project-runtime/git-snapshot";
import { resolveReviewTarget } from "./review-target.ts";
import { semanticReviewMode } from "./validation-policy.ts";
import { recordValidationLifecycleEvent } from "./validation-lifecycle.ts";
import { readValidationReviewState } from "./validation-checkpoint.ts";
import { buildDiffInspectionSection, requiredReviewDiffFiles } from "./review-diff.ts";
import { ReviewInspection } from "./review-inspection.ts";
import { normalizeReviewOutcome } from "./review-outcome.ts";
import { buildValidationRepairPrompt } from "./validation-repair-prompt.ts";
import {
    sameHostIdentity,
    ValidationHostRejected,
    ValidationHostWait,
    type IsolatedAgentSessionOutcome,
    type ValidationCheckpointContext,
    type ValidationHostRequest,
    type ValidationHostResume,
    type ValidationHostTurn,
    type ValidationPhaseInput,
    type ValidationReviewerIdentity,
    type ValidationSessionPort,
} from "./host-contract.ts";

/** Save against the claimed attempt and the Plan and controller revisions that were read. */
async function saveHostCheckpoint(
    args: ValidationCheckpointContext,
    patch: Partial<ValidationCheckpoint>,
    expectedPlanContent?: string,
): Promise<void> {
    const cwd = args.session.getActiveWorkflow()?.executionCwd || args.session.cwd;
    const plan = await checkoutPlanDocuments.open(cwd).load(args.planName);
    const saved = plan?.attrs.validationCheckpoint;
    if (!plan || !saved) throw new Error("Validation checkpoint is missing.");
    const expected = args.validationCheckpoint;
    if (
        (expected &&
            (saved.attemptId !== expected.attemptId ||
                saved.generation !== expected.generation ||
                saved.ownerPid !== expected.ownerPid ||
                saved.ownerHostname !== expected.ownerHostname)) ||
        (expectedPlanContent !== undefined && plan.markdown !== expectedPlanContent)
    )
        throw new ValidationHostRejected();
    const checkpoint = { ...saved, ...patch };
    await checkoutPlanUpdates.saveValidationCheckpoint(cwd, args.planName, checkpoint, {
        expectedPlanId: plan.attrs.planId,
        expectedRevision: plan.revision,
        expectedControllerRevision: plan.controllerRevision,
    });
    args.validationCheckpoint = checkpoint;
}

export type HostRepairOptions = {
    cwd?: string;
    nextPhase?: ValidationCheckpoint["nextPhase"];
    expectedStatus?: string;
};

/** Prepare the repair wait that the host can save directly or with a lifecycle event. */
function prepareHostRepair(
    checkpoint: PlanFrontMatter["validationCheckpoint"],
    executionCwd: string,
    prompt: string,
    repairKind: string,
    options: HostRepairOptions,
) {
    if (!checkpoint) throw new Error("Validation checkpoint is missing.");
    const repairGeneration = repairKind === "semantic" ? checkpoint.repairGeneration! : crypto.randomUUID();
    const request: Extract<ValidationHostRequest, { kind: "repair" }> = {
        kind: "repair",
        identity: { attemptId: checkpoint.attemptId, generation: checkpoint.generation, repairGeneration },
        repairGeneration,
        prompt,
        cwd: options.cwd ?? executionCwd,
        role: "reviewer-feedback-engineer",
    };
    const repairCheckpoint: ValidationCheckpoint = {
        ...checkpoint,
        state: "awaiting_repair",
        nextPhase: options.nextPhase ?? "mechanical",
        expectedStatus: options.expectedStatus ?? "implemented",
        ...(repairKind === "publication" ? { publicationRepairs: (checkpoint.publicationRepairs || 0) + 1 } : {}),
        repairGeneration,
        repairKind,
        repairCompletedOperationId: undefined,
        pendingRepair: request,
        pendingCiDecision: undefined,
        pendingHostDecision: undefined,
        hostDecisionChoices: undefined,
    };
    return { request, repairCheckpoint };
}

type HostRepairContext = Pick<
    ValidationPhaseInput,
    "planName" | "triageMeta" | "executionContext" | "validationCheckpoint"
> & {
    session: Pick<ValidationSessionPort, "cwd" | "getActiveWorkflow">;
};

type HostRepairCheckout = {
    projectRoot: string;
    executionCwd: string;
};

/** Record a host repair wait before yielding the request. */
async function waitForHostRepair(
    args: HostRepairContext,
    context: HostRepairCheckout,
    prompt: string,
    repairKind: string,
    failureReason?: string,
    options: HostRepairOptions = {},
): Promise<never> {
    const { request, repairCheckpoint } = prepareHostRepair(
        args.validationCheckpoint || args.triageMeta.validationCheckpoint,
        context.executionCwd,
        prompt,
        repairKind,
        options,
    );
    if (failureReason !== undefined) {
        await recordValidationLifecycleEvent(
            args,
            context.projectRoot,
            "validation_failed",
            args.triageMeta.status === "reviewed"
                ? "reviewed"
                : args.triageMeta.status === "implemented"
                  ? "implemented"
                  : "validated_ci",
            failureReason,
            { validationCheckpoint: repairCheckpoint },
        );
        args.validationCheckpoint = repairCheckpoint;
    } else await saveHostCheckpoint(args, repairCheckpoint);
    throw new ValidationHostWait(request);
}

function readSemanticRound(meta: Partial<PlanFrontMatter>): number {
    return typeof meta.validationSemanticRounds === "number" && meta.validationSemanticRounds > 0
        ? meta.validationSemanticRounds
        : 0;
}

type ReviewerReport = Extract<ValidationHostResume, { kind: "reviewer" }>;
type ReviewerRequest = Extract<ValidationHostRequest, { kind: "reviewer" }>;
type ReviewerCandidate = Pick<ReviewerRequest, "reviewMode" | "fullDiff" | "repairDiff"> &
    Pick<ValidationReviewerIdentity, "semanticRound" | "correctionCount">;

interface HostReviewerContext extends ValidationCheckpointContext {
    planContent: string;
}

interface HostReviewerResumeContext {
    projectRoot: string;
    hostTurn?: ValidationHostTurn;
    validationCheckpoint?: ValidationCheckpoint;
    triageMeta: Partial<PlanFrontMatter>;
    planContent: string;
    session: Pick<ValidationSessionPort, "getActiveWorkflow">;
}

/** Check caller claims before context recovery can publish diagnostics or lifecycle effects. */
async function validateHostReviewerResume(args: HostReviewerResumeContext): Promise<void> {
    const resume = args.hostTurn?.resume;
    if (resume?.kind !== "reviewer" || args.hostTurn?.consumed) return;
    const workflow = args.session.getActiveWorkflow();
    const checkpoint = args.validationCheckpoint;
    if (!workflow?.executionCwd || !workflow.worktreeBaseBranch || !checkpoint) throw new ValidationHostRejected();
    await assertHostReviewerCandidate({
        projectRoot: args.projectRoot,
        cwd: workflow.executionCwd,
        baseBranch: workflow.worktreeBaseBranch,
        baseRef: workflow.worktreeBaseRef,
        checkpoint,
        triageMeta: args.triageMeta,
        planContent: args.planContent,
        resume,
    });
}

interface HostReviewerCandidateArgs {
    projectRoot: string;
    cwd: string;
    baseBranch: string;
    baseRef?: string;
    checkpoint: ValidationCheckpoint;
    triageMeta: Partial<PlanFrontMatter>;
    planContent: string;
    resume: ReviewerReport;
}

/** Read-only shared preflight before a carrier persists a reviewer claim. */
export async function assertHostReviewerCandidate(args: HostReviewerCandidateArgs): Promise<void> {
    const { checkpoint, resume, cwd, baseBranch, baseRef } = args;
    const durableReview = readValidationReviewState(checkpoint);
    const baseline = durableReview?.repairBaselineTree || "";
    const target = await resolveReviewTarget(args.projectRoot, args.triageMeta, { branch: baseBranch, baseRef });
    const fullDiff = await getWorktreeReviewDiff(cwd, target.branch, target.baseRef);
    const repairDiff = baseline ? await getWorkflowDiff(cwd, baseline) : "";
    const semanticRound = (durableReview?.semanticRound || readSemanticRound(args.triageMeta)) + 1;
    const reviewMode = semanticReviewMode(semanticRound);
    const correctionCount =
        checkpoint.hostReview?.semanticRound === semanticRound ? checkpoint.hostReview.correctionCount : 0;
    const candidate = {
        fullDiff,
        repairDiff,
        semanticRound,
        reviewMode,
        correctionCount,
    };
    await verifyReviewerIdentity(checkpoint, candidate, args.planContent, resume);
    restoreReviewInspection(candidate, resume);
}

type HostReviewerWait = ReviewerCandidate & Pick<ReviewerRequest, "cwd" | "prompt"> & { correction?: string };

/** Save the displayed candidate, then yield a typed reviewer request to the carrier. */
async function waitForHostReviewer(args: HostReviewerContext, candidate: HostReviewerWait): Promise<never> {
    const checkpoint = args.validationCheckpoint;
    if (!checkpoint) throw new Error("Validation checkpoint is missing.");
    const planTextHash = await hashReviewCandidate(args.planContent);
    const retryCount = checkpoint.operationalAttempts;
    const identity = await hostReviewerIdentity(checkpoint, candidate, planTextHash, retryCount);
    await saveHostCheckpoint(args, {
        hostReview: {
            ...checkpoint.hostReview,
            semanticRound: candidate.semanticRound,
            correctionCount: candidate.correctionCount,
            correction: candidate.correction,
            planTextHash,
            retryCount,
        },
    });
    throw new ValidationHostWait({
        kind: "reviewer",
        identity,
        prompt: candidate.prompt,
        cwd: candidate.cwd,
        reviewMode: candidate.reviewMode,
        requiredScope: reviewScope(candidate.reviewMode),
        fullDiff: candidate.fullDiff,
        repairDiff: candidate.repairDiff,
    });
}

/** Accept a report for the exact candidate and rebuild its diff inspection evidence. */
async function acceptHostReviewerReport(
    args: Pick<HostReviewerContext, "validationCheckpoint" | "planContent">,
    candidate: ReviewerCandidate,
    report: ReviewerReport,
    state: Pick<NonNullable<ValidationCheckpoint["reviewState"]>, "reviewLedger">,
) {
    const checkpoint = args.validationCheckpoint;
    if (!checkpoint) throw new ValidationHostRejected("The validation checkpoint is missing.");
    await verifyReviewerIdentity(checkpoint, candidate, args.planContent, report);
    const { inspection, hasFiles } = restoreReviewInspection(candidate, report);
    const normalized = report.outcome ? normalizeReviewOutcome(report.outcome, state.reviewLedger) : null;
    const feedback = inspection.feedback();
    const coverageFeedback = report.coverage.length ? feedback : "";
    const sessionOutcome: Extract<IsolatedAgentSessionOutcome, { kind: "reviewer" }> = report.failure
        ? { kind: "reviewer", outcome: "operational_failure", failure: report.failure }
        : {
              kind: "reviewer",
              outcome: "completed",
              reviewOutcome: normalized?.accepted && !coverageFeedback ? normalized.details : null,
              usedDiffTool: report.coverage.some((span) => span.end > span.start) || !hasFiles,
              trustedOpaqueMcpReview: false,
          };
    return {
        inspection,
        sessionOutcome,
        coveredReview: !report.failure && !feedback ? normalized : null,
        nudgeReason: coverageFeedback || (normalized && !normalized.accepted ? normalized.message : undefined),
    };
}

/** Retain progress through a correction pause without discarding the displayed candidate. */
async function saveHostReviewerCorrection(
    args: ValidationCheckpointContext,
    semanticRound: number,
    correctionCount: number,
    correction: string,
): Promise<void> {
    await saveHostCheckpoint(args, {
        hostReview: { ...args.validationCheckpoint?.hostReview, semanticRound, correctionCount, correction },
    });
}

/** A recovered report can be dropped once the recorded reviewer round has advanced. */
export function hostReviewerReportWasConsumed(
    checkpoint: ValidationCheckpoint,
    status: string | undefined,
    { identity }: ReviewerReport,
): boolean {
    return (
        status === "reviewed" ||
        (checkpoint.reviewState?.semanticRound || 0) >= identity.semanticRound ||
        checkpoint.state === "awaiting_repair" ||
        (checkpoint.hostReview?.semanticRound === identity.semanticRound &&
            checkpoint.hostReview.correctionCount > identity.correctionCount)
    );
}

/** Reject changed Plan text before host preparation can update the saved execution input. */
export async function requireDisplayedPlan(
    checkpoint: PlanFrontMatter["validationCheckpoint"],
    markdown: string | undefined,
    response: ValidationHostResume | undefined,
): Promise<void> {
    if (!checkpoint || !response) return;
    if (
        response.kind === "reviewer" &&
        checkpoint.hostReview?.planTextHash &&
        markdown !== undefined &&
        checkpoint.hostReview.planTextHash !== (await hashReviewCandidate(markdown))
    ) {
        throw new ValidationHostRejected("The Plan changed since the candidate was displayed.");
    }
    const decision = checkpoint.pendingHostDecision;
    if (
        response.kind === "decision" &&
        decision?.interaction.type === "code_review" &&
        sameHostIdentity(response.identity, decision.identity) &&
        typeof decision.interaction._meta?.planContent === "string" &&
        decision.interaction._meta.planContent !== markdown
    ) {
        throw new ValidationHostRejected("The Plan changed since the Code Review was displayed.");
    }
}

async function verifyReviewerIdentity(
    checkpoint: ValidationCheckpoint,
    candidate: ReviewerCandidate,
    planContent: string,
    report: ReviewerReport,
): Promise<void> {
    const planTextHash = checkpoint.hostReview?.planTextHash ? await hashReviewCandidate(planContent) : undefined;
    const identity = await hostReviewerIdentity(checkpoint, candidate, planTextHash, checkpoint.hostReview?.retryCount);
    if (!sameHostIdentity(identity, report.identity)) throw new ValidationHostRejected();
}

function reviewScope(reviewMode: ReviewerCandidate["reviewMode"]) {
    return reviewMode === "discovery" ? "full" : "repair";
}

function restoreReviewInspection(candidate: ReviewerCandidate, report: ReviewerReport) {
    const scope = reviewScope(candidate.reviewMode);
    try {
        const files = requiredReviewDiffFiles(scope === "full" ? candidate.fullDiff : candidate.repairDiff);
        const inspection = ReviewInspection.fromRecorded(
            files.map(({ path, byteLength }) => ({ scope, path, byteLength })),
            scope,
            report.coverage,
        );
        return { inspection, hasFiles: files.length > 0 };
    } catch (error) {
        throw new ValidationHostRejected(
            `Review is incomplete. ${error instanceof Error ? error.message : String(error)}`,
        );
    }
}

async function hostReviewerIdentity(
    checkpoint: ValidationCheckpoint,
    { semanticRound, reviewMode, correctionCount, fullDiff, repairDiff }: ReviewerCandidate,
    planTextHash?: string,
    retryCount?: number,
): Promise<ValidationReviewerIdentity> {
    const diffHash = await hashReviewCandidate(
        JSON.stringify(planTextHash === undefined ? [fullDiff, repairDiff] : [fullDiff, repairDiff, planTextHash]),
    );
    return {
        attemptId: checkpoint.attemptId,
        generation: checkpoint.generation,
        semanticRound,
        reviewMode,
        correctionCount,
        ...(retryCount && { retryCount }),
        diffHash,
    };
}

async function hashReviewCandidate(candidate: string): Promise<string> {
    const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(candidate));
    return Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

interface SemanticRepairCheckout {
    executionCwd: string;
    worktreeId?: string;
    worktreeBranch?: string;
    worktreeBaseBranch?: string;
}

/** The existing semantic handoff's repair prompt, for both a new and a reclaimed wait. */
function hostSemanticRepairPrompt(context: SemanticRepairCheckout, diffText: string, findingsSection: string): string {
    return buildValidationRepairPrompt({
        executionCwd: context.executionCwd,
        repairCwd: context.executionCwd,
        worktreeId: context.worktreeId,
        worktreeBranch: context.worktreeBranch,
        worktreeBaseBranch: context.worktreeBaseBranch,
        authorityNote: "A code reviewer found these issues. Fix every finding.",
        repairsNeeded: ["### Findings", "", findingsSection, "", buildDiffInspectionSection(diffText)].join("\n"),
        completionInstruction:
            "Report a disposition for every finding, then call task_completed. If a finding is still open because something blocked you, stop in plain text instead and name it.",
    });
}

/** Persist host waits and bind resumed reports to the evidence that was displayed. */
export const validationHostEvidence = {
    /** Apply a checkpoint patch through Plans against the observed owner and revisions. */
    saveCheckpoint: saveHostCheckpoint,
    reviewer: {
        /** Read the positive round count stored before durable review state. */
        readLegacyRound: readSemanticRound,
        /** Preflight a pending reviewer report before the validation loop advances. */
        validateResume: validateHostReviewerResume,
        /** Save the displayed candidate and yield the reviewer request. */
        wait: waitForHostReviewer,
        /** Check identity and coverage and interpret the reviewer verdict. */
        acceptReport: acceptHostReviewerReport,
        /** Preserve correction progress when the current validation turn pauses. */
        saveCorrection: saveHostReviewerCorrection,
    },
    repair: {
        /** Build a pending request and the checkpoint to save with it. */
        prepare: prepareHostRepair,
        /** Save the repair checkpoint and yield the matching host request. */
        wait: waitForHostRepair,
        /** Render the bounded repair packet for a focused Agent turn. */
        prompt: buildValidationRepairPrompt,
        /** Render the prompt for a new or reclaimed semantic repair. */
        semanticPrompt: hostSemanticRepairPrompt,
    },
};
