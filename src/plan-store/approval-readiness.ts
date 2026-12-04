import { checkoutPlanIdentity } from "@runwield/plans/project-store-binding";
import { managedPlanStoreActive } from "@runwield/plans/managed-project-connection";
import {
    hasRetainedReviewCommit,
    inspectOperationReceipt,
    operationDigest,
    readCommittedRetainedReviewProof,
    runReceiptedOperation,
} from "@runwield/plans/operation-receipts";
import { withPlanPackageCatalogDiscovery } from "@runwield/plans/package-storage";
import {
    commitRetainedApprovalReadiness,
    retainedApprovalControllerEvidence as computeRetainedApprovalControllerEvidence,
    retainedExecutionControllerStillCurrent,
    settleRetainedReviewExecutionWrite,
    StaleRetainedReviewWriteError,
    verifyRetainedApprovalController,
} from "@runwield/plans/individual-review";
import { ProjectStorePreconditionError } from "@runwield/plans/store-errors";
import { sameReviewControllerEvidence } from "@runwield/plans/live-review";
import { StalePlanWriteError } from "@runwield/plans/store";
import { withOrderedTransitionResources } from "@runwield/plans/checkout-locks";
import { retainedPlanReviewReceiptDirectory } from "@runwield/plans/sequence-review";
import { applyManagedProjectLifecycleEvent, recordProjectPlanEvent } from "./events.ts";
import type { InternalProjectPlanReviewEventResult } from "./lifecycle-review.ts";
import { resolveWorkflowPlanLocation } from "./location.ts";
import { updateRetainedPlanFrontMatter } from "../plan-store.ts";
import { buildPlanEventUpdates, type PlanWorktreeExpectation } from "@runwield/plans/lifecycle";
import { loadPlanActionEvidence, SAVED_APPROVAL_CHANGED } from "../shared/workflow/plan-actions.ts";
import type { WorkflowControllerState } from "@runwield/plans/controller-state";
import type { PlanFrontMatter } from "@runwield/plans";

/** Match the accepted child generation and operational evidence retained by the Sequence receipt. */
export function acceptedSequenceApprovalIsCurrent(
    sequence: NonNullable<InternalProjectPlanReviewEventResult["sequence"]>,
    plan: { attrs: PlanFrontMatter; revision: string },
): boolean {
    const { approval, planAttrs } = sequence;
    return Boolean(
        approval &&
        planAttrs &&
        plan.attrs.planId === approval.planId &&
        plan.revision === approval.revision &&
        plan.attrs.status === "ready_for_work" &&
        sameReviewControllerEvidence(planAttrs, plan.attrs),
    );
}

/** Read a durable proof only for Plans whose controller identifies the review or start. */
export function retainedApprovalControllerEvidence(controller: WorkflowControllerState) {
    if (controller.retainedReviewApprovalId || controller.retainedReviewExecution)
        return computeRetainedApprovalControllerEvidence(controller);
}

interface RetainedApprovedExecutionPlan {
    attrs: PlanFrontMatter;
    revision?: string;
    controllerRevision?: number;
}

/** Confirm that in-place execution still uses the exact retained approval and attempt. */
export function retainedApprovedExecutionStillCurrent(
    plan: RetainedApprovedExecutionPlan,
    reviewOperationId: string,
    attemptId?: string,
) {
    const proof = plan.attrs.retainedReviewExecution;
    return Boolean(
        proof?.reviewOperationId === reviewOperationId &&
        (!attemptId || proof.attemptId === attemptId) &&
        proof.revision === plan.revision &&
        retainedExecutionControllerStillCurrent(plan.attrs, plan.controllerRevision),
    );
}

export class AcceptedPlanReviewSupersededError extends Error {
    constructor() {
        super(SAVED_APPROVAL_CHANGED);
    }
}

interface RetainedReviewExecutionOperation {
    cwd: string;
    planName: string;
    planId: string;
    reviewOperationId: string;
    attemptId: string;
    expectedRevision?: string;
    expectedControllerEvidence?: string;
}

/** Complete the existing start write, or admit the exact ready checkout generation. */
export async function finishAcceptedRetainedExecutionStart({
    cwd,
    planName,
    planId,
    reviewOperationId,
    attemptId,
    expectedRevision,
    expectedControllerEvidence,
}: RetainedReviewExecutionOperation) {
    const owner = checkoutPlanIdentity(cwd);
    if (!owner || managedPlanStoreActive()) return;
    const digest = operationDigest(
        JSON.stringify({ reviewOperationId, planId, attemptId, event: "execution_started" }),
    );
    const operationId = reviewLifecycleOperationId(digest);
    const directory = retainedPlanReviewReceiptDirectory(cwd, owner);
    const commit = async () => {
        const prior = inspectOperationReceipt(directory, operationId, planId, digest);
        if (prior.status === "completed") return prior.revision;
        const staged = hasRetainedReviewCommit(directory, operationId);
        if (!staged && !expectedRevision) return;
        const { documentRoot } = await resolveWorkflowPlanLocation(cwd, planName, { readOnly: true });
        const receipt = await withOrderedTransitionResources(documentRoot, [{ kind: "plan", id: planName }], () =>
            runReceiptedOperation(directory, operationId, digest, planId, async () => {
                if (staged) return { revision: await settleRetainedReviewExecutionWrite(documentRoot, planName) };
                const { plan } = await resolveWorkflowPlanLocation(documentRoot, planName, { readOnly: true });
                if (
                    !plan ||
                    plan.attrs.planId !== planId ||
                    plan.attrs.status !== "ready_for_work" ||
                    plan.revision !== expectedRevision ||
                    (expectedControllerEvidence &&
                        retainedApprovalControllerEvidence(plan.attrs) !== expectedControllerEvidence)
                )
                    throw new AcceptedPlanReviewSupersededError();
                const updates = buildPlanEventUpdates("execution_started", "ready_for_work", {
                    triageMeta: plan.attrs,
                    nonGitInPlace: true,
                    inPlaceAttemptId: attemptId,
                });
                if (plan.attrs.updatedAt) updates.updatedAt = plan.attrs.updatedAt;
                const { revision } = await updateRetainedPlanFrontMatter(documentRoot, planName, updates, plan.attrs, {
                    expectedRevision,
                    expectedPlanId: planId,
                    retainedReviewExecution: { reviewOperationId, attemptId },
                });
                return { revision };
            }),
        );
        if (receipt.status !== "completed" || !receipt.revision)
            throw new Error("Plan execution start remains pending.");
        return receipt.revision;
    };
    try {
        return owner.personalOwner.kind === "execution-account"
            ? await withPlanPackageCatalogDiscovery(owner, commit)
            : await withOrderedTransitionResources(cwd, [{ kind: "catalog" }], commit);
    } catch (error) {
        if (error instanceof StaleRetainedReviewWriteError || error instanceof StalePlanWriteError)
            throw new AcceptedPlanReviewSupersededError();
        throw error;
    }
}

/** Establish current in-place authority for a newly requested engineer handoff. */
export async function establishRetainedInPlaceAttempt(
    cwd: string,
    planName: string,
    planId: string,
    attemptId: string,
    expectedRevision: string,
    expectedControllerRevision: number,
): Promise<void> {
    await updateRetainedPlanFrontMatter(
        cwd,
        planName,
        { inPlaceAttemptId: attemptId },
        {},
        {
            expectedPlanId: planId,
            expectedRevision,
            expectedControllerRevision,
        },
    );
}

function reviewLifecycleOperationId(digest: string) {
    return [
        digest.slice(0, 8),
        digest.slice(8, 12),
        digest.slice(12, 16),
        digest.slice(16, 20),
        digest.slice(20, 32),
    ].join("-");
}

/** A restarted workflow finishes the same readiness operation for the accepted review. */
export async function finishAcceptedIndividualPlanReadiness(
    cwd: string,
    planName: string,
    decision: InternalProjectPlanReviewEventResult,
    reviewOperationId: string,
) {
    if (!decision.approved) return undefined;
    const { planId, revision, planAttrs } = decision;
    if (!planId || !revision || !planAttrs || decision.sequence) throw new AcceptedPlanReviewSupersededError();
    const epic = planAttrs.classification === "PROJECT";
    const event = epic ? "epic_readiness_passed" : "readiness_passed";
    const digest = operationDigest(JSON.stringify({ reviewOperationId, planId, revision, event }));
    const operationId = reviewLifecycleOperationId(digest);
    const commit = async (): Promise<CommittedReadiness> =>
        managedPlanStoreActive()
            ? await applyManagedProjectLifecycleEvent(cwd, planId, { event, expectedRevision: revision }, operationId)
            : await commitLocalReadiness(cwd, planName, {
                  planId,
                  revision,
                  event,
                  operationId,
                  digest,
                  reviewOperationId,
              });
    const ready = await commit().catch((error) => {
        if (
            error instanceof StaleRetainedReviewWriteError ||
            error instanceof StalePlanWriteError ||
            error instanceof ProjectStorePreconditionError
        )
            throw new AcceptedPlanReviewSupersededError();
        throw error;
    });
    const observed = await loadPlanActionEvidence(cwd, planId);
    if (
        observed.kind !== "success" ||
        observed.evidence.planName !== planName ||
        observed.evidence.revision !== ready.revision ||
        (ready.worktree && JSON.stringify(ready.worktree) !== JSON.stringify(observed.evidence.worktree)) ||
        observed.evidence.status !== (epic ? "ready_for_decomposition" : "ready_for_work")
    )
        throw new AcceptedPlanReviewSupersededError();
    const { plan } = await resolveWorkflowPlanLocation(cwd, planName, { readOnly: true });
    if (
        plan?.revision !== ready.revision ||
        (ready.controllerEvidence
            ? ready.controllerEvidence !== retainedApprovalControllerEvidence(plan.attrs)
            : ready.controllerRevision !== undefined && plan.controllerRevision !== ready.controllerRevision)
    )
        throw new AcceptedPlanReviewSupersededError();
    return {
        evidence: { ...observed.evidence, reviewOperationId },
        controllerRevision: plan.controllerRevision,
        controllerEvidence: ready.controllerEvidence,
    };
}

interface AcceptedReadinessOperation {
    planId: NonNullable<InternalProjectPlanReviewEventResult["planId"]>;
    revision: string;
    event: "readiness_passed" | "epic_readiness_passed";
    operationId: string;
    digest: string;
    reviewOperationId: string;
}

interface CommittedReadiness {
    revision: string;
    controllerRevision?: number;
    controllerEvidence?: string;
    worktree?: PlanWorktreeExpectation;
}

async function commitLocalReadiness(
    cwd: string,
    planName: string,
    approval: AcceptedReadinessOperation,
): Promise<CommittedReadiness> {
    const owner = checkoutPlanIdentity(cwd);
    if (!owner) throw new Error("The reviewed Plan's Project is unavailable.");
    const { planId, revision, event, operationId, digest, reviewOperationId } = approval;
    const commit = async () => {
        const directory = retainedPlanReviewReceiptDirectory(cwd, owner);
        const accepted = readCommittedRetainedReviewProof(directory, reviewOperationId, planId);
        if (!accepted) {
            if (owner.personalOwner.kind !== "execution-account") throw new AcceptedPlanReviewSupersededError();
            const receipt = await runReceiptedOperation(
                directory,
                operationId,
                digest,
                planId,
                () =>
                    recordProjectPlanEvent({
                        cwd,
                        planName,
                        expectedPlanId: planId,
                        expectedRevision: revision,
                        event,
                    }),
                false,
                "lifecycle-commit",
            );
            if (receipt.status !== "completed" || !receipt.revision)
                throw new Error("Plan approval readiness remains pending.");
            return { revision: receipt.revision };
        }
        if (accepted.afterRevision !== revision) throw new AcceptedPlanReviewSupersededError();
        const reviewWorktree = accepted.reviewEvidence?.worktree;
        if (reviewWorktree) {
            const observed = await loadPlanActionEvidence(cwd, planId);
            if (
                observed.kind !== "success" ||
                JSON.stringify(reviewWorktree) !== JSON.stringify(observed.evidence.worktree)
            )
                throw new AcceptedPlanReviewSupersededError();
        }
        const { documentRoot } = await resolveWorkflowPlanLocation(cwd, planName, { readOnly: true });
        const receipt = await runReceiptedOperation(directory, operationId, digest, planId, () =>
            commitRetainedApprovalReadiness({ cwd: documentRoot, planName, planId, revision, event, accepted }),
        );
        const proof = readCommittedRetainedReviewProof(directory, operationId, planId);
        if (receipt.status !== "completed" || !receipt.revision || !proof)
            throw new Error("Plan approval readiness remains pending.");
        return {
            revision: receipt.revision,
            controllerRevision: await verifyRetainedApprovalController(documentRoot, proof),
            worktree: reviewWorktree,
            ...(proof.controllerState.retainedReviewApprovalId && {
                controllerEvidence: retainedApprovalControllerEvidence(proof.controllerState),
            }),
        };
    };
    return owner.personalOwner.kind === "execution-account"
        ? await withPlanPackageCatalogDiscovery(owner, commit)
        : await withOrderedTransitionResources(cwd, [{ kind: "catalog" }], commit);
}
