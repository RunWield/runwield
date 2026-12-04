import { checkoutPlanLocations } from "@runwield/plans/checkout-plan-locations";
import { managedPlanStoreActive } from "@runwield/plans/managed-project-connection";
import type { SequenceReviewDecision, SharedPlanReviewDecision } from "@runwield/plans/lifecycle";
import { plans, type PlanId } from "@runwield/plans";
import type {
    ApplyProjectPlanReviewEvent,
    PlanReviewDecisionInput,
    PlanReviewVersion,
    ProjectPlanReviewEventResult,
} from "@runwield/plans/lifecycle";
import type { SerializedPlanReviewVersion } from "@runwield/plans/live-review";
import { reviewOwner, type InternalProjectPlanReviewEventResult } from "@runwield/plans/retained-plan-review";
import {
    checkedVersion,
    createPlanReviewSubmission,
    inReviewCheckout,
    planReviewDocumentRevision,
    planReviewOperationForDisplay,
    staleReview,
    type PlanReviewOperationReference,
    type ReviewDecision,
} from "@runwield/plans/retained-plan-review";
import { StalePlanWriteError } from "@runwield/plans/store";
import type { ProjectId } from "@runwield/projects";
import type { ReviewAnswerReference } from "@runwield/plans/lifecycle";
import {
    findSequenceReviewOperationResult,
    hasCommittedManagedReviewAnswer,
    hasRetainedReviewCommit,
    inspectOperationReceipt,
    OperationRequestConflictError,
    operationDigest,
    operationHash,
    planOperationReceiptDirectory,
    planReviewAnswerDigest,
    pendingReviewAnswerIntent,
    readPlanReviewOperationResult,
    readCommittedReviewAnswer,
    runReceiptedOperation,
    type SequenceReviewResult,
} from "@runwield/plans/operation-receipts";
import { withPlanPackageCatalogDiscovery, withPlanPackageCatalogRead } from "@runwield/plans/package-storage";
import { recoverAcceptedSequenceReview, recoverOwnerReviewAnswer } from "@runwield/plans/transition-journal";
import { bindCheckoutPlanLifecycle, checkoutPlanIdentity } from "@runwield/plans/project-store-binding";
import {
    recoverRetainedSequenceReviewReceipt,
    retainedPlanReviewReceiptDirectory,
} from "@runwield/plans/sequence-review";
import {
    recoverRetainedIndividualReviewReceipt,
    StaleRetainedReviewWriteError,
} from "@runwield/plans/individual-review";
import {
    applyManagedSequenceReview,
    hasManagedReviewAnswer,
    readManagedSequenceHandoff,
    readManagedReviewAnswer,
} from "@runwield/plans/managed-plan-review";
import { applyPlanReviewForExecution, applySharedPlanReviewDecision } from "./review.ts";
import { withOrderedTransitionResources } from "@runwield/plans/checkout-locks";
import { applySequenceReviewDecision } from "./sequence-review.ts";

export class RetainedPlanReviewWriteInterruptedError extends Error {}

function reviewDecisionDigest(
    { operationId, planId }: PlanReviewOperationReference,
    decision: ReviewDecision,
    disposition?: "prepare_execution",
) {
    const conversationTurn = decision.conversationTurn === true;
    return operationDigest(
        JSON.stringify({
            operationId,
            planId,
            disposition,
            decision: { ...decision, approved: !conversationTurn && decision.approved === true, conversationTurn },
        }),
    );
}

/** Accept one final answer with proof of the displayed source and the answer it received. */
export async function acceptPlanReview(
    cwd: string,
    displayedVersion: PlanReviewVersion,
    decision: ReviewDecision,
    submission = createPlanReviewSubmission(displayedVersion, decision),
): Promise<InternalProjectPlanReviewEventResult> {
    const expected = createPlanReviewSubmission(displayedVersion, decision);
    const binding = bindCheckoutPlanLifecycle(cwd);
    if (
        !submission ||
        !expected ||
        !binding ||
        submission.planId !== expected.planId ||
        submission.operationId !== expected.operationId ||
        submission.documentRevision !== expected.documentRevision ||
        submission.decisionDigest !== expected.decisionDigest
    )
        return staleReview();
    return await binding.run(async (root) => {
        const retained = checkedVersion(binding.projectId, root, displayedVersion.planId, displayedVersion);
        if (!retained) return staleReview();
        if (managedPlanStoreActive()) {
            // Verify the connected owner can return a durable answer before asking it to accept a new one.
            const previous = await readManagedReviewAnswer(root, submission);
            if (previous)
                return previous.kind === "individual"
                    ? previous.result
                    : projectSequenceResult(previous.result, displayedVersion.planId);
        }
        const normalized = { ...decision, approved: decision.approved === true, conversationTurn: false };
        return await settleReviewVersion(retained, normalized, undefined, submission);
    }, "retained");
}

/** Recover a retried response only when it matches the decision originally submitted by this caller. */
export function recoverSubmittedPlanReview(cwd: string, submission: ReviewAnswerReference, decision: ReviewDecision) {
    if (submission.decisionDigest !== planReviewAnswerDigest(decision)) return undefined;
    return recoverAcceptedPlanReview(cwd, submission);
}

/** Recover a receipt backed by the exact submitted source and a durable Plan decision. */
export async function recoverAcceptedPlanReview(
    cwd: string,
    submission: ReviewAnswerReference,
    planName?: string,
): Promise<InternalProjectPlanReviewEventResult | undefined> {
    const owner = checkoutPlanIdentity(cwd);
    const planId = plans.identity.parse(submission.planId);
    if (!owner || !planId) return undefined;
    const binding = localReviewReceiptBinding(owner);
    let committed = managedPlanStoreActive()
        ? await readManagedReviewAnswer(cwd, submission)
        : owner.personalOwner.kind === "execution-account"
          ? await recoverOwnerReviewAnswer(owner, binding, submission)
          : undefined;
    if (!committed && !managedPlanStoreActive()) {
        const directory = retainedPlanReviewReceiptDirectory(cwd, owner);
        const intent = pendingReviewAnswerIntent(directory, binding, submission);
        if (intent) {
            const location = planName && (await checkoutPlanLocations.inspect(cwd, planName));
            const documentRoot = location ? location.documentRoot : cwd;
            await withOrderedTransitionResources(documentRoot, [{ kind: "catalog" }], async () => {
                await recoverRetainedSequenceReviewReceipt(documentRoot, intent);
                await recoverRetainedIndividualReviewReceipt(documentRoot, directory, intent);
            });
        }
        committed = readCommittedReviewAnswer(directory, binding, submission);
    }
    if (!committed) return undefined;
    return committed.kind === "individual" ? committed.result : projectSequenceResult(committed.result, planId);
}

export function presentPlanReviewResult(result: InternalProjectPlanReviewEventResult): ProjectPlanReviewEventResult {
    const {
        sequence: _sequence,
        approvalControllerRevision: _controller,
        managedSequenceOperationId: _operationId,
        ...publicResult
    } = result;
    return publicResult;
}

function projectSequenceResult(
    {
        workflowOutcome,
        approved,
        conversationTurn,
        approvalAction,
        feedback,
        revision,
        cancellationReason,
        recoveryRequired,
    }: SequenceReviewResult,
    reviewedPlanId: PlanId,
): InternalProjectPlanReviewEventResult {
    const planName = workflowOutcome?.planName;
    const planId = workflowOutcome?.triageMeta?.planId;
    return {
        approved,
        ...(conversationTurn && { conversationTurn }),
        ...(approvalAction && { approvalAction }),
        ...(feedback !== undefined && { feedback }),
        ...(revision && { revision, planId: reviewedPlanId }),
        ...(cancellationReason && { cancellationReason }),
        ...(recoveryRequired && { recoveryRequired: { message: recoveryRequired.message } }),
        ...(planId &&
            planName && {
                sequence: {
                    planId,
                    planName,
                    approval: workflowOutcome.approval,
                    planAttrs: workflowOutcome.triageMeta,
                    images: workflowOutcome.images,
                },
            }),
    };
}

function readCommittedReview(
    directory: string,
    reference: PlanReviewOperationReference,
): InternalProjectPlanReviewEventResult | undefined {
    const { operationId, planId } = reference;
    const sequence = findSequenceReviewOperationResult(directory, operationId, planId);
    return sequence
        ? projectSequenceResult(sequence, planId)
        : readPlanReviewOperationResult(directory, operationId, planId);
}

export async function recoverPlanReviewResult(
    cwd: string,
    reference: PlanReviewOperationReference,
    decision: ReviewDecision,
    live?: LivePlanReviewReplay,
): Promise<ProjectPlanReviewEventResult | undefined> {
    const committed =
        (await recoverPlanReviewOperation(cwd, reference, decision)) ??
        (live && (await resumeLiveReview(cwd, reference, decision, live)));
    return committed && presentPlanReviewResult(committed);
}

/** Confirm a saved managed decision on the canonical owner after the live interaction has ended. */
export async function hasCommittedPlanReviewAnswer(
    cwd: string,
    projectId: string,
    reference: PlanReviewOperationReference,
    documentRevision: string,
    decision: ReviewDecision,
): Promise<boolean> {
    const owner = checkoutPlanIdentity(cwd);
    if (!owner || owner.projectId !== projectId) return false;
    const answer = { ...reference, documentRevision, decisionDigest: planReviewAnswerDigest(decision) };
    if (managedPlanStoreActive()) return await hasManagedReviewAnswer(cwd, answer);
    if (owner.personalOwner.kind !== "execution-account") return false;
    return await withPlanPackageCatalogRead(owner, () =>
        Promise.resolve(
            hasCommittedManagedReviewAnswer(
                planOperationReceiptDirectory(owner),
                {
                    projectId: owner.projectId,
                    repositoryId: owner.repositoryId,
                    ownerId: operationHash(owner.personalOwner.identity),
                },
                answer,
            ),
        ),
    );
}

interface LivePlanReviewReplay {
    original: PlanReviewVersion;
    documentRevision?: string;
}

/** Complete only a write already admitted by an exact, authenticated live answer. */
async function resumeLiveReview(
    cwd: string,
    reference: PlanReviewOperationReference,
    decision: ReviewDecision,
    { original, documentRevision }: LivePlanReviewReplay,
) {
    const owner = reviewOwner(cwd);
    const retained = owner && checkedVersion(owner.projectId, cwd, reference.planId, original);
    const version = retained?.version;
    if (!version) return undefined;
    const originalRevision = planReviewDocumentRevision(original);
    const refreshed = documentRevision !== undefined && documentRevision !== originalRevision;
    const expected = refreshed ? planReviewOperationForDisplay(original, documentRevision) : version;
    if (expected?.operationId !== reference.operationId) return undefined;

    const replay = { ...version, operationId: reference.operationId };
    const location = reviewReceiptLocation(replay);
    if (!location) return undefined;
    const digest = reviewDecisionDigest(reference, decision);
    const receipt = inspectOperationReceipt(location.directory, replay.operationId, replay.planId, digest);
    if (receipt.status === "completed") return readCommittedReview(location.directory, reference);
    if (version.source.kind === "sequence") {
        if (receipt.status !== "pending") return undefined;
        return await inReviewCheckout(replay, async () => {
            const recover = async () => {
                const intent = { ...reference, digest };
                const result = replay.retainedCheckout
                    ? await recoverRetainedSequenceReviewReceipt(replay.cwd, intent)
                    : location.localOwner
                      ? await recoverAcceptedSequenceReview(location.owner, intent)
                      : undefined;
                return result && projectSequenceResult(result, reference.planId);
            };
            return location.localOwner
                ? await withPlanPackageCatalogDiscovery(location.owner, recover)
                : await recover();
        });
    }
    if (
        !replay.retainedCheckout ||
        receipt.status !== "unstarted" ||
        !hasRetainedReviewCommit(location.directory, replay.operationId)
    )
        return undefined;
    return await applyReceiptedReview(replay, decision, digest, undefined, { refreshed });
}

export async function recoverRefreshedSequenceReview(
    cwd: string,
    original: PlanReviewVersion,
    documentRevision: string,
    decision: SequenceReviewDecision,
): Promise<InternalProjectPlanReviewEventResult | undefined> {
    const reference = planReviewOperationForDisplay(original, documentRevision);
    if (!reference) return undefined;
    return (
        (await recoverPlanReviewOperation(cwd, reference, decision)) ??
        (await resumeLiveReview(cwd, reference, decision, { original, documentRevision }))
    );
}

async function recoverPlanReviewOperation(
    cwd: string,
    reference: PlanReviewOperationReference,
    decision: ReviewDecision,
) {
    const owner = checkoutPlanIdentity(cwd);
    if (!owner || managedPlanStoreActive() || owner.personalOwner.kind !== "execution-account") return undefined;
    const directory = planOperationReceiptDirectory(owner);
    return await withPlanPackageCatalogRead(owner, () => {
        const receipt = inspectOperationReceipt(
            directory,
            reference.operationId,
            reference.planId,
            reviewDecisionDigest(reference, decision),
        );
        return Promise.resolve(receipt.status === "completed" ? readCommittedReview(directory, reference) : undefined);
    });
}

async function applyRetainedReview(
    version: SerializedPlanReviewVersion,
    decision: SharedPlanReviewDecision & SequenceReviewDecision,
    disposition?: "prepare_execution",
    retainedReplay?: { required: boolean; refreshed: boolean },
) {
    const { source, cwd } = version;
    const result = await inReviewCheckout<InternalProjectPlanReviewEventResult>(version, async () => {
        if (source.kind === "sequence") {
            const options = { cwd, documents: source.documents, decision, operationId: version.operationId };
            if (managedPlanStoreActive()) return await applyManagedSequenceReview(options);
            return projectSequenceResult(await applySequenceReviewDecision(options), version.planId);
        }
        if (decision.documents) return staleReview();
        const apply = disposition === "prepare_execution" ? applyPlanReviewForExecution : applySharedPlanReviewDecision;
        return await apply({
            ...source.review,
            decision,
            operationId: version.operationId,
            retainedReplay,
        });
    });
    return {
        ...result,
        ...(result.revision && !result.cancellationReason && !result.recoveryRequired && { planId: version.planId }),
        ...(result.recoveryRequired && { recoveryRequired: { message: result.recoveryRequired.message } }),
    };
}

function reviewReceiptLocation(version: SerializedPlanReviewVersion) {
    const owner = checkoutPlanIdentity(version.cwd);
    if (!owner || managedPlanStoreActive()) return undefined;
    const localOwner = owner.personalOwner.kind === "execution-account";
    if (!localOwner && !version.retainedCheckout) return undefined;
    const directory = retainedPlanReviewReceiptDirectory(version.cwd, owner);
    return { owner, localOwner, directory };
}

function localReviewReceiptBinding(owner: NonNullable<ReturnType<typeof checkoutPlanIdentity>>) {
    return {
        projectId: owner.projectId,
        repositoryId: owner.repositoryId,
        ownerId: operationHash(owner.personalOwner.identity),
    };
}

interface RetainedReviewReplay {
    refreshed: boolean;
}

/** Scope package writes to the same operation receipt for every restoration of the displayed review. */
async function applyReceiptedReview(
    version: SerializedPlanReviewVersion,
    decision: ReviewDecision,
    digest: string,
    disposition?: "prepare_execution",
    replay?: RetainedReviewReplay,
    submission?: ReviewAnswerReference,
): Promise<InternalProjectPlanReviewEventResult> {
    const location = disposition ? undefined : reviewReceiptLocation(version);
    if (!location) return replay ? staleReview() : await applyRetainedReview(version, decision, disposition);
    const { owner, localOwner, directory } = location;
    const { operationId, planId } = version;
    const apply = async () => {
        let rejected: InternalProjectPlanReviewEventResult | undefined;
        const stopped = new Error("Plan review did not commit.");
        try {
            const receipt = await runReceiptedOperation(
                directory,
                operationId,
                digest,
                planId,
                async (recovering) => {
                    if (recovering && localOwner && !version.retainedCheckout && version.source.kind === "sequence") {
                        const result = await recoverAcceptedSequenceReview(owner);
                        if (result) return { revision: result.revision };
                    }
                    const retainedReplay =
                        version.retainedCheckout && version.source.kind === "individual"
                            ? { required: Boolean(replay), refreshed: replay?.refreshed ?? false }
                            : undefined;
                    if (replay && !retainedReplay) {
                        rejected = staleReview();
                        throw stopped;
                    }
                    const result = await applyRetainedReview(version, decision, disposition, retainedReplay);
                    if (!result.revision || result.cancellationReason || result.recoveryRequired) {
                        rejected = result;
                        throw stopped;
                    }
                    return { revision: result.revision };
                },
                version.source.kind === "sequence",
                submission && { binding: localReviewReceiptBinding(owner), reference: submission },
            );
            const committed = readCommittedReview(directory, version);
            if (!committed || receipt.status !== "completed")
                throw new Error("Plan review receipt did not retain its committed outcome.");
            return committed;
        } catch (error) {
            if (error === stopped && rejected) return rejected;
            if (error instanceof OperationRequestConflictError) return staleReview();
            if (error instanceof StaleRetainedReviewWriteError || error instanceof StalePlanWriteError)
                return { ...staleReview(), feedback: error.message };
            if (
                version.retainedCheckout &&
                version.source.kind === "individual" &&
                inspectOperationReceipt(directory, operationId, planId, digest).status === "unstarted" &&
                hasRetainedReviewCommit(directory, operationId)
            ) {
                throw new RetainedPlanReviewWriteInterruptedError(
                    error instanceof Error ? error.message : String(error),
                    {
                        cause: error,
                    },
                );
            }
            throw error;
        }
    };
    return await inReviewCheckout(version, () =>
        localOwner
            ? withPlanPackageCatalogDiscovery(owner, apply)
            : withOrderedTransitionResources(version.cwd, [{ kind: "catalog" }], apply),
    );
}

/** Apply one approved or feedback decision against the retained source in its bound Project. */
export async function applyProjectPlanReviewEvent(
    projectId: ProjectId,
    cwd: string,
    planId: PlanId,
    { event, displayedVersion, ...decision }: ApplyProjectPlanReviewEvent,
    disposition?: "prepare_execution",
): Promise<InternalProjectPlanReviewEventResult> {
    const retained = checkedVersion(projectId, cwd, planId, displayedVersion);
    if (!retained) return staleReview();
    return await settleReviewVersion(
        retained,
        { ...decision, approved: event === "review_approved", conversationTurn: false },
        disposition,
    );
}

async function settleReviewVersion(
    retained: NonNullable<ReturnType<typeof checkedVersion>>,
    decision: ReviewDecision,
    disposition?: "prepare_execution",
    submission?: ReviewAnswerReference,
) {
    const digest = reviewDecisionDigest(retained.version, decision, disposition);
    const prior = retained.application;
    if (prior) return prior.decision === digest ? await prior.result : staleReview();
    const result = applyReceiptedReview(
        retained.version,
        structuredClone(decision),
        digest,
        disposition,
        undefined,
        submission,
    );
    retained.application = { decision: digest, result };
    try {
        const applied = await result;
        if (applied.cancellationReason || applied.recoveryRequired) delete retained.application;
        return applied;
    } catch (error) {
        delete retained.application;
        throw error;
    }
}

/** Read private dispatch data only when the Sequence review continues into an Agent turn. */
export async function completeSequenceReviewForWorkflow(cwd: string, decision: InternalProjectPlanReviewEventResult) {
    if (decision.approved && decision.approvalAction !== "run") return presentPlanReviewResult(decision);
    const { managedSequenceOperationId, planId, revision } = decision;
    if (!managedSequenceOperationId || !planId || decision.cancellationReason || decision.recoveryRequired)
        return decision;
    const handoff = projectSequenceResult(
        await readManagedSequenceHandoff(cwd, planId, managedSequenceOperationId),
        planId,
    );
    if (handoff.revision !== revision) throw new Error("Sequence handoff belongs to a different committed review.");
    return handoff;
}

/** A conversation turn uses the existing edit rules with the review source as its precondition. */
export async function applyPlanReviewConversation(
    cwd: string,
    displayedVersion: PlanReviewVersion,
    decision: PlanReviewDecisionInput,
): Promise<ProjectPlanReviewEventResult> {
    return presentPlanReviewResult(await applyRetainedPlanReviewConversation(cwd, displayedVersion, decision));
}

export async function applyRetainedPlanReviewConversation(
    cwd: string,
    displayedVersion: PlanReviewVersion,
    decision: PlanReviewDecisionInput,
): Promise<InternalProjectPlanReviewEventResult> {
    const owner = reviewOwner(cwd);
    if (!owner) return staleReview();
    const retained = checkedVersion(owner.projectId, cwd, displayedVersion.planId, displayedVersion);
    if (!retained) return staleReview();
    return await settleReviewVersion(retained, { ...decision, approved: false, conversationTurn: true });
}
