import type { ProjectId } from "@runwield/projects";
import type { PlanId } from "@runwield/plan-storage-format";
import type { DecryptedReviewCommentPayload, SharedSpaceMetadata } from "./plan-server.ts";

/** The admitted Project and the Plan Server chosen by the client. */
export interface OpenPlanSharingOptions {
    projectId: ProjectId;
    serverUrl: string;
}

/** The remote binding recorded by the Plan owner after sharing. */
export interface SharedPlan {
    planName: string;
    planId: PlanId;
    serverUrl: string;
    spaceId: string;
    revision: number;
    expiresAt?: string;
    /** Secret links are available for shares that grant access through capabilities. */
    links?: SharedPlanLinks;
}

/** Capability links granted to the Share owner. */
export interface SharedPlanLinks {
    reviewerUrl: string;
    maintainerUrl?: string;
}

/** The local view of a review comment, including unreadable comments. */
export interface PullReviewComment {
    id: string;
    createdAt: string;
    resolved: boolean;
    readable: boolean;
    displayName?: string;
    body?: string;
    type?: DecryptedReviewCommentPayload["type"];
    originalText?: string;
    anchor?: DecryptedReviewCommentPayload["anchor"];
    error?: string;
}

/** The remote revision and local Plan state returned after a pull. */
export interface PulledPlanRevision {
    planName: string;
    planId: PlanId;
    title: string;
    action: "created" | "updated" | "up-to-date";
    serverUrl: string;
    spaceId: string;
    remoteStatus: NonNullable<SharedSpaceMetadata["status"]>;
    expiresAt?: string;
    revision: number;
    comments: PullReviewComment[];
    unreadableCommentCount: number;
}

/** Choose the local name when importing a Shared Space for the first time. */
export interface PullPlanFromLinkOptions {
    preferredName?: string;
}

/** Publish and synchronize shared Plans in the bound Project and Plan Server. */
export interface PlanSharing {
    /** Publish the Plan or return its existing binding on the selected server. */
    share(planId: PlanId): Promise<SharedPlan>;
    /** Synchronize the latest revision and review comments for an active shared Plan by its exact ID. */
    pull(planId: PlanId): Promise<PulledPlanRevision>;
    /** Synchronize or import a Plan from a maintainer link for the selected Plan Server. */
    pullFromLink(maintainerUrl: string, options?: PullPlanFromLinkOptions): Promise<PulledPlanRevision>;
}
