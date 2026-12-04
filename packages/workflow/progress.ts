import type { PlanFrontMatter, PlanStatus } from "@runwield/plans";
import {
    isValidationCheckpoint,
    type PendingHostDecision,
    type PendingHostRecorder,
    type PendingHostRepair,
    type ValidationCheckpoint,
    type ValidationHostIdentity,
} from "@runwield/plans/controller-state";
import { resolveWorkflowPlanLocation } from "../../src/plan-store/index.ts";
import { checkoutPlanAccess } from "@runwield/plans/checkout-access";
import {
    readLegacyActiveCheckoutWorktree,
    readCheckoutWorktreeForPlan,
} from "@runwield/project-runtime/retained-worktrees";
import { validationCheckpointCanResume, validationPhaseForStatus, type WorkflowProgressFact } from "./state.ts";
import { observeWorkflowAttempt, type WorkflowLocation, type WorkflowSource } from "./workflow-source.ts";
import { projectWorkflowActivity, type WorkflowActivity } from "./activity.ts";
import { deliveredWorkflowAttemptId, hasApplicablePublicationReceipt } from "./publication-receipt.ts";
import { readSettledHostPublication } from "./host-delivery.ts";
import type { VerifiedHostValidationResult } from "./host-contract.ts";

/** Identifies the review round and correction the host still needs to handle. */
interface PendingHostReview {
    kind: "reviewer";
    identity: ValidationHostIdentity;
    semanticRound: number;
    correctionCount: number;
}

/** Describes the validation checkpoint that this attempt can resume. */
export interface WorkflowValidationProgress {
    attemptId: string;
    generation: string;
    phase: ValidationCheckpoint["nextPhase"];
    state: ValidationCheckpoint["state"];
    updatedAt: string;
}

export interface ReadWorkflowProgressOptions {
    /** Refuse progress unless it still belongs to this exact saved attempt. */
    attemptId?: string;
    /** Match the original retained in-place approval when old handoffs omitted the ID. */
    retainedReviewOperationId?: string;
    /** Check the current Git publication authority and read the delivered Work Record. */
    confirmDelivery?: boolean;
}

export class WorkflowAttemptChangedError extends Error {
    constructor() {
        super("The recorded execution attempt changed.");
        this.name = "WorkflowAttemptChangedError";
    }
}

function assertProgressAttempt(
    options: ReadWorkflowProgressOptions | undefined,
    progress: WorkflowProgress | undefined,
    attrs?: PlanFrontMatter,
): void {
    if (options?.attemptId !== undefined && progress?.attemptId !== options.attemptId)
        throw new WorkflowAttemptChangedError();
    if (options?.retainedReviewOperationId !== undefined) {
        const proof = attrs?.retainedReviewExecution;
        if (
            attrs?.executionMode !== "non_git_in_place" ||
            proof?.reviewOperationId !== options.retainedReviewOperationId ||
            progress?.attemptId !== proof.attemptId
        )
            throw new WorkflowAttemptChangedError();
    }
}

/** Summarizes a Plan's attempt, outstanding host work, and evidence of publication. */
export interface WorkflowProgress {
    planId?: string;
    status: PlanStatus;
    attemptId?: string;
    validation?: WorkflowValidationProgress;
    pendingAction?: PendingHostDecision | PendingHostRepair | PendingHostRecorder | PendingHostReview;
    facts: WorkflowProgressFact[];
    publication: "pending" | "confirmed" | "unconfirmed" | "none";
    confirmedDelivery?: VerifiedHostValidationResult;
    registryUpdatedAt?: string;
}

function pendingAction(checkpoint: ValidationCheckpoint, phase: ValidationCheckpoint["nextPhase"] | null) {
    if (checkpoint.pendingHostDecision) return checkpoint.pendingHostDecision;
    if (checkpoint.pendingRepair) return checkpoint.pendingRepair;
    if (checkpoint.hostRecorder) {
        const recorder = checkpoint.hostRecorder;
        return recorder.sections || recorder.failure ? undefined : recorder.request;
    }
    if (checkpoint.hostReview && phase === "semantic") {
        const review: PendingHostReview = {
            kind: "reviewer",
            identity: { attemptId: checkpoint.attemptId, generation: checkpoint.generation },
            semanticRound: checkpoint.hostReview.semanticRound,
            correctionCount: checkpoint.hostReview.correctionCount,
        };
        return review;
    }
}

export async function readWorkflowProgress(
    { cwd, planName, planId }: WorkflowLocation,
    options?: ReadWorkflowProgressOptions,
): Promise<WorkflowProgress | undefined> {
    const source = await resolveWorkflowPlanLocation(cwd, planName, { readOnly: true });
    const attrs = source.plan?.attrs;
    if (!attrs) {
        assertProgressAttempt(options, undefined);
        return undefined;
    }
    if (planId && attrs.planId !== planId) throw new Error("Workflow belongs to a different Plan.");
    if (source.plan?.readAvailability?.kind === "pending") throw new Error(source.plan.readAvailability.message);

    const registry = attrs.planId
        ? await readCheckoutWorktreeForPlan(source.registryRoot, attrs.planId)
        : await readLegacyActiveCheckoutWorktree(source.registryRoot, planName);
    const activity = registry && projectWorkflowActivity(registry, attrs.planId);
    const recordedAttemptId =
        activity?.attemptId ??
        (attrs.planId ? await checkoutPlanAccess.readExecutionAttemptId(cwd, attrs.planId) : undefined);
    const deliveredAttemptId = deliveredWorkflowAttemptId(attrs);
    const progress = projectProgress(attrs, activity ?? undefined, recordedAttemptId, deliveredAttemptId);
    assertProgressAttempt(options, progress, attrs);
    if (options?.confirmDelivery && !registry && progress.publication === "confirmed")
        progress.confirmedDelivery = await readSettledHostPublication(source.registryRoot, planName, attrs);
    return progress;
}

export async function readProjectWorkflowProgress(
    source: WorkflowSource | undefined,
    options?: ReadWorkflowProgressOptions,
): Promise<WorkflowProgress | undefined> {
    if (!source?.attrs) {
        assertProgressAttempt(options, undefined);
        return undefined;
    }
    if (source.readAvailability?.kind === "pending") throw new Error(source.readAvailability.message);
    const registry = await observeWorkflowAttempt(source);
    const progress = projectProgress(
        source.attrs,
        registry ? projectWorkflowActivity(registry, source.location.planId) : undefined,
        source.attemptId,
        deliveredWorkflowAttemptId(source.attrs, source.deliveredAttemptId),
    );
    assertProgressAttempt(options, progress, source.attrs);
    if (options?.confirmDelivery && !registry && source.registryRoot && progress.publication === "confirmed")
        progress.confirmedDelivery = await readSettledHostPublication(
            source.registryRoot,
            source.location.planName,
            source.attrs,
            source.deliveredInput,
        );
    return progress;
}

function projectProgress(
    attrs: PlanFrontMatter,
    activity: WorkflowActivity | undefined,
    recordedAttemptId?: string,
    deliveredAttemptId?: string,
): WorkflowProgress {
    const attemptId =
        activity?.attemptId ??
        recordedAttemptId ??
        deliveredAttemptId ??
        attrs.inPlaceAttemptId ??
        attrs.retainedReviewExecution?.attemptId ??
        (attrs.executionMode === "non_git_in_place" ? "in-place" : undefined);
    const currentCheckpoint = attrs.validationCheckpoint;
    // Older and current in-place runs use the supervisor's "in-place" checkpoint ID.
    const validationAttemptId =
        activity?.attemptId || (attrs.executionMode === "non_git_in_place" ? "in-place" : attemptId);
    const checkpoint =
        validationAttemptId &&
        currentCheckpoint &&
        isValidationCheckpoint(currentCheckpoint) &&
        validationCheckpointCanResume(currentCheckpoint, validationAttemptId, attrs.status, attrs.validationPhase)
            ? currentCheckpoint
            : undefined;
    const facts: WorkflowProgressFact[] = [];
    if (checkpoint) {
        facts.push({
            kind: "validation_checkpoint",
            phase: checkpoint.nextPhase,
            state: checkpoint.state,
            repairKind: checkpoint.repairKind || null,
            updatedAt: checkpoint.updatedAt,
        });
    }
    const publication = activity?.publication;
    if (publication) {
        facts.push({
            kind: "publication",
            phase: publication.phase,
            failure: Boolean(publication.failure),
            message: publication.failure?.message || null,
            updatedAt: publication.updatedAt,
        });
    }
    if (activity) facts.push({ kind: "registry", status: activity.status, updatedAt: activity.updatedAt });
    return {
        planId: attrs.planId,
        status: attrs.status,
        attemptId,
        validation: checkpoint && {
            attemptId: checkpoint.attemptId,
            generation: checkpoint.generation,
            phase: checkpoint.nextPhase,
            state: checkpoint.state,
            updatedAt: checkpoint.updatedAt,
        },
        pendingAction:
            checkpoint && pendingAction(checkpoint, validationPhaseForStatus(attrs.status, attrs.validationPhase)),
        facts,
        registryUpdatedAt: activity?.updatedAt,
        publication:
            publication && publication.phase !== "cleanup_complete"
                ? "pending"
                : (!attemptId || attemptId === deliveredAttemptId) &&
                    hasApplicablePublicationReceipt(attrs) &&
                    attrs.status === "verified"
                  ? "confirmed"
                  : attrs.deliveryEvidence?.mode === "worktree_merge"
                    ? "unconfirmed"
                    : "none",
    };
}
