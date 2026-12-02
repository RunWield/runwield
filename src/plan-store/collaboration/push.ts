/** Publish a shared Plan revision under its Project owner. */
import { plans, type PlanId } from "@runwield/plans";
import { projects } from "@runwield/projects";
import {
    type CollaborationMutation,
    type PushedPlanRevision as OwnedPlanPushResult,
    markCollaborationNetworkEffect,
    retainCollaborationMutation,
} from "@runwield/plans/collaboration-operation-receipts";
import { PlanServerPushConflictError, prepareSharedPlanPush } from "@runwield/plans/collaboration-push";
import { COLLABORATION_STATE_REMOTE_CANONICAL, normalizePlanServerUrl } from "@runwield/plans/format";
import { managedPersonalStoreActive } from "@runwield/plans/managed-project-connection";
import {
    buildCollaborationUrl,
    parseCollaborationUrl,
    redactSecrets,
    REVIEWER_SCOPE,
} from "@runwield/plans/plan-server";
import { PlanPushServerMismatchError } from "@runwield/plans/project-store-wire";
import { PlanNotFoundError } from "@runwield/plans/store";
import { CLI_BIN, getCwd } from "../../constants.ts";
import type { PlanListEntry } from "../../plan-store.ts";
import {
    getGlobalSecretStoreLocation,
    getProjectSecretStoreLocation,
    resolveCompatibleSecretRecord,
} from "../../shared/collaboration/secrets.ts";
import { prepareWorktreeRegistry } from "../worktree-identities.ts";
import { admitManagedPlanCheckout, pushManagedPlan } from "../managed.ts";
import { bindProjectPlanStore, checkoutPlanIdentity } from "@runwield/plans/project-store-binding";
import { listPlans, listPlanResources } from "../queries.ts";
import { collaborationPlanLocation, prepareCollaborationPlan } from "./operations.ts";

export interface PushPlanRevisionOptions {
    cwd?: string;
    target: string;
    planServer?: string;
    projectSecrets?: boolean;
}

export type PlanPushIntent =
    | (Omit<PushPlanRevisionOptions, "cwd"> & { planId?: never })
    | { planId: PlanId; target?: never; planServer?: never; projectSecrets?: never };

async function secretPaths(cwd: string, projectSecrets: boolean) {
    const globalLocation = getGlobalSecretStoreLocation();
    const projectLocation = await getProjectSecretStoreLocation(cwd);
    return projectSecrets ? [projectLocation, globalLocation] : [globalLocation, projectLocation];
}

/** Bind the push to the Project owner for both entry points. */
export function bindPlanPush(run: ReturnType<typeof bindProjectPlanStore>, mode: "retained" | "write" = "write") {
    return (intent: PlanPushIntent) =>
        run(
            (cwd) => (managedPersonalStoreActive() ? pushManagedPlan(cwd, intent) : executeOwnedPlanPush(cwd, intent)),
            mode,
        );
}

/** Resolve the CLI's checkout before pushing through the same owner as the public API. */
export async function pushPlanRevision({
    cwd = getCwd(),
    ...intent
}: PushPlanRevisionOptions): Promise<OwnedPlanPushResult> {
    if (managedPersonalStoreActive()) await admitManagedPlanCheckout(cwd);
    else if (!projects.home.current()) await prepareWorktreeRegistry(cwd);
    const admitted = checkoutPlanIdentity(cwd);
    if (!admitted) throw new Error("Plan push requires an admitted Project.");
    return await bindPlanPush(bindProjectPlanStore(admitted.projectId, { admitted }), "retained")(intent);
}

interface PlanPushSource {
    serverUrl: string;
    spaceId: string;
}

function pushServerUrl(value: string): string {
    let normalized: string;
    try {
        normalized = normalizePlanServerUrl(value);
    } catch {
        throw new Error("Invalid Plan Server URL.");
    }
    const url = new URL(normalized);
    if (url.username || url.password) throw new Error("Plan Server URL must not include credentials.");
    return normalized;
}

/** Validate the owner's accepted revision before returning any of its fields. */
export function assertOwnedPlanPushResult(
    result: OwnedPlanPushResult,
    expectedPlanId: PlanId,
    expectedSource?: PlanPushSource,
): void {
    if (result.planId !== expectedPlanId) throw new Error("The Plan owner returned a different Plan.");
    const serverUrl = pushServerUrl(result.serverUrl);
    if (expectedSource !== undefined && serverUrl !== pushServerUrl(expectedSource.serverUrl))
        throw new Error("The Plan owner returned a push for a different Plan Server.");
    if (!result.spaceId || (expectedSource !== undefined && result.spaceId !== expectedSource.spaceId))
        throw new Error("The Plan owner returned a different Shared Space.");
    if (
        !Number.isSafeInteger(result.previousRevision) ||
        result.previousRevision < 1 ||
        !Number.isSafeInteger(result.revision) ||
        result.revision !== result.previousRevision + 1
    )
        throw new Error("The Plan owner returned an invalid push revision.");
    if (!result.reviewerUrl) return;
    try {
        const link = parseCollaborationUrl(result.reviewerUrl);
        if (link.serverUrl === serverUrl && link.spaceId === result.spaceId && link.role === REVIEWER_SCOPE) return;
    } catch {
        // The supplied URL contains credentials. Report only that its binding does not match.
    }
    throw new Error("The Plan owner returned a reviewer link for a different binding.");
}

function selectActivePushPlan<T extends Pick<PlanListEntry, "name" | "attrs">>(
    entries: T[],
    intent: PlanPushIntent,
    planId?: PlanId,
): T {
    const matches = entries.filter(({ name, attrs }) =>
        planId !== undefined ? attrs.planId === planId : name === intent.target || attrs.planId === intent.target,
    );
    if (matches.length > 1) {
        if (planId !== undefined)
            throw new Error(`Duplicate planId values found for ${planId}; repair plan front matter before continuing.`);
        throw new Error(`Multiple Plans matched ${intent.target}; use a unique Plan name or planId.`);
    }
    if (matches.length === 0) {
        if (planId !== undefined) throw new PlanNotFoundError(planId);
        throw new Error(`Active Plan not found: ${intent.target}`);
    }
    return matches[0];
}

/** Publish the selected owner's current Plan bytes to its saved Shared Space. */
export async function executeOwnedPlanPush(
    cwd: string,
    intent: PlanPushIntent,
    expectedPlanId?: PlanId,
    expectedServer?: string,
): Promise<OwnedPlanPushResult> {
    if (!checkoutPlanIdentity(cwd)) throw new Error("Plan push requires an admitted Project.");
    if (intent.planId !== undefined) {
        if (
            !plans.identity.isValid(intent.planId) ||
            intent.target !== undefined ||
            intent.planServer !== undefined ||
            intent.projectSecrets !== undefined
        )
            throw new Error("Plan push requires a durable Plan ID.");
        if (expectedPlanId !== undefined && intent.planId !== expectedPlanId)
            throw new Error("Managed push belongs to a different Plan.");
    }
    const boundId = expectedPlanId ?? intent.planId;
    const selected = selectActivePushPlan(await listPlans(cwd), intent, boundId);
    await prepareCollaborationPlan(cwd, selected.name, boundId);
    await collaborationPlanLocation(cwd, selected.name);
    const resource = selectActivePushPlan(await listPlanResources(cwd), intent, boundId);
    const selectedId = plans.identity.parse(selected.attrs.planId);
    if (selectedId !== undefined && resource.attrs.planId !== selectedId) throw new PlanNotFoundError(selectedId);
    const { attrs, body, planName } = resource;
    const {
        collaborationServerUrl,
        collaborationSpaceId: spaceId,
        collaborationRevision,
        collaborationBodyHash,
    } = attrs;
    const localRevision = Number(collaborationRevision);
    if (
        attrs.collaborationState !== COLLABORATION_STATE_REMOTE_CANONICAL ||
        !collaborationServerUrl ||
        !spaceId ||
        !Number.isSafeInteger(localRevision) ||
        localRevision < 1 ||
        localRevision >= Number.MAX_SAFE_INTEGER ||
        !collaborationBodyHash
    ) {
        throw new Error(
            "Plan is not a complete shared remote-canonical Plan; run `wld plans share` or `wld plans pull` first.",
        );
    }
    const planId = plans.identity.parse(resource.planId || attrs.planId);
    if (!planId) throw new Error("Shared Plan is missing planId; cannot push.");

    const serverUrl = pushServerUrl(collaborationServerUrl);
    if (expectedServer !== undefined && pushServerUrl(expectedServer) !== serverUrl)
        throw new PlanPushServerMismatchError();
    if (intent.planServer !== undefined && pushServerUrl(intent.planServer) !== serverUrl) {
        throw new Error(
            "Plan Server override does not match the local Shared Plan collaborationServerUrl; refusing to push to a different server.",
        );
    }

    const paths = await secretPaths(cwd, Boolean(intent.projectSecrets));
    const found = await resolveCompatibleSecretRecord(paths, planId, spaceId, serverUrl);
    if (!found?.record?.contentKey) {
        throw new Error("Shared Plan local content key is missing; pull with the maintainer URL to import secrets.");
    }
    if (!found.record.maintainerCapability) {
        throw new Error(
            "Shared Plan local maintainer secrets are missing; pull with the maintainer URL to import them.",
        );
    }

    const secretRecord = found.record;
    const secrets = [
        secretRecord.contentKey,
        secretRecord.maintainerCapability,
        secretRecord.reviewerCapability,
    ].filter((value) => typeof value === "string");
    const { append, bodyHash } = await prepareSharedPlanPush({
        serverUrl,
        spaceId,
        planId,
        localRevision,
        syncedBodyHash: collaborationBodyHash,
        contentKey: found.record.contentKey,
        maintainerCapability: found.record.maintainerCapability,
        reviewerCapability: found.record.reviewerCapability,
        title: attrs.summary || planName,
        metadata: { ...attrs, planId },
        body,
    });

    let revision: number;
    try {
        markCollaborationNetworkEffect();
        revision = await append();
    } catch (error) {
        if (error instanceof PlanServerPushConflictError) markCollaborationNetworkEffect(false);
        throw error;
    }

    const reviewerUrl = secretRecord.reviewerCapability
        ? buildCollaborationUrl({
              serverUrl,
              spaceId,
              contentKey: secretRecord.contentKey,
              bearerCapability: secretRecord.reviewerCapability,
              role: REVIEWER_SCOPE,
          })
        : "";

    const acceptedResult: OwnedPlanPushResult = {
        planName,
        planId,
        serverUrl,
        spaceId,
        previousRevision: localRevision,
        revision,
        reviewerUrl,
    };
    const now = new Date().toISOString();
    const updates = {
        ...attrs,
        planId,
        collaborationState: COLLABORATION_STATE_REMOTE_CANONICAL,
        collaborationServerUrl: serverUrl,
        collaborationSpaceId: spaceId,
        collaborationRevision: revision,
        collaborationBodyHash: bodyHash,
        collaborationSyncedAt: now,
        updatedAt: now,
    };
    const mutation: CollaborationMutation = {
        action: "push",
        planName,
        planId,
        beforeBody: body,
        beforeAttrs: attrs,
        updates,
        body,
        result: { action: "push", value: acceptedResult },
    };
    retainCollaborationMutation(mutation);
    try {
        const { settleOwnedPushMutation } = await import("./operation-state.ts");
        await settleOwnedPushMutation(cwd, mutation);
    } catch (error) {
        const cause = error instanceof Error ? error : new Error(String(error));
        throw new Error(
            `Remote revision ${revision} was appended, but local collaboration metadata update failed. Run \`${CLI_BIN} plans pull ${planName}\` before retrying or editing further. ${redactSecrets(
                cause,
                secrets,
            )}`,
        );
    }

    return acceptedResult;
}
