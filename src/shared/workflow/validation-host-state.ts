import { checkoutPlanUpdates } from "@runwield/plans/checkout-plan-updates";
import { checkoutPlanDocuments } from "@runwield/plans/checkout-plan-documents";
/** Engine-owned persistence and identity for host waits. No alternate validation loop. */
import { buildValidationRepairPrompt } from "./validation-repair-prompt.ts";
import { buildDiffInspectionSection } from "@runwield/workflow/review";
import { getProjectRoot, readSemanticRound, recordLifecycleEvent } from "./validation-context.ts";
import { resolveReviewTarget } from "@runwield/workflow/review-target";

import { semanticReviewMode } from "@runwield/workflow/decisions";
import type { PhaseContext, ValidationLoopArgs } from "./validation-types.ts";
import { type ValidationCheckpoint } from "@runwield/plans/controller-state";
import { readValidationReviewState, type TriageMeta } from "@runwield/workflow/state";
import {
    sameHostIdentity,
    ValidationHostRejected,
    ValidationHostWait,
    type ValidationCheckpointContext,
    type ValidationHostRequest,
    type ValidationHostResume,
} from "@runwield/workflow/host-contract";

export async function saveHostCheckpoint(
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
        rejectHostResume();
    const checkpoint = { ...saved, ...patch };
    await checkoutPlanUpdates.saveValidationCheckpoint(cwd, args.planName, checkpoint, {
        expectedPlanId: plan.attrs.planId,
        expectedRevision: plan.revision,
        expectedControllerRevision: plan.controllerRevision,
    });
    args.validationCheckpoint = checkpoint;
}

export function rejectHostResume(): never {
    throw new ValidationHostRejected();
}

type HostRepairOptions = {
    cwd?: string;
    nextPhase?: ValidationCheckpoint["nextPhase"];
    expectedStatus?: string;
};

export async function requestHostRepair(
    args: ValidationLoopArgs,
    context: PhaseContext,
    prompt: string,
    repairKind: string,
    failureReason?: string,
    options: HostRepairOptions = {},
): Promise<never> {
    const checkpoint = args.validationCheckpoint || args.triageMeta.validationCheckpoint;
    if (!checkpoint) throw new Error("Validation checkpoint is missing.");
    const repairGeneration = repairKind === "semantic" ? checkpoint.repairGeneration! : crypto.randomUUID();
    const request: Extract<ValidationHostRequest, { kind: "repair" }> = {
        kind: "repair",
        identity: { attemptId: checkpoint.attemptId, generation: checkpoint.generation, repairGeneration },
        repairGeneration,
        prompt,
        cwd: options.cwd ?? context.executionCwd,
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
    if (failureReason !== undefined) {
        await recordLifecycleEvent(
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

/** Check caller claims before context recovery can publish diagnostics or lifecycle effects. */
export async function validateHostReviewerResume(args: ValidationLoopArgs): Promise<void> {
    const resume = args.hostTurn?.resume;
    if (resume?.kind !== "reviewer" || args.hostTurn?.consumed) return;
    const workflow = args.session.getActiveWorkflow();
    const checkpoint = args.validationCheckpoint;
    if (!workflow?.executionCwd || !workflow.worktreeBaseBranch || !checkpoint) rejectHostResume();
    await assertHostReviewerCandidate({
        projectRoot: getProjectRoot(args),
        cwd: workflow.executionCwd,
        baseBranch: workflow.worktreeBaseBranch,
        baseRef: workflow.worktreeBaseRef,
        checkpoint,
        triageMeta: args.triageMeta,
        planContent: args.planContent,
        resume,
    });
}

export interface HostReviewerCandidateArgs {
    projectRoot: string;
    cwd: string;
    baseBranch: string;
    baseRef?: string;
    checkpoint: ValidationCheckpoint;
    triageMeta: TriageMeta;
    planContent: string;
    resume: Extract<ValidationHostResume, { kind: "reviewer" }>;
}

/** Read-only shared preflight, before a carrier persists a stale reviewer claim. */
export async function assertHostReviewerCandidate(args: HostReviewerCandidateArgs): Promise<void> {
    const { getWorktreeReviewDiff, getWorkflowDiff } = await import("@runwield/project-runtime/git-snapshot");
    const { requiredReviewDiffFiles } = await import("@runwield/workflow/review");
    const { ReviewInspection } = await import("@runwield/workflow/state");
    const target = await resolveReviewTarget(args.projectRoot, args.triageMeta, {
        branch: args.baseBranch,
        baseRef: args.baseRef,
    });
    const fullDiff = await getWorktreeReviewDiff(args.cwd, target.branch, target.baseRef);
    const checkpoint = args.checkpoint;
    const resume = args.resume;
    const durableReview = readValidationReviewState(checkpoint);
    const baseline = durableReview?.repairBaselineTree || "";
    const repairDiff = baseline ? await getWorkflowDiff(args.cwd, baseline) : "";
    const round = (durableReview?.semanticRound || readSemanticRound(args.triageMeta)) + 1;
    const mode = semanticReviewMode(round);
    const count = checkpoint.hostReview?.semanticRound === round ? checkpoint.hostReview.correctionCount : 0;
    const identity = await hostReviewerIdentity(
        checkpoint,
        round,
        mode,
        count,
        fullDiff,
        repairDiff,
        checkpoint.hostReview?.planTextHash ? await hostReviewPlanHash(args.planContent) : undefined,
        checkpoint.hostReview?.retryCount,
    );
    if (!sameHostIdentity(identity, resume.identity)) rejectHostResume();
    const scope = mode === "discovery" ? "full" : "repair";
    try {
        ReviewInspection.fromRecorded(
            requiredReviewDiffFiles(scope === "full" ? fullDiff : repairDiff).map((file) => ({
                scope,
                path: file.path,
                byteLength: file.byteLength,
            })),
            scope,
            resume.coverage,
        );
    } catch (error) {
        throw new ValidationHostRejected(
            `Review is incomplete. ${error instanceof Error ? error.message : String(error)}`,
        );
    }
}

export async function hostReviewerIdentity(
    checkpoint: ValidationCheckpoint,
    semanticRound: number,
    reviewMode: "discovery" | "verify",
    correctionCount: number,
    fullDiff: string,
    repairDiff: string,
    planTextHash?: string,
    retryCount?: number,
) {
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

export const hostReviewPlanHash = (planContent: string) => hashReviewCandidate(planContent);

async function hashReviewCandidate(candidate: string): Promise<string> {
    const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(candidate));
    return Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** The existing semantic handoff's repair prompt, for both a new and a reclaimed wait. */
export function hostSemanticRepairPrompt(context: PhaseContext, diffText: string, findingsSection: string): string {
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
