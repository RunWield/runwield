import { splitYamlFrontMatter } from "@runwield/parsing/front-matter";
import { isPlanId, type PlanId } from "@runwield/plan-storage-format";
import type { ProjectId, ProjectIdentity } from "@runwield/projects";
import { canonicalJson } from "@runwield/resources/canonical-json";
import { pickControllerState, PLAN_RUNTIME_FIELDS, type WorkflowControllerState } from "./controller-state.ts";
import type { PlanFrontMatter } from "./document.ts";
import type { PlanWorktreeExpectation, SequenceReviewPresentation } from "./lifecycle.ts";
import type { PackageWorkflowInput } from "./package-storage.ts";
import { mergeFrontMatterText, parsePlanFrontMatter } from "./format.ts";
import { reviewedDefinitionEvidence, reviewFrontMatterEvidence, reviewSourceStillMatches } from "./review-markdown.ts";
import type { PackageReviewDocumentsEvidence } from "./review-input.ts";
import { operationDigest, operationHash, type SequenceApprovalMember } from "./operation-receipts.ts";

export interface PlanReviewSubmissionSource {
    planId: PlanId;
    operationId: string;
    documentRevision: string;
}

/** Return the same operation for the original revision and a distinct operation for a refreshed display. */
export function reviewOperationForDocument(
    { operationId, planId, documentRevision }: PlanReviewSubmissionSource,
    revision: string,
) {
    return {
        operationId:
            revision === documentRevision
                ? operationId
                : operationDigest(JSON.stringify([operationId, revision])).slice(0, 36),
        planId,
    };
}

/** Check an answer from the originally opened source or a verified refreshed display. */
export function planReviewSubmissionMatchesInteraction(
    original: PlanReviewSubmissionSource,
    submission: { planId: string; operationId: string; documentRevision: string },
): boolean {
    const expected = reviewOperationForDocument(original, submission.documentRevision);
    return submission.planId === expected.planId && submission.operationId === expected.operationId;
}

export interface SharedPlanReviewEvidence {
    planId: string;
    runwieldSessionId?: string;
    status: string;
    worktree: PlanWorktreeExpectation;
}

/** Keep operational evidence that can change what a reviewer is approving. */
export function reviewControllerEvidence(source: WorkflowControllerState) {
    const {
        updatedAt: _updated,
        collaborationSyncedAt: _synced,
        validationCheckpoint,
        ...state
    } = pickControllerState(source);
    if (!validationCheckpoint) return state;
    const {
        updatedAt: _checkpointUpdated,
        ownerPid: _pid,
        ownerHostname: _host,
        ownerIdentity: _owner,
        ...checkpoint
    } = validationCheckpoint;
    return { ...state, validationCheckpoint: checkpoint };
}

export function sameReviewControllerEvidence(left: WorkflowControllerState, right: WorkflowControllerState): boolean {
    return (
        canonicalJson(JSON.stringify(reviewControllerEvidence(left))) ===
        canonicalJson(JSON.stringify(reviewControllerEvidence(right)))
    );
}

/** Fingerprint the controller semantics retained with a review. */
export function retainedApprovalControllerEvidence(source: WorkflowControllerState) {
    return operationDigest(JSON.stringify(reviewControllerEvidence(source)));
}

/** Read a durable proof when the controller identifies a retained review or start. */
export function readRetainedApprovalControllerEvidence(source: WorkflowControllerState): string | undefined {
    if (source.retainedReviewApprovalId || source.retainedReviewExecution)
        return retainedApprovalControllerEvidence(source);
}

export interface IndividualReviewSource {
    packageInput?: PackageWorkflowInput;
    cwd: string;
    planName: string;
    planPath: string;
    planWithFrontMatter: string;
    planRevision: string;
    expectedControllerRevision?: number;
    reviewDocumentRevision?: string;
    retainedTextRevision?: string;
    originalAttrs: PlanFrontMatter;
    trustedClassification?: PlanFrontMatter["classification"];
    trustedWorkKind?: PlanFrontMatter["workKind"];
    expectedSessionId?: string;
    reviewEvidence?: SharedPlanReviewEvidence;
}

/** Keep retained Markdown bytes and historical YAML formatting outside runtime fields. */
export function retainedReviewTextRevision(markdown: string): string {
    const overrides: Partial<PlanFrontMatter> = Object.fromEntries(
        PLAN_RUNTIME_FIELDS.map((field) => [field, undefined]),
    );
    return operationHash(splitYamlFrontMatter(markdown) ? mergeFrontMatterText(markdown, overrides) : markdown);
}

/** Browser freshness is independent of the generation and receipt for the eventual write. */
export function individualReviewFreshness(source: IndividualReviewSource, packageDocumentsRevision?: string): string {
    const { packageInput, originalAttrs, planWithFrontMatter, reviewEvidence } = source;
    return operationDigest(
        JSON.stringify({
            definition: packageInput?.definitionHash,
            documents: packageDocumentsRevision ?? packageInput?.reviewDocumentsRevision,
            workflow: packageInput?.reviewWorkflowRevision,
            frontMatter: reviewFrontMatterEvidence(originalAttrs),
            text: packageInput
                ? undefined
                : (source.retainedTextRevision ?? retainedReviewTextRevision(planWithFrontMatter)),
            classification: source.trustedClassification,
            workKind: source.trustedWorkKind,
            controller: reviewControllerEvidence(originalAttrs),
            status: reviewEvidence?.status,
            worktree: reviewEvidence?.worktree,
        }),
    );
}

export interface SequenceReviewDocument extends Omit<SequenceReviewPresentation, "body"> {
    packageInput?: PackageWorkflowInput;
}

export function sequenceReviewBody(plan: string, packaged: boolean): string {
    return packaged ? plan : parsePlanFrontMatter(plan).body;
}

/** A browser tab identifies the exact displayed documents and the owner's reviewed workflow state. */
export function sequenceReviewFreshness(document: SequenceReviewDocument): string {
    const { packageInput, frontmatter, plan, planName, executionAgent, collaborationRecommendation } = document;
    return operationDigest(
        JSON.stringify({
            planName,
            executionAgent,
            collaborationRecommendation,
            workflow: packageInput?.reviewWorkflowRevision,
            documents: packageInput?.reviewDocumentsRevision,
            text: packageInput ? plan : retainedReviewTextRevision(plan),
            frontMatter: packageInput ? undefined : reviewFrontMatterEvidence(frontmatter),
            controller: packageInput ? undefined : reviewControllerEvidence(frontmatter),
        }),
    );
}

/** Lifecycle writes may preserve live Markdown formatting while applying a reviewed decision. */
export function sequenceMemberStillMatches(
    current: SequenceReviewDocument,
    displayed: SequenceReviewDocument,
): boolean {
    const packaged = Boolean(current.packageInput);
    const currentWorkflow = current.packageInput?.reviewWorkflowRevision;
    const displayedWorkflow = displayed.packageInput?.reviewWorkflowRevision;
    return (
        current.planId === displayed.planId &&
        current.planName === displayed.planName &&
        (currentWorkflow === undefined || displayedWorkflow === undefined || currentWorkflow === displayedWorkflow) &&
        current.executionAgent === displayed.executionAgent &&
        current.collaborationRecommendation === displayed.collaborationRecommendation &&
        sameReviewControllerEvidence(current.frontmatter, displayed.frontmatter) &&
        reviewSourceStillMatches(
            { attrs: current.frontmatter, body: sequenceReviewBody(current.plan, packaged) },
            displayed.frontmatter,
            sequenceReviewBody(displayed.plan, packaged),
        )
    );
}

export function sequenceReviewMatchesDisplay(
    current: SequenceReviewDocument[],
    displayed: readonly Omit<SequenceReviewDocument, "packageInput">[],
): boolean {
    return (
        current.length > 0 &&
        current.length === displayed.length &&
        current.every((doc, index) => {
            const observed = displayed[index];
            if (!sequenceMemberStillMatches(doc, observed)) return false;
            if (doc.reviewRevision !== undefined && observed.reviewRevision !== undefined)
                return doc.reviewRevision === observed.reviewRevision;
            // Older package displays have no proof for the other required documents.
            if (doc.packageInput) return doc.revision === observed.revision;
            return retainedReviewTextRevision(doc.plan) === retainedReviewTextRevision(observed.plan);
        })
    );
}

export interface ReviewSourceOwner {
    projectId: ProjectId;
    personalOwner: string;
    executionAccountHome: string;
    repositoryId: string;
}

/** Used by the private Session connection between same-account processes. */
export interface SerializedPlanReviewVersion {
    operationId: string;
    owner: ReviewSourceOwner;
    cwd: string;
    planId: PlanId;
    revision: string;
    runwieldSessionId?: string;
    retainedCheckout?: ProjectIdentity;
    source:
        | { kind: "individual"; review: IndividualReviewSource }
        | { kind: "sequence"; documents: SequenceReviewDocument[] };
}

interface LegacyReviewedPlanSource {
    planName?: string;
    path: string;
    markdown: string;
    revision: string;
    attrs: PlanFrontMatter;
}

/** Review evidence emitted by an older live Session host on the private owner socket. */
export interface LegacyPlanReviewMetadata {
    cwd?: string;
    planId?: string;
    reviewContainerPlanId?: string;
    planName?: string;
    classification?: PlanFrontMatter["classification"];
    triageMeta?: Partial<PlanFrontMatter>;
    expectedRevision?: string;
    expectedStatus?: string;
    expectedWorktree?: PlanWorktreeExpectation;
    packageInput?: PackageWorkflowInput;
    reviewedSource?: LegacyReviewedPlanSource;
    sequenceDocuments?: SequenceReviewDocument[];
}

export function decodeLegacyPlanReviewSource(
    meta: LegacyPlanReviewMetadata,
    owner: ReviewSourceOwner,
    runwieldSessionId: string,
    interactionId?: string,
): SerializedPlanReviewVersion | undefined {
    const { cwd, reviewedSource, expectedRevision, expectedStatus, expectedWorktree, packageInput } = meta;
    const planId = meta.reviewContainerPlanId || meta.planId || meta.triageMeta?.planId;
    if (!cwd || !isPlanId(planId)) return undefined;
    const hash = operationDigest(
        JSON.stringify({
            owner,
            runwieldSessionId,
            interactionId,
            planId,
            expectedRevision,
            reviewedSource,
            sequence: meta.sequenceDocuments,
        }),
    );
    const operationId = `${hash.slice(0, 8)}-${hash.slice(8, 12)}-${hash.slice(12, 16)}-${hash.slice(16, 20)}-${hash.slice(20, 32)}`;
    if (Array.isArray(meta.sequenceDocuments)) {
        const documents = meta.sequenceDocuments;
        const parent = documents[0];
        if (
            parent?.planId !== planId ||
            !parent.revision ||
            (expectedRevision && expectedRevision !== parent.revision) ||
            new Set(documents.map((document) => document.planId)).size !== documents.length ||
            documents.some(
                (doc) =>
                    !isPlanId(doc.planId) ||
                    doc.frontmatter?.planId !== doc.planId ||
                    !doc.revision ||
                    typeof doc.plan !== "string" ||
                    doc.packageInput?.inputs?.[0]?.planId !== doc.planId,
            )
        )
            return undefined;
        return {
            operationId,
            owner,
            cwd,
            planId,
            revision: parent.revision,
            runwieldSessionId,
            source: { kind: "sequence", documents },
        };
    }
    if (
        !reviewedSource ||
        reviewedSource.attrs?.planId !== planId ||
        reviewedSource.revision !== expectedRevision ||
        !expectedRevision ||
        !expectedStatus ||
        reviewedSource.attrs.status !== expectedStatus ||
        !expectedWorktree ||
        !reviewedSource.path ||
        typeof reviewedSource.markdown !== "string" ||
        packageInput?.inputs?.[0]?.planId !== planId
    )
        return undefined;
    const planName = reviewedSource.planName || meta.planName;
    if (!planName) return undefined;
    return {
        operationId,
        owner,
        cwd,
        planId,
        revision: expectedRevision,
        runwieldSessionId,
        source: {
            kind: "individual",
            review: {
                cwd,
                planName,
                planPath: reviewedSource.path,
                planWithFrontMatter: reviewedSource.markdown,
                planRevision: expectedRevision,
                originalAttrs: reviewedSource.attrs,
                trustedClassification:
                    meta.classification || meta.triageMeta?.classification || reviewedSource.attrs.classification,
                trustedWorkKind: reviewedSource.attrs.workKind,
                expectedSessionId: runwieldSessionId,
                reviewEvidence: { planId, runwieldSessionId, status: expectedStatus, worktree: expectedWorktree },
                packageInput,
            },
        },
    };
}

/** Document and package evidence observed without retaining new execution inputs. */
export interface SequenceApprovalObservation {
    document: SequenceReviewDocument;
    packageDocuments?: PackageReviewDocumentsEvidence;
}

/** Identify the approved meaning without binding the authorization to a storage generation. */
export function sequenceApprovalMeaning(
    { document, packageDocuments }: SequenceApprovalObservation,
    version?: SequenceApprovalMember["meaningVersion"],
): string {
    return operationDigest(
        JSON.stringify({
            definition: reviewedDefinitionEvidence({
                attrs: document.frontmatter,
                body: sequenceReviewBody(document.plan, Boolean(packageDocuments)),
            }),
            workflow: reviewControllerEvidence(document.frontmatter),
            documents: version === "reviewed-markdown" ? packageDocuments?.meaning : packageDocuments?.exact,
        }),
    );
}
