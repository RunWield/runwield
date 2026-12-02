import { plans, type PlanId } from "@runwield/plans";
import { normalizePlanServerUrl } from "@runwield/plans/format";
import { MAINTAINER_SCOPE, parseCollaborationUrl, REVIEWER_SCOPE } from "@runwield/plans/plan-server";
import { managedPersonalStoreActive } from "@runwield/plans/managed-project-connection";
import type { OpenPlanSharingOptions, PlanSharing, PulledPlanRevision } from "@runwield/plans/sharing";
import { parseMaintainerPullLink } from "@runwield/plans/collaboration-pull";
import { PlanNotFoundError, type ProjectPlanStoreOptions } from "@runwield/plans/store";
import { projects } from "@runwield/projects";
import { CLI_BIN, getCwd } from "../../constants.ts";
import { prepareWorktreeRegistry } from "../worktree-identities.ts";
import { admitManagedPlanCheckout, shareManagedPlan } from "../managed.ts";
import { bindProjectPlanStore, checkoutPlanIdentity } from "@runwield/plans/project-store-binding";
import { ensurePlanIdentity, listPlans } from "../queries.ts";
import { collaborationPlanLocation, prepareCollaborationPlan } from "./operations.ts";
import { assertOwnedPlanPullResult, bindPlanPull, type OwnedPlanPullResult } from "./pull.ts";
import { assertOwnedPlanPushResult, bindPlanPush } from "./push.ts";
import { bindPlanUnshare } from "./unshare.ts";
import {
    assertShareServerMatches,
    sharePreparedPlan,
    type PlanSharePreferences,
    type SharedPlanReviewLink,
} from "./share.ts";

type LegacySharePreferences = Pick<PlanSharePreferences, "planServer" | "projectSecrets" | "allowExisting">;

export interface SharePlanForReviewOptions extends LegacySharePreferences {
    target: string;
    cwd?: string;
}

export type PlanShareIntent =
    | (LegacySharePreferences & { target: string; planId?: never })
    | { target?: never; planId: PlanId; planServer?: string };

/** Open sharing against an admitted Project. */
export function openPlanSharing({ projectId }: OpenPlanSharingOptions): PlanSharing {
    const run = bindProjectPlanStore(projectId, {});
    const share = bindPlanSharing(run);
    const pull = bindPlanPull(run);
    const push = bindPlanPush(run);
    const unshare = bindPlanUnshare(run);
    return {
        async share(planId, { serverUrl: override } = {}) {
            if (!plans.identity.isValid(planId)) throw new Error("Plan sharing requires a durable Plan ID.");
            const planServer = override === undefined ? undefined : normalizeShareOverride(override);
            const result = await share({ planId, ...(planServer === undefined ? {} : { planServer }) });
            assertOwnedPlanShareResult(result, planId, planServer);
            const { planName, serverUrl, spaceId, revision, expiresAt, reviewerUrl, maintainerUrl } = result;
            return {
                planName,
                planId,
                serverUrl,
                spaceId,
                revision,
                expiresAt,
                ...(reviewerUrl ? { links: { reviewerUrl, maintainerUrl: maintainerUrl || undefined } } : {}),
            };
        },
        async pull(planId) {
            if (!plans.identity.isValid(planId)) throw new Error("Plan pull requires a durable Plan ID.");
            const intent = { target: planId };
            const result = await pull(intent, planId);
            assertOwnedPlanPullResult(intent, result, planId);
            return publicPullResult(result);
        },
        async pullFromLink(maintainerUrl, { preferredName } = {}) {
            const link = parseMaintainerPullLink(maintainerUrl);
            // Keep the original wire assertion so already journaled link pulls can replay.
            const intent = {
                target: maintainerUrl,
                planServer: link.serverUrl,
                requireSelectedServer: true,
                to: preferredName,
            } as const;
            const result = await pull(intent);
            assertOwnedPlanPullResult(intent, result);
            return publicPullResult(result);
        },
        async push(planId) {
            if (!plans.identity.isValid(planId)) throw new Error("Plan push requires a durable Plan ID.");
            const result = await push({ planId });
            assertOwnedPlanPushResult(result, planId);
            const { planName, serverUrl, spaceId, previousRevision, revision } = result;
            return { planName, planId, serverUrl, spaceId, previousRevision, revision };
        },
        async unshare(planId, options) {
            if (!plans.identity.isValid(planId)) throw new Error("Plan unshare requires a durable Plan ID.");
            if (typeof options?.confirm !== "function") throw new Error("Unshare requires explicit confirmation.");
            return await unshare(planId, options);
        },
    };
}

function normalizeShareOverride(serverUrl: string): string {
    try {
        return normalizePlanServerUrl(serverUrl);
    } catch (error) {
        if (error instanceof TypeError) throw new Error("Invalid Plan Server URL.");
        throw error;
    }
}

function publicPullResult({
    attrs: _attrs,
    planPath: _path,
    secretImported: _imported,
    ...result
}: OwnedPlanPullResult): PulledPlanRevision {
    return result;
}

function bindPlanSharing(run: ReturnType<typeof bindProjectPlanStore>, checkout?: ProjectPlanStoreOptions) {
    return (intent: PlanShareIntent) =>
        run(
            (cwd) =>
                managedPersonalStoreActive() ? shareManagedPlan(cwd, intent) : executeOwnedPlanShare(cwd, intent),
            checkout ? "retained" : "write",
        );
}

/** Translate the existing CLI's checkout and Plan reference at the Project boundary. */
export async function sharePlanForReview({
    cwd = getCwd(),
    ...intent
}: SharePlanForReviewOptions): Promise<SharedPlanReviewLink> {
    if (managedPersonalStoreActive()) await admitManagedPlanCheckout(cwd);
    else if (!projects.home.current()) await prepareWorktreeRegistry(cwd);
    const admitted = checkoutPlanIdentity(cwd);
    if (!admitted) throw new Error("Plan sharing requires an admitted Project.");
    return await bindPlanSharing(bindProjectPlanStore(admitted.projectId, { admitted }), { admitted })(intent);
}

/** Resolve the active Plan under the bound personal owner before opening a connection. */
export async function executeOwnedPlanShare(
    cwd: string,
    intent: PlanShareIntent,
    expectedPlanId?: PlanId,
    replayServer?: string,
): Promise<SharedPlanReviewLink> {
    const { planId, target } = intent;
    const legacy: LegacySharePreferences = intent.planId === undefined ? intent : {};
    const project = checkoutPlanIdentity(cwd);
    if (!project) throw new Error("Plan sharing requires an admitted Project.");
    if (planId !== undefined && (!plans.identity.isValid(planId) || target !== undefined))
        throw new Error("Plan sharing requires a durable Plan ID.");
    if (planId !== undefined && expectedPlanId !== undefined && planId !== expectedPlanId)
        throw new Error("Managed share belongs to a different Plan.");
    if (planId !== undefined && replayServer !== undefined && intent.planServer !== undefined)
        assertShareServerMatches(intent.planServer, replayServer);
    const boundId = expectedPlanId ?? planId;
    const name = boundId === undefined ? await resolveActivePlanName(cwd, target!) : await nameForPlanId(cwd, boundId);
    await prepareCollaborationPlan(cwd, name, boundId);
    const location = await collaborationPlanLocation(cwd, name);
    const resource = await ensurePlanIdentity(location.documentRoot, name);
    if (boundId !== undefined && resource.planId !== boundId) throw new PlanNotFoundError(boundId);
    return await sharePreparedPlan(cwd, project, resource, {
        projectSecrets: legacy.projectSecrets,
        planServer: intent.planServer ?? replayServer,
        allowExisting: planId !== undefined || replayServer !== undefined || legacy.allowExisting,
        assertedServer: replayServer ?? (planId === undefined ? undefined : intent.planServer),
    });
}

/** Validate the identity and binding returned by the owner before exposing capability links. */
export function assertOwnedPlanShareResult(
    result: SharedPlanReviewLink,
    planId: PlanId,
    expectedServer?: string,
): void {
    if (result.planId !== planId) throw new Error("The Plan owner returned a different Plan.");
    const serverUrl = normalizePlanServerUrl(result.serverUrl);
    if (expectedServer !== undefined) assertShareServerMatches(serverUrl, expectedServer);
    for (const [url, role] of [
        [result.reviewerUrl, REVIEWER_SCOPE],
        [result.maintainerUrl, MAINTAINER_SCOPE],
    ] as const) {
        if (!url) continue;
        try {
            const parsed = parseCollaborationUrl(url);
            if (parsed.serverUrl === serverUrl && parsed.spaceId === result.spaceId && parsed.role === role) continue;
        } catch {
            // The supplied URL is secret. Report only that its binding does not match.
        }
        throw new Error("The Plan owner returned a review link for a different binding.");
    }
}

async function nameForPlanId(cwd: string, planId: PlanId): Promise<string> {
    const matches = (await listPlans(cwd)).filter((plan) => plan.attrs.planId === planId);
    if (matches.length > 1)
        throw new Error(`Duplicate planId values found for ${planId}; repair plan front matter before continuing.`);
    if (!matches.length) throw new PlanNotFoundError(planId);
    return matches[0].name;
}

export async function resolveActivePlanName(cwd: string, target: string): Promise<string> {
    if (target.replaceAll("\\", "/").startsWith("archived/")) {
        throw new Error("Cannot share archived Plans. Restore the Plan first, then run `wld plans share <plan>`.");
    }
    try {
        if ((await collaborationPlanLocation(cwd, target, { readOnly: true })).plan) return target;
    } catch (error) {
        if (error instanceof Error && /must be relative|cannot escape/.test(error.message)) {
            throw new Error(
                "Can only share active saved Plans under docs/plans/. External markdown files are not supported.",
            );
        }
    }
    const matches = (await listPlans(cwd)).filter((plan) => plan.attrs.planId === target || plan.name === target);
    if (matches.length > 1) {
        throw new Error(`Duplicate planId values found for ${target}; repair plan front matter before continuing.`);
    }
    if (matches.length === 1) return matches[0].name;
    throw new Error(
        `Active saved Plan not found by name or planId: ${target}. Use \`${CLI_BIN} plans\` to list active Plans.`,
    );
}
