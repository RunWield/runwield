import { mkdir as fsMkdir, rename, rm as fsRm, rmdir, stat as fsStat } from "node:fs/promises";
import { dirname, relative } from "node:path";
import { projects } from "@runwield/projects";
import { atomicWriteTextFileIfAbsent, syncDirectory } from "@runwield/resources/fs";
import { moveCheckoutEpicArtifacts, type MoveEpicArtifactResult } from "../artifact-files.ts";
import { catalogPlanLifecycle, observeCatalogPlan } from "../catalog-lifecycle.ts";
import { checkoutPlanAccess } from "../checkout-access.ts";
import { readExactRetainedPlanMarkdown } from "../checkout-markdown.ts";
import { ensurePlanIdentityLocked } from "../checkout-plan-identity.ts";
import { withPlanCatalogLock, withPlanLock } from "../checkout-locks.ts";
import { checkoutPlanDocuments } from "../checkout-plan-documents.ts";
import { checkoutPlanLocations, type CheckoutPlanObservation } from "../checkout-plan-locations.ts";
import { getPlanDocumentRoot, loadPlan, storedCheckoutPlanLocation } from "../checkout-plan-read.ts";
import { prepareControllerMetadata } from "../checkout-plan-writes.ts";
import { runArchiveTransition, type TransitionResult } from "../checkout-transitions.ts";
import { checkoutWorkflowPreparation } from "../checkout-workflow-preparation.ts";
import { prepareWorktreeRegistry } from "../checkout-worktree-registry.ts";
import type { PlanFrontMatter } from "../document.ts";
import {
    canonicalizeStoredPlanName,
    getPlanRevisionForText,
    isChildFeaturePlan,
    isHiddenPlanName,
    isPlanId,
    isRecoverableWorktreeStatus,
    isTerminalArchivableStatus,
    mergeFrontMatterText,
    normalizePlanId,
    parsePlanFrontMatter,
    planDocumentMarkdown,
    type PlanId,
} from "../format.ts";
import type { ArchiveProjectPlan, ProjectPlanLifecycleResult } from "../lifecycle.ts";
import { withPlanPackageLocks } from "../package-storage.ts";
import { abandonLostImportedExecution } from "../imported-publication.ts";
import { inspectLocalHomeStore, readLocalHomeStore, withLocalProjectAction } from "../local-plan-owner.ts";
import {
    ARCHIVED_DIR_NAME,
    getArchivedPlanLocation,
    listPlans,
    projectRelativePath,
    readLocalArchivedPlan as loadArchivedPlan,
} from "../project-plan-catalog.ts";
import type { PlanListEntry } from "../project-plan-catalog.ts";
import { projectPlanFiles } from "../project-plan-files.ts";
import { currentPackageProject, selectedPackage } from "../project-workflow-scope.ts";
import { StalePlanWriteError } from "../store-errors.ts";

interface ResolvedArchiveSource {
    name: string;
    path: string;
    attrs: PlanFrontMatter;
    markdown: string;
    revision: string;
}

/** The moved Plan, its original and resulting locations, and any moved Epic artifacts. */
export interface ArchivePlanResult {
    name: string;
    fromPath: string;
    toPath: string;
    relativePath: string;
    attrs: PlanFrontMatter;
    artifacts?: Pick<MoveEpicArtifactResult, "fileName" | "relativePath">[];
}

interface RestoreArchivedPlanOptions {
    now?: string;
    byId?: boolean;
    expectedRevision?: string;
    expectedPlanId?: string;
}

/** Archive intent. A displayed generation is checked when its revision and ID are supplied. */
interface ArchivePlanOptions extends ObservedArchiveOptions {
    expectedPlanId?: string;
    expectedRevision?: string;
    observed?: boolean;
}

/** The options available for a confirmed bulk archive. */
export interface BulkArchiveOptions {
    reason?: string;
    force?: boolean;
    now?: string;
}

/** Archive options when identity and revision come from the displayed Plan. */
export interface ObservedArchiveOptions extends BulkArchiveOptions {
    /** Archive after the user confirmed abandonment in the active recovery flow. */
    abandonedWorktree?: boolean;
}

/** A selected or moved member of a bulk archive. */
export interface BulkArchivePlanEntry {
    name: string;
    relativePath: string;
}

/** A member that could not move, with the storage refusal for the caller to display. */
export interface BulkArchivePlanFailure extends BulkArchivePlanEntry {
    message: string;
}

/** The selected members and the outcomes of the moves that were attempted. */
export interface BulkArchivePlansResult {
    matched: BulkArchivePlanEntry[];
    archived: BulkArchivePlanEntry[];
    failed: BulkArchivePlanFailure[];
}

interface ArchiveTransitionValue<T> {
    value: T;
}
function committedArchive<T>(result: TransitionResult<ArchiveTransitionValue<T>>): T {
    if (result.status === "committed") return result.value.value;
    const recovery = (result.recoveryActions || [])
        .map((action) => (action.command ? `${action.label}: ${action.command}` : action.label))
        .join("; ");
    throw new Error(
        `${result.operation} for Plan needs recovery: ${result.message || result.status}${recovery ? `. Recovery: ${recovery}` : ""}`,
    );
}

/** Journal, source resolution, revision preconditions and moves are one owner operation. */
export async function archiveSavedPlan(cwd: string, name: string, options: ArchivePlanOptions = {}) {
    activeArchivePlanName(name);
    return await withLocalProjectAction(cwd, async () => {
        if (currentPackageProject() && options.observed)
            await prepareIdentifiedArchivePlan(cwd, name, options.expectedPlanId);
        return committedArchive<ArchivePlanResult>(
            await runArchiveTransition({
                projectRoot: cwd,
                planName: name,
                action: "archive",
                expectedRevision: options.expectedRevision,
                move: () => archivePlan(cwd, name, options),
            }),
        );
    });
}

/** Archive a displayed checkout Plan while preserving the command's path and artifact report. */
async function archiveObservedPlan(
    cwd: string,
    plan: CheckoutPlanObservation,
    options: ObservedArchiveOptions = {},
): Promise<ArchivePlanResult> {
    if (!plan.revision) throw new Error("Archive requires an observed Plan revision.");

    return await archiveSavedPlan(cwd, plan.planName, {
        ...options,
        expectedRevision: plan.revision,
        expectedPlanId: plan.planId,
        observed: true,
    });
}

/** Restore the observed archived entry with its saved name and ID. */
async function restoreObservedPlan(cwd: string, source: CheckoutPlanObservation): Promise<ArchivePlanResult> {
    if (!source.revision) throw new Error("Restore requires an observed Plan revision.");

    return await restoreSavedPlan(cwd, source.planName, {
        expectedRevision: source.revision,
        byId: false,
        expectedPlanId: source.planId,
    });
}

export async function restoreSavedPlan(cwd: string, reference: string, options: RestoreArchivedPlanOptions = {}) {
    const { expectedRevision, byId = expectedRevision !== undefined, expectedPlanId, now } = options;

    return await withLocalProjectAction(cwd, async () => {
        const canonicalId = currentPackageProject() ? expectedPlanId : undefined;
        const selected = canonicalId ?? reference;
        const selectById = byId || canonicalId !== undefined;
        const source = await loadArchivedPlan(cwd, selected, selectById);
        if (!source) throw new Error(`Archived Plan not found: ${reference}`);
        if (expectedPlanId !== undefined && source.attrs.planId !== expectedPlanId)
            throw new Error("Restore source changed Plan ID.");
        return committedArchive<ArchivePlanResult>(
            await runArchiveTransition({
                projectRoot: cwd,
                planName: source.name,
                action: "restore",
                move: () =>
                    restoreArchivedPlan(cwd, selected, {
                        byId: selectById,
                        now,
                        expectedPlanId,
                        expectedRevision,
                    }),
            }),
        );
    });
}

/** The observed archived generation and the directory that owns it. */
export interface ArchivedPlanObservation extends CheckoutPlanObservation {
    projectRoot: string;
}

async function observeArchivedPlan(cwd: string, reference: string): Promise<ArchivedPlanObservation | null> {
    return await readLocalHomeStore(
        cwd,
        async () => {
            const source = await loadArchivedPlan(cwd, reference);
            if (!source) return null;
            return {
                planName: source.name,
                planId: source.attrs.planId,
                revision: source.revision,
                projectRoot: getPlanDocumentRoot(source.path),
            };
        },
        () => null,
    );
}

/** Prepare a selected Plan through its existing owner, binding a canonical lookup to the listed ID. */
async function prepareIdentifiedArchivePlan(cwd: string, name: string, planId: string | undefined): Promise<void> {
    if (inspectLocalHomeStore(cwd).kind === "local") {
        await checkoutPlanAccess.withWorkflow(
            cwd,
            name,
            () => checkoutWorkflowPreparation.prepareWorkflow(cwd, name),
            planId,
        );
    } else {
        await checkoutWorkflowPreparation.prepareWorkflow(cwd, name);
    }
}

/** Read the authoritative generation and check the identity and archive eligibility seen in the catalog. */
async function observeActiveArchivePlan(
    cwd: string,
    name: string,
    listed?: PlanListEntry,
): Promise<CheckoutPlanObservation> {
    activeArchivePlanName(name);
    const { plan: source } = await checkoutPlanLocations.inspect(cwd, name);
    if (!source) throw new Error(`Active Plan not found: ${name}`);
    if (
        listed &&
        (source.attrs.planId !== listed.attrs.planId ||
            source.attrs.status !== listed.attrs.status ||
            source.attrs.classification !== listed.attrs.classification ||
            source.attrs.parentPlan !== listed.attrs.parentPlan)
    )
        throw new Error(`Plan changed while selecting Plans to archive: ${name}`);
    if (!source.revision) throw new Error("Plan mutation requires an expected revision.");
    return { planName: name, planId: source.attrs.planId, revision: source.revision };
}

/** The ordered Epic family moves and the optional retained child-directory cleanup notice. */
export interface ArchiveEpicFamilyResult {
    archived: ArchivePlanResult[];
    cleanupMessage?: string;
}

/** Check the confirmed generation before starting any Epic family moves. */
async function requireCurrentArchiveObservation(cwd: string, expected: CheckoutPlanObservation): Promise<void> {
    const current = await observeActiveArchivePlan(cwd, expected.planName);
    if (current.revision !== expected.revision || current.planId !== expected.planId)
        throw new Error(
            `Plan changed after archive confirmation opened: ${expected.planName}. Reload the Epic before archiving.`,
        );
}

/** Archive the observed children and Epic before attempting empty retained-directory cleanup. */
async function archiveEpicPlanFamily(
    cwd: string,
    observedEpic: CheckoutPlanObservation,
    children: readonly CheckoutPlanObservation[],
): Promise<ArchiveEpicFamilyResult> {
    return await withLocalProjectAction(cwd, async () => {
        await requireCurrentArchiveObservation(cwd, observedEpic);
        for (const child of children) await requireCurrentArchiveObservation(cwd, child);
        const epic = await checkoutPlanDocuments.open(cwd).load(observedEpic.planName);
        if (!epic) throw new Error(`Epic not found: ${observedEpic.planName}`);
        const legacyDirectory = currentPackageProject()
            ? null
            : epic.path.endsWith(".md")
              ? epic.path.slice(0, -3)
              : `${epic.path}.children`;
        const now = new Date().toISOString();
        const archived: ArchivePlanResult[] = [];
        for (const child of children) archived.push(await archiveObservedPlan(cwd, child, { now, force: true }));
        archived.push(await archiveObservedPlan(cwd, observedEpic, { now }));
        let cleanupMessage: string | undefined;
        if (legacyDirectory) {
            const path = relative(cwd, legacyDirectory).replaceAll("\\", "/");
            try {
                await rmdir(legacyDirectory);
            } catch (error) {
                cleanupMessage =
                    error instanceof Error && "code" in error && error.code === "ENOENT"
                        ? `Active Epic child directory was already absent: ${path}`
                        : `Active Epic child directory was left in place because it is missing protected cleanup preconditions or is not empty: ${path}. ${error instanceof Error ? error.message : String(error)}`;
            }
        }
        return { archived, cleanupMessage };
    });
}

async function moveCatalogPlan(
    cwd: string,
    planId: PlanId,
    action: "archive" | "restore",
    options: ArchiveProjectPlan,
): Promise<ProjectPlanLifecycleResult> {
    const { expectedRevision } = options;
    const { owner, name, retained } = await observeCatalogPlan(planId, expectedRevision, action === "restore");
    if (retained) {
        if (isRecoverableWorktreeStatus(retained.attrs.worktreeStatus))
            throw new Error(`Cannot archive ${name}: worktreeStatus ${retained.attrs.worktreeStatus} is recoverable.`);
        throw new Error(`Cannot archive ${name} before its original execution is settled.`);
    }
    const move = () =>
        action === "archive"
            ? catalogPlanLifecycle.archive(owner, planId, options)
            : catalogPlanLifecycle.restore(owner, planId, { expectedRevision });
    if (projects.home.isOwner(owner)) return await move();
    const result = await runArchiveTransition({
        projectRoot: cwd,
        planName: name,
        action,
        expectedRevision: action === "archive" ? expectedRevision : undefined,
        move,
    });
    return committedArchive<ProjectPlanLifecycleResult>(result);
}

async function fileExists(path: string): Promise<boolean> {
    try {
        const stat = await fsStat(path);
        return stat.isFile();
    } catch {
        return false;
    }
}

function activeArchivePlanName(reference: string): string {
    const { name } = canonicalizeStoredPlanName(reference);
    if (isHiddenPlanName(name)) {
        throw new Error(`Use an active Plan name, not ${ARCHIVED_DIR_NAME}/...: ${reference}`);
    }
    return name;
}

async function resolveActivePlanNameOrId(cwd: string, planNameOrId: string): Promise<ResolvedArchiveSource> {
    const name = activeArchivePlanName(planNameOrId);
    const location = await checkoutPlanLocations.inspect(cwd, planNameOrId);
    const byName = location.plan;
    if (byName) {
        if ("publishedSnapshot" in location && location.publishedSnapshot) {
            throw new Error(
                `Plan ${planNameOrId} exists only as a published read snapshot. Restore a local document before archiving.`,
            );
        }
        return { ...byName, name };
    }

    const planId = normalizePlanId(planNameOrId);
    if (planId) {
        const matches = (await listPlans(cwd)).filter((plan) => plan.attrs.planId === planId);
        if (matches.length > 1) {
            throw new Error(`Duplicate planId values found for ${planId}; repair plan front matter before continuing.`);
        }
        if (matches.length === 1) {
            const loaded = await loadPlan(getPlanDocumentRoot(matches[0].path), matches[0].name);
            if (loaded) return { name: matches[0].name, ...loaded };
        }
    }

    throw new Error(`Active Plan not found: ${planNameOrId}`);
}

async function resolveArchivedPlanNameOrId(cwd: string, archivedPlanNameOrId: string): Promise<ResolvedArchiveSource> {
    const archived = await loadArchivedPlan(cwd, archivedPlanNameOrId);
    if (archived) return archived;
    throw new Error(`Archived Plan not found: ${archivedPlanNameOrId}`);
}

/**
 * Move an active Plan by name or ID. The checkout transition calls this under its catalog lock.
 * Qualified fixtures also use the effect to arrange retained states.
 */
export async function archivePlan(
    cwd: string,
    planNameOrId: string,
    options: ArchivePlanOptions = {},
): Promise<ArchivePlanResult> {
    if (!currentPackageProject() && inspectLocalHomeStore(cwd).kind === "local")
        return await checkoutPlanAccess.withWorkflow(
            cwd,
            planNameOrId,
            () => archivePlan(cwd, planNameOrId, options),
            options.expectedPlanId,
        );
    const owner = currentPackageProject();
    if (owner) {
        const selected = await selectedPackage(
            options.expectedPlanId ? { planId: options.expectedPlanId } : planNameOrId,
        );
        const planId = selected.metadata.planId;
        if (options.expectedPlanId !== undefined && selected.metadata.name !== planNameOrId && planId !== planNameOrId)
            throw new Error("Archive source changed Plan ID.");
        if (!isPlanId(planId)) throw new Error("Archive requires a durable Plan ID.");
        return await withPlanPackageLocks(owner, [planId], async () => {
            const files = projectPlanFiles.forOwner(owner);
            const source = await files.readResource({ planId }, undefined, true);
            const committed = await catalogPlanLifecycle.archive(owner, planId, {
                ...options,
                expectedRevision: options.expectedRevision ?? source.revision,
            });
            const archived = await files.readResource({ planId });
            if (archived.revision !== committed.revision)
                throw new StalePlanWriteError(committed.revision, archived.revision);
            return {
                name: archived.name,
                fromPath: source.path,
                toPath: archived.path,
                relativePath: projectRelativePath(cwd, archived.path),
                attrs: archived.attrs,
                artifacts: [],
            };
        });
    }
    activeArchivePlanName(planNameOrId);
    // Qualified legacy fixtures can request a move without a displayed revision.
    // Their existing preparation reconciles the original registry before resolving the source.
    if (options.expectedRevision === undefined) await checkoutWorkflowPreparation.prepareWorkflow(cwd, planNameOrId);
    const initial = await resolveActivePlanNameOrId(cwd, planNameOrId);
    const documentRoot = getPlanDocumentRoot(initial.path);
    return await withPlanCatalogLock(documentRoot, () =>
        withPlanLock(documentRoot, initial.name, async () => {
            const source = await resolveActivePlanNameOrId(cwd, initial.name);
            await assertRetainedArchiveRevision(source, options.expectedRevision ?? initial.revision);
            if (
                (options.observed || options.expectedPlanId !== undefined) &&
                source.attrs.planId !== options.expectedPlanId
            )
                throw new Error("Archive source changed Plan ID.");
            if (source.path !== initial.path) throw new Error("Archive source moved to a different checkout.");
            assertRetainedWorktreeArchivable(source, options);

            // Check anonymous bytes before workflow preparation may backfill identity.
            let checkedRevision = source.revision;
            if (options.observed && !source.attrs.planId) {
                const location = await checkoutPlanLocations.inspect(cwd, source.name);
                if (!location.planningNotStarted && !location.missingExecutionCheckout) {
                    const identified = await ensurePlanIdentityLocked(documentRoot, source.name, {
                        expectedAnonymousRevision: checkedRevision,
                    });
                    checkedRevision = identified.revision;
                }
            }
            if (options.expectedRevision !== undefined)
                await checkoutWorkflowPreparation.prepareWorkflow(cwd, source.name);
            const prepared = await resolveActivePlanNameOrId(cwd, source.name);
            if (prepared.path !== source.path) throw new Error("Archive source moved to a different checkout.");
            if (options.observed || options.expectedRevision !== undefined)
                await assertRetainedArchiveRevision(prepared, checkedRevision);
            return await archiveRetainedPlan(documentRoot, prepared, options);
        }),
    );
}

async function assertRetainedArchiveRevision(source: ResolvedArchiveSource, expectedRevision: string): Promise<void> {
    const current = await readExactRetainedPlanMarkdown(source.path);
    const revision = current.kind === "read" ? await getPlanRevisionForText(current.markdown) : "missing";
    if (revision !== expectedRevision || source.revision !== expectedRevision)
        throw new StalePlanWriteError(expectedRevision, revision);
}

function assertRetainedWorktreeArchivable(source: ResolvedArchiveSource, options: ArchivePlanOptions): void {
    const worktreeStatus = options.abandonedWorktree ? "abandoned" : source.attrs.worktreeStatus;
    if (isRecoverableWorktreeStatus(worktreeStatus)) {
        throw new Error(
            `Cannot archive ${source.name}: worktreeStatus ${worktreeStatus} is recoverable. Resolve or abandon the worktree before archiving; --force does not bypass recoverable worktree guards.`,
        );
    }
}

async function archiveRetainedPlan(cwd: string, source: ResolvedArchiveSource, options: ArchivePlanOptions) {
    assertRetainedWorktreeArchivable(source, options);
    const status = source.attrs.status;
    if (!isTerminalArchivableStatus(status) && !options.force) {
        throw new Error(
            `Cannot archive ${source.name} with status ${status} without --force. Only validated, verified, user_verified, and closed_without_verification archive by default.`,
        );
    }

    const destination = getArchivedPlanLocation(cwd, source.name);
    if (await fileExists(destination.filePath)) {
        throw new Error(`Archived Plan already exists: ${projectRelativePath(cwd, destination.filePath)}`);
    }

    const now = options.now || new Date().toISOString();
    const archiveMetadata: Partial<PlanFrontMatter> = {
        archivedAt: now,
        archivedFromStatus: status,
        archivedFromPath: projectRelativePath(cwd, source.path),
        updatedAt: now,
    };
    if (options.abandonedWorktree) {
        Object.assign(archiveMetadata, {
            executionMode: undefined,
            executionBaselineTree: undefined,
            worktreeId: undefined,
            worktreePath: undefined,
            worktreeBranch: undefined,
            worktreeBaseBranch: undefined,
            worktreeStatus: "abandoned",
        });
    }
    if (options.reason !== undefined) archiveMetadata.archiveReason = options.reason;
    const markdown = planDocumentMarkdown(mergeFrontMatterText(source.markdown, archiveMetadata));
    return await moveRetainedPlan(cwd, source, destination.filePath, markdown, "archive");
}

/**
 * Restore an archived Plan with its saved name and ID.
 */
export async function restoreArchivedPlan(
    cwd: string,
    archivedPlanNameOrId: string,
    options: RestoreArchivedPlanOptions = {},
): Promise<ArchivePlanResult> {
    if (!currentPackageProject() && inspectLocalHomeStore(cwd).kind === "local")
        return await withLocalProjectAction(cwd, () => restoreArchivedPlan(cwd, archivedPlanNameOrId, options));
    const owner = currentPackageProject();
    if (owner) {
        const archived = await loadArchivedPlan(cwd, archivedPlanNameOrId, options.byId);
        if (!archived) throw new Error(`Archived Plan not found: ${archivedPlanNameOrId}`);
        const planId = archived.attrs.planId;
        if (!isPlanId(planId)) throw new Error("Restore requires a durable Plan ID.");
        if (options.expectedPlanId !== undefined && options.expectedPlanId !== planId)
            throw new Error("Restore source changed Plan ID.");
        return await withPlanPackageLocks(owner, [planId], async () => {
            const committed = await catalogPlanLifecycle.restore(owner, planId, {
                expectedRevision: options.expectedRevision ?? archived.revision,
            });
            const restored = await projectPlanFiles.forOwner(owner).readResource({ planId }, undefined, true);
            if (restored.revision !== committed.revision)
                throw new StalePlanWriteError(committed.revision, restored.revision);
            return {
                name: restored.name,
                fromPath: archived.path,
                toPath: restored.path,
                relativePath: projectRelativePath(cwd, restored.path),
                attrs: restored.attrs,
                artifacts: [],
            };
        });
    }
    const archived = options.byId
        ? await loadArchivedPlan(cwd, archivedPlanNameOrId, true)
        : await resolveArchivedPlanNameOrId(cwd, archivedPlanNameOrId);
    if (!archived) throw new Error(`Archived Plan not found: ${archivedPlanNameOrId}`);
    if (options.expectedPlanId !== undefined && archived.attrs.planId !== options.expectedPlanId)
        throw new Error("Restore source changed Plan ID.");
    cwd = getPlanDocumentRoot(archived.path);
    const destination = storedCheckoutPlanLocation(cwd, archived.name);
    if (destination.segments[0] === ARCHIVED_DIR_NAME)
        throw new Error("Restore destination must be an active Plan name, not archived/...");
    return await withPlanCatalogLock(cwd, () =>
        withPlanLock(cwd, destination.name, async () => {
            const source = await resolveArchivedPlanNameOrId(cwd, archived.name);
            if (source.path !== archived.path) throw new Error("Restore source moved to a different checkout.");
            await assertRetainedArchiveRevision(source, options.expectedRevision ?? archived.revision);
            if (await fileExists(destination.path))
                throw new Error(`Active Plan already exists: ${projectRelativePath(cwd, destination.path)}`);

            await prepareWorktreeRegistry(cwd);
            await prepareControllerMetadata(source.path, parsePlanFrontMatter(source.markdown).attrs);
            const now = options.now || new Date().toISOString();
            const markdown = planDocumentMarkdown(
                mergeFrontMatterText(source.markdown, {
                    archivedAt: undefined,
                    archiveReason: undefined,
                    archivedFromStatus: undefined,
                    archivedFromPath: undefined,
                    restoredAt: now,
                    restoredFromPath: projectRelativePath(cwd, source.path),
                    updatedAt: now,
                }),
            );
            return await moveRetainedPlan(cwd, source, destination.path, markdown, "restore");
        }),
    );
}

/**
 * Keep both copies until the destination and any surfaced Epic artifacts are ready.
 * Once the source is removed, directory sync failures leave the surviving destination intact.
 */
async function moveRetainedPlan(
    cwd: string,
    source: ResolvedArchiveSource,
    destination: string,
    markdown: string,
    action: "archive" | "restore",
): Promise<ArchivePlanResult> {
    await fsMkdir(dirname(destination), { recursive: true });
    await atomicWriteTextFileIfAbsent(destination, markdown);
    let movedArtifacts: MoveEpicArtifactResult[] = [];
    try {
        if (source.attrs.classification === "PROJECT" && !source.name.includes("/"))
            movedArtifacts = await moveCheckoutEpicArtifacts(cwd, source.name, action === "archive");
        await syncDirectory(dirname(destination));
        await assertRetainedArchiveRevision(source, source.revision);
        await fsRm(source.path);
    } catch (error) {
        for (const artifact of movedArtifacts.toReversed())
            await rename(artifact.toPath, artifact.fromPath).catch(() => {});
        await fsRm(destination).catch(() => {});
        throw error;
    }
    await syncDirectory(dirname(source.path));
    await syncDirectory(dirname(destination));
    for (const artifact of movedArtifacts) await syncDirectory(dirname(artifact.toPath));
    return {
        name: source.name,
        fromPath: source.path,
        toPath: destination,
        relativePath: projectRelativePath(cwd, destination),
        attrs: parsePlanFrontMatter(markdown).attrs,
        artifacts: movedArtifacts.map(({ fileName, relativePath }) => ({ fileName, relativePath })),
    };
}

/** A bulk archive selection that can be confirmed before its observed members are moved. */
export interface BulkArchiveSelection {
    readonly planNamesToConfirm: readonly string[];
    archive(options?: BulkArchiveOptions): Promise<BulkArchivePlansResult>;
}

interface ObservedBulkMember extends BulkArchivePlanEntry {
    source: CheckoutPlanObservation | Error;
}

/** Select matching parents and their children before any archive confirmation or move. */
async function prepareBulkArchive(cwd: string, status: string): Promise<BulkArchiveSelection> {
    return await observeBulkArchiveSelection(cwd, await checkoutPlanDocuments.open(cwd).list(), status);
}

/** Bind a listed family to the authoritative Plan generations used by its archive moves. */
export async function observeBulkArchiveSelection(
    cwd: string,
    plans: readonly PlanListEntry[],
    status: string,
): Promise<BulkArchiveSelection> {
    const childrenByParent = new Map<string, PlanListEntry[]>();
    for (const plan of plans) {
        if (!isChildFeaturePlan(plan)) continue;
        const parent = plan.attrs.parentPlan || "";
        const children = childrenByParent.get(parent) || [];
        children.push(plan);
        childrenByParent.set(parent, children);
    }
    for (const children of childrenByParent.values()) children.sort((a, b) => a.name.localeCompare(b.name));
    const parents = plans
        .filter((plan) => !isChildFeaturePlan(plan) && plan.attrs.status === status)
        .sort((a, b) => a.name.localeCompare(b.name));

    const families: ObservedBulkMember[][] = [];
    for (const parent of parents) {
        const members: ObservedBulkMember[] = [];
        for (const plan of [parent, ...(childrenByParent.get(parent.name) || [])]) {
            let source: CheckoutPlanObservation | Error;
            try {
                const previousFailure = members[0]?.source;
                if (previousFailure instanceof Error) {
                    source = previousFailure;
                } else {
                    if (plan.attrs.planId) await prepareIdentifiedArchivePlan(cwd, plan.name, plan.attrs.planId);
                    source = await observeActiveArchivePlan(cwd, plan.name, plan);
                }
            } catch (error) {
                source = error instanceof Error ? error : new Error(String(error));
            }
            members.push({ name: plan.name, relativePath: relative(cwd, plan.path), source });
        }
        families.push(members);
    }
    const selected = families.flat();
    return {
        planNamesToConfirm: selected.filter((member) => !(member.source instanceof Error)).map((member) => member.name),
        async archive(options = {}) {
            const matched = selected.map(({ name, relativePath }) => ({ name, relativePath }));
            const now = options.now || new Date().toISOString();
            const archived: BulkArchivePlanEntry[] = [];
            const failed: BulkArchivePlanFailure[] = [];
            for (const family of families) {
                for (const [index, member] of family.entries()) {
                    try {
                        if (member.source instanceof Error) throw member.source;
                        const result = await archiveObservedPlan(cwd, member.source, {
                            ...options,
                            now,
                            force: index > 0 || options.force,
                        });
                        archived.push({ name: result.name, relativePath: result.relativePath });
                    } catch (error) {
                        failed.push({
                            name: member.name,
                            relativePath: member.relativePath,
                            message: error instanceof Error ? error.message : String(error),
                        });
                        if (index === 0) break;
                    }
                }
            }
            return { matched, archived, failed };
        },
    };
}

/** Native Plan archive, restore, and bulk selection under their admitted Project authority. */
export const checkoutPlanArchive = {
    archiveObserved: archiveObservedPlan,
    restoreObserved: restoreObservedPlan,
    observeActive: observeActiveArchivePlan,
    observeArchived: observeArchivedPlan,
    archiveEpicFamily: archiveEpicPlanFamily,
    prepareBulk: prepareBulkArchive,

    /** Settle a Plan whose imported execution is gone as abandoned, so archive can read its package. */
    abandonLostExecution(cwd: string, reference: string): Promise<boolean> {
        return withLocalProjectAction(cwd, async () => {
            // Only a checkout reads Plans through their original execution.
            const checkout = currentPackageProject();
            if (!checkout || projects.home.isOwner(checkout)) return false;
            return await abandonLostImportedExecution(checkout, reference);
        });
    },

    /** Archive the observed Plan from the admitted canonical Project catalog. */
    archiveCatalog(cwd: string, planId: PlanId, options: ArchiveProjectPlan): Promise<ProjectPlanLifecycleResult> {
        return moveCatalogPlan(cwd, planId, "archive", options);
    },

    /** Restore the observed Plan to the admitted canonical Project catalog. */
    restoreCatalog(cwd: string, planId: PlanId, expectedRevision: string): Promise<ProjectPlanLifecycleResult> {
        return moveCatalogPlan(cwd, planId, "restore", { expectedRevision });
    },
};
