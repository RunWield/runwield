import { randomUUID } from "node:crypto";
import { isPlanId, type PlanId } from "@runwield/plan-storage-format";
import type { ProjectId } from "@runwield/projects";
import type {
    PlanReviewVersion,
    ProjectPlanReviewEventResult,
    ReviewAnswerReference,
    SequenceReviewPresentation,
} from "./lifecycle.ts";
import {
    decodeLegacyPlanReviewSource,
    sequenceReviewBody,
    type LegacyPlanReviewMetadata,
    type ReviewSourceOwner,
    type SequenceReviewDocument,
    type SerializedPlanReviewVersion,
} from "./live-review.ts";
import type { SequenceReviewResult } from "./operation-receipts.ts";
import type { PlanReviewOperationReference } from "./native-review-display.ts";
import { checkoutPlanIdentity } from "./project-store-binding.ts";

/** A committed review and the workflow handoff it authorized. */
export interface AcceptedPlanReview extends ProjectPlanReviewEventResult {
    approvalControllerRevision?: number;
    nativeSequenceSubmission?: ReviewAnswerReference;
    sequence?: {
        approvalReference?: PlanReviewOperationReference;
        approvalMembers?: SequenceReviewResult["approvalMembers"];
        planId: string;
        planName: string;
        approval?: NonNullable<SequenceReviewResult["workflowOutcome"]>["approval"];
        images?: NonNullable<SequenceReviewResult["workflowOutcome"]>["images"];
        planAttrs?: NonNullable<SequenceReviewResult["workflowOutcome"]>["triageMeta"];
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
class RetainedPlanReviewVersions<Result> {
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

export const retainedPlanReviewVersions = new RetainedPlanReviewVersions<AcceptedPlanReview>();

/** Transfer the same prepared source through the private live Session connection. */
export function serializePlanReviewVersion(reference: PlanReviewVersion): SerializedPlanReviewVersion | undefined {
    return retainedPlanReviewVersions.serialize(reference);
}

/** Rebind trusted source from another process to the receiving Session. */
export function restorePlanReviewVersion(
    version: SerializedPlanReviewVersion,
    runwieldSessionId: string,
): PlanReviewVersion | undefined {
    return retainedPlanReviewVersions.restore(version, runwieldSessionId);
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

export function reviewOwner(cwd: string): ReviewSourceOwner | undefined {
    const identity = checkoutPlanIdentity(cwd);
    if (!identity) return undefined;
    return {
        projectId: identity.projectId,
        personalOwner: identity.personalOwner.identity,
        executionAccountHome: identity.executionAccountHome,
        repositoryId: identity.repositoryId,
    };
}

export function presentSequenceMember(document: SequenceReviewDocument): SequenceReviewPresentation {
    return {
        ...projectSequenceReviewDocument(document),
        body: sequenceReviewBody(document.plan, Boolean(document.packageInput)),
    };
}

/** Remove the package evidence that older private event payloads used to carry. */
export function projectSequenceReviewDocument({ packageInput: _input, ...document }: SequenceReviewDocument) {
    return document;
}
