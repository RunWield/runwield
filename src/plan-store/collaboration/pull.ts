import type { PlanResource } from "@runwield/plans/project-plan-catalog";
import { checkoutPlanDocuments } from "@runwield/plans/checkout-plan-documents";
import type { PlanPullIntent, PlanPullTargetOptions } from "@runwield/plans/collaboration-pull";
/** Synchronize a locked Plan under its Project owner. */
import { plans, type PlanId } from "@runwield/plans";
import { projects, type ProjectStoreIdentity } from "@runwield/projects";
import { managedPersonalStoreActive } from "@runwield/plans/managed-project-connection";
import type { PulledPlanRevision } from "@runwield/plans/sharing";
import { PlanNotFoundError } from "@runwield/plans/store";
import {
    canonicalizeStoredPlanName,
    hashPlanBody,
    COLLABORATION_STATE_REMOTE_CANONICAL,
    normalizePlanServerUrl,
} from "@runwield/plans/format";
import { listPlanPackages, withPlanPackageCatalogDiscovery } from "@runwield/plans/package-storage";
import {
    openPendingPullImport,
    retainCollaborationOperationResult,
    type RetainedPulledPlanRevision,
} from "@runwield/plans/collaboration-operation-receipts";
import {
    assertPullServerMatches,
    isMaintainerLinkTarget,
    parseMaintainerPullLink,
    readSharedPlanRevision,
    type PlanPullSource,
} from "@runwield/plans/collaboration-pull";
import { COLLABORATION_LOCK_BYPASS } from "@runwield/plans/collaboration-lock";
import {
    choosePulledCollaborationName,
    saveNewPulledCollaborationPlan,
    updatePlanCollaborationMetadata,
} from "../../plan-store.ts";

import { admitManagedPlanCheckout, pullManagedPlan } from "../managed.ts";
import { bindProjectPlanStore, checkoutPlanIdentity } from "@runwield/plans/project-store-binding";
import { prepareCollaborationPlan as preparePlanWorkflow } from "./operations.ts";
import { prepareWorktreeRegistry } from "@runwield/plans/checkout-worktree-registry";
import {
    assertCompatiblePullSecretRecord,
    ensureProjectSecretStoreIgnored,
    getGlobalSecretStoreLocation,
    getProjectSecretStoreLocation,
    putCompatibleSecretRecord,
    resolveCompatibleSecretRecord,
    secretRecordKey,
} from "../../shared/collaboration/secrets.ts";
import { getCwd } from "../../constants.ts";

/** Additional fields used by the CLI and retained by managed receipts. */
export interface OwnedPlanPullResult extends PulledPlanRevision {
    attrs: PlanAttrs;
    planPath?: string;
    secretImported: boolean;
}

type PlanAttrs = PlanResource["attrs"];

/** The managed wire keeps the historical server hint as a binding assertion for retries. */

export interface PullPlanForRevisionOptions extends PlanPullTargetOptions {
    cwd?: string;
}

/** Resolve the CLI's checkout and name or ID at the collaboration boundary. */
export async function pullPlanForRevision({
    cwd = getCwd(),
    ...intent
}: PullPlanForRevisionOptions): Promise<OwnedPlanPullResult> {
    if (managedPersonalStoreActive()) await admitManagedPlanCheckout(cwd);
    else if (!projects.home.current()) await prepareWorktreeRegistry(cwd);
    const admitted = checkoutPlanIdentity(cwd);
    if (!admitted) throw new Error("Plan pull requires an admitted Project.");
    return await bindPlanPull(bindProjectPlanStore(admitted.projectId, { admitted }), "retained")(intent);
}

export function bindPlanPull(run: ReturnType<typeof bindProjectPlanStore>, mode: "retained" | "write" = "write") {
    return (intent: PlanPullIntent, planId?: PlanId) =>
        run(
            (cwd) =>
                managedPersonalStoreActive()
                    ? pullManagedPlan(cwd, intent, planId)
                    : executeOwnedPlanPull(cwd, intent, planId),
            mode,
        );
}

interface LocalPull {
    planName: string;
    path?: string;
    attrs: PlanAttrs;
    action: "created" | "updated" | "up-to-date";
}

async function secretPaths(cwd: string, projectSecrets: boolean) {
    const globalLocation = getGlobalSecretStoreLocation();
    const projectLocation = await getProjectSecretStoreLocation(cwd);
    return projectSecrets ? [projectLocation, globalLocation] : [globalLocation, projectLocation];
}

function findResourceByPlanId(resources: PlanResource[], planId: string): PlanResource | null {
    const matches = resources.filter((resource) => (resource.planId || resource.attrs.planId) === planId);
    if (matches.length > 1) {
        throw new Error(`Duplicate planId values found for ${planId}; repair plan front matter before continuing.`);
    }
    return matches[0] || null;
}

function findResourceByNameOrId(resources: PlanResource[], target: string): PlanResource | null {
    const matches = resources.filter(
        (resource) =>
            resource.planName === target ||
            resource.name === target ||
            resource.planId === target ||
            resource.attrs?.planId === target,
    );
    if (matches.length > 1) throw new Error(`Multiple Plans matched ${target}; use a unique Plan name or planId.`);
    return matches[0] || null;
}

function hasCompleteRemoteCanonicalMetadata(attrs: PlanAttrs): boolean {
    return (
        attrs.collaborationState === COLLABORATION_STATE_REMOTE_CANONICAL &&
        typeof attrs.collaborationServerUrl === "string" &&
        attrs.collaborationServerUrl.length > 0 &&
        typeof attrs.collaborationSpaceId === "string" &&
        attrs.collaborationSpaceId.length > 0 &&
        typeof attrs.collaborationBodyHash === "string" &&
        attrs.collaborationBodyHash.length > 0
    );
}

/** Check the identity and source carried by an owner's retained pull result. */
export function assertOwnedPlanPullResult(
    options: PlanPullIntent,
    result: RetainedPulledPlanRevision,
    expectedPlanId?: PlanId,
): PlanId {
    const planId = plans.identity.parse(result.attrs.planId);
    if (
        !planId ||
        (result.planId !== undefined && result.planId !== planId) ||
        (expectedPlanId && (expectedPlanId !== planId || options.target !== expectedPlanId))
    )
        throw new Error("The Plan owner returned a different Plan.");
    const serverUrl = normalizePlanServerUrl(result.serverUrl);
    assertPullServerMatches(serverUrl, normalizePlanServerUrl(result.attrs.collaborationServerUrl));
    if (options.planServer !== undefined)
        assertPullServerMatches(normalizePlanServerUrl(options.planServer), serverUrl);
    const link =
        expectedPlanId === undefined && (options.requireSelectedServer || isMaintainerLinkTarget(options.target))
            ? parseMaintainerPullLink(options.target, options.planServer)
            : undefined;
    if (link) assertPullServerMatches(link.serverUrl, serverUrl);
    else if (options.target !== planId && options.target !== result.planName)
        throw new Error("The Plan owner returned a different Plan.");
    if (
        !result.spaceId ||
        result.spaceId !== result.attrs.collaborationSpaceId ||
        (link && result.spaceId !== link.spaceId)
    )
        throw new Error("The Plan owner returned a different Shared Space.");
    return planId;
}

export async function executeOwnedPlanPull(
    cwd: string,
    pullOptions: PlanPullIntent,
    expectedPlanId?: PlanId,
): Promise<OwnedPlanPullResult> {
    const owner = checkoutPlanIdentity(cwd);
    if (!owner) throw new Error("Plan pull requires an admitted Project.");
    const target = pullOptions.target;
    const isUrl = expectedPlanId === undefined && (pullOptions.requireSelectedServer || isMaintainerLinkTarget(target));
    if (expectedPlanId !== undefined && target !== expectedPlanId)
        throw new Error("Managed pull belongs to a different Plan.");
    if (!isUrl && pullOptions.to) throw new Error("--to is only supported when pulling from a maintainer URL.");

    let resolved: PlanPullSource;
    if (isUrl) {
        resolved = parseMaintainerPullLink(target, pullOptions.planServer);
    } else {
        const findResource = expectedPlanId !== undefined ? findResourceByPlanId : findResourceByNameOrId;
        const selected = findResource(await checkoutPlanDocuments.open(cwd).resources(), target);
        if (selected) await preparePlanWorkflow(cwd, selected.planName, expectedPlanId);
        const resource = findResource(await checkoutPlanDocuments.open(cwd).resources(), target);
        if (!resource) {
            if (expectedPlanId !== undefined) throw new PlanNotFoundError(expectedPlanId);
            throw new Error(`Active Plan not found: ${target}`);
        }
        if (resource.attrs.collaborationState !== COLLABORATION_STATE_REMOTE_CANONICAL) {
            throw new Error("Plan is not shared/remote-canonical; use `wld plans share` before pull.");
        }
        const planId = resource.planId || resource.attrs.planId;
        const spaceId = resource.attrs.collaborationSpaceId;
        if (!planId || !spaceId || !resource.attrs.collaborationServerUrl) {
            throw new Error("Shared Plan is missing collaboration metadata; cannot pull.");
        }
        const serverUrl = normalizePlanServerUrl(resource.attrs.collaborationServerUrl);
        if (pullOptions.planServer !== undefined) {
            assertPullServerMatches(normalizePlanServerUrl(pullOptions.planServer), serverUrl);
        }
        const paths = await secretPaths(cwd, Boolean(pullOptions.projectSecrets));
        const found = await resolveCompatibleSecretRecord(paths, planId, spaceId, serverUrl);
        if (!found?.record?.contentKey || !found.record.maintainerCapability) {
            throw new Error(
                "Shared Plan local maintainer secrets are missing; pull with the maintainer URL to import them.",
            );
        }
        resolved = {
            serverUrl,
            spaceId,
            contentKey: found.record.contentKey,
            maintainerCapability: found.record.maintainerCapability,
            expectedPlanId: planId,
        };
    }

    const download = await readSharedPlanRevision(resolved);
    return await withPlanPackageCatalogDiscovery(owner, () =>
        applyPulledRevision(cwd, owner, pullOptions, resolved, download, isUrl),
    );
}

async function applyPulledRevision(
    cwd: string,
    owner: ProjectStoreIdentity,
    options: PlanPullIntent,
    resolved: PlanPullSource,
    download: Awaited<ReturnType<typeof readSharedPlanRevision>>,
    fromLink: boolean,
): Promise<OwnedPlanPullResult> {
    const now = new Date().toISOString();
    const { revision, planPayload } = download;
    const planId = plans.identity.parse(planPayload.planId);
    if (!planId) throw new Error("Remote Plan is missing a durable Plan ID.");
    const resources = await checkoutPlanDocuments.open(cwd).resources();
    const existingById = findResourceByPlanId(resources, planId);
    if (!existingById && !fromLink) throw new PlanNotFoundError(planId);
    const preferredName = fromLink && options.to ? canonicalizeStoredPlanName(options.to).name : undefined;
    let importName = existingById?.planName;
    if (fromLink && !existingById) {
        const catalog = await listPlanPackages(owner, true);
        if (catalog.issues.length) throw new Error(catalog.issues[0].message);
        if (catalog.packages.some((entry) => entry.metadata.planId === planId))
            throw new Error("Restore the archived Plan before pulling its Shared Space.");
        const reservedNames = new Set(catalog.packages.map(({ metadata }) => metadata.name));
        importName = await choosePulledCollaborationName(
            cwd,
            {
                preferredName: options.to,
                title: planPayload.title || String(planPayload.metadata.summary || "shared-plan"),
            },
            reservedNames,
        );
    }
    const pendingImport =
        fromLink && importName
            ? openPendingPullImport(owner, {
                  planId,
                  planName: importName,
                  preferredName,
                  serverUrl: resolved.serverUrl,
                  spaceId: resolved.spaceId,
                  projectSecrets: Boolean(options.projectSecrets),
                  contentKey: resolved.contentKey,
                  maintainerCapability: resolved.maintainerCapability,
              })
            : undefined;
    const pending = pendingImport?.read();
    const resumingImport =
        pending &&
        existingById &&
        (!preferredName || existingById.planName === preferredName) &&
        existingById.attrs.collaborationSyncedAt === pending.syncedAt &&
        existingById.attrs.collaborationRevision === pending.revision &&
        existingById.attrs.collaborationBodyHash === pending.bodyHash
            ? pending
            : undefined;
    if (preferredName && existingById && !resumingImport) {
        throw new Error("--to is only supported for fresh maintainer URL pulls with no matching local Plan.");
    }
    const remoteBodyHash = await hashPlanBody(planPayload.body);
    let local: LocalPull;

    const prepareLinkSecrets = async () => {
        if (!fromLink) return;
        const paths = await secretPaths(cwd, Boolean(options.projectSecrets));
        const importedSecretRecord = {
            planId,
            spaceId: resolved.spaceId,
            serverUrl: resolved.serverUrl,
            contentKey: resolved.contentKey,
            maintainerCapability: resolved.maintainerCapability,
            updatedAt: now,
        };
        await assertCompatiblePullSecretRecord(paths, planId, resolved.spaceId, importedSecretRecord);
        return async () => {
            if (options.projectSecrets) await ensureProjectSecretStoreIgnored(cwd);
            await putCompatibleSecretRecord(paths[0], secretRecordKey(planId, resolved.spaceId), importedSecretRecord);
        };
    };

    if (existingById) {
        const attrs = existingById.attrs || {};
        const planName = existingById.planName || existingById.name;
        const localPlanId = existingById.planId || attrs.planId;
        if (localPlanId !== planPayload.planId) {
            throw new Error(
                "Local Plan planId does not match the remote Plan payload; refusing to overwrite during pull.",
            );
        }
        if (!hasCompleteRemoteCanonicalMetadata(attrs)) {
            throw new Error(
                "Local Plan with the same planId is not a complete remote-canonical collaboration Plan; refusing to overwrite during pull.",
            );
        }
        if (
            !attrs.collaborationServerUrl ||
            normalizePlanServerUrl(attrs.collaborationServerUrl) !== resolved.serverUrl ||
            attrs.collaborationSpaceId !== resolved.spaceId
        ) {
            throw new Error("Local Plan is bound to a different remote Shared Space; refusing to rebind during pull.");
        }
        const localRevision = Number(attrs.collaborationRevision || 0);
        const currentHash = await hashPlanBody(existingById.body || "");
        if (attrs.collaborationBodyHash && currentHash !== attrs.collaborationBodyHash) {
            throw new Error(
                "Local Plan body diverged from the last pulled/pushed collaboration hash; refusing to overwrite.",
            );
        }
        if (resumingImport) {
            const recovered =
                revision.revision === resumingImport.revision
                    ? download
                    : await readSharedPlanRevision({ ...resolved, expectedPlanId: planId }, resumingImport.revision);
            if (
                recovered.planPayload.planId !== planId ||
                (await hashPlanBody(recovered.planPayload.body)) !== currentHash
            )
                throw new Error("Remote body differs from the pending Plan import.");
            const persistLinkSecrets = await prepareLinkSecrets();
            await persistLinkSecrets?.();
            return settlePullImport(
                pulledRevisionResult(
                    recovered,
                    { planName, path: existingById.path, attrs, action: "created" },
                    planId,
                    true,
                ),
                pendingImport,
            );
        }
        if (localRevision > revision.revision) {
            throw new Error("Local collaboration revision is newer than the remote Shared Space.");
        }
        if (localRevision === revision.revision && currentHash !== remoteBodyHash) {
            throw new Error("Remote body differs without a newer revision; refusing to overwrite.");
        }
        const action = currentHash === remoteBodyHash && localRevision === revision.revision ? "up-to-date" : "updated";
        const persistLinkSecrets = await prepareLinkSecrets();
        const updatedAttrs = await updatePlanCollaborationMetadata(
            cwd,
            planName,
            {
                ...planPayload.metadata,
                planId: planPayload.planId,
                collaborationState: COLLABORATION_STATE_REMOTE_CANONICAL,
                collaborationServerUrl: resolved.serverUrl,
                collaborationSpaceId: resolved.spaceId,
                collaborationRevision: revision.revision,
                collaborationSyncedAt: now,
            },
            COLLABORATION_LOCK_BYPASS.pull,
            { body: planPayload.body, expectedPlanId: planId, expectedRevision: existingById.revision },
        );
        await persistLinkSecrets?.();
        local = { planName, path: existingById.path, attrs: updatedAttrs, action };
    } else {
        const persistLinkSecrets = await prepareLinkSecrets();
        pendingImport?.remember({ syncedAt: now, revision: revision.revision, bodyHash: remoteBodyHash });
        if (!importName) throw new Error("The local import destination is unavailable.");
        const created = await saveNewPulledCollaborationPlan(cwd, importName, {
            body: planPayload.body,
            attrs: {
                ...planPayload.metadata,
                planId: planPayload.planId,
                summary:
                    typeof planPayload.metadata.summary === "string" ? planPayload.metadata.summary : planPayload.title,
                collaborationState: COLLABORATION_STATE_REMOTE_CANONICAL,
                collaborationServerUrl: resolved.serverUrl,
                collaborationSpaceId: resolved.spaceId,
                collaborationRevision: revision.revision,
                collaborationBodyHash: remoteBodyHash,
                collaborationSyncedAt: now,
                updatedAt: now,
            },
        });
        await persistLinkSecrets?.();
        local = { planName: created.planName, path: created.path, attrs: created.attrs, action: "created" };
    }

    const result = pulledRevisionResult(download, local, planId, fromLink);
    return local.action === "created" ? settlePullImport(result, pendingImport) : result;
}

function settlePullImport(
    result: OwnedPlanPullResult,
    pending: ReturnType<typeof openPendingPullImport> | undefined,
): OwnedPlanPullResult {
    if (pending?.read()) {
        retainCollaborationOperationResult({ action: "pull", value: result });
        pending.finish();
    }
    return result;
}

function pulledRevisionResult(
    { space, revision, planPayload, comments }: Awaited<ReturnType<typeof readSharedPlanRevision>>,
    local: LocalPull,
    planId: PlanId,
    fromLink: boolean,
): OwnedPlanPullResult {
    const serverUrl = local.attrs.collaborationServerUrl;
    if (!serverUrl) throw new Error("The imported Plan is missing its Plan Server binding.");
    return {
        planId,
        planName: local.planName,
        planPath: local.path,
        title: planPayload.title,
        attrs: local.attrs,
        action: local.action,
        serverUrl,
        spaceId: space.spaceId,
        remoteStatus: space.status || "open",
        expiresAt: space.expiresAt,
        revision: revision.revision,
        comments,
        unreadableCommentCount: comments.filter((comment) => !comment.readable).length,
        secretImported: fromLink,
    };
}
