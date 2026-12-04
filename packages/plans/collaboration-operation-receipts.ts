import type { PlanPullIntent } from "./collaboration-pull.ts";
import type { PlanPushIntent } from "./collaboration-push.ts";
import type { PlanUnshareIntent } from "./collaboration-unshare.ts";
import type { PlanShareIntent } from "./sharing.ts";
/** Owner-private sidecars for managed Plan collaboration and its recovery. */
import { existsSync, readFileSync, unlinkSync } from "node:fs";
import { syncParentDirectory, writeJsonAtomically } from "@runwield/resources/fs";
import type { ProjectStoreIdentity } from "@runwield/projects";
import {
    currentOperationReceiptResultPath,
    inspectOperationReceipt,
    operationDigest,
    operationHash,
    planOperationReceiptDirectory,
    operationReceiptResultPath,
} from "./operation-receipts.ts";
import type { PlanFrontMatter } from "./document.ts";
import type { PlanId } from "@runwield/plan-storage-format";
import type { PulledPlanRevision } from "./sharing.ts";
import type { UnshareSecretRecord } from "./collaboration-unshare.ts";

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

/** The retained pull result also has fields used by the CLI and preexisting receipts. */
export interface RetainedPulledPlanRevision extends Omit<PulledPlanRevision, "planId"> {
    planId?: PulledPlanRevision["planId"];
    attrs: PlanFrontMatter;
    planPath?: string;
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

export type LegacyUnshareRecovery = { status: "completed"; value: UnsharedPlan } | { status: "retired" | "uncertain" };

interface PendingUnshareCleanup {
    binding: string;
    confirmation: string;
    updatedAt: string;
    result: Omit<UnsharedPlan, "deletedSecretCount" | "localMetadataCleared">;
    secrets: UnshareSecretRecord[];
}

/** Remember verified remote deletion before clearing local collaboration state. Hold the Plan's mutation lock. */
export function openPendingUnshareCleanup(owner: ProjectStoreIdentity, planId: PlanId) {
    const directory = planOperationReceiptDirectory(owner);
    const path = operationReceiptResultPath(directory, operationHash(planId), "collaboration-unshare-cleanups");
    return {
        read(): PendingUnshareCleanup | undefined {
            if (!existsSync(path)) return undefined;
            const pending: PendingUnshareCleanup = JSON.parse(readFileSync(path, "utf8"));
            if (pending.result.planId !== planId) throw new Error("Pending unshare belongs to a different Plan.");
            return pending;
        },
        remember(cleanup: PendingUnshareCleanup): void {
            writeJsonAtomically(path, cleanup);
        },
        finish(): void {
            unlinkSync(path);
            syncParentDirectory(path);
        },
    };
}

/** The result of a collaboration command before receipt settlement. */
export type CollaborationResult =
    | { action: "share"; value: SharedPlanReviewLink }
    | { action: "push"; value: PushedPlanRevision }
    | { action: "pull"; value: RetainedPulledPlanRevision }
    | { action: "unshare"; value: UnsharedPlan };

interface PullImportIntent {
    planId: string;
    planName: string;
    preferredName?: string;
    serverUrl: string;
    spaceId: string;
    projectSecrets: boolean;
    contentKey: string;
    maintainerCapability: string;
}

interface PullImportCommit {
    syncedAt: string;
    revision: number;
    bodyHash: string;
}

interface PendingPullImport extends PullImportCommit {
    intentDigest: string;
}

/** Recover an import that committed its Plan before finishing the secret write. Hold the Project catalog lock. */
export function openPendingPullImport(owner: ProjectStoreIdentity, intent: PullImportIntent) {
    const directory = planOperationReceiptDirectory(owner);
    const key = operationHash(intent.planId);
    const intentDigest = operationDigest(JSON.stringify(intent));
    const path = operationReceiptResultPath(directory, key, "collaboration-pull-imports");
    const read = (): PendingPullImport | undefined => {
        const pending: PendingPullImport | undefined = existsSync(path)
            ? JSON.parse(readFileSync(path, "utf8"))
            : undefined;
        return pending?.intentDigest === intentDigest ? pending : undefined;
    };
    return {
        read,
        remember(commit: PullImportCommit) {
            writeJsonAtomically(path, { intentDigest, ...commit } satisfies PendingPullImport);
        },
        finish() {
            if (!read()) return;
            unlinkSync(path);
            syncParentDirectory(path);
        },
    };
}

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

export type CollaborationOperationResult = CollaborationResult | GoneShareOperationResult;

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
    requestDigest?: string,
): CollaborationOperationResult {
    if (inspectOperationReceipt(directory, operationId, projectId, requestDigest).status !== "completed")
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
/** Record whether a remote request or verified cleanup could have produced an effect. */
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

export type CollaborationIntent =
    | { action: "share"; options: PlanShareIntent }
    | { action: "push"; options: PlanPushIntent }
    | { action: "pull"; options: PlanPullIntent }
    | { action: "unshare"; options: PlanUnshareIntent };
