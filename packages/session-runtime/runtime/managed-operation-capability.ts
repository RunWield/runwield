import type { LocalFileSessionStore, PlanReviewImages, RegisterSessionArtifactOptions } from "../persistence.ts";
import type { HostedSession } from "../hosted-session.ts";
import type { ManagedOperationCapability as Operation } from "../managed-operation.ts";
import type { PlanAssociation } from "../plan-association.ts";

/** An operation can cancel its own work and save against its execution's selected transcript. */
export class ManagedOperationCapability implements Operation {
    readonly runtimeSessionId: string;
    readonly runwieldSessionId: string;
    readonly #abort = new AbortController();
    #settled = false;

    constructor(
        private readonly execution: HostedSession,
        private readonly store: LocalFileSessionStore,
        readonly operationId: string,
    ) {
        this.runtimeSessionId = execution.id;
        const session = execution.getManagedMetadata();
        if (!session) throw new Error("Saved Session metadata is unavailable");
        this.runwieldSessionId = session.runwieldSessionId;
    }

    get signal() {
        return this.#abort.signal;
    }
    get settled() {
        return this.#settled;
    }

    cancel() {
        this.#abort.abort();
    }
    settle() {
        this.#settled = true;
    }
    assertLive() {
        if (this.#settled) throw new Error("The operation has finished");
    }

    #selectedTranscript() {
        this.assertLive();
        const managed = this.execution.getManagedMetadata();
        const segment = this.store
            .listSessionTranscriptSegments(this.runwieldSessionId)
            .find((item) => item.segmentId === managed?.currentSegmentId && item.projectId === managed.projectId);
        if (!segment) throw new Error("Selected Session transcript is unavailable");
        return segment;
    }

    registerArtifact(options: RegisterSessionArtifactOptions) {
        return this.store.registerSessionArtifact(this.#selectedTranscript(), options);
    }

    recordLastPlanReview(review: Parameters<NonNullable<Operation["recordLastPlanReview"]>>[0]) {
        const result = this.store.recordLastPlanReview(
            this.#selectedTranscript(),
            review,
            this.execution.lastSavedPlanReview ?? undefined,
        );
        this.execution.lastSavedPlanReview = result;
        return result;
    }

    getLastPlanReview() {
        return this.execution.lastSavedPlanReview;
    }

    async readPlanReviewImages(source: PlanReviewImages) {
        const { sessionImageAttachments } = await import("../image-attachments.ts");
        return sessionImageAttachments.readPlanReview(source, {
            runwieldSessionId: this.runwieldSessionId,
            store: this.store,
        });
    }

    stagePlanAssociation(entry: PlanAssociation) {
        return this.store.recordPlanAssociation(this.#selectedTranscript(), entry);
    }

    getCurrentSegmentKind() {
        return this.#selectedTranscript().kind;
    }
}
