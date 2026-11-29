/** Owner-private sidecars for managed Plan collaboration and its recovery. */
import { existsSync, readFileSync } from "node:fs";
import { writeJsonAtomically } from "@runwield/resources/fs";
import {
    currentOperationReceiptResultPath,
    inspectOperationReceipt,
    operationReceiptResultPath,
} from "./operation-receipts.ts";
import type { PlanFrontMatter } from "./document.ts";
import type { DecryptedReviewCommentPayload } from "./plan-server.ts";

/** Links and metadata for a published Shared Space. */
export interface SharedPlanReviewLink {
    planName: string;
    planId: string;
    reviewerUrl: string;
    maintainerUrl: string;
    serverUrl: string;
    spaceId: string;
    revision: number;
    expiresAt?: string;
    reused: boolean;
}

/** The accepted remote revision after a push. */
export interface PushedPlanRevision {
    planName: string;
    planId: string;
    serverUrl: string;
    spaceId: string;
    previousRevision: number;
    revision: number;
    reviewerUrl: string;
}

/** The local view of a review comment, including unreadable comments. */
export interface PullReviewComment {
    id: string;
    createdAt: string;
    resolved: boolean;
    readable: boolean;
    displayName?: string;
    body?: string;
    type?: string;
    originalText?: string;
    anchor?: DecryptedReviewCommentPayload["anchor"];
    error?: string;
}

/** The remote revision and local Plan state returned after a pull. */
export interface PulledPlanRevision {
    planName: string;
    planPath?: string;
    title: string;
    attrs: PlanFrontMatter;
    action: "created" | "updated" | "up-to-date";
    serverUrl: string;
    spaceId: string;
    remoteStatus: string;
    expiresAt?: string;
    revision: number;
    comments: PullReviewComment[];
    unreadableCommentCount: number;
    secretImported: boolean;
}

/** The deleted remote space and cleared local collaboration state. */
export interface UnsharedPlan {
    planName: string;
    planId: string;
    serverUrl: string;
    spaceId: string;
    revision: number;
    alreadyDeleted: boolean;
    deletedSecretCount: number;
    localMetadataCleared: true;
}

/** The result of a collaboration command before receipt settlement. */
export type CollaborationResult =
    | { action: "share"; value: SharedPlanReviewLink }
    | { action: "push"; value: PushedPlanRevision }
    | { action: "pull"; value: PulledPlanRevision }
    | { action: "unshare"; value: UnsharedPlan };

/** The accepted remote result and the Plan edit to finish locally on recovery. */
export interface CollaborationMutation {
    action: "share" | "push" | "unshare";
    planName: string;
    planId: string;
    beforeBody: string;
    beforeAttrs: PlanFrontMatter;
    updates: Partial<PlanFrontMatter>;
    body?: string;
    result: CollaborationResult;
}

/** A share receipt settled by the Plan Server's durable deletion or expiry record. */
interface GoneShareOperationResult {
    action: "share-gone";
    value: { planId: string };
}

interface RetainedGoneShareOperationResult extends GoneShareOperationResult {
    requestId: string;
}

type RetainedCollaborationOperationResult = CollaborationResult | RetainedGoneShareOperationResult;

/** Save the result beside the active owner receipt before completing it. */
export function retainCollaborationOperationResult(result: RetainedCollaborationOperationResult): void {
    const path = currentOperationReceiptResultPath("collaboration-results");
    if (!path) return;
    writeJsonAtomically(path, result);
}
/** Keep the request identity on the owner so a retry can settle its exact local attempt. */
export function retainGoneShareOperationResult(planId: string, requestId: string): void {
    retainCollaborationOperationResult({ action: "share-gone", value: { planId }, requestId });
}

/** Inspect retained evidence during recovery, including a deleted share’s request ID. */
export function inspectCollaborationOperationResult(
    directory: string,
    operationId: string,
): RetainedCollaborationOperationResult | undefined {
    if (!/^[a-f0-9-]{36}$/.test(operationId)) throw new Error("Invalid collaboration operation identity.");
    const path = operationReceiptResultPath(directory, operationId, "collaboration-results");
    return existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : undefined;
}
/** Read a completed Project operation’s result and omit private settlement data. */
export function readCollaborationOperationResult(
    directory: string,
    operationId: string,
    projectId: string,
): CollaborationResult | GoneShareOperationResult {
    if (inspectOperationReceipt(directory, operationId, projectId).status !== "completed")
        throw new Error("Collaboration operation has not completed.");
    const result = inspectCollaborationOperationResult(directory, operationId);
    if (!result) throw new Error("Collaboration result is unavailable.");
    if (result.action === "share-gone") return { action: result.action, value: result.value };
    return result;
}

interface CollaborationEffectState {
    started: boolean;
    replayableShare?: boolean;
    mutation?: CollaborationMutation;
}
function collaborationEffectPath(directory: string, operationId: string): string {
    if (!/^[a-f0-9-]{36}$/.test(operationId)) throw new Error("Invalid collaboration effect identity.");
    const path = operationReceiptResultPath(directory, operationId, "collaboration-effects");
    return path;
}
/** Record whether a remote request could have produced an effect. */
export function markCollaborationNetworkEffect(started = true): void {
    const path = currentOperationReceiptResultPath("collaboration-effects");
    if (path)
        writeJsonAtomically(path, {
            started,
        } satisfies CollaborationEffectState);
}
/** Record a share request that can be retried with the same request ID. */
export function markReplayableShareNetworkEffect(): void {
    const path = currentOperationReceiptResultPath("collaboration-effects");
    if (path) writeJsonAtomically(path, { started: true, replayableShare: true } satisfies CollaborationEffectState);
}
/** Save the accepted remote effect before applying its local Plan edit. */
export function retainCollaborationMutation(mutation: CollaborationMutation): void {
    const path = currentOperationReceiptResultPath("collaboration-effects");
    if (path)
        writeJsonAtomically(path, {
            started: true,
            mutation,
        } satisfies CollaborationEffectState);
}
function collaborationEffect(directory: string, operationId: string): CollaborationEffectState {
    const path = collaborationEffectPath(directory, operationId);
    return existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : { started: false };
}
/** Check whether sending the remote request again could duplicate its effect. */
export function collaborationNetworkEffectBlocksRetry(directory: string, operationId: string): boolean {
    const { started, replayableShare } = collaborationEffect(directory, operationId);
    return started && !replayableShare;
}
/** Check whether recovery needs evidence for a dispatched remote request. */
export function collaborationNetworkEffectStarted(directory: string, operationId: string): boolean {
    return collaborationEffect(directory, operationId).started;
}
/** Read any local Plan edit left to reconcile after an accepted remote response. */
export function inspectCollaborationMutation(
    directory: string,
    operationId: string,
): CollaborationMutation | undefined {
    return collaborationEffect(directory, operationId).mutation;
}
