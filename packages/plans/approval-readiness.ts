import type { PlanReviewOperationReference } from "./native-review-display.ts";
import { checkoutPlanAccess } from "./checkout-access.ts";
import { SharedPlanLockError } from "./collaboration-lock.ts";
import {
    SequenceFamilyChangedError,
    observePackageSequenceApproval,
    snapshotRetainedSequenceReview,
    withSequenceExecutionInput,
} from "./sequence-review.ts";
import { currentPackageSelection } from "./project-workflow-scope.ts";
import { presentSequenceMember, projectSequenceReviewDocument } from "./retained-review-versions.ts";
import { projects } from "@runwield/projects";
import { validatedRetainedCheckoutSource } from "./retained-checkout.ts";
import { checkoutPlanDocuments } from "./checkout-plan-documents.ts";
import { checkoutPlanLocations } from "./checkout-plan-locations.ts";
import { checkoutPlanIdentity } from "./project-store-binding.ts";
import {
    hasRetainedReviewCommit,
    inspectOperationReceipt,
    operationDigest,
    readCommittedRetainedReviewProof,
    readCurrentSequenceApproval,
    planReviewReceiptBinding,
    settleNativeSequenceHandoff,
    runReceiptedOperation,
} from "./operation-receipts.ts";
import { readPlanPackage, withPlanPackageCatalogDiscovery, withPlanPackageCatalogRead } from "./package-storage.ts";
import {
    commitRetainedApprovalReadiness,
    retainedExecutionControllerStillCurrent,
    settleRetainedReviewExecutionWrite,
    StaleRetainedReviewWriteError,
    verifyRetainedApprovalController,
} from "./individual-review.ts";
import { PlanNotFoundError, ProjectStorePreconditionError, StalePlanWriteError } from "./store-errors.ts";
import {
    readRetainedApprovalControllerEvidence,
    sameReviewControllerEvidence,
    sequenceApprovalMeaning,
    type SequenceApprovalObservation,
} from "./live-review.ts";
import { withOrderedTransitionResources } from "./checkout-locks.ts";
import { retainedPlanReviewReceiptDirectory, retainedSequenceResources } from "./retained-sequence-journal.ts";
import { recordProjectPlanEvent } from "./checkout-lifecycle-events.ts";
import type { AcceptedPlanReview } from "./retained-review-versions.ts";
import { updateRetainedPlanFrontMatter } from "./checkout-plan-writes.ts";
import {
    buildPlanEventUpdates,
    samePlanWorktreeExpectation,
    type PlanWorktreeExpectation,
    type ProjectPlanLifecycleResult,
    type SequenceReviewPresentation,
} from "./lifecycle.ts";
import {
    loadPlanActionEvidence,
    planActionEvidenceMismatch,
    type PlanActionEvidence,
} from "./workflow-action-observations.ts";
import type { PlanFrontMatter } from "./document.ts";

export const SAVED_APPROVAL_CHANGED =
    "Plan approval was saved. Its reviewed revision is unavailable. Open the saved Plan to continue.";

/** The committed child and its workflow evidence from a Sequence decision. */
export type AcceptedSequenceApproval = NonNullable<AcceptedPlanReview["sequence"]>;

export interface ReadySequenceMember {
    attrs: PlanFrontMatter;
    revision: string;
}

/** Match the accepted child generation and operational evidence retained by the Sequence receipt. */
function acceptedSequenceApprovalIsCurrent(sequence: AcceptedSequenceApproval, plan: ReadySequenceMember): boolean {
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

/** Observed Plan and controller revisions for checking an in-place start. */
export interface RetainedApprovedExecutionPlan {
    attrs: PlanFrontMatter;
    revision?: string;
    controllerRevision?: number;
}

/** Confirm that in-place execution still uses the exact retained approval and attempt. */
function retainedApprovedExecutionStillCurrent(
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

/** The retained approval and exact attempt whose start is being completed. */
export interface RetainedReviewExecutionOperation {
    cwd: string;
    planName: string;
    planId: string;
    reviewOperationId: string;
    attemptId: string;
    expectedRevision?: string;
    expectedControllerEvidence?: string;
}

/** Complete the existing start write, or admit the exact ready checkout generation. */
async function finishAcceptedRetainedExecutionStart({
    cwd,
    planName,
    planId,
    reviewOperationId,
    attemptId,
    expectedRevision,
    expectedControllerEvidence,
}: RetainedReviewExecutionOperation) {
    const owner = checkoutPlanIdentity(cwd);
    if (!owner) return;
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
        const { documentRoot } = await checkoutPlanLocations.inspect(cwd, planName);
        const receipt = await withOrderedTransitionResources(documentRoot, [{ kind: "plan", id: planName }], () =>
            runReceiptedOperation(directory, operationId, digest, planId, async () => {
                if (staged) return { revision: await settleRetainedReviewExecutionWrite(documentRoot, planName) };
                const { plan } = await checkoutPlanLocations.inspect(documentRoot, planName);
                if (
                    !plan ||
                    plan.attrs.planId !== planId ||
                    plan.attrs.status !== "ready_for_work" ||
                    plan.revision !== expectedRevision ||
                    (expectedControllerEvidence &&
                        readRetainedApprovalControllerEvidence(plan.attrs) !== expectedControllerEvidence)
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
        return projects.home.canAccessPersonalFiles(owner)
            ? await withPlanPackageCatalogDiscovery(owner, commit)
            : await withOrderedTransitionResources(cwd, [{ kind: "catalog" }], commit);
    } catch (error) {
        if (error instanceof StaleRetainedReviewWriteError || error instanceof StalePlanWriteError)
            throw new AcceptedPlanReviewSupersededError();
        throw error;
    }
}

/** Establish current in-place authority for a newly requested engineer handoff. */
async function establishRetainedInPlaceAttempt(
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

/** Evidence returned after the accepted approval becomes ready for its next workflow step. */
export interface AcceptedPlanReadiness {
    evidence: PlanActionEvidence;
    controllerRevision?: number;
    controllerEvidence?: string;
}

/** A restarted workflow finishes the same readiness operation for the accepted review. */
async function finishAcceptedIndividualPlanReadiness(
    cwd: string,
    planName: string,
    decision: AcceptedPlanReview,
    reviewOperationId: string,
): Promise<AcceptedPlanReadiness | undefined> {
    if (!decision.approved) return undefined;
    const { planId, revision, planAttrs } = decision;
    if (!planId || !revision || !planAttrs || decision.sequence) throw new AcceptedPlanReviewSupersededError();
    const epic = planAttrs.classification === "PROJECT";
    const event = epic ? "epic_readiness_passed" : "readiness_passed";
    const digest = operationDigest(JSON.stringify({ reviewOperationId, planId, revision, event }));
    const operationId = reviewLifecycleOperationId(digest);
    const commit = async (): Promise<CommittedReadiness> =>
        await commitLocalReadiness(cwd, planName, {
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
        planActionEvidenceMismatch(observed.evidence, {
            ...ready,
            planId,
            planName,
            status: epic ? "ready_for_decomposition" : "ready_for_work",
        })
    )
        throw new AcceptedPlanReviewSupersededError();
    const { plan } = await checkoutPlanLocations.inspect(cwd, planName);
    if (
        plan?.revision !== ready.revision ||
        (ready.controllerEvidence
            ? ready.controllerEvidence !== readRetainedApprovalControllerEvidence(plan.attrs)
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
    planId: NonNullable<AcceptedPlanReview["planId"]>;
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
            if (!projects.home.canAccessPersonalFiles(owner)) throw new AcceptedPlanReviewSupersededError();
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
            if (observed.kind !== "success" || !samePlanWorktreeExpectation(reviewWorktree, observed.evidence.worktree))
                throw new AcceptedPlanReviewSupersededError();
        }
        const { documentRoot } = await checkoutPlanLocations.inspect(cwd, planName);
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
                controllerEvidence: readRetainedApprovalControllerEvidence(proof.controllerState),
            }),
        };
    };
    return projects.home.canAccessPersonalFiles(owner)
        ? await withPlanPackageCatalogDiscovery(owner, commit)
        : await withOrderedTransitionResources(cwd, [{ kind: "catalog" }], commit);
}

/** Receipt accepted by a workflow starting from a ready Plan generation. */
export interface ApprovedExecutionReceipt extends ProjectPlanLifecycleResult {
    reviewOperationId?: string;
    sequenceReview?: PlanReviewOperationReference;
    worktree?: PlanWorktreeExpectation;
    controllerEvidence?: string;
}

/** Return only the still-current execution generation of an accepted approval. */
async function readApprovedExecutionEvidence(
    cwd: string,
    planName: string,
    approved: ApprovedExecutionReceipt,
): Promise<PlanActionEvidence | undefined> {
    if (approved.sequenceReview) {
        const handoff = await readSequenceApprovalByReference(cwd, approved.sequenceReview);
        if (handoff?.evidence.planId === approved.planId && handoff.evidence.planName === planName)
            return handoff.evidence;
        return;
    }
    const result = await loadPlanActionEvidence(cwd, approved.planId);
    if (result.kind !== "success") return;
    const expected = { ...approved, planName, status: "ready_for_work" };
    if (!planActionEvidenceMismatch(result.evidence, expected))
        return {
            ...result.evidence,
            ...(approved.reviewOperationId && { reviewOperationId: approved.reviewOperationId }),
        };
}

/** The current approved child and, when proven by the receipt, its complete saved Sequence. */
export interface SequenceApprovalHandoff {
    evidence: PlanActionEvidence;
    documents?: SequenceReviewPresentation[];
}

/** Resolve an approved Sequence through the latest authority and one locked family observation. */
async function readSequenceApprovalByReference(
    cwd: string,
    reference: PlanReviewOperationReference,
): Promise<SequenceApprovalHandoff | undefined> {
    return await inspectSequenceApproval(cwd, reference);
}

/** Observe a reservation that already claimed this approval operation. */
export async function readBoundSequenceAttemptEvidence(
    cwd: string,
    childName: string,
    childId: string,
    operationId: string,
): Promise<PlanActionEvidence | undefined> {
    const observed = await loadPlanActionEvidence(cwd, childId);
    if (observed.kind === "recovery_required") {
        // Package reservation precedes the Git registry. Start preparation owns the registry repair.
        const source = await checkoutPlanDocuments.open(cwd).actionSourceById(childId);
        if (source.reservation?.attemptId !== operationId) {
            if (source.reservation) return;
            throw new Error(observed.message);
        }
        if (
            !("plan" in source) ||
            observed.entryIds.some((id) => id !== operationId) ||
            source.plan.attrs.status !== "ready_for_work"
        )
            throw new Error(observed.message);
        const { plan } = source;
        if (plan.planId !== childId || plan.planName !== childName) return;
        const controllerEvidence = readRetainedApprovalControllerEvidence(plan.attrs);
        return {
            planId: childId,
            planName: childName,
            revision: plan.revision,
            status: "ready_for_work",
            worktree: { kind: "none" },
            ...(controllerEvidence && { controllerEvidence }),
        };
    }
    if (observed.kind !== "success" || observed.evidence.planId !== childId || observed.evidence.planName !== childName)
        return undefined;
    const { evidence } = observed;
    if (
        evidence.worktree.kind === "attempt" &&
        evidence.worktree.id === operationId &&
        evidence.worktree.planId === childId &&
        evidence.worktree.status !== "abandoned"
    )
        return evidence;
    if ((await checkoutPlanAccess.readExecutionAttemptId(cwd, childId)) === operationId) return evidence;
    if (validatedRetainedCheckoutSource(cwd)) {
        const { plan } = await checkoutPlanLocations.inspect(cwd, childName);
        if (plan?.attrs.planId === childId && plan.attrs.retainedReviewExecution?.reviewOperationId === operationId)
            return evidence;
    }
}

/** Resolve a retained family from the registered parent, including its planning worktree. */
async function sequenceApprovalRoot(cwd: string, planId: string): Promise<string | undefined> {
    if (!validatedRetainedCheckoutSource(cwd)) return cwd;
    const parent = await checkoutPlanDocuments
        .open(cwd)
        .evidenceById(planId)
        .catch((error: Error) => {
            if (error instanceof PlanNotFoundError) return undefined;
            throw error;
        });
    if (parent?.planId !== planId) return;
    const location = await checkoutPlanLocations.inspect(cwd, parent.planName);
    if (location.plan?.attrs.planId === planId && !location.publishedSnapshot) return location.documentRoot;
}

/** Distinguish a superseded family from a temporary failure to read it. */
export async function inspectSequenceApproval(
    cwd: string,
    reference: PlanReviewOperationReference,
): Promise<SequenceApprovalHandoff | undefined> {
    const documentRoot = await sequenceApprovalRoot(cwd, reference.planId);
    if (documentRoot) return await inspectSequenceApprovalAtRoot(documentRoot, reference);
}

async function observeSequenceApproval(
    cwd: string,
    planName: string,
): Promise<SequenceApprovalObservation[] | undefined> {
    const observe = async () =>
        currentPackageSelection()
            ? await observePackageSequenceApproval(cwd, planName)
            : (await snapshotRetainedSequenceReview(cwd, planName)).map((document) => ({ document }));
    try {
        return checkoutPlanAccess.requiresWorkflow(cwd)
            ? await checkoutPlanAccess.withWorkflow(cwd, planName, observe)
            : await observe();
    } catch (error) {
        if (error instanceof SequenceFamilyChangedError || error instanceof SharedPlanLockError) return undefined;
        throw error;
    }
}

function presentSequenceApprovalMember({ document, packageDocuments }: SequenceApprovalObservation) {
    return packageDocuments
        ? { ...projectSequenceReviewDocument(document), body: document.plan }
        : presentSequenceMember(document);
}

async function inspectSequenceApprovalAtRoot(
    cwd: string,
    reference: PlanReviewOperationReference,
): Promise<SequenceApprovalHandoff | undefined> {
    const owner = checkoutPlanIdentity(cwd);
    if (!owner) return;
    const directory = retainedPlanReviewReceiptDirectory(cwd, owner);
    const read = async () => {
        const accepted = readCurrentSequenceApproval(
            directory,
            reference.planId,
            reference.operationId,
            planReviewReceiptBinding(owner),
        );
        if (!accepted) return;
        const { approval, childName, members } = accepted;
        const [parent] = members;
        if (!validatedRetainedCheckoutSource(cwd) && projects.home.canAccessPersonalFiles(owner)) {
            const current = await readPlanPackage(owner, { planId: parent.planId });
            if (current.kind === "missing") return;
            if (current.kind !== "loaded") throw new Error(current.message);
            if (
                current.metadata.name !== parent.planName ||
                (current.metadata.archive && !current.metadata.archive.restoredAt)
            )
                return;
        }
        const reserved = await readBoundSequenceAttemptEvidence(cwd, childName, approval.planId, reference.operationId);
        if (reserved?.status === "ready_for_work")
            return { evidence: { ...reserved, reviewOperationId: reference.operationId, sequenceReview: reference } };
        const documents = await observeSequenceApproval(cwd, parent.planName);
        if (
            !documents ||
            documents.length !== members.length ||
            documents.some((observation, index) => {
                const { document } = observation;
                const member = members[index];
                return (
                    document.planId !== member.planId ||
                    document.planName !== member.planName ||
                    document.frontmatter.status !== "ready_for_work" ||
                    (member.meaning
                        ? sequenceApprovalMeaning(observation, member.meaningVersion) !== member.meaning
                        : document.revision !== member.revision)
                );
            })
        )
            return;
        const { document: child } = documents[1];
        if (child.planId !== approval.planId || child.planName !== childName) return;
        const observed = await loadPlanActionEvidence(cwd, child.planId);
        if (observed.kind !== "success") throw new Error(observed.message);
        const { evidence } = observed;
        if (
            planActionEvidenceMismatch(evidence, {
                ...approval,
                planName: childName,
                revision: child.revision,
                status: "ready_for_work",
            })
        )
            return;
        return {
            evidence: { ...evidence, reviewOperationId: reference.operationId, sequenceReview: reference },
            documents: documents.map(presentSequenceApprovalMember),
        };
    };
    return await (projects.home.canAccessPersonalFiles(owner)
        ? withPlanPackageCatalogRead(owner, read)
        : withOrderedTransitionResources(cwd, [{ kind: "catalog" }], read));
}

/** Recheck the saved family while the approval owner holds admission through the workflow start. */
async function withSequenceExecutionApproval<Result>(
    cwd: string,
    reference: PlanReviewOperationReference,
    use: (evidence: PlanActionEvidence) => Promise<Result>,
): Promise<Result> {
    const documentRoot = await sequenceApprovalRoot(cwd, reference.planId);
    const owner = documentRoot && checkoutPlanIdentity(documentRoot);
    if (!documentRoot || !owner) throw new AcceptedPlanReviewSupersededError();
    const start = async () => {
        if ((await sequenceApprovalRoot(cwd, reference.planId)) !== documentRoot)
            throw new AcceptedPlanReviewSupersededError();
        const current = await inspectSequenceApprovalAtRoot(documentRoot, reference);
        const directory = retainedPlanReviewReceiptDirectory(documentRoot, owner);
        if (!current) {
            settleNativeSequenceHandoff(
                directory,
                reference.planId,
                reference.operationId,
                "superseded",
                planReviewReceiptBinding(owner),
            );
            throw new AcceptedPlanReviewSupersededError();
        }
        const result = await withSequenceExecutionInput(
            { owner, operationId: reference.operationId, planId: current.evidence.planId },
            () => use(current.evidence),
        );
        settleNativeSequenceHandoff(
            directory,
            reference.planId,
            reference.operationId,
            "started",
            planReviewReceiptBinding(owner),
        );
        return result;
    };
    const retained = validatedRetainedCheckoutSource(documentRoot);
    const startRetained = () =>
        withOrderedTransitionResources(documentRoot, [{ kind: "catalog" }], async () => {
            const directory = retainedPlanReviewReceiptDirectory(documentRoot, owner);
            const accepted = readCurrentSequenceApproval(
                directory,
                reference.planId,
                reference.operationId,
                planReviewReceiptBinding(owner),
            );
            if (!accepted) throw new AcceptedPlanReviewSupersededError();
            return await withOrderedTransitionResources(
                documentRoot,
                retainedSequenceResources(accepted.members.map(({ planName }) => planName)),
                start,
            );
        });
    return projects.home.canAccessPersonalFiles(owner)
        ? await withPlanPackageCatalogDiscovery(owner, retained ? startRetained : start)
        : await startRetained();
}

/** Read the current family for new receipts and retain exact proof for older decisions. */
async function readSequenceHandoff(
    cwd: string,
    parentName: string,
    sequence: AcceptedSequenceApproval,
): Promise<SequenceApprovalHandoff | undefined> {
    const { approval, approvalMembers, approvalReference } = sequence;
    if (!approval || approval.planId !== sequence.planId) return;
    if (approvalReference) return await readSequenceApprovalByReference(cwd, approvalReference);
    const evidence = await readApprovedExecutionEvidence(cwd, sequence.planName, approval);
    if (!evidence || !approvalMembers) return;
    const owner = checkoutPlanIdentity(cwd);
    const observe = () => observeSequenceApproval(cwd, parentName);
    const documents =
        owner && projects.home.canAccessPersonalFiles(owner)
            ? await withPlanPackageCatalogRead(owner, observe)
            : await observe();
    if (
        !documents ||
        documents.length !== approvalMembers.length ||
        documents.some(({ document: { planId, planName, revision } }, index) => {
            const member = approvalMembers[index];
            return planId !== member.planId || planName !== member.planName || revision !== member.revision;
        })
    )
        return;
    return { evidence, documents: documents.map(presentSequenceApprovalMember) };
}

/** Verify or continue the exact approval before handing work to the next workflow step. */
export const checkoutPlanApproval = {
    finishReadiness: finishAcceptedIndividualPlanReadiness,
    finishRetainedExecutionStart: finishAcceptedRetainedExecutionStart,
    establishRetainedInPlaceAttempt,
    isRetainedExecutionCurrent: retainedApprovedExecutionStillCurrent,
    isSequenceApprovalCurrent: acceptedSequenceApprovalIsCurrent,
    readSequenceHandoff,
    readSequenceApprovalByReference,
    withSequenceExecutionApproval,
    readExecutionEvidence: readApprovedExecutionEvidence,
    controllerEvidenceFor: readRetainedApprovalControllerEvidence,
} as const;
