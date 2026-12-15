import { resolve } from "node:path";
import { normalizePlanId, type PlanId } from "@runwield/plan-storage-format";
import type { PlanFrontMatter } from "./document.ts";
import { assertSharedPlanWriteAllowed } from "./collaboration-lock.ts";
import { checkoutPlanLocations } from "./checkout-plan-locations.ts";
import type {
    PlanReviewVersion,
    ProjectPlanReviewEventResult,
    ReviewAnswerReference,
    SequenceChildInput,
    SequenceReviewPresentation,
    SequenceReviewDecision,
    SharedPlanReviewDecision,
} from "./lifecycle.ts";
import {
    individualReviewFreshness,
    retainedReviewTextRevision,
    reviewOperationForDocument,
    sequenceReviewMatchesDisplay,
    type IndividualReviewSource,
    type SequenceReviewDocument,
    type SerializedPlanReviewVersion,
} from "./live-review.ts";
import { presentSequenceMember, retainedPlanReviewVersions, reviewOwner } from "./retained-review-versions.ts";
import type { PlanIdentityPrecondition } from "./checkout-plan-writes.ts";
import { currentRetainedCheckoutSource, requireRetainedCheckout } from "./retained-checkout.ts";
import {
    individualReviewDocumentRevision,
    sequenceReviewDocumentRevision,
    planReviewAnswerDigest,
} from "./operation-receipts.ts";
import { projectPlanFiles } from "./project-plan-files.ts";
import { currentPackageSelection } from "./project-workflow-scope.ts";
import { checkoutPlanAccess } from "./checkout-access.ts";
import { loadPlanActionEvidence, type PlanActionRecovery } from "./workflow-action-observations.ts";
import { StalePlanWriteError } from "./store-errors.ts";
import type { ProjectId } from "@runwield/projects";
import { preparePlanReviewDocument, renderPlanReviewMarkdown } from "./review-snapshots.ts";
import {
    legacySequenceReviewStillMatches,
    prepareSequenceReview,
    snapshotSequenceReview,
    validateSequenceReviewDecision,
} from "./sequence-review-display.ts";

interface PlanReviewPreparation {
    expectedRevision?: string;
    triage?: Partial<Pick<PlanFrontMatter, "classification" | "workKind" | "complexity" | "summary" | "affectedPaths">>;
    runwieldSessionId?: string;
    renderMarkdown?: boolean;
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

export class PlanReviewRecoveryRequiredError extends Error {
    constructor(readonly evidence: PlanActionRecovery) {
        super(evidence.message);
    }
}

export type PlanReviewOperationReference = {
    operationId: string;
    planId: PlanId;
};

export type ReviewDecision = SharedPlanReviewDecision & SequenceReviewDecision;

function reviewIdentity(cwd: string, plan: { planId?: string; revision: string }, runwieldSessionId?: string) {
    const owner = reviewOwner(cwd);
    const planId = normalizePlanId(plan.planId);
    if (!owner || !planId) throw new Error("Plan review requires an admitted Project and a saved Plan ID.");
    return { owner, planId, cwd, revision: plan.revision, runwieldSessionId };
}

/** Retain the documents and operational evidence alongside the existing review presentation. */
export async function preparePlanReviewVersion(
    cwd: string,
    planName: string,
    planPath: string | undefined,
    options: PlanReviewPreparation = {},
) {
    const selectedPath = planPath ?? (await checkoutPlanLocations.inspect(cwd, planName)).plan?.path;
    if (!selectedPath) throw new Error("The Plan could not be opened for review. Your files have not been changed.");
    return await checkoutPlanAccess.withWorkflow(cwd, planName, async () => {
        const { document, packageInput } = await preparePlanReviewDocument(selectedPath, options.expectedRevision);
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
            const location = await checkoutPlanLocations.inspect(cwd, planName);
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
        const displayedVersion = retainedPlanReviewVersions.retain({
            ...identity,
            retainedCheckout: currentRetainedCheckoutSource(),
            source: { kind: "individual", review },
        });
        return {
            displayedVersion,
            document: { attrs: document.attrs, body: document.body },
            markdown,
            planPath: selectedPath,
        };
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
    return retainedPlanReviewVersions.retain({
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
    const version = retainedPlanReviewVersions.serialize(reference);
    return version && documentRevision(version);
}

function documentRevision(version: SerializedPlanReviewVersion): string {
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

    return await checkoutPlanAccess.withWorkflow(latest.cwd, latest.planName, async () => {
        const selection = currentPackageSelection();
        if (!selection) return false;
        try {
            // The definition check also recognizes the original persisted definition hash.
            const files = projectPlanFiles.forOwner(selection.identity);
            await files.assertReviewInput(latest.planName, selection, previousInput);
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
    const originalRevision = documentRevision(version);
    return await inReviewCheckout(version, async () => {
        const bindRevision = (prepared: PlanReviewVersion, suppliedRevision?: string) => {
            if (prepared.planId !== original.planId) throw new Error(staleReview().feedback);
            const revision = suppliedRevision ?? planReviewDocumentRevision(prepared)!;
            if (revision === originalRevision) return { displayedVersion: original, documentRevision: revision };
            const { operationId } = reviewOperationForDocument(
                { ...version, documentRevision: originalRevision },
                revision,
            );
            return {
                displayedVersion: retainedPlanReviewVersions.retain({
                    ...retainedPlanReviewVersions.serialize(prepared)!,
                    operationId,
                }),
                documentRevision: revision,
            };
        };

        if (source.kind === "sequence") {
            const documents = await snapshotSequenceReview(version.cwd, source.documents[0].planName);
            const parent = documents[0];
            const prepared = retainedPlanReviewVersions.retain({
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
        const location = await checkoutPlanLocations.inspect(version.cwd, planName).catch(async (error) => {
            // A registry conflict can prevent selecting the review document in the first place.
            const evidence = await loadPlanActionEvidence(version.cwd, version.planId);
            if (evidence.kind === "recovery_required") throw new PlanReviewRecoveryRequiredError(evidence);
            throw error;
        });
        if (!location.plan) throw new Error(staleReview().feedback);
        const prepared = await preparePlanReviewVersion(location.documentRoot, planName, location.plan.path, {
            ...options,
            runwieldSessionId,
        });
        const latest = retainedPlanReviewVersions.serialize(prepared.displayedVersion)!;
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
                displayed = retainedPlanReviewVersions.retain(latest);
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
    parentBinding?: PlanIdentityPrecondition,
): Promise<SequenceReviewPresentation[]> {
    return (await prepareSequenceReview(cwd, planName, inputs, parentBinding)).map(presentSequenceMember);
}

/** Refresh the displayed tabs after the owner updates the Sequence members. */
export async function snapshotSequenceReviewPresentation(cwd: string, planName: string) {
    return (await snapshotSequenceReview(cwd, planName)).map(presentSequenceMember);
}

export function staleReview(): ProjectPlanReviewEventResult {
    return {
        approved: false,
        cancellationReason: "stale_plan_review",
        feedback: "Live review source is missing or out of date. Reload the Plan and review again.",
    };
}

export function getPlanReviewOperationReference(
    displayedVersion: PlanReviewVersion,
): PlanReviewOperationReference | undefined {
    return retainedPlanReviewVersions.operation(displayedVersion);
}

/** Identify the original source of an active Session review. */
export function getPlanReviewSubmissionSource(displayedVersion: PlanReviewVersion) {
    const version = retainedPlanReviewVersions.serialize(displayedVersion);
    return (
        version && {
            planId: version.planId,
            operationId: version.operationId,
            documentRevision: documentRevision(version),
        }
    );
}

/** Find the review operation that could have accepted this displayed revision. */
export function planReviewOperationForDisplay(
    displayedVersion: PlanReviewVersion,
    displayedRevision: string,
): PlanReviewOperationReference | undefined {
    const source = getPlanReviewSubmissionSource(displayedVersion);
    return source && reviewOperationForDocument(source, displayedRevision);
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

export function checkedVersion(projectId: ProjectId, cwd: string, planId: PlanId, displayedVersion: PlanReviewVersion) {
    const sourceCheckout = retainedPlanReviewVersions.checkout(displayedVersion);
    if (!sourceCheckout) return undefined;
    return retainedPlanReviewVersions.matching(
        displayedVersion,
        projectId,
        planId,
        reviewOwner(cwd),
        reviewOwner(sourceCheckout),
    );
}

export async function inReviewCheckout<Result>(version: SerializedPlanReviewVersion, useSource: () => Promise<Result>) {
    if (version.retainedCheckout) {
        // A saved review cannot activate retained checkout access.
        if (!currentRetainedCheckoutSource())
            throw new SupersededPlanReviewError(
                "The saved review used checkout documents. Open a new review from the Plan Store.",
            );
        requireRetainedCheckout(version.retainedCheckout.checkoutRoot, version.retainedCheckout);
    }
    return await useSource();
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
