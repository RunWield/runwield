import { randomUUID } from "node:crypto";
import { splitYamlFrontMatter } from "@runwield/parsing/front-matter";
import { isPlanId, type PlanId } from "@runwield/plan-storage-format";
import type { ProjectId, ProjectIdentity } from "@runwield/projects";
import { canonicalJson } from "@runwield/resources/canonical-json";
import { pickControllerState, PLAN_RUNTIME_FIELDS, type WorkflowControllerState } from "./controller-state.ts";
import type { PlanFrontMatter } from "./document.ts";
import type { PlanReviewVersion, PlanWorktreeExpectation, SequenceReviewPresentation } from "./lifecycle.ts";
import type { PackageWorkflowInput } from "./package-storage.ts";
import { mergeFrontMatterText, parsePlanFrontMatter } from "./format.ts";
import { reviewFrontMatterEvidence, reviewSourceStillMatches } from "./review-markdown.ts";
import { operationDigest, operationHash } from "./operation-receipts.ts";

export interface PlanReviewSubmissionSource {
    planId: PlanId;
    operationId: string;
    documentRevision: string;
}

export function reviewOperationForDocument(
    { operationId, planId }: Pick<PlanReviewSubmissionSource, "operationId" | "planId">,
    revision: string,
) {
    return { operationId: operationDigest(JSON.stringify([operationId, revision])).slice(0, 36), planId };
}

/** Check an answer from the originally opened source or a verified refreshed display. */
export function planReviewSubmissionMatchesInteraction(
    original: PlanReviewSubmissionSource,
    submission: { planId: string; operationId: string; documentRevision: string },
): boolean {
    return (
        original.planId === submission.planId &&
        submission.operationId ===
            (submission.documentRevision === original.documentRevision
                ? original.operationId
                : reviewOperationForDocument(original, submission.documentRevision).operationId)
    );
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

interface AppliedReview<Result> {
    decision: string;
    result: Promise<Result>;
}

interface RetainedReviewVersion<Result> {
    version: SerializedPlanReviewVersion;
    application?: AppliedReview<Result>;
}

function sameReviewOwner(expected: ReviewSourceOwner, actual: ReviewSourceOwner | undefined): boolean {
    return Boolean(
        actual &&
        expected.projectId === actual.projectId &&
        expected.personalOwner === actual.personalOwner &&
        expected.executionAccountHome === actual.executionAccountHome &&
        expected.repositoryId === actual.repositoryId,
    );
}

/** Retain reviewed source and coalesce replays while an interaction references it. */
export class RetainedPlanReviewVersions<Result> {
    #versions = new WeakMap<PlanReviewVersion, RetainedReviewVersion<Result>>();

    retain(version: Omit<SerializedPlanReviewVersion, "operationId"> & { operationId?: string }): PlanReviewVersion {
        const reference = Object.freeze({ planId: version.planId, revision: version.revision }) as PlanReviewVersion;
        this.#versions.set(reference, {
            version: structuredClone({ ...version, operationId: version.operationId ?? randomUUID() }),
        });
        return reference;
    }

    serialize(reference: PlanReviewVersion): SerializedPlanReviewVersion | undefined {
        const retained = this.#versions.get(reference);
        return retained && structuredClone(retained.version);
    }

    restore(version: SerializedPlanReviewVersion, runwieldSessionId: string): PlanReviewVersion | undefined {
        if (!version?.runwieldSessionId || version.runwieldSessionId !== runwieldSessionId) return undefined;
        if (
            !isPlanId(version.planId) ||
            !version.revision ||
            !version.owner ||
            !/^[a-f0-9-]{36}$/.test(version.operationId)
        )
            return undefined;
        const retained = version.retainedCheckout;
        if (
            retained &&
            !sameReviewOwner(version.owner, { ...retained, personalOwner: retained.personalOwner.identity })
        )
            return undefined;
        const source = version.source;
        if (source?.kind === "individual") {
            if (
                source.review?.originalAttrs?.planId !== version.planId ||
                source.review.planRevision !== version.revision ||
                source.review.reviewEvidence?.planId !== version.planId ||
                source.review.reviewEvidence.runwieldSessionId !== runwieldSessionId
            )
                return undefined;
        } else if (
            source?.kind !== "sequence" ||
            source.documents?.[0]?.planId !== version.planId ||
            source.documents[0].revision !== version.revision
        ) {
            return undefined;
        }
        return this.retain(version);
    }

    matching(
        reference: PlanReviewVersion,
        projectId: ProjectId,
        planId: PlanId,
        boundOwner: ReviewSourceOwner | undefined,
        sourceOwner: ReviewSourceOwner | undefined,
    ): RetainedReviewVersion<Result> | undefined {
        const retained = this.#versions.get(reference);
        if (!retained) return undefined;
        const { version } = retained;
        if (
            version.owner.projectId !== projectId ||
            version.planId !== planId ||
            !sameReviewOwner(version.owner, boundOwner) ||
            !sameReviewOwner(version.owner, sourceOwner)
        )
            return undefined;
        return retained;
    }

    checkout(reference: PlanReviewVersion): string | undefined {
        return this.#versions.get(reference)?.version.cwd;
    }

    operation(reference: PlanReviewVersion) {
        const version = this.#versions.get(reference)?.version;
        return version && { operationId: version.operationId, planId: version.planId };
    }
}
