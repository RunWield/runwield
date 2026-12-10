import { PlanAccessMismatchError, TargetBranchSnapshotUnavailableError } from "./store-errors.ts";
import { projects, ProjectIdentityEntryRequired } from "@runwield/projects";
import { effectiveDeliveryBranch, isPublicationCleanupPending } from "@runwield/workflow-publication-format";
import {
    executionWorktreePathExists,
    readLegacyActiveCheckoutWorktree,
    recoverDetachedCheckout,
    requireWorktreePlanId,
} from "@runwield/project-runtime/retained-worktrees";
import { isGitRepository } from "@runwield/project-runtime/git-probe";
import { enterProjectRuntime, inspectProjectRuntimeReadAccess } from "@runwield/project-runtime/layout";
import {
    canonicalizeStoredPlanName,
    isCompletedPlanStatus,
    isPlannedChangeClassification,
    isSequencePlan,
} from "./format.ts";
import type { PlanFrontMatter } from "./document.ts";
import type { LoadedPlan } from "./project-plan-catalog.ts";
import { inspectPlanTextStrict, loadPlan, loadPlanStrict, storedCheckoutPlanPath } from "./checkout-plan-read.ts";
import {
    assertControllerDocumentAvailable,
    inspectControllerDocumentWorktrees,
    listControllerDocumentWorktrees,
    type ControllerDocumentWorktree,
} from "./workflow-controller.ts";
import {
    findMissingExecutionSnapshot,
    readMissingExecutionSnapshot,
    type ExecutionPlanSnapshotSource,
} from "./execution-git-snapshot.ts";
import {
    findTargetBranchPlan,
    loadTargetPlan,
    readPublishedEpicChildNames,
    resolveExistingTargetSnapshot,
    type RetainedEpicBranchSource,
} from "./target-plan-read.ts";
import {
    defaultEpicBranchName,
    epicTargetBranch,
    isProjectEpic,
    readLegacyEpicBranch,
    sameEpicTarget,
} from "./epic-branch.ts";

interface RetainedPlanLocationOptions {
    loadFromTarget?: boolean;
    readOnly?: boolean;
}

export function requiresTargetCheckout(attrs: PlanFrontMatter): boolean {
    return Boolean(
        effectiveDeliveryBranch(attrs) &&
        (attrs.parentPlan || attrs.deliveryBranch) &&
        !isCompletedPlanStatus(attrs.status) &&
        attrs.worktreeStatus !== "active",
    );
}

export class PlanningNotStartedError extends Error {
    constructor(planName: string) {
        super(`Start planning ${planName} first: load it and choose Resume planning. Nothing was changed.`);
        this.name = "PlanningNotStartedError";
    }
}

export class WorkflowPlanDocumentUnavailable extends Error {
    constructor(message: string) {
        super(message);
        this.name = "WorkflowPlanDocumentUnavailable";
    }
}

function inferParentPlanName(planName: string): string {
    const segments = planName.split("/");
    segments.pop();
    return segments.join("/");
}

interface SavedChildRoute {
    plan: LoadedPlan;
    publishedSnapshot: boolean;
}

interface SavedRouteParent extends RetainedEpicBranchSource {
    name: string;
}

async function readRouteParent(documentRoot: string, name: string): Promise<SavedRouteParent | undefined> {
    const plan = await loadPlan(documentRoot, name);
    return plan ? { name, documentRoot, plan } : undefined;
}

async function readRegisteredRouteParent(entry: ControllerDocumentWorktree): Promise<SavedRouteParent> {
    assertControllerDocumentAvailable(entry);
    const parent = await readRouteParent(entry.path, entry.planName);
    const detail = `The registered parent Plan ${entry.planName} is missing or has a different identity.`;
    if (!parent || (entry.planId && !parent.plan.attrs.planId)) throw new Error(detail);
    if (entry.planId && parent.plan.attrs.planId !== entry.planId) throw new PlanAccessMismatchError(detail);
    return parent;
}

/** Prefer a verified published name before resolving a saved child's independent route. */
async function readSavedChildRoute(
    cwd: string,
    name: string,
    registryRoot: string,
    registeredDocuments: readonly ControllerDocumentWorktree[],
    observedParent?: SavedRouteParent,
): Promise<SavedChildRoute | undefined> {
    const read = await loadPlanStrict(cwd, name);
    if (read.kind !== "loaded" && read.kind !== "not_found") return;
    const saved = read.kind === "loaded" ? read : undefined;
    const parentName = saved ? saved.attrs.parentPlan : observedParent?.name;
    if (!parentName) return;
    const independent = saved?.attrs.inheritEpicTargetBranch === false;
    const savedRoute = saved && independent ? { plan: saved, publishedSnapshot: false } : undefined;
    if ((saved && !isPlannedChangeClassification(saved.attrs.classification)) || !(await isGitRepository(registryRoot)))
        return savedRoute;
    const parent = observedParent ?? (await readRouteParent(cwd, parentName));
    if (!parent || parent.name !== parentName || !isProjectEpic(parent.plan.attrs)) return savedRoute;
    // Routing compares against the authored destination even before the Epic branch exists.
    const epicTarget =
        epicTargetBranch(parent.plan.attrs) ||
        (isSequencePlan(parent.plan.attrs) ? "" : defaultEpicBranchName(parent.name));
    if (!epicTarget) return savedRoute;
    const ownTarget = saved && effectiveDeliveryBranch(saved.attrs);
    const inferIndependent = !independent && ownTarget && !(await sameEpicTarget(registryRoot, ownTarget, epicTarget));
    if (saved && !saved.attrs.planId && !inferIndependent) return savedRoute;

    try {
        const snapshot = await resolveExistingTargetSnapshot(registryRoot, epicTarget);
        const publishedNames = await readPublishedEpicChildNames(registryRoot, parent.name, snapshot.baseRef, parent);
        if (!saved) return;
        const publishedName = saved.attrs.planId && publishedNames?.get(saved.attrs.planId);
        if (publishedName && publishedName !== name) {
            throw new PlanAccessMismatchError(
                `This Plan is now named ${publishedName}. Load that name to continue; the older checkout copy is unchanged.`,
            );
        }
        // A stale planning name cannot prevent the published name from reaching the
        // worktree refresh, which owns migration of the saved planning edits.
        const followsPublishedRename =
            publishedName === name &&
            registeredDocuments.some(
                (entry) =>
                    entry.planId === saved.attrs.planId && entry.planName !== name && entry.status === "planning",
            );
        if (!inferIndependent && !followsPublishedRename) return savedRoute;
        const published = await loadTargetPlan(registryRoot, name, snapshot.baseRef);
        if (published) {
            if (
                !publishedNames ||
                !saved.attrs.planId ||
                published.attrs.planId !== saved.attrs.planId ||
                published.attrs.parentPlan !== parent.name
            ) {
                throw new PlanAccessMismatchError(`Target Plan ${name} has a different or unverified Epic identity.`);
            }
            return { plan: published, publishedSnapshot: true };
        }
    } catch (error) {
        if (!(error instanceof TargetBranchSnapshotUnavailableError && error.reason === "missing_ref")) throw error;
    }
    return saved && inferIndependent
        ? { plan: { ...saved, attrs: { ...saved.attrs, inheritEpicTargetBranch: false } }, publishedSnapshot: false }
        : savedRoute;
}

/** Resolve the original checkout document and its checked Git authority. */
export async function resolveRetainedPlanLocation(cwd: string, planName: string, options: RetainedPlanLocationOptions) {
    planName = canonicalizeStoredPlanName(planName).name;
    const registryRoot = projects.checkout.primaryRoot(cwd);
    if (options.readOnly && (await inspectProjectRuntimeReadAccess(cwd)).kind === "pending") {
        // Partly moved stores cannot select document authority. Keep safe local bytes browseable.
        return { registryRoot, documentRoot: cwd, plan: await loadPlan(cwd, planName) };
    }
    let registeredParentTarget = "";
    let observedParent: SavedRouteParent | undefined;
    let registeredDocuments: ControllerDocumentWorktree[];
    const attempt = await readLegacyActiveCheckoutWorktree(registryRoot, planName);
    if (attempt && !isPublicationCleanupPending(attempt.publication)) {
        // A missing execution checkout can use separate Git recovery evidence, never foreign bytes.
        if (await executionWorktreePathExists(attempt.path)) {
            const [checked] = await inspectControllerDocumentWorktrees(registryRoot, [attempt]);
            assertControllerDocumentAvailable(checked);
        }
        const plan = (await executionWorktreePathExists(attempt.path)) ? await loadPlan(attempt.path, planName) : null;
        if (plan) {
            if (attempt.planId && plan.attrs.planId && plan.attrs.planId !== attempt.planId) {
                throw new PlanAccessMismatchError(
                    "The execution directory contains a different Plan. Your files have not been changed.",
                );
            }
            return { registryRoot, documentRoot: attempt.path, plan };
        }
        if (options.readOnly && !(await executionWorktreePathExists(attempt.path))) {
            const snapshot = await readMissingExecutionPlan(registryRoot, attempt);
            if (snapshot)
                return { registryRoot, documentRoot: attempt.path, plan: snapshot, missingExecutionCheckout: true };
        }
        if (
            (await executionWorktreePathExists(attempt.path)) &&
            (await loadPlan(attempt.path, `archived/${planName}`))
        ) {
            return { registryRoot, documentRoot: attempt.path, plan: null, archived: true };
        }
        throw new WorkflowPlanDocumentUnavailable(
            `The execution Plan is missing at ${attempt.path}/docs/plans/${planName}.md. ` +
                "Your branch and other files are unchanged. Restore that Plan file from Git history or a backup before continuing; the primary copy will not be used.",
        );
    } else {
        // Planning and reopened documents are document authorities too. They do
        // not supply execution identity, but primary cannot shadow them.
        registeredDocuments = await listControllerDocumentWorktrees(registryRoot);
        const registered = registeredDocuments.find((entry) => entry.planName === planName);
        if (registered) {
            assertControllerDocumentAvailable(registered);
            const plan = await loadPlan(registered.path, planName);
            if (plan && (!registered.planId || plan.attrs.planId === registered.planId)) {
                if (registered.status === "planning" && plan.attrs.parentPlan) {
                    const parentName = plan.attrs.parentPlan;
                    const parentEntry = registeredDocuments.find((entry) => entry.planName === parentName);
                    const parent = parentEntry
                        ? await readRegisteredRouteParent(parentEntry)
                        : (await readRouteParent(cwd, parentName)) ||
                          (await readRouteParent(registered.path, parentName));
                    const route = await readSavedChildRoute(
                        registered.path,
                        planName,
                        registryRoot,
                        registeredDocuments,
                        parent,
                    );
                    if (route && !route.publishedSnapshot)
                        return { registryRoot, documentRoot: registered.path, plan: route.plan };
                }
                return { registryRoot, documentRoot: registered.path, plan };
            }
            if (await loadPlan(registered.path, `archived/${planName}`)) {
                return { registryRoot, documentRoot: registered.path, plan: null, archived: true };
            }
            const detail =
                `The registered Plan is missing or has a different identity at ${registered.path}/docs/plans/${planName}.md. ` +
                "Your files are unchanged. Restore that Plan file before continuing; the primary copy will not be used.";
            if (plan?.attrs.planId) throw new PlanAccessMismatchError(detail);
            throw new WorkflowPlanDocumentUnavailable(detail);
        }
        const parentName = inferParentPlanName(planName);
        const parentEntry = parentName && registeredDocuments.find((entry) => entry.planName === parentName);
        if (parentEntry) {
            observedParent = await readRegisteredRouteParent(parentEntry);
            const { plan: parent } = observedParent;
            registeredParentTarget = await readLegacyEpicBranch(registryRoot, parentName, parent.attrs);
            // Sequence review saves its group in the parent's checkout. An Epic child that opted
            // out of the Epic branch can also have its authoritative draft in that checkout.
            const route = await readSavedChildRoute(
                parentEntry.path,
                planName,
                registryRoot,
                registeredDocuments,
                observedParent,
            );
            const child =
                route?.plan ??
                (!options.loadFromTarget && isSequencePlan(parent.attrs)
                    ? await loadPlan(parentEntry.path, planName)
                    : null);
            if (child?.attrs.parentPlan === parentName) {
                const planningNotStarted = requiresTargetCheckout(child.attrs);
                if (planningNotStarted && !options.readOnly) throw new PlanningNotStartedError(planName);
                return {
                    registryRoot,
                    documentRoot: parentEntry.path,
                    plan: child,
                    parentDocument: !route?.publishedSnapshot,
                    publishedSnapshot: route?.publishedSnapshot,
                    planningNotStarted,
                };
            }
        }
    }
    if (!observedParent) {
        const parentName = inferParentPlanName(planName);
        if (parentName) observedParent = await readRouteParent(cwd, parentName);
        if (options.loadFromTarget && observedParent) {
            registeredParentTarget = await readLegacyEpicBranch(
                registryRoot,
                observedParent.name,
                observedParent.plan.attrs,
            );
        }
    }
    // An Epic child's independent route keeps its own saved checkout or target authoritative.
    const route = await readSavedChildRoute(cwd, planName, registryRoot, registeredDocuments, observedParent);
    if (route?.publishedSnapshot) {
        const planningNotStarted = requiresTargetCheckout(route.plan.attrs);
        if (planningNotStarted && !options.readOnly) throw new PlanningNotStartedError(planName);
        return { registryRoot, documentRoot: cwd, plan: route.plan, publishedSnapshot: true, planningNotStarted };
    }
    const plan =
        route?.plan || (options.loadFromTarget && registeredParentTarget ? null : await loadPlan(cwd, planName));
    const explicitlyIndependent = Boolean(plan?.attrs.parentPlan && plan.attrs.inheritEpicTargetBranch === false);
    if (plan?.attrs.planId) {
        const registered = registeredDocuments.find((entry) => entry.planId === plan.attrs.planId);
        if (registered && registered.planName !== planName) {
            throw new PlanAccessMismatchError(
                `This Plan is now named ${registered.planName}. Load that name to continue; the older primary copy is unchanged.`,
            );
        }
    }
    if (!(await isGitRepository(registryRoot))) return { registryRoot, documentRoot: cwd, plan };

    const localTargetBranch = plan ? effectiveDeliveryBranch(plan.attrs) || "" : "";
    const parentPlanName =
        typeof plan?.attrs.parentPlan === "string" && plan.attrs.parentPlan.trim()
            ? plan.attrs.parentPlan.trim()
            : inferParentPlanName(planName);
    let targetBranch = explicitlyIndependent ? localTargetBranch : registeredParentTarget || localTargetBranch;
    if (!targetBranch && parentPlanName && !explicitlyIndependent) {
        const parentPlan = await loadPlan(cwd, parentPlanName);
        targetBranch = await readLegacyEpicBranch(registryRoot, parentPlanName, parentPlan?.attrs);
    }
    if (targetBranch && (parentPlanName || plan?.attrs.deliveryBranch)) {
        const targetPlan = await findTargetBranchPlan(registryRoot, targetBranch, planName);
        if (targetPlan) {
            if (
                explicitlyIndependent &&
                targetPlan.path !== plan?.path &&
                (!plan?.attrs.planId || targetPlan.attrs.planId !== plan.attrs.planId)
            ) {
                throw new PlanAccessMismatchError(
                    `Target Plan ${planName} has a different or unverified Plan ID. Your files were not changed.`,
                );
            }
            // Reading a published child must not start a fresh planning attempt after its worktree was cleaned up.
            if (!requiresTargetCheckout(targetPlan.attrs)) {
                const loadPublishedChild = options.loadFromTarget && parentPlanName && !explicitlyIndependent;
                return {
                    registryRoot,
                    documentRoot: cwd,
                    // The independent branch can prove delivery, while the saved Plan owns its current claim.
                    plan: loadPublishedChild ? targetPlan : plan || targetPlan,
                    publishedSnapshot: Boolean(loadPublishedChild) || !plan,
                };
            }
            if (options.readOnly) {
                return {
                    registryRoot,
                    documentRoot: cwd,
                    plan: plan || targetPlan,
                    publishedSnapshot: !plan,
                    planningNotStarted: true,
                };
            }
            throw new PlanningNotStartedError(planName);
        }
        if (options.loadFromTarget && parentPlanName && targetPlan === null && !explicitlyIndependent) {
            throw new Error(
                `Plan ${planName} does not exist on target ${targetBranch}. The current checkout is not used.`,
            );
        }
        // A saved Plan can name a branch this checkout has not fetched yet.
        // Session preparation fetches it; lookup only returns the saved metadata.
        if ((targetPlan === undefined || explicitlyIndependent) && plan && requiresTargetCheckout(plan.attrs)) {
            if (!options.readOnly) throw new PlanningNotStartedError(planName);
            return { registryRoot, documentRoot: cwd, plan, planningNotStarted: true };
        }
    }
    return { registryRoot, documentRoot: cwd, plan };
}

/** Read a Git snapshot as a checkout Plan, including its local controller projection. */
export async function readMissingExecutionPlan(projectRoot: string, attempt: ExecutionPlanSnapshotSource) {
    const source = await readMissingExecutionSnapshot(projectRoot, attempt);
    if (!source) return null;
    const plan = await inspectPlanTextStrict(
        source.markdown,
        source.filePath,
        storedCheckoutPlanPath(projectRoot, source.relativePath),
    );
    if (plan.kind === "malformed") throw plan.error;
    return plan;
}

export interface MissingExecutionCheckoutAttempt extends ExecutionPlanSnapshotSource {
    id: string;
    path: string;
}

export type MissingExecutionCheckoutRecovery =
    { recovered: true; sourceRef: string } | { recovered: false; reason: string };

/** Select the missing checkout's Git source and let Runtime verify and reattach the recorded attempt. */
export async function recoverMissingExecutionCheckout(
    projectRoot: string,
    attempt: MissingExecutionCheckoutAttempt,
): Promise<MissingExecutionCheckoutRecovery> {
    if (await executionWorktreePathExists(attempt.path)) {
        return { recovered: false, reason: "recorded path still exists" };
    }

    const source = await findMissingExecutionSnapshot(projectRoot, attempt, "repair");
    const matchingSource = source.kind === "recorded" || source.kind === "rescue" ? source : null;
    // Runtime can prove a stale Plan ID from the canonical backpointer only on the recorded branch.
    const sourceRef = matchingSource?.sourceRef ?? `refs/heads/${attempt.branch}`;
    try {
        const checkout = await projects.checkout.admit(projectRoot);
        if (checkout.kind !== "existing") throw new ProjectIdentityEntryRequired(checkout);
        await recoverDetachedCheckout(checkout.identity, {
            attemptId: attempt.id,
            planId: requireWorktreePlanId(attempt.planId),
            planName: attempt.planName,
            path: attempt.path,
            branch: attempt.branch,
            baseCommit: attempt.baseCommit,
            sourceCommit: matchingSource?.commit,
            sourceRef,
            sourceKind: matchingSource?.kind ?? "recorded",
        });
        await enterProjectRuntime(attempt.path);
        return { recovered: true, sourceRef };
    } catch (error) {
        return { recovered: false, reason: error instanceof Error ? error.message : String(error) };
    }
}

/** Try to recover the existing retained document before Session planning selects its location. */
export async function recoverMissingExecutionCheckoutForPlanning(cwd: string, planName: string): Promise<void> {
    const registryRoot = projects.checkout.primaryRoot(cwd);
    const attempt = await readLegacyActiveCheckoutWorktree(registryRoot, planName);
    if (attempt && !isPublicationCleanupPending(attempt.publication))
        await recoverMissingExecutionCheckout(registryRoot, attempt);
}
