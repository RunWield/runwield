/** Remove a saved Shared Space and settle its collaboration state under the Project owner. */
import { currentPackageProject } from "@runwield/plans/project-workflow-scope";
import { plans, type PlanId } from "@runwield/plans";
import { projects } from "@runwield/projects";
import { COLLABORATION_LOCK_BYPASS } from "@runwield/plans/collaboration-lock";
import {
    type UnsharedPlan as OwnedUnshareReceipt,
    markCollaborationNetworkEffect,
    openPendingUnshareCleanup,
    retainCollaborationMutation,
} from "@runwield/plans/collaboration-operation-receipts";
import {
    normalizeUnshareServerUrl,
    openSharedPlanUnshare,
    SharedSpaceUnshareConflictError,
} from "@runwield/plans/collaboration-unshare";
import { COLLABORATION_STATE_REMOTE_CANONICAL, normalizeCollaborationFrontMatter } from "@runwield/plans/format";
import { managedPersonalStoreActive } from "@runwield/plans/managed-project-connection";
import { operationDigest } from "@runwield/plans/operation-receipts";
import { redactSecrets } from "@runwield/plans/plan-server";
import { PlanUnshareAlreadyDeletedError, ProjectStorePreconditionError } from "@runwield/plans/project-store-wire";
import type {
    UnsharePlanConfirmation,
    UnsharePlanOptions as PublicUnshareOptions,
    UnsharePlanResult,
} from "@runwield/plans/sharing";
import { PlanNotFoundError } from "@runwield/plans/store";
import { getCwd } from "../../constants.ts";
import { clearPlanCollaborationMetadata, withPlanCatalogLock, withPlanLock } from "../../plan-store.ts";
import {
    captureUnshareSecretRecords,
    deleteCompatibleSecretRecords,
    getGlobalSecretStoreLocation,
    getProjectSecretStoreLocation,
    resolveCompatibleSecretRecord,
} from "../../shared/collaboration/secrets.ts";
import { prepareWorktreeRegistry } from "../worktree-identities.ts";
import { admitManagedPlanCheckout, unshareManagedPlan, unshareManagedPlanById } from "../managed.ts";
import { bindProjectPlanStore, checkoutPlanIdentity } from "@runwield/plans/project-store-binding";
import { listPlans, listPlanResources } from "../queries.ts";
import { packageWorkflowLocks } from "../workflows.ts";
import { collaborationPlanLocation, prepareCollaborationPlan } from "./operations.ts";

export type UnsharedPlan = Awaited<ReturnType<typeof unshareCheckoutPlan>>;

export interface UnsharePlanOptions {
    target: string;
    cwd?: string;
    planServer?: string;
    projectSecrets?: boolean;
    force?: boolean;
    confirmation?: string;
}

export type PlanUnshareIntent =
    | (Omit<UnsharePlanOptions, "cwd"> & { planId?: never; approved?: never })
    | {
          planId: PlanId;
          target?: never;
          confirmation?: string;
          approved?: UnsharePlanConfirmation;
          force?: never;
          planServer?: string;
          projectSecrets?: boolean;
      };

type PlanResource = Awaited<ReturnType<typeof listPlanResources>>[number];
type Confirm = PublicUnshareOptions["confirm"];
type UnshareCleanup = ReturnType<typeof openPendingUnshareCleanup>;
type PendingUnshareCleanup = NonNullable<ReturnType<UnshareCleanup["read"]>>;

interface UnshareSelection {
    planId: PlanId;
    name: string;
    documentRoot: string;
    cleanup: UnshareCleanup;
}

function selectActivePlan<Plan extends { name: string; attrs: PlanResource["attrs"] }>(
    entries: Plan[],
    target: string,
    exactPlanId?: PlanId,
): Plan {
    const matches = entries.filter((entry) =>
        exactPlanId !== undefined
            ? entry.attrs.planId === exactPlanId
            : entry.name === target || entry.attrs.planId === target,
    );
    if (matches.length > 1) throw new Error(`Multiple Plans matched ${target}; use a unique Plan name or planId.`);
    if (matches.length === 0) {
        if (exactPlanId !== undefined) throw new PlanNotFoundError(exactPlanId);
        throw new Error(`Active Plan not found: ${target}`);
    }
    return matches[0];
}

async function prepareUnshareSelection(
    cwd: string,
    intent: PlanUnshareIntent,
    expectedPlanId?: PlanId,
): Promise<UnshareSelection> {
    if (
        intent.planId !== undefined &&
        (!plans.identity.isValid(intent.planId) || intent.target !== undefined || intent.force !== undefined)
    )
        throw new Error("Plan unshare requires a durable Plan ID.");
    if (intent.planId !== undefined && expectedPlanId !== undefined && intent.planId !== expectedPlanId)
        throw new Error("Managed unshare belongs to a different Plan.");
    const exactPlanId = expectedPlanId ?? intent.planId;
    const target = exactPlanId ?? intent.target!;
    const selected = selectActivePlan(await listPlans(cwd), target, exactPlanId);
    const planId = plans.identity.parse(selected.attrs.planId);
    if (!planId) throw new Error("Shared Plan is missing planId; cannot unshare.");
    const owner = checkoutPlanIdentity(cwd);
    if (!owner) throw new Error("Plan unshare requires an admitted Project.");
    await prepareCollaborationPlan(cwd, selected.name, exactPlanId);
    const { documentRoot } = await collaborationPlanLocation(cwd, selected.name);
    return { planId, name: selected.name, documentRoot, cleanup: openPendingUnshareCleanup(owner, planId) };
}

function savedBinding(resource: PlanResource) {
    const { attrs } = resource;
    const { collaborationState, collaborationRevision, collaborationServerUrl, collaborationSpaceId } =
        normalizeCollaborationFrontMatter(attrs);
    if (
        collaborationState !== COLLABORATION_STATE_REMOTE_CANONICAL ||
        collaborationRevision === undefined ||
        !Number.isSafeInteger(collaborationRevision) ||
        !collaborationServerUrl ||
        !collaborationSpaceId
    ) {
        throw new Error(
            "Plan is not a complete shared remote-canonical Plan; run `wld plans share` or `wld plans pull` first.",
        );
    }
    return {
        serverUrl: normalizeUnshareServerUrl(collaborationServerUrl),
        spaceId: collaborationSpaceId,
        revision: collaborationRevision,
    };
}

function changedSpace(): ProjectStorePreconditionError {
    return new ProjectStorePreconditionError("Shared Space changed after unshare confirmation.");
}

function localBindingDigest(resource: PlanResource): string {
    return operationDigest(
        JSON.stringify({
            name: resource.planName,
            path: resource.path,
            planId: resource.attrs.planId,
            collaboration: normalizeCollaborationFrontMatter(resource.attrs),
        }),
    );
}

function collaborationDigest(attrs: Parameters<typeof normalizeCollaborationFrontMatter>[0]): string {
    return operationDigest(JSON.stringify(normalizeCollaborationFrontMatter(attrs)));
}

function assertSavedServer(url: string, intent: PlanUnshareIntent): void {
    if (intent.planServer !== undefined && normalizeUnshareServerUrl(intent.planServer) !== url) {
        throw new Error(
            "Plan Server override does not match the local Shared Plan collaborationServerUrl; refusing to unshare a different server.",
        );
    }
}

async function secretLocations(cwd: string, intent: PlanUnshareIntent) {
    const global = getGlobalSecretStoreLocation();
    const project = await getProjectSecretStoreLocation(cwd);
    return intent.projectSecrets ? [project, global] : [global, project];
}

async function inspectUnshareContext(
    cwd: string,
    selection: UnshareSelection,
    intent: PlanUnshareIntent,
    expectedBinding?: string,
) {
    const { planId, name } = selection;
    const resource = selectActivePlan(await listPlanResources(cwd), planId, planId);
    if (resource.planName !== name) throw changedSpace();
    const binding = localBindingDigest(resource);
    if (expectedBinding !== undefined && binding !== expectedBinding) throw changedSpace();
    if (intent.approved && intent.confirmation !== confirmationDigest({ binding, details: intent.approved }))
        throw changedSpace();
    const { serverUrl, spaceId, revision } = savedBinding(resource);
    assertSavedServer(serverUrl, intent);
    const paths = await secretLocations(cwd, intent);
    const found = await resolveCompatibleSecretRecord(paths, planId, spaceId, serverUrl);
    if (!found?.record.contentKey) {
        throw new Error("Shared Plan local content key is missing; pull with the maintainer URL to import secrets.");
    }
    if (!found.record.maintainerCapability) {
        throw new Error(
            "Shared Plan local maintainer secrets are missing; pull with the maintainer URL to import them.",
        );
    }
    const remote = openSharedPlanUnshare({
        planId,
        serverUrl,
        spaceId,
        contentKey: found.record.contentKey,
        maintainerCapability: found.record.maintainerCapability,
        reviewerCapability: found.record.reviewerCapability,
    });
    const space = await remote.inspect();
    const details: UnsharePlanConfirmation = {
        planId,
        planName: name,
        serverUrl,
        spaceId,
        revision: space?.latestRevision ?? revision,
        ...(space ? { status: space.status, alreadyDeleted: false } : { status: "deleted", alreadyDeleted: true }),
    };
    return { binding, paths, remote, space, details, localRevision: revision, credential: found.record };
}

type UnshareContext = Awaited<ReturnType<typeof inspectUnshareContext>>;

export function unshareConfirmationMessage(details: UnsharePlanConfirmation): string {
    const state = details.alreadyDeleted ? "clear local collaboration state for already-deleted" : "delete";
    return `Destructive unshare will ${state} Shared Space ${details.spaceId} for Plan ${details.planName} on ${details.serverUrl} (revision ${details.revision}, status ${details.status}). Reviewer and maintainer links will stop working, and other checkouts or browser sessions will need deleted-remote recovery.`;
}

function confirmationDigest({ binding, details }: Pick<UnshareContext, "binding" | "details">): string {
    return operationDigest(JSON.stringify({ binding, details }));
}

function matchesConfirmation(context: UnshareContext, intent: PlanUnshareIntent): boolean {
    if (intent.confirmation === confirmationDigest(context))
        return (
            intent.approved === undefined ||
            intent.confirmation === confirmationDigest({ ...context, details: intent.approved })
        );
    if (intent.planId !== undefined) return false;
    // Older execution clients retained this digest before the binding was included.
    const { planId, ...details } = context.details;
    return intent.confirmation === operationDigest(JSON.stringify({ planId, details }));
}

function lostConfirmedSpace(context: UnshareContext, intent: PlanUnshareIntent): boolean {
    if (!context.details.alreadyDeleted) return false;
    if (intent.planId === undefined) return true;
    const approved = intent.approved;
    return (
        approved !== undefined &&
        !approved.alreadyDeleted &&
        approved.planId === context.details.planId &&
        approved.planName === context.details.planName &&
        approved.serverUrl === context.details.serverUrl &&
        approved.spaceId === context.details.spaceId &&
        intent.confirmation === confirmationDigest({ ...context, details: approved })
    );
}

export interface UnsharePreview {
    confirmation: string;
    message: string;
    alreadyDeleted: boolean;
    details: UnsharePlanConfirmation;
}

export async function previewOwnedPlanUnshare(
    cwd: string,
    intent: PlanUnshareIntent,
    expectedPlanId?: PlanId,
): Promise<UnsharePreview> {
    const context = await inspectUnshareContext(
        cwd,
        await prepareUnshareSelection(cwd, intent, expectedPlanId),
        intent,
    );
    return {
        confirmation: confirmationDigest(context),
        message: unshareConfirmationMessage(context.details),
        alreadyDeleted: context.details.alreadyDeleted,
        details: context.details,
    };
}

type OwnedUnshareResult =
    | (Extract<UnsharePlanResult, { action: "removed" }> & UnsharedPlan)
    | Extract<UnsharePlanResult, { action: "cancelled" }>;
type UnshareAttempt = OwnedUnshareResult | { action: "confirm-cleanup"; context: UnshareContext };

async function settleUnshareCleanup(
    cwd: string,
    selection: UnshareSelection,
    pending: PendingUnshareCleanup,
    current: PlanResource,
    intent: PlanUnshareIntent,
): Promise<OwnedUnshareReceipt> {
    const { planId, spaceId, serverUrl } = pending.result;
    assertSavedServer(serverUrl, intent);
    let deletedSecrets;
    try {
        deletedSecrets = await deleteCompatibleSecretRecords(
            await secretLocations(cwd, intent),
            planId,
            spaceId,
            serverUrl,
            pending.secrets,
        );
    } catch (error) {
        throw new Error(
            `Remote Shared Space ${spaceId} is deleted, but local collaboration secret cleanup failed. Retry unshare to finish. ${redactSecrets(error)}`,
        );
    }
    const accepted: UnsharedPlan = {
        ...pending.result,
        deletedSecretCount: deletedSecrets.length,
        localMetadataCleared: true,
    };
    const planName = current.planName;
    const { updatedAt } = pending;
    retainCollaborationMutation({
        action: "unshare",
        planName,
        planId,
        beforeBody: current.body,
        beforeAttrs: current.attrs,
        updates: { updatedAt },
        result: { action: "unshare", value: accepted },
    });
    try {
        if (collaborationDigest(current.attrs) === pending.binding)
            await clearPlanCollaborationMetadata(cwd, planName, COLLABORATION_LOCK_BYPASS.unshare, { updatedAt });
        selection.cleanup.finish();
    } catch (error) {
        throw new Error(
            `Remote Shared Space ${spaceId} is deleted, but local collaboration cleanup failed. Retry unshare to finish. ${redactSecrets(error)}`,
        );
    }
    return accepted;
}

async function withUnshareLock<T>(selection: UnshareSelection, apply: () => Promise<T>): Promise<T> {
    return currentPackageProject()
        ? await packageWorkflowLocks([{ planId: selection.planId }], apply)
        : await withPlanCatalogLock(selection.documentRoot, () =>
              withPlanLock(selection.documentRoot, selection.name, apply),
          );
}

async function resumeUnshareCleanup(
    cwd: string,
    selection: UnshareSelection,
    intent: PlanUnshareIntent,
): Promise<UnsharedPlan | undefined> {
    if (!selection.cleanup.read()) return;
    return await withUnshareLock(selection, async () => {
        const pending = selection.cleanup.read();
        if (!pending || (intent.confirmation !== undefined && pending.confirmation !== intent.confirmation)) return;
        const current = selectActivePlan(await listPlanResources(cwd), selection.planId, selection.planId);
        const observed = collaborationDigest(current.attrs);
        if (observed !== pending.binding && observed !== collaborationDigest({})) {
            if (intent.confirmation !== undefined) throw changedSpace();
            return;
        }
        return await settleUnshareCleanup(cwd, selection, pending, current, intent);
    });
}

async function removeSharedSpace(
    cwd: string,
    selection: UnshareSelection,
    context: UnshareContext,
    intent: PlanUnshareIntent,
): Promise<UnshareAttempt> {
    const { binding, remote, space, paths, details } = context;
    const { planId, planName, serverUrl, spaceId, revision } = details;
    const secrets = await captureUnshareSecretRecords(paths, planId, spaceId, serverUrl, context.credential);
    let alreadyDeleted = space === null;
    if (space) {
        try {
            markCollaborationNetworkEffect();
            alreadyDeleted = (await remote.remove(space)) === "already-deleted";
        } catch (error) {
            if (error instanceof SharedSpaceUnshareConflictError) {
                markCollaborationNetworkEffect(false);
                throw changedSpace();
            }
            throw error;
        }
        if (alreadyDeleted) {
            markCollaborationNetworkEffect(false);
            if (!intent.force) {
                return {
                    action: "confirm-cleanup",
                    context: {
                        ...context,
                        details: {
                            ...details,
                            revision: context.localRevision,
                            alreadyDeleted: true,
                            status: "deleted",
                        },
                        space: null,
                    },
                };
            }
        }
    }

    const current = selectActivePlan(await listPlanResources(cwd), planId, planId);
    if (localBindingDigest(current) !== binding) throw changedSpace();
    const pending: PendingUnshareCleanup = {
        binding: collaborationDigest(current.attrs),
        confirmation: intent.confirmation ?? confirmationDigest(context),
        updatedAt: new Date().toISOString(),
        result: { planId, planName, serverUrl, spaceId, revision, alreadyDeleted },
        secrets,
    };
    markCollaborationNetworkEffect();
    selection.cleanup.remember(pending);
    return { ...(await settleUnshareCleanup(cwd, selection, pending, current, intent)), action: "removed", planId };
}

export async function executeOwnedPlanUnshare(
    cwd: string,
    intent: PlanUnshareIntent,
    confirm?: Confirm,
    expectedPlanId?: PlanId,
): Promise<OwnedUnshareResult> {
    if (!confirm && !intent.force && !intent.confirmation) throw new Error("Unshare requires explicit confirmation.");
    const selection = await prepareUnshareSelection(cwd, intent, expectedPlanId);
    const recovered = await resumeUnshareCleanup(cwd, selection, intent);
    if (recovered) return { ...recovered, planId: selection.planId, action: "removed" };
    let preview = confirm ? await inspectUnshareContext(cwd, selection, intent) : undefined;
    for (;;) {
        if (confirm && preview && (await confirm(Object.freeze({ ...preview.details }))) !== true) {
            return { action: "cancelled", planId: selection.planId };
        }
        const apply = async (): Promise<UnshareAttempt> => {
            const current = await inspectUnshareContext(cwd, selection, intent, preview?.binding);
            if (preview && confirmationDigest(preview) !== confirmationDigest(current)) {
                if (current.details.alreadyDeleted && !preview.details.alreadyDeleted)
                    return { action: "confirm-cleanup", context: current };
                throw changedSpace();
            }
            if (intent.confirmation && !matchesConfirmation(current, intent))
                throw lostConfirmedSpace(current, intent) ? new PlanUnshareAlreadyDeletedError() : changedSpace();
            return await removeSharedSpace(cwd, selection, current, intent);
        };
        const result = await withUnshareLock(selection, apply);
        if (result.action !== "confirm-cleanup") return result;
        if (!confirm) throw new PlanUnshareAlreadyDeletedError();
        preview = result.context;
    }
}

export function bindPlanUnshare(run: ReturnType<typeof bindProjectPlanStore>) {
    return (planId: PlanId, options: PublicUnshareOptions) =>
        run(async (cwd): Promise<UnsharePlanResult> => {
            if (managedPersonalStoreActive()) return await unshareManagedPlanById(cwd, planId, options);
            const result = await executeOwnedPlanUnshare(cwd, { planId }, options.confirm);
            if (result.action === "cancelled") return result;
            const { deletedSecretCount: _count, localMetadataCleared: _cleared, ...removed } = result;
            return removed;
        });
}

/** Translate the CLI's checkout and Plan reference to the same owner used by PlanSharing. */
export async function unshareCheckoutPlan(
    { cwd = getCwd(), ...intent }: UnsharePlanOptions,
    confirm?: (message: string) => boolean | Promise<boolean>,
): Promise<OwnedUnshareReceipt> {
    if (managedPersonalStoreActive()) await admitManagedPlanCheckout(cwd);
    else if (!projects.home.current()) await prepareWorktreeRegistry(cwd);
    const admitted = checkoutPlanIdentity(cwd);
    if (!admitted) throw new Error("Plan unshare requires an admitted Project.");
    return await bindProjectPlanStore(admitted.projectId, { admitted })(async (ownerCwd) => {
        if (managedPersonalStoreActive()) return await unshareManagedPlan({ ...intent, cwd: ownerCwd }, confirm);
        const result = await executeOwnedPlanUnshare(
            ownerCwd,
            intent,
            confirm ? (details) => confirm(unshareConfirmationMessage(details)) : undefined,
        );
        if (result.action === "cancelled")
            throw new Error(
                "Unshare cancelled; remote Shared Space and local collaboration metadata were not changed.",
            );
        const { action: _action, ...value } = result;
        return value;
    }, "retained");
}
