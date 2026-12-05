import {
    inspectSequenceApproval,
    readBoundSequenceAttemptEvidence,
    type SequenceApprovalHandoff,
} from "./approval-readiness.ts";
import { checkoutPlanLocations } from "./checkout-plan-locations.ts";
import { plans, type PlanId } from "./index.ts";
import type {
    ApplyProjectPlanReviewEvent,
    PlanReviewDecisionInput,
    PlanReviewVersion,
    ProjectPlanReviewEventResult,
    ReviewAnswerReference,
    SequenceReviewDecision,
    SharedPlanReviewDecision,
} from "./lifecycle.ts";
import type { SerializedPlanReviewVersion } from "./live-review.ts";
import { reviewOwner, type AcceptedPlanReview } from "./retained-review-versions.ts";
import {
    checkedVersion,
    createPlanReviewSubmission,
    inReviewCheckout,
    planReviewDocumentRevision,
    planReviewOperationForDisplay,
    refreshPlanReviewVersion,
    staleReview,
    type PlanReviewOperationReference,
    type ReviewDecision,
} from "./native-review-display.ts";
import { StalePlanWriteError } from "./store-errors.ts";
import { projects, type ProjectId } from "@runwield/projects";
import {
    readCommittedReviewOperation,
    readSequenceApprovalAuthority,
    readPendingSequenceSubmission,
    retainNativeSequenceHandoff,
    settleNativeSequenceHandoff,
    hasCommittedManagedReviewAnswer,
    hasRetainedReviewCommit,
    inspectOperationReceipt,
    OperationRequestConflictError,
    reviewDecisionDigest,
    planReviewReceiptBinding,
    parseReviewAnswerReference,
    readCurrentSequenceApproval,
    requireSequenceAnswerEvidence,
    planOperationReceiptDirectory,
    planReviewAnswerDigest,
    pendingReviewAnswerIntent,
    readCommittedReviewAnswer,
    runReceiptedOperation,
    type ReviewReplayPurpose,
    type SequenceReviewResult,
} from "./operation-receipts.ts";
import { withPlanPackageCatalogDiscovery, withPlanPackageCatalogRead } from "./package-storage.ts";
import {
    recoverAcceptedPackageSequenceForParent,
    recoverAcceptedSequenceReview,
    recoverOwnerReviewAnswer,
} from "./transition-journal.ts";
import { bindCheckoutPlanLifecycle, checkoutPlanIdentity, planStorePreconditions } from "./project-store-binding.ts";
import { commitSequenceReview } from "./sequence-review.ts";
import {
    recoverRetainedSequenceReviewReceipt,
    recoverAcceptedRetainedSequenceForParent,
    retainedPlanReviewReceiptDirectory,
} from "./retained-sequence-journal.ts";
import {
    applyPlanReviewForExecution,
    applySharedPlanReviewDecision,
    recoverRetainedIndividualReviewReceipt,
    StaleRetainedReviewWriteError,
    type RetainedReviewReplayEvidence,
} from "./individual-review.ts";
import { validatedRetainedCheckoutSource } from "./retained-checkout.ts";
import { withOrderedTransitionResources } from "./checkout-locks.ts";

/** The stored individual decision can be recovered after an interrupted response. */
export class RetainedPlanReviewWriteInterruptedError extends Error {}

/** Accept one final answer with proof of the displayed source and the answer it received. */
async function acceptPlanReview(
    cwd: string,
    displayedVersion: PlanReviewVersion,
    decision: ReviewDecision,
    submission = createPlanReviewSubmission(displayedVersion, decision),
): Promise<AcceptedPlanReview> {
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

        const normalized = { ...decision, approved: decision.approved === true, conversationTurn: false };
        return await settleReviewVersion(retained, normalized, undefined, submission);
    }, "retained");
}

/** Recover a retried response only when it matches the decision originally submitted by this caller. */
function recoverSubmittedPlanReview(cwd: string, submission: ReviewAnswerReference, decision: ReviewDecision) {
    if (submission.decisionDigest !== planReviewAnswerDigest(decision)) return undefined;
    return recoverAcceptedPlanReview(cwd, submission);
}

/** Recover a receipt backed by the exact submitted source and a durable Plan decision. */
async function recoverAcceptedPlanReview(
    cwd: string,
    submission: ReviewAnswerReference,
    planName?: string,
): Promise<AcceptedPlanReview | undefined> {
    const owner = checkoutPlanIdentity(cwd);
    const planId = plans.identity.parse(submission.planId);
    if (!owner || !planId) return undefined;
    const binding = planReviewReceiptBinding(owner);
    const localOwner = projects.home.canAccessPersonalFiles(owner);
    let committed = localOwner ? await recoverOwnerReviewAnswer(owner, binding, submission) : undefined;
    if (!committed) {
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
        const inspect = () => {
            const answer = readCommittedReviewAnswer(directory, binding, submission);
            if (!answer) requireSequenceAnswerEvidence(directory, submission, binding);
            return Promise.resolve(answer);
        };
        committed = localOwner
            ? await withPlanPackageCatalogRead(owner, inspect)
            : await withOrderedTransitionResources(cwd, [{ kind: "catalog" }], inspect);
    }
    if (!committed) return undefined;
    return committed.kind === "individual"
        ? committed.result
        : {
              ...projectSequenceResult(committed.result, planId, submission.operationId),
              ...(committed.nativeSequenceSubmission && {
                  nativeSequenceSubmission: committed.nativeSequenceSubmission,
              }),
          };
}

function presentPlanReviewResult(result: AcceptedPlanReview): ProjectPlanReviewEventResult {
    const {
        sequence: _sequence,
        approvalControllerRevision: _controller,
        nativeSequenceSubmission: _submission,
        ...publicResult
    } = result;
    return publicResult;
}

function projectSequenceResult(
    {
        workflowOutcome,
        approvalMembers,
        approvalOperationId,
        approved,
        conversationTurn,
        approvalAction,
        feedback,
        revision,
        cancellationReason,
        recoveryRequired,
    }: SequenceReviewResult,
    reviewedPlanId: PlanId,
    receiptOperationId?: string,
): AcceptedPlanReview {
    const planName = workflowOutcome?.planName;
    const planId = workflowOutcome?.triageMeta?.planId;
    const operationId = approvalOperationId ?? (approvalMembers && receiptOperationId);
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
                    ...(approvalMembers && { approvalMembers }),
                    ...(operationId && { approvalReference: { planId: reviewedPlanId, operationId } }),
                    planAttrs: workflowOutcome.triageMeta,
                    images: workflowOutcome.images,
                },
            }),
    };
}

function readCommittedReview(
    directory: string,
    reference: PlanReviewOperationReference,
    decision: ReviewDecision,
    purpose: ReviewReplayPurpose,
): AcceptedPlanReview | undefined {
    const reviewed = readCommittedReviewOperation(directory, reference, decision, purpose);
    return reviewed?.kind === "sequence"
        ? projectSequenceResult(reviewed.result, reference.planId, reference.operationId)
        : reviewed?.result;
}

async function recoverPlanReviewResult(
    cwd: string,
    reference: PlanReviewOperationReference,
    decision: ReviewDecision,
    live?: LivePlanReviewReplay,
): Promise<ProjectPlanReviewEventResult | undefined> {
    const committed =
        (await recoverPlanReviewOperation(cwd, reference, decision, "decision")) ??
        (live && (await resumeLiveReview(cwd, reference, decision, live, "decision")));
    return committed && presentPlanReviewResult(committed);
}

/** Confirm a saved managed decision on the canonical owner after the live interaction has ended. */
async function hasCommittedPlanReviewAnswer(
    cwd: string,
    projectId: string,
    reference: PlanReviewOperationReference,
    documentRevision: string,
    decision: ReviewDecision,
): Promise<boolean> {
    const owner = checkoutPlanIdentity(cwd);
    if (!owner || owner.projectId !== projectId) return false;
    const answer = { ...reference, documentRevision, decisionDigest: planReviewAnswerDigest(decision) };

    if (!projects.home.canAccessPersonalFiles(owner)) return false;
    return await withPlanPackageCatalogRead(owner, () =>
        Promise.resolve(
            hasCommittedManagedReviewAnswer(
                planOperationReceiptDirectory(owner),
                planReviewReceiptBinding(owner),
                answer,
            ),
        ),
    );
}

/** The authenticated live display that admitted a write before its reply was interrupted. */
export interface LivePlanReviewReplay {
    original: PlanReviewVersion;
    documentRevision?: string;
}

/** Complete only a write already admitted by an exact, authenticated live answer. */
async function resumeLiveReview(
    cwd: string,
    reference: PlanReviewOperationReference,
    decision: ReviewDecision,
    { original, documentRevision }: LivePlanReviewReplay,
    purpose: ReviewReplayPurpose,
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
    if (receipt.status === "completed") return readCommittedReview(location.directory, reference, decision, purpose);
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
                return result && readCommittedReview(location.directory, reference, decision, purpose);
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

async function recoverRefreshedSequenceReview(
    cwd: string,
    original: PlanReviewVersion,
    documentRevision: string,
    decision: SequenceReviewDecision,
): Promise<AcceptedPlanReview | undefined> {
    const reference = planReviewOperationForDisplay(original, documentRevision);
    if (!reference) return undefined;
    return (
        (await recoverPlanReviewOperation(cwd, reference, decision, "workflow")) ??
        (await resumeLiveReview(cwd, reference, decision, { original, documentRevision }, "workflow"))
    );
}

async function recoverPlanReviewOperation(
    cwd: string,
    reference: PlanReviewOperationReference,
    decision: ReviewDecision,
    purpose: ReviewReplayPurpose,
) {
    const owner = checkoutPlanIdentity(cwd);
    if (!owner || !projects.home.canAccessPersonalFiles(owner)) return undefined;
    const directory = planOperationReceiptDirectory(owner);
    return await withPlanPackageCatalogRead(owner, () =>
        Promise.resolve(readCommittedReview(directory, reference, decision, purpose)),
    );
}

async function applyRetainedReview(
    version: SerializedPlanReviewVersion,
    decision: SharedPlanReviewDecision & SequenceReviewDecision,
    disposition?: "prepare_execution",
    retainedReplay?: RetainedReviewReplayEvidence,
) {
    const { source, cwd } = version;
    const result = await inReviewCheckout<AcceptedPlanReview>(version, async () => {
        if (source.kind === "sequence") {
            const options = { cwd, documents: source.documents, decision };

            return projectSequenceResult(await commitSequenceReview(options), version.planId);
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
    if (!owner) return undefined;
    const localOwner = projects.home.canAccessPersonalFiles(owner);
    if (!localOwner && !version.retainedCheckout) return undefined;
    const directory = retainedPlanReviewReceiptDirectory(version.cwd, owner);
    return { owner, localOwner, directory };
}

/** Scope package writes to the same operation receipt for every restoration of the displayed review. */
async function applyReceiptedReview(
    version: SerializedPlanReviewVersion,
    decision: ReviewDecision,
    digest: string,
    disposition?: "prepare_execution",
    replay?: Pick<RetainedReviewReplayEvidence, "refreshed">,
    submission?: ReviewAnswerReference,
): Promise<AcceptedPlanReview> {
    const location = disposition ? undefined : reviewReceiptLocation(version);
    if (!location) return replay ? staleReview() : await applyRetainedReview(version, decision, disposition);
    const { owner, localOwner, directory } = location;
    const { operationId, planId } = version;
    const nativeSequenceHandoff =
        version.source.kind === "sequence" && decision.approved === true && decision.approvalAction === "run";
    const apply = async () => {
        let rejected: AcceptedPlanReview | undefined;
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
                submission && {
                    binding: planReviewReceiptBinding(owner),
                    reference: submission,
                    ...(nativeSequenceHandoff && { nativeSequenceHandoff: true }),
                },
            );
            const committed = readCommittedReview(directory, version, decision, "workflow");
            if (!committed || receipt.status !== "completed")
                throw new Error("Plan review receipt did not retain its committed outcome.");
            const answer =
                nativeSequenceHandoff &&
                submission &&
                readCommittedReviewAnswer(directory, planReviewReceiptBinding(owner), submission);
            return answer && answer.kind === "sequence" && answer.nativeSequenceSubmission
                ? { ...committed, nativeSequenceSubmission: answer.nativeSequenceSubmission }
                : committed;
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
async function applyProjectPlanReviewEvent(
    projectId: ProjectId,
    cwd: string,
    planId: PlanId,
    { event, displayedVersion, ...decision }: ApplyProjectPlanReviewEvent,
    disposition?: "prepare_execution",
): Promise<AcceptedPlanReview> {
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
function completeSequenceReviewForWorkflow(decision: AcceptedPlanReview) {
    return decision.approved && decision.approvalAction !== "run" ? presentPlanReviewResult(decision) : decision;
}

/** A conversation turn uses the existing edit rules with the review source as its precondition. */
async function applyPlanReviewConversation(
    cwd: string,
    displayedVersion: PlanReviewVersion,
    decision: PlanReviewDecisionInput,
): Promise<ProjectPlanReviewEventResult> {
    return presentPlanReviewResult(await applyRetainedPlanReviewConversation(cwd, displayedVersion, decision));
}

async function applyRetainedPlanReviewConversation(
    cwd: string,
    displayedVersion: PlanReviewVersion,
    decision: PlanReviewDecisionInput,
): Promise<AcceptedPlanReview> {
    const owner = reviewOwner(cwd);
    if (!owner) return staleReview();
    const retained = checkedVersion(owner.projectId, cwd, displayedVersion.planId, displayedVersion);
    if (!retained) return staleReview();
    return await settleReviewVersion(retained, { ...decision, approved: false, conversationTurn: true });
}

/** Apply the bound decision and retain the controller revision needed by the current Attached round. */
async function applyAttachedPlanReview(cwd: string, planId: PlanId, request: ApplyProjectPlanReviewEvent) {
    const binding = bindCheckoutPlanLifecycle(cwd);
    if (!binding) throw new Error("The review Project is no longer available.");
    return await binding.run(
        (root) =>
            applyProjectPlanReviewEvent(
                binding.projectId,
                root,
                planStorePreconditions.requireId(planId),
                request,
                "prepare_execution",
            ),
        "retained",
    );
}

/** A Sequence handoff uses the Plan attributes retained with the committed group decision. */
async function applySequencePlanReviewForWorkflow(
    cwd: string,
    displayedVersion: PlanReviewVersion,
    decision: SequenceReviewDecision,
    documentRevision?: string,
): Promise<AcceptedPlanReview> {
    const binding = bindCheckoutPlanLifecycle(cwd);
    if (!binding) throw new Error("The review Project is no longer available.");
    if (documentRevision && documentRevision !== planReviewDocumentRevision(displayedVersion)) {
        const recovered = await recoverRefreshedSequenceReview(cwd, displayedVersion, documentRevision, decision);
        if (recovered) return completeSequenceReviewForWorkflow(recovered);
        const refreshed = await refreshPlanReviewVersion(cwd, displayedVersion);
        if (documentRevision !== refreshed.documentRevision) {
            return {
                approved: false,
                cancellationReason: "stale_plan_review",
                feedback: "Plan documents changed. Refresh the review; your draft was kept.",
            };
        }
        displayedVersion = refreshed.displayedVersion;
    }
    return await binding.run(async (root) => {
        const retained = checkedVersion(binding.projectId, root, displayedVersion.planId, displayedVersion);
        if (!retained) return staleReview();
        const normalized = { ...decision, approved: !decision.conversationTurn && decision.approved === true };
        const submission =
            normalized.approved && normalized.approvalAction === "run"
                ? createPlanReviewSubmission(displayedVersion, normalized)
                : undefined;
        const result = await settleReviewVersion(retained, normalized, undefined, submission);
        return completeSequenceReviewForWorkflow(result);
    }, "retained");
}

/** Submit one final decision to the already admitted Project lifecycle. */
async function applyBoundProjectReview(
    projectId: ProjectId,
    cwd: string,
    planId: PlanId,
    request: ApplyProjectPlanReviewEvent,
): Promise<ProjectPlanReviewEventResult> {
    return presentPlanReviewResult(await applyProjectPlanReviewEvent(projectId, cwd, planId, request));
}

async function withSequenceReceiptOwner<Result>(
    cwd: string,
    use: (directory: string, owner: NonNullable<ReturnType<typeof checkoutPlanIdentity>>) => Result,
): Promise<Result | undefined> {
    const owner = checkoutPlanIdentity(cwd);
    if (!owner) return;
    const directory = retainedPlanReviewReceiptDirectory(cwd, owner);
    return projects.home.canAccessPersonalFiles(owner)
        ? await withPlanPackageCatalogDiscovery(owner, () => Promise.resolve(use(directory, owner)))
        : await withOrderedTransitionResources(cwd, [{ kind: "catalog" }], () =>
              Promise.resolve(use(directory, owner)),
          );
}

/** Recover the original answer, completing its accepted write if the previous host stopped before settlement. */
async function recoverNativeSequenceHandoff(
    cwd: string,
    parentId: string,
    planName?: string,
): Promise<AcceptedPlanReview | undefined> {
    const planId = plans.identity.parse(parentId);
    if (!planId) return;
    const submission = await withSequenceReceiptOwner(cwd, async (directory, owner) => {
        if (planName) {
            if (validatedRetainedCheckoutSource(cwd))
                await recoverAcceptedRetainedSequenceForParent(cwd, planId, planName);
            else if (projects.home.canAccessPersonalFiles(owner))
                await recoverAcceptedPackageSequenceForParent(owner, planId, planName);
        }
        return readPendingSequenceSubmission(directory, planId, planReviewReceiptBinding(owner));
    });
    if (!submission) return;
    const accepted = await recoverAcceptedPlanReview(cwd, submission, planName);
    if (
        accepted?.sequence?.approvalReference?.planId !== planId ||
        accepted.sequence.approvalReference.operationId !== submission.operationId
    )
        throw new Error("The pending Sequence decision is unavailable.");
    return { ...accepted, nativeSequenceSubmission: submission };
}

/** An accepted Sequence delivery stays available until its authorized start or a later change supersedes it. */
export type NativeSequenceHandoff =
    { kind: "ready"; handoff: SequenceApprovalHandoff } | { kind: "started" } | { kind: "superseded" };

async function prepareNativeSequenceHandoff(
    cwd: string,
    submission: ReviewAnswerReference,
): Promise<NativeSequenceHandoff> {
    const { operationId } = submission;
    const planId = plans.identity.parse(submission.planId);
    if (!planId || !parseReviewAnswerReference(submission))
        throw new Error("The accepted Sequence decision is unavailable.");
    const result = await withSequenceReceiptOwner(cwd, async (directory, owner): Promise<NativeSequenceHandoff> => {
        const binding = planReviewReceiptBinding(owner);
        const authority = readSequenceApprovalAuthority(directory, planId, binding);
        if (!authority) {
            readCurrentSequenceApproval(directory, planId, operationId, binding);
            return { kind: "superseded" };
        }
        if (authority.operationId !== operationId || authority.nativeHandoff === "superseded")
            return { kind: "superseded" };
        if (authority.nativeHandoff === "started") return { kind: "started" };
        const committed = readCommittedReviewAnswer(directory, binding, submission);
        if (committed?.kind !== "sequence" || !authority.run)
            throw new Error("The accepted Sequence decision is unavailable.");
        retainNativeSequenceHandoff(directory, submission, binding);
        const { approval, childName } = authority.run;
        const reservation = await readBoundSequenceAttemptEvidence(cwd, childName, approval.planId, operationId);
        if (reservation && reservation.status !== "ready_for_work") {
            settleNativeSequenceHandoff(directory, planId, operationId, "started", binding);
            return { kind: "started" };
        }
        const handoff = await inspectSequenceApproval(cwd, { planId, operationId });
        if (handoff) return { kind: "ready", handoff };
        settleNativeSequenceHandoff(directory, planId, operationId, "superseded", binding);
        return { kind: "superseded" };
    });
    if (!result) throw new Error("The accepted Sequence decision is unavailable.");
    return result;
}

/** Commit or recover a decision against the Plan source that the reviewer saw. */
export const checkoutPlanReview = {
    accept: acceptPlanReview,
    converse: applyPlanReviewConversation,
    applyProject: applyBoundProjectReview,
    applySequence: applySequencePlanReviewForWorkflow,
    recoverNativeSequenceHandoff,
    prepareNativeSequenceHandoff,
    prepareAttached: applyAttachedPlanReview,
    parseAnswerReference: parseReviewAnswerReference,
    recoverAccepted: recoverAcceptedPlanReview,
    recoverSubmitted: recoverSubmittedPlanReview,
    recoverResult: recoverPlanReviewResult,
    hasCommittedAnswer: hasCommittedPlanReviewAnswer,
} as const;

export type { SequenceApprovalMember } from "./operation-receipts.ts";
export type { AcceptedPlanReview } from "./retained-review-versions.ts";
export {
    AcceptedPlanReviewSupersededError,
    checkoutPlanApproval,
    SAVED_APPROVAL_CHANGED,
    type AcceptedPlanReadiness,
    type AcceptedSequenceApproval,
    type ApprovedExecutionReceipt,
    type ReadySequenceMember,
    type SequenceApprovalHandoff,
    type RetainedApprovedExecutionPlan,
    type RetainedReviewExecutionOperation,
} from "./approval-readiness.ts";

export type { PlanReviewOperationReference, ReviewDecision } from "./native-review-display.ts";
