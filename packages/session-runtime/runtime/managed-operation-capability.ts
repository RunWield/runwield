import type { FileActivationProof, LocalFileSessionStore } from "@runwield/session-runtime/persistence";
import type { PlanAssociation } from "../plan-association.ts";

interface ManagedOperationCapabilityOptions {
    runtimeSessionId: string;
    runwieldSessionId: string;
    operationId: string;
    proof: FileActivationProof;
    sessionStore: LocalFileSessionStore;
}

export class ManagedOperationCapability {
    readonly runtimeSessionId: string;
    readonly runwieldSessionId: string;
    readonly operationId: string;

    constructor(options: ManagedOperationCapabilityOptions) {
        this.runtimeSessionId = options.runtimeSessionId;
        this.runwieldSessionId = options.runwieldSessionId;
        this.operationId = options.operationId;
        this.#proof = options.proof;
        this.#sessionStore = options.sessionStore;
    }

    #proof: FileActivationProof;
    readonly #sessionStore: LocalFileSessionStore;
    #settled = false;
    readonly #abortController = new AbortController();

    get proof() {
        return this.#proof;
    }

    get settled() {
        return this.#settled;
    }

    get signal() {
        return this.#abortController.signal;
    }

    cancel() {
        this.assertLive();
        this.#abortController.abort();
    }

    registerArtifact(options: import("@runwield/session-runtime/persistence").RegisterSessionArtifactOptions) {
        this.assertLive();
        return this.#sessionStore.registerSessionArtifact(this.#proof, options);
    }

    recordLastPlanReview(
        review: Pick<
            import("@runwield/session-runtime/persistence").LastPlanReviewReference,
            | "planId"
            | "planName"
            | "planningAgentName"
            | "submission"
            | "handledOperationId"
            | "workspaceSubmission"
            | "approvalImages"
        >,
    ) {
        this.assertLive();
        return this.#sessionStore.recordLastPlanReview(this.#proof, review);
    }

    getLastPlanReview() {
        this.assertLive();
        return this.#sessionStore.getLastPlanReview(this.runwieldSessionId, this.#proof.projectId);
    }

    async readPlanReviewImages(source: import("@runwield/session-runtime/persistence").PlanReviewImages) {
        this.assertLive();
        const { readPlanReviewImages } = await import("../../../src/shared/session/image-attachments.ts");
        return readPlanReviewImages(source, {
            runwieldSessionId: this.runwieldSessionId,
            store: this.#sessionStore,
        });
    }

    stagePlanAssociation(entry: PlanAssociation) {
        this.assertLive();
        return this.#sessionStore.stagePlanAssociation(this.#proof, entry);
    }

    getCurrentSegmentKind() {
        this.assertLive();
        return this.#sessionStore.getCurrentSessionSegment(this.runwieldSessionId)?.kind || "session";
    }

    updateProof(proof: FileActivationProof) {
        this.assertLive();
        if (proof.runwieldSessionId !== this.runwieldSessionId || proof.operationId !== this.operationId) {
            throw new Error("Managed operation proof does not match capability");
        }
        this.#proof = proof;
    }

    assertLive() {
        if (this.#settled) throw new Error("Managed operation capability is settled");
    }

    settle() {
        this.#settled = true;
    }
}
