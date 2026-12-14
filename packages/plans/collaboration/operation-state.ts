import { checkoutPlanDocuments } from "@runwield/plans/checkout-plan-documents";
import type { CollaborationIntent } from "@runwield/plans/collaboration-operation-receipts";
/** Private recovery for local collaboration effects after an external response has been accepted. */
import { currentPackageProject } from "@runwield/plans/project-workflow-scope";
import { plans, type PlanId } from "@runwield/plans";
import { hashPlanBody, normalizeCollaborationFrontMatter, normalizePlanServerUrl } from "@runwield/plans/format";
import { StalePlanWriteError } from "@runwield/plans/store";
import { COLLABORATION_LOCK_BYPASS } from "@runwield/plans/collaboration-lock";

import { packageWorkflowLocks } from "@runwield/plans/lifecycle-metadata";
import { operationDigest } from "@runwield/plans/operation-receipts";
import {
    inspectCollaborationMutation,
    openPendingUnshareCleanup,
    retainCollaborationOperationResult,
    type CollaborationMutation,
    type CollaborationResult,
    type PushedPlanRevision,
    type UnsharedPlan,
} from "@runwield/plans/collaboration-operation-receipts";

export function assertRetainedUnshareResult(value: UnsharedPlan, expectedPlanId: PlanId): void {
    if (
        !value ||
        Object.keys(value).sort().join(",") !==
            "alreadyDeleted,deletedSecretCount,localMetadataCleared,planId,planName,revision,serverUrl,spaceId" ||
        value.planId !== expectedPlanId ||
        typeof value.planName !== "string" ||
        !value.planName ||
        typeof value.spaceId !== "string" ||
        !value.spaceId ||
        value.serverUrl !== normalizePlanServerUrl(value.serverUrl) ||
        !Number.isSafeInteger(value.revision) ||
        value.revision <= 0 ||
        typeof value.alreadyDeleted !== "boolean" ||
        !Number.isSafeInteger(value.deletedSecretCount) ||
        value.deletedSecretCount < 0 ||
        value.localMetadataCleared !== true
    )
        throw new Error("The Plan owner returned a different unshare.");
    const server = new URL(value.serverUrl);
    if (server.username || server.password) throw new Error("Invalid unshare result server.");
}

async function settleRetainedUnshareMutation(
    cwd: string,
    pending: CollaborationMutation,
    planId: PlanId,
    confirmation: string | undefined,
) {
    if (pending.result.action !== "unshare" || pending.planId !== planId || pending.beforeAttrs.planId !== planId)
        throw new Error("Collaboration recovery Plan changed ownership.");
    const value = pending.result.value;
    assertRetainedUnshareResult(value, planId);
    const before = normalizeCollaborationFrontMatter(pending.beforeAttrs);
    if (before.collaborationServerUrl !== value.serverUrl || before.collaborationSpaceId !== value.spaceId)
        throw new Error("Retained unshare does not match the saved Shared Space.");
    const originalBinding = operationDigest(JSON.stringify(before));
    const owner = currentPackageProject();
    if (!owner) throw new Error("Collaboration recovery requires the admitted Plan owner.");
    const { clearPlanCollaborationMetadata } = await import("../checkout-plan-mutations.ts");
    await packageWorkflowLocks([{ planId }], async () => {
        const current = await checkoutPlanDocuments.open(cwd).evidenceById(planId);
        if (current.planId !== planId || current.attrs.planId !== planId)
            throw new Error("Collaboration recovery Plan changed ownership.");
        const observed = normalizeCollaborationFrontMatter(current.attrs);
        // A verified removal can finish after the old metadata was cleared or a new share replaced it.
        if (operationDigest(JSON.stringify(observed)) === originalBinding)
            await clearPlanCollaborationMetadata(cwd, current.name, COLLABORATION_LOCK_BYPASS.unshare, {
                updatedAt: pending.updates.updatedAt,
            });
        const cleanup = openPendingUnshareCleanup(owner, planId);
        const queued = cleanup.read();
        if (
            queued &&
            queued.binding === originalBinding &&
            queued.updatedAt === pending.updates.updatedAt &&
            (confirmation === undefined || queued.confirmation === confirmation) &&
            queued.result.spaceId === value.spaceId &&
            queued.result.serverUrl === value.serverUrl &&
            queued.result.revision === value.revision &&
            queued.result.alreadyDeleted === value.alreadyDeleted
        )
            cleanup.finish();
    });
}
export async function assertRetainedPushResult(
    value: PushedPlanRevision,
    expectedPlanId: PlanId | undefined,
    pending: CollaborationMutation | undefined,
    expectedServer?: string,
): Promise<PlanId> {
    const { assertOwnedPlanPushResult } = await import("./push.ts");
    const planId = plans.identity.parse(value?.planId);
    if (!planId) throw new Error("Plan push requires a durable Plan ID.");
    if (pending) {
        const { collaborationServerUrl: serverUrl, collaborationSpaceId: spaceId } = pending.beforeAttrs;
        if (
            pending.action !== "push" ||
            pending.result.action !== "push" ||
            pending.planId !== planId ||
            operationDigest(JSON.stringify(pending.result.value)) !== operationDigest(JSON.stringify(value)) ||
            !serverUrl ||
            !spaceId ||
            Number(pending.beforeAttrs.collaborationRevision) !== value.previousRevision ||
            Number(pending.updates.collaborationRevision) !== value.revision ||
            pending.updates.collaborationSpaceId !== spaceId ||
            !pending.updates.collaborationServerUrl ||
            normalizePlanServerUrl(pending.updates.collaborationServerUrl) !== normalizePlanServerUrl(serverUrl)
        )
            throw new Error("Retained push does not match the saved Shared Space.");
        assertOwnedPlanPushResult(value, expectedPlanId ?? planId, { serverUrl, spaceId });
    } else {
        assertOwnedPlanPushResult(value, expectedPlanId ?? planId);
    }
    if (expectedServer !== undefined && normalizePlanServerUrl(expectedServer) !== value.serverUrl)
        throw new Error("Retained push belongs to a different Plan Server.");
    return planId;
}

/** Record the uploaded snapshot while keeping the owner's current Plan body. */
export async function settleOwnedPushMutation(cwd: string, pending: CollaborationMutation): Promise<void> {
    if (pending.action !== "push" || pending.result.action !== "push") throw new Error("Collaboration action changed.");
    await assertRetainedPushResult(pending.result.value, undefined, pending);
    const updates = normalizeCollaborationFrontMatter(pending.updates);
    if (updates.collaborationBodyHash !== (await hashPlanBody(pending.body ?? pending.beforeBody)))
        throw new Error("Retained push does not match the uploaded Plan body.");
    const before = operationDigest(JSON.stringify(normalizeCollaborationFrontMatter(pending.beforeAttrs)));
    const desired = operationDigest(JSON.stringify(updates));
    const { updatePlanCollaborationMetadata } = await import("../checkout-plan-mutations.ts");
    for (let retry = 0; ; retry++) {
        const current = await checkoutPlanDocuments.open(cwd).evidenceById(pending.planId);
        if (current.planId !== pending.planId || current.attrs.planId !== pending.planId)
            throw new Error("Collaboration recovery Plan changed ownership.");
        const observed = operationDigest(JSON.stringify(normalizeCollaborationFrontMatter(current.attrs)));
        if (observed === desired) return;
        if (observed !== before) throw new Error("The saved Shared Space changed after the push was accepted.");
        try {
            await updatePlanCollaborationMetadata(
                cwd,
                current.name,
                { ...updates, updatedAt: pending.updates.updatedAt },
                COLLABORATION_LOCK_BYPASS.push,
                { expectedPlanId: pending.planId, expectedRevision: current.revision },
            );
            return;
        } catch (error) {
            if (!(error instanceof StalePlanWriteError) || retry >= 2) throw error;
        }
    }
}

export async function recoverCollaborationMutation(
    cwd: string,
    directory: string,
    operationId: string,
    intent: CollaborationIntent,
    expectedPlanId?: PlanId,
    replayShareServer?: string,
): Promise<CollaborationResult | undefined> {
    const pending = inspectCollaborationMutation(directory, operationId);
    if (!pending) return undefined;
    if (pending.action !== intent.action || pending.result.action !== intent.action)
        throw new Error("Collaboration action changed.");
    if (intent.action === "share" && pending.result.action === "share") {
        const planId = plans.identity.parse(pending.planId);
        const expected = expectedPlanId ?? intent.options.planId;
        if (!planId || (expected !== undefined && planId !== expected))
            throw new Error("Collaboration recovery Plan changed ownership.");
        const { assertOwnedPlanShareResult } = await import("./sharing.ts");
        assertOwnedPlanShareResult(
            pending.result.value,
            planId,
            replayShareServer ?? (intent.options.planId === undefined ? undefined : intent.options.planServer),
        );
    }
    if (intent.action === "push" && pending.result.action === "push") {
        const planId = expectedPlanId ?? intent.options.planId;
        if (planId !== undefined && pending.planId !== planId)
            throw new Error("Collaboration recovery Plan changed ownership.");
        if (
            intent.options.planServer !== undefined &&
            normalizePlanServerUrl(intent.options.planServer) !== pending.result.value.serverUrl
        )
            throw new Error("Retained push belongs to a different Plan Server.");
        await settleOwnedPushMutation(cwd, pending);
        retainCollaborationOperationResult(pending.result);
        return pending.result;
    }
    if (intent.action === "unshare" && expectedPlanId !== undefined) {
        await settleRetainedUnshareMutation(cwd, pending, expectedPlanId, intent.options.confirmation);
        retainCollaborationOperationResult(pending.result);
        return pending.result;
    }
    const byId =
        pending.action === "share" ? await checkoutPlanDocuments.open(cwd).evidenceById(pending.planId) : undefined;
    const current = byId ?? (await checkoutPlanDocuments.open(cwd).load(pending.planName));
    if (!current || current.attrs.planId !== pending.planId)
        throw new Error("Collaboration recovery Plan changed ownership.");
    const before = operationDigest(JSON.stringify(normalizeCollaborationFrontMatter(pending.beforeAttrs)));
    const desired = operationDigest(
        JSON.stringify(normalizeCollaborationFrontMatter(pending.action === "unshare" ? {} : pending.updates)),
    );
    const observed = operationDigest(JSON.stringify(normalizeCollaborationFrontMatter(current.attrs)));
    if (
        ![before, desired].includes(observed) ||
        ![pending.beforeBody, pending.body ?? pending.beforeBody].includes(current.body)
    )
        throw new Error("New Plan edits prevent replaying an older collaboration effect.");
    if (observed !== desired || current.body !== (pending.body ?? pending.beforeBody)) {
        const { updatePlanCollaborationMetadata, clearPlanCollaborationMetadata } =
            await import("../checkout-plan-mutations.ts");
        if (pending.action === "unshare")
            await clearPlanCollaborationMetadata(cwd, pending.planName, COLLABORATION_LOCK_BYPASS.unshare, {
                updatedAt: pending.updates.updatedAt,
            });
        else
            await updatePlanCollaborationMetadata(
                cwd,
                byId?.name ?? pending.planName,
                pending.updates,
                COLLABORATION_LOCK_BYPASS[pending.action],
                { body: pending.body, expectedPlanId: byId?.planId },
            );
    }
    retainCollaborationOperationResult(pending.result);
    return pending.result;
}
