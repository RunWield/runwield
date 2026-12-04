import { managedReviewSourceStillMatches } from "@runwield/plans/managed-plan-client";
import { managedPlanStoreActive } from "@runwield/plans/managed-project-connection";
import type { SequenceChildInput, SequenceReviewDecision, SharedPlanReviewDecision } from "@runwield/plans/lifecycle";
import { resolve } from "node:path";
import { plans, type PlanFrontMatter, type PlanId } from "@runwield/plans";
import { assertSharedPlanWriteAllowed } from "@runwield/plans/collaboration-lock";
import type {
    ApplyProjectPlanReviewEvent,
    PlanReviewDecisionInput,
    PlanReviewVersion,
    ProjectPlanReviewEventResult,
    SequenceReviewPresentation,
} from "@runwield/plans/lifecycle";
import {
    decodeLegacyPlanReviewSource,
    individualReviewFreshness,
    retainedReviewTextRevision,
    reviewOperationForDocument,
    RetainedPlanReviewVersions,
    sequenceReviewBody,
    sequenceReviewMatchesDisplay,
    type IndividualReviewSource,
    type LegacyPlanReviewMetadata,
    type ReviewSourceOwner,
    type SequenceReviewDocument,
    type SerializedPlanReviewVersion,
} from "@runwield/plans/live-review";
import { currentRetainedCheckoutSource, withRetainedCheckoutSource } from "@runwield/plans/retained-checkout";
import { StalePlanWriteError } from "@runwield/plans/store";
import type { ProjectId } from "@runwield/projects";
import type { ReviewAnswerReference } from "@runwield/plans/lifecycle";
import {
    findSequenceReviewOperationResult,
    hasCommittedManagedReviewAnswer,
    individualReviewDocumentRevision,
    hasRetainedReviewCommit,
    inspectOperationReceipt,
    OperationRequestConflictError,
    operationDigest,
    operationHash,
    planOperationReceiptDirectory,
    planReviewAnswerDigest,
    pendingReviewAnswerIntent,
    sequenceReviewDocumentRevision,
    readPlanReviewOperationResult,
    readCommittedReviewAnswer,
    runReceiptedOperation,
    type SequenceReviewResult,
} from "@runwield/plans/operation-receipts";
import { withPlanPackageCatalogDiscovery, withPlanPackageCatalogRead } from "@runwield/plans/package-storage";
import { recoverAcceptedSequenceReview, recoverOwnerReviewAnswer } from "@runwield/plans/transition-journal";
import { projectPlanFiles } from "@runwield/plans/project-plan-files";
import { currentPackageSelection } from "@runwield/plans/project-workflow-scope";
import { assertPackageWorkflowInput } from "./workflows.ts";
import { loadPlanActionEvidence, type PlanActionResult } from "../shared/workflow/plan-actions.ts";
import { checkoutPlanAccess } from "@runwield/plans/checkout-access";
import { resolveWorkflowPlanLocation } from "./location.ts";
import { bindCheckoutPlanLifecycle, checkoutPlanIdentity } from "@runwield/plans/project-store-binding";
import { renderPlanReviewMarkdown } from "./resources.ts";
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
import { preparePlanReviewDocument } from "./review-snapshots.ts";
import {
    applySequenceReviewDecision,
    legacySequenceReviewStillMatches,
    prepareSequenceReview,
    snapshotSequenceReview,
    validateSequenceReviewDecision,
} from "./sequence-review.ts";

interface PlanReviewPreparation {
    expectedRevision?: string;
    triage?: Partial<Pick<PlanFrontMatter, "classification" | "workKind" | "complexity" | "summary" | "affectedPaths">>;
    runwieldSessionId?: string;
    renderMarkdown?: boolean;
}

export interface InternalProjectPlanReviewEventResult extends ProjectPlanReviewEventResult {
    approvalControllerRevision?: number;
    managedSequenceOperationId?: string;
    sequence?: {
        planId: string;
        planName: string;
        approval?: NonNullable<SequenceReviewResult["workflowOutcome"]>["approval"];
        images?: NonNullable<SequenceReviewResult["workflowOutcome"]>["images"];
        planAttrs?: NonNullable<SequenceReviewResult["workflowOutcome"]>["triageMeta"];
    };
}

interface RefreshedPlanReviewVersion {
    displayedVersion: PlanReviewVersion;
    documentRevision: string;
    plan: string;
    planPath: string;
    frontmatter: PlanFrontMatter;
    sequenceDocuments?: SequenceReviewPresentation[];
}

export class SupersededPlanReviewError extends Error {}

export class RetainedPlanReviewWriteInterruptedError extends Error {}

export class PlanReviewRecoveryRequiredError extends Error {
    constructor(readonly evidence: Extract<PlanActionResult, { kind: "recovery_required" }>) {
        super(evidence.message);
    }
}

interface PlanReviewOperationReference {
    operationId: string;
    planId: PlanId;
}

type ReviewDecision = SharedPlanReviewDecision & SequenceReviewDecision;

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

const retainedVersions = new RetainedPlanReviewVersions<InternalProjectPlanReviewEventResult>();

/** Transfer the same prepared source through the private live Session connection. */
export function serializePlanReviewVersion(reference: PlanReviewVersion): SerializedPlanReviewVersion | undefined {
    return retainedVersions.serialize(reference);
}

/** Rebind trusted source from another process to the receiving Session. */
export function restorePlanReviewVersion(
    version: SerializedPlanReviewVersion,
    runwieldSessionId: string,
): PlanReviewVersion | undefined {
    return retainedVersions.restore(version, runwieldSessionId);
}

/** Adopt older private socket metadata only when it proves the original reviewed source. */
export function restoreLegacyPlanReviewVersion(
    meta: LegacyPlanReviewMetadata,
    runwieldSessionId: string,
    interactionId?: string,
) {
    const owner = meta.cwd && reviewOwner(meta.cwd);
    const version = owner && decodeLegacyPlanReviewSource(meta, owner, runwieldSessionId, interactionId);
    const displayedVersion = version ? restorePlanReviewVersion(version, runwieldSessionId) : undefined;
    return {
        displayedVersion,
        ...(version &&
            version.source.kind === "sequence" && {
                sequenceDocuments: version.source.documents.map(presentSequenceMember),
            }),
    };
}

function reviewOwner(cwd: string): ReviewSourceOwner | undefined {
    const identity = checkoutPlanIdentity(cwd);
    if (!identity) return undefined;
    return {
        projectId: identity.projectId,
        personalOwner: identity.personalOwner.identity,
        executionAccountHome: identity.executionAccountHome,
        repositoryId: identity.repositoryId,
    };
}

function reviewIdentity(cwd: string, plan: { planId?: string; revision: string }, runwieldSessionId?: string) {
    const owner = reviewOwner(cwd);
    const planId = plans.identity.parse(plan.planId);
    if (!owner || !planId) throw new Error("Plan review requires an admitted Project and a saved Plan ID.");
    return { owner, planId, cwd, revision: plan.revision, runwieldSessionId };
}

/** Retain the documents and operational evidence alongside the existing review presentation. */
export async function preparePlanReviewVersion(
    cwd: string,
    planName: string,
    planPath: string,
    options: PlanReviewPreparation = {},
) {
    return await checkoutPlanAccess.withWorkflow(cwd, planName, async () => {
        const { document, packageInput } = await preparePlanReviewDocument(planPath, options.expectedRevision);
        assertSharedPlanWriteAllowed(document.attrs);
        const identity = reviewIdentity(
            cwd,
            { planId: document.attrs.planId, revision: document.revision },
            options.runwieldSessionId,
        );
        const evidence = await loadPlanActionEvidence(cwd, identity.planId);
        if (evidence.kind === "recovery_required") throw new PlanReviewRecoveryRequiredError(evidence);
        if (evidence.kind !== "success") throw new Error(evidence.message);
        if (evidence.evidence.planName !== planName || evidence.evidence.revision !== document.revision)
            throw new StalePlanWriteError(document.revision, evidence.evidence.revision);
        if (!packageInput) {
            const location = await resolveWorkflowPlanLocation(cwd, planName, { readOnly: true });
            if (!location.plan || resolve(location.plan.path) !== resolve(document.path))
                throw new Error("The selected review document is no longer the Plan's saved source.");
        }
        const classification = options.triage?.classification || document.attrs.classification;
        const workKind = options.triage?.workKind || document.attrs.workKind;
        const markdown = options.renderMarkdown
            ? renderPlanReviewMarkdown(document.body, {
                  ...document.attrs,
                  updatedAt: new Date().toISOString(),
                  classification,
                  workKind,
                  ...(options.triage?.complexity && { complexity: options.triage.complexity }),
                  ...(options.triage?.summary && { summary: options.triage.summary }),
                  ...(options.triage?.affectedPaths && { affectedPaths: options.triage.affectedPaths }),
              })
            : document.markdown;
        const review: IndividualReviewSource = {
            cwd,
            packageInput,
            planName,
            planPath: document.path,
            planWithFrontMatter: markdown,
            planRevision: document.revision,
            expectedControllerRevision: document.controllerRevision,
            retainedTextRevision: packageInput ? undefined : retainedReviewTextRevision(document.markdown),
            originalAttrs: document.attrs,
            trustedClassification: classification,
            trustedWorkKind: workKind,
            expectedSessionId: options.runwieldSessionId,
            reviewEvidence: {
                planId: identity.planId,
                runwieldSessionId: options.runwieldSessionId,
                status: evidence.evidence.status,
                worktree: evidence.evidence.worktree,
            },
        };
        if (!packageInput || packageInput.reviewDocumentsRevision)
            review.reviewDocumentRevision = individualReviewFreshness(review);
        const displayedVersion = retainedVersions.retain({
            ...identity,
            retainedCheckout: currentRetainedCheckoutSource(),
            source: { kind: "individual", review },
        });
        return { displayedVersion, document: { attrs: document.attrs, body: document.body }, markdown };
    });
}

/** Verify the entire displayed group against the current owner before retaining its input. */
export async function prepareSequenceReviewVersion(
    cwd: string,
    planName: string,
    documents: readonly Omit<SequenceReviewDocument, "packageInput">[],
    runwieldSessionId?: string,
): Promise<PlanReviewVersion> {
    const current = await snapshotSequenceReview(cwd, planName);
    const parent = current[0];
    if (!sequenceReviewMatchesDisplay(current, documents))
        throw new Error("A Plan changed before the Sequence review opened. Refresh the complete review.");
    return retainedVersions.retain({
        ...reviewIdentity(cwd, parent, runwieldSessionId),
        retainedCheckout: currentRetainedCheckoutSource(),
        source: {
            kind: "sequence",
            documents: current.map((document, index) => ({ ...document, plan: documents[index].plan })),
        },
    });
}

/** The browser can echo this revision without receiving retained review evidence. */
export function planReviewDocumentRevision(reference: PlanReviewVersion): string | undefined {
    const version = retainedVersions.serialize(reference);
    if (!version) return undefined;
    if (version.source.kind === "sequence") return sequenceReviewDocumentRevision(version.source.documents);
    const review = version.source.review;
    return review.reviewDocumentRevision ?? legacyIndividualReviewDocumentRevision(review);
}

function legacyIndividualReviewDocumentRevision(review: IndividualReviewSource) {
    return individualReviewDocumentRevision(
        review.planRevision,
        review.expectedControllerRevision,
        review.reviewEvidence?.worktree,
    );
}

function legacyRevisionCoversReview(review: IndividualReviewSource): boolean {
    const { originalAttrs, packageInput, reviewEvidence } = review;
    if (!reviewEvidence || reviewEvidence.worktree.kind !== "none" || originalAttrs.parentPlan) return false;
    return (
        !packageInput || (packageInput.inputs.length === 1 && packageInput.inputs[0].planId === reviewEvidence.planId)
    );
}

async function legacyIndividualReviewStillMatches(previous: IndividualReviewSource, latest: IndividualReviewSource) {
    if (previous.reviewDocumentRevision || !latest.reviewDocumentRevision) return false;
    const previousInput = previous.packageInput;
    const currentInput = latest.packageInput;
    if (!previousInput || !currentInput) {
        return (
            !previousInput &&
            !currentInput &&
            (legacyIndividualReviewDocumentRevision(previous) === legacyIndividualReviewDocumentRevision(latest) ||
                individualReviewFreshness(previous) === latest.reviewDocumentRevision)
        );
    }
    if (managedPlanStoreActive()) return await managedReviewSourceStillMatches(previous);
    return await checkoutPlanAccess.withWorkflow(latest.cwd, latest.planName, async () => {
        const selection = currentPackageSelection();
        if (!selection) return false;
        try {
            // The definition check also recognizes the original persisted definition hash.
            await assertPackageWorkflowInput(latest.planName, previousInput);
            const files = projectPlanFiles.forOwner(selection.identity);
            if (!(await files.legacyReviewInputStillMatches(latest.planName, selection, previousInput))) return false;
            const previousDocuments = await files.reviewInputDocumentsRevision(previousInput);
            const comparable = {
                ...previous,
                packageInput: {
                    ...previousInput,
                    definitionHash: currentInput.definitionHash,
                    reviewWorkflowRevision: currentInput.reviewWorkflowRevision,
                },
            };
            return individualReviewFreshness(comparable, previousDocuments) === latest.reviewDocumentRevision;
        } catch {
            return false;
        }
    });
}

/** Refresh the same selected Plan or complete Sequence from its authoritative checkout. */
export async function refreshPlanReviewVersion(
    cwd: string,
    original: PlanReviewVersion,
    options: Pick<PlanReviewPreparation, "triage" | "renderMarkdown"> & { legacyDocumentRevision?: string } = {},
): Promise<RefreshedPlanReviewVersion> {
    const owner = reviewOwner(cwd);
    const retained = owner && checkedVersion(owner.projectId, cwd, original.planId, original);
    if (!retained) throw new Error(staleReview().feedback);
    const { version } = retained;
    const { source, runwieldSessionId } = version;
    const originalRevision = planReviewDocumentRevision(original);
    return await inReviewCheckout(version, async () => {
        const bindRevision = (prepared: PlanReviewVersion, suppliedRevision?: string) => {
            if (prepared.planId !== original.planId) throw new Error(staleReview().feedback);
            const revision = suppliedRevision ?? planReviewDocumentRevision(prepared)!;
            if (revision === originalRevision) return { displayedVersion: original, documentRevision: revision };
            const { operationId } = reviewOperationForDocument(version, revision);
            return {
                displayedVersion: retainedVersions.retain({ ...retainedVersions.serialize(prepared)!, operationId }),
                documentRevision: revision,
            };
        };

        if (source.kind === "sequence") {
            const documents = await snapshotSequenceReview(version.cwd, source.documents[0].planName);
            const parent = documents[0];
            const prepared = retainedVersions.retain({
                ...reviewIdentity(version.cwd, parent, runwieldSessionId),
                retainedCheckout: version.retainedCheckout,
                source: { kind: "sequence", documents },
            });
            const unchangedLegacyDisplay =
                options.legacyDocumentRevision === originalRevision &&
                source.documents.some((document) => !document.reviewRevision) &&
                (await legacySequenceReviewStillMatches(version.cwd, source.documents, documents));
            return {
                ...bindRevision(prepared, unchangedLegacyDisplay ? originalRevision : undefined),
                plan: parent.plan,
                planPath: parent.planPath,
                frontmatter: parent.frontmatter,
                sequenceDocuments: documents.map(presentSequenceMember),
            };
        }

        const { planName } = source.review;
        const location = await resolveWorkflowPlanLocation(version.cwd, planName, { readOnly: true }).catch(
            async (error) => {
                // A registry conflict can prevent selecting the review document in the first place.
                const evidence = await loadPlanActionEvidence(version.cwd, version.planId);
                if (evidence.kind === "recovery_required") throw new PlanReviewRecoveryRequiredError(evidence);
                throw error;
            },
        );
        if (!location.plan) throw new Error(staleReview().feedback);
        const prepared = await preparePlanReviewVersion(location.documentRoot, planName, location.plan.path, {
            ...options,
            runwieldSessionId,
        });
        const latest = retainedVersions.serialize(prepared.displayedVersion)!;
        if (latest.source.kind !== "individual") throw new Error(staleReview().feedback);
        const latestReview = latest.source.review;
        if (source.review.reviewEvidence?.status !== latestReview.reviewEvidence?.status) {
            throw new SupersededPlanReviewError(
                "Plan Status changed after review opened. Reload the Plan and review again.",
            );
        }
        let displayed = prepared.displayedVersion;
        let revision: string | undefined;
        if (
            options.legacyDocumentRevision === originalRevision &&
            (await legacyIndividualReviewStillMatches(source.review, latestReview))
        ) {
            revision = originalRevision;
        } else if (
            !source.review.reviewDocumentRevision &&
            options.legacyDocumentRevision !== originalRevision &&
            options.legacyDocumentRevision === legacyIndividualReviewDocumentRevision(latestReview)
        ) {
            // The old refresh token covered the selected Plan generation, including its own
            // package files, but carried no evidence for a parent or a separate attempt.
            if (legacyRevisionCoversReview(source.review) && legacyRevisionCoversReview(latestReview)) {
                revision = options.legacyDocumentRevision;
                delete latestReview.reviewDocumentRevision;
                displayed = retainedVersions.retain(latest);
            } else if (!latestReview.reviewDocumentRevision) {
                throw new Error(
                    "The owner could not verify the displayed Plan input. Your draft was kept. Reopen the review.",
                );
            }
        }
        return {
            ...bindRevision(displayed, revision),
            plan: prepared.markdown,
            planPath: location.plan.path,
            frontmatter: prepared.document.attrs,
        };
    });
}

/** Present Sequence members without exposing the retained package input. */
export async function prepareSequenceReviewPresentation(
    cwd: string,
    planName: string,
    inputs?: SequenceChildInput[],
): Promise<SequenceReviewPresentation[]> {
    return (await prepareSequenceReview(cwd, planName, inputs)).map(presentSequenceMember);
}

/** Refresh the displayed tabs after the owner updates the Sequence members. */
export async function snapshotSequenceReviewPresentation(cwd: string, planName: string) {
    return (await snapshotSequenceReview(cwd, planName)).map(presentSequenceMember);
}

function presentSequenceMember({ packageInput, ...document }: SequenceReviewDocument): SequenceReviewPresentation {
    return { ...document, body: sequenceReviewBody(document.plan, Boolean(packageInput)) };
}

function staleReview(): ProjectPlanReviewEventResult {
    return {
        approved: false,
        cancellationReason: "stale_plan_review",
        feedback: "Live review source is missing or out of date. Reload the Plan and review again.",
    };
}

export function getPlanReviewOperationReference(
    displayedVersion: PlanReviewVersion,
): PlanReviewOperationReference | undefined {
    return retainedVersions.operation(displayedVersion);
}

/** Identify the original source of an active Session review. */
export function getPlanReviewSubmissionSource(displayedVersion: PlanReviewVersion) {
    const reference = getPlanReviewOperationReference(displayedVersion);
    const documentRevision = planReviewDocumentRevision(displayedVersion);
    return reference && documentRevision ? { ...reference, documentRevision } : undefined;
}

/** Bind a final answer to the exact Plan or Sequence source displayed for review. */
export function createPlanReviewSubmission(
    displayedVersion: PlanReviewVersion,
    decision: ReviewDecision,
): ReviewAnswerReference | undefined {
    const source = getPlanReviewSubmissionSource(displayedVersion);
    if (!source || decision.conversationTurn === true) return undefined;
    return { ...source, decisionDigest: planReviewAnswerDigest(decision) };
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
            const location = planName && (await resolveWorkflowPlanLocation(cwd, planName, { readOnly: true }));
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
    const expected = refreshed ? reviewOperationForDocument(version, documentRevision) : version;
    if (expected.operationId !== reference.operationId) return undefined;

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
    const originalReference = getPlanReviewOperationReference(original);
    if (!originalReference) return undefined;
    const reference = reviewOperationForDocument(originalReference, documentRevision);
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

function checkedVersion(projectId: ProjectId, cwd: string, planId: PlanId, displayedVersion: PlanReviewVersion) {
    const sourceCheckout = retainedVersions.checkout(displayedVersion);
    if (!sourceCheckout) return undefined;
    return retainedVersions.matching(
        displayedVersion,
        projectId,
        planId,
        reviewOwner(cwd),
        reviewOwner(sourceCheckout),
    );
}

async function inReviewCheckout<Result>(version: SerializedPlanReviewVersion, useSource: () => Promise<Result>) {
    return version.retainedCheckout
        ? await withRetainedCheckoutSource(version.retainedCheckout, useSource)
        : await useSource();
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

/** Acknowledge a Sequence answer only when its complete displayed input can still be reviewed together. */
export async function validatePlanReviewSequence(
    cwd: string,
    displayedVersion: PlanReviewVersion,
    decision: SequenceReviewDecision,
): Promise<void> {
    const owner = reviewOwner(cwd);
    const retained = owner && checkedVersion(owner.projectId, cwd, displayedVersion.planId, displayedVersion);
    if (!retained) throw new Error(staleReview().feedback);
    const { version } = retained;
    const { source } = version;
    if (source.kind !== "sequence") throw new Error(staleReview().feedback);
    await inReviewCheckout(version, () => validateSequenceReviewDecision(version.cwd, source.documents, decision));
}
