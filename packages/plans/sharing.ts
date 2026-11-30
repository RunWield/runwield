import type { ProjectId } from "@runwield/projects";
import type { PlanId } from "@runwield/plan-storage-format";
import type { DecryptedReviewCommentPayload, SharedSpaceMetadata } from "./plan-server.ts";

/** The admitted Project whose owner publishes and synchronizes Plans. */
export interface OpenPlanSharingOptions {
    projectId: ProjectId;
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

/** Choose a Plan Server for the initial share. */
export interface SharePlanOptions {
    serverUrl?: string;
}

/** The accepted revision of an existing Shared Space. */
export interface PushedPlanRevision {
    planName: string;
    planId: PlanId;
    serverUrl: string;
    spaceId: string;
    previousRevision: number;
    revision: number;
}

/** Publish and synchronize shared Plans in the bound Project. */
export interface PlanSharing {
    /** Publish using the owner’s default or an override, or return the Plan’s existing share. */
    share(planId: PlanId, options?: SharePlanOptions): Promise<SharedPlan>;
    /** Synchronize an active shared Plan by its exact ID using its saved server. */
    pull(planId: PlanId): Promise<PulledPlanRevision>;
    /** Synchronize or import a Plan from the server in its maintainer link. */
    pullFromLink(maintainerUrl: string, options?: PullPlanFromLinkOptions): Promise<PulledPlanRevision>;
    /** Publish the active Plan's current body as a new revision on its saved server. */
    push(planId: PlanId): Promise<PushedPlanRevision>;
}
