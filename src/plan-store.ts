import { currentPackageProject, currentPackageSelection } from "@runwield/plans/project-workflow-scope";
import type { SavedChildFeaturePlan } from "@runwield/plans/operation-receipts";
import { catalogPlanLifecycle } from "@runwield/plans/catalog-lifecycle";
import { projectPlanDocuments } from "@runwield/plans/project-plan-documents";
import { projectPlanDocumentFields, projectPlanFiles } from "@runwield/plans/project-plan-files";
import {
    PlanNotFoundError,
    StalePlanBodyError,
    StalePlanWriteError,
    type EditProjectPlanBody,
    type ProjectPlanDocument,
} from "@runwield/plans/store";
import { projects, type ProjectStoreIdentity } from "@runwield/projects";
import type { ContainedFileSnapshot } from "@runwield/resources/fs";
import { type PlanFrontMatter, type PlanFrontMatterInput, type PlanFrontMatterWithCustomFields } from "@runwield/plans";

import type { MoveEpicArtifactResult } from "@runwield/plans/artifact-files";

import {
    isRetainedOriginalDocument,
    TargetBranchSnapshotUnavailableError,
    withRetainedCheckoutSource,
    type PendingControllerRepair,
} from "@runwield/plans/retained-checkout";
import { withWorktreeRegistryMutation } from "@runwield/project-runtime/retained-registry";
import type { ControllerDocumentWorktree } from "./plan-store/controllers.ts";
import { assertContainedProjectPath } from "./plan-store/resources.ts";

import type { FrontMatterValue } from "./shared/front-matter.ts";

type CreatePulledCollaborationPlanOptions = {
    preferredName?: string;
    title?: string;
    body: string;
    attrs: Partial<PlanFrontMatter>;
};

type CreatePulledCollaborationPlanResult = {
    planName: string;
    path: string;
    attrs: PlanFrontMatter;
    body: string;
    markdown: string;
};

type LoadExternalPlanResult = {
    path: string;
    markdown: string;
    attrs: PlanFrontMatter;
    body: string;
    revision: string;
};

type UpdatePlanCollaborationMetadataOptions = { body?: string; expectedPlanId?: string; expectedRevision?: string };

type ClearPlanCollaborationMetadataOptions = { updatedAt?: string };

type ResolveActivePlanNameOrIdResult = {
    name: string;
    path: string;
    attrs: PlanFrontMatter;
    body: string;
    markdown: string;
};

type ArchivePlanResult = {
    name: string;
    fromPath: string;
    toPath: string;
    relativePath: string;
    attrs: PlanFrontMatter;
    artifacts?: Pick<MoveEpicArtifactResult, "fileName" | "relativePath">[];
};

type RestoreArchivedPlanOptions = {
    now?: string;
    byId?: boolean;
    expectedRevision?: string;
    expectedPlanId?: string;
};

type EnsurePlanIdentityLockedOptions = {
    idGenerator?: () => string;
    reservedPlanIds?: Set<string>;
    collaborationLockBypass?: symbol;
    onboardExternal?: boolean;
};

type OnboardExternalPlanOptions = { idGenerator?: () => string; now?: () => Date };

type OnboardExternalPlanResult = { resource: PlanResource; onboarded: boolean };

type ReadPlanResourceCatalogResult = { resources: PlanResource[]; diagnostics: PlanDocumentDiagnostic[] };

type ResolvePlanResult = {
    path: string;
    markdown: string;
    attrs: PlanFrontMatter;
    body: string;
    revision: string;
    planName: string;
    hasFrontMatter?: boolean;
    readAvailability?: PlanReadAvailability;
};

interface StoredPlanName {
    name: string;
    segments: string[];
}

interface StoredPlanLocation extends StoredPlanName {
    filePath: string;
}

export interface ChildFeaturePlanDescriptor {
    /** Human-readable child plan title. */
    title: string;
    /** Brief child FEATURE summary. */
    summary: string;
    /** Files that the child FEATURE expects to touch. */
    affectedPaths: string[];
    /** Canonical child execution owner. */
    executionAgent?: "engineer" | "frontend-engineer";
    /** Suggested execution style. */
    collaborationRecommendation?: "pair" | "autonomous";
    /** Legacy child UI/UX marker; new child descriptors should use executionAgent. */
    frontend?: boolean;
    /** Project dev/preview command for browser verification, if known. */
    devServerCommand?: string | null;
    /** Local URL expected for browser verification, if known. */
    devServerUrl?: string | null;
    /** Whether the dev server is expected to support hot module reload. */
    devServerHmr?: boolean | null;
    /** Target branch this child FEATURE should execute from and merge back into. */
    worktreeBaseBranch?: string | null;
    /** Recorded base commit for worktree recovery. */
    worktreeBaseCommit?: string | null;
    /** User-selected target branch for this child. */
    targetBranch?: string;
    /** Sibling child plan names or identifiers required first. */
    dependencies: string[];
    /** Direct child Ticket References; omitted preserves existing child references, [] clears. */
    tickets?: PlanFrontMatter["tickets"];
    /** Planner-format markdown body for the child planned change. */
    content: string;
    /** Optional child Work Kind. */
    workKind?: PlanFrontMatter["workKind"];
    /** Optional execution order stored in front matter, independent of the file name. */
    order?: number;
    /** Deprecated alias for order. */
    sequence?: number;
}

export interface PlanReadAvailability {
    kind: "ready" | "pending";
    message?: string;
}

export interface PlanTextLoaded extends ParsedPlanText {
    readAvailability?: PlanReadAvailability;
    pendingControllerRepairs?: PendingControllerRepair[];
}

interface PlanFileIssue {
    message?: string;
    error?: Error;
    path?: string;
}

type WrittenPlanRevisions = Pick<LoadedPlan, "revision" | "frontMatterRevision">;

export interface PlanWriteOptions {
    collaborationLockBypass?: symbol;
    expectedRevision?: string;
    expectedControllerRevision?: number;
    expectedPlanId?: string;
    expectedRevisions?: Record<string, string>;
    onChildPlanWritten?: (result: SavedChildFeaturePlan) => Promise<void> | void;
}

export interface ChildPlanWritePrecondition {
    action: "created" | "updated";
    expectedRevision?: string;
    planId?: string;
}

interface ValidatedChildPlan extends Pick<StoredPlanLocation, "name" | "filePath"> {
    child: ChildFeaturePlanDescriptor;
}

type LoadedPlan = Omit<PlanTextLoaded, "kind" | "pendingControllerRepairs" | "frontMatterRevision" | "hasFrontMatter"> &
    Partial<Pick<PlanTextLoaded, "frontMatterRevision" | "hasFrontMatter">>;

export interface PlanListEntry {
    /** Canonical plan name relative to docs/plans/ without .md. */
    name: string;
    /** Absolute markdown path. */
    path: string;
    attrs: PlanFrontMatter;
    readAvailability?: PlanReadAvailability;
}

export interface PlanResourceEntry extends PlanListEntry {
    /** Alias for name used by resource consumers. */
    planName: string;
    /** Project-relative markdown path, e.g. docs/plans/name.md. */
    relativePath: string;
    /** Durable resource identity. */
    planId: string;
    /** Parsed markdown body when loaded by identity helpers. */
    body?: string;
    /** Full markdown when loaded by identity helpers. */
    markdown?: string;
}

export interface PlanDocumentDiagnostic {
    name: string;
    path: string;
    kind: "malformed" | "not_file" | "unreadable";
    message: string;
    /** Trusted registry identity only. */
    planId?: string;
}

export interface PlanParseIssue {
    name: string;
    path: string;
    message: string;
    error: unknown;
}

export interface ArchivePlanOptions {
    reason?: string;
    force?: boolean;
    now?: string;
    /** Archive after the user confirmed abandonment in the active recovery flow. */
    abandonedWorktree?: boolean;
    expectedPlanId?: string;
    expectedRevision?: string;
}

export interface ArchivedPlanEntry {
    name: string;
    planName: string;
    relativePath: string;
    path: string;
    attrs: PlanFrontMatter;
    status: string;
    summary: string;
    planId?: string;
    readAvailability?: PlanReadAvailability;
}

export interface BulkArchivePlanEntry {
    name: string;
    relativePath: string;
}

export type BulkArchivePlanFailure = BulkArchivePlanEntry & { message: string };

export interface BulkArchivePlansResult {
    matched: BulkArchivePlanEntry[];
    archived: BulkArchivePlanEntry[];
    failed: BulkArchivePlanFailure[];
}

export interface ArchivedPlanDocument {
    name: string;
    path: string;
    markdown: string;
    attrs: PlanFrontMatter;
    body: string;
    revision: string;
    readAvailability?: PlanReadAvailability;
}

export type PlanResource = {
    planName: string;
    name: string;
    relativePath: string;
    path: string;
    planId: string;
    attrs: PlanFrontMatter;
    body: string;
    markdown: string;
    revision: string;
    readAvailability?: PlanReadAvailability;
};

export type PlanBodyResource = PlanResource & { bodyHash: string };

interface ChildPlanStatus {
    attrs?: Partial<Pick<PlanFrontMatter, "status" | "planId">>;
    status?: string;
}

type PlanDependencyInput = readonly FrontMatterValue[] | null | undefined;

interface SiblingPlan extends ChildPlanStatus, Partial<Pick<PlanResource, "planName" | "planId" | "path">> {
    name: string;
}

export interface PlanDependencyState extends Partial<Pick<SiblingPlan, "planName" | "planId" | "path" | "status">> {
    dependency: string;
    state: "verified" | "user_verified" | "unverified" | "missing";
}

import {
    type PlanId,
    type PlanTextLoaded as ParsedPlanText,
    type PlanTextMalformed,
    canonicalizeStoredPlanName,
    PLAN_FRONT_MATTER_KEY_ORDER,
    getDeclaredPlanStatus,
    resolvePlanExecutionPolicy,
    isPlanId,
    normalizePlanId,
    injectFrontMatter,
    parsePlanFrontMatter,
    planDocumentMarkdown,
    splitPlanMarkdownBody,
    mergeFrontMatterText,
    hashPlanBody,
    PlanFrontMatterParseError,
    getPlanRevisionForText,
    parsePlanTextStrict,
    comparePlansForList,
    isTerminalArchivableStatus,
    isRecoverableWorktreeStatus,
    compareChildPlansByOrder,
    isHiddenPlanName,
    resolveSiblingChildPlanDependencyStates,
    isProjectPlan,
    normalizeTicketReferences,
    assertNotReservedEpicArtifactPlanName,
    isEpicArtifactPlanName,
    PLANS_DIR_NAME,
    COLLABORATION_FRONT_MATTER_KEYS,
    COLLABORATION_STATE_REMOTE_CANONICAL,
    normalizeCollaborationFrontMatter,
} from "@runwield/plans/format";

import {
    normalizeNonNegativeInteger,
    normalizeOptionalBoolean,
    normalizeStringList,
    observePlanRevisions,
    stripSequencePrefix,
} from "@runwield/plans/store-format";

import { requiresPlanWorkflow } from "./plan-store/index.ts";

import { atomicWriteTextFile, atomicWriteTextFileIfAbsent, syncDirectory } from "./shared/atomic-text-file.ts";

import {
    readLocalHomeStore,
    missingHomePlan,
    saveLocalHomePlan,
    withLocalPlanWorkflow,
    inspectLocalHomeStore,
    withLocalProjectAction,
} from "./plan-store/access.ts";

import {
    commitPulledPlanPackage,
    listPlanPackages,
    listPlanPackageHeaders,
    savePlanPackageDocument,
} from "@runwield/plans/package-storage";

import {
    selectedPackage,
    loadPackageWorkflowPlan,
    packageWorkflowLocks,
    updatePackageWorkflowMetadata,
} from "./plan-store/workflows.ts";

import fs from "node:fs/promises";

import { openNativeFileLock } from "./shared/native-file-lock.ts";

import {
    lstat as fsLstat,
    mkdir as fsMkdir,
    readdir as fsReaddir,
    readFile as fsReadFile,
    rm as fsRm,
    stat as fsStat,
} from "node:fs/promises";

import { pid, platform } from "node:process";

/**
 * @module plan-store
 * Manages plan persistence: front matter injection, save/load/list, and
 * resumption of saved or external plans.
 *
 * Owner-private compatibility implementation, consumed through plan-store/index.ts.
 * Local/manual-SSH Plans use home packages with stable opaque IDs. Legacy checkout
 * files are explicit import/retained-execution sources or delivery copies; names are not IDs.
 * External plans (missing front matter) get sensible defaults applied.
 */

import { extractYaml, test as hasFrontMatter } from "./shared/front-matter.ts";

import {
    readLockFileSnapshot,
    removeLockFileIfSnapshotMatches,
    getLockHostname,
    isLockHolderGone,
} from "@runwield/resources/locks";

import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";

import { AsyncLocalStorage } from "node:async_hooks";

import { CLI_BIN } from "./constants.ts";
import { packageDocumentText } from "@runwield/plans/file-snapshots";
import { toolRegistry } from "@runwield/tools";

import { resolveWorkflowPlanLocation } from "./plan-store/location.ts";

import {
    findTargetBranchPlansByParent,
    readTargetBranchPlanCatalogByParent,
    loadTargetPlan,
} from "./shared/workflow/planning-worktree.ts";

import { probeGitRepository } from "@runwield/project-runtime/git-probe";

import { prepareWorktreeRegistry } from "./plan-store/index.ts";

import { writePlanDocumentAndController } from "./plan-store/transitions.ts";

import { requestWorkspaceSearchRefresh } from "@runwield/resources/workspace-search-refresh";

import { effectivePlanLifecycleAttrs, pickControllerState, stripRuntimeFields } from "@runwield/plans/controller-state";

import {
    enterProjectRuntime,
    checkedProjectRuntimeLayout,
    inspectProjectRuntimeReadAccess,
    ProjectRuntimeReadPendingError,
    WORKFLOW_DETAILS_PENDING,
    ProjectRuntimeEntryRefusedError,
    withProjectRuntimeReadScope,
    type ProjectRuntimeLayout,
} from "@runwield/project-runtime/layout";

import {
    assertControllerDocumentAvailable,
    bindControllerPlanIdentity,
    finishControllerPlanIdentity,
    inspectControllerView,
    listControllerDocumentWorktrees,
    prepareControllerView,
    writeControllerState,
} from "./plan-store/controllers.ts";

import { assertSharedPlanWriteAllowed, COLLABORATION_LOCK_BYPASS } from "@runwield/plans/collaboration-lock";

import { moveCheckoutEpicArtifacts } from "@runwield/plans/artifact-files";

// ─── Helpers ──────────────────────────────────────────────────────────

/**
 * Get the plans directory path for the current project.
 * @param {string} cwd - Project root
 * @returns {string}
 */
export function getPlansDir(cwd: string): string {
    return join(cwd, PLANS_DIR_NAME);
}

/**
 * Ensure the plans directory exists.
 * @param {string} cwd
 * @returns {Promise<string>} The plans directory path
 */
export async function ensurePlansDir(cwd: string): Promise<string> {
    const dir = getPlansDir(cwd);
    try {
        await fsMkdir(dir, { recursive: true });
    } catch {
        // already exists, fine
    }
    return dir;
}

/**
 * @param {string} cwd
 * @param {string} planName
 * @returns {{ name: string, segments: string[], filePath: string }}
 */
function getStoredPlanLocation(cwd: string, planName: string): StoredPlanLocation {
    const { name, segments } = canonicalizeStoredPlanName(planName);
    return { name, segments, filePath: join(getPlansDir(cwd), ...segments) + ".md" };
}

/**
 * Resolve the canonical stored path for a Project Plan without reading it.
 *
 * @param {string} cwd
 * @param {string} planName
 * @returns {string}
 */
export function getStoredPlanPath(cwd: string, planName: string): string {
    return getStoredPlanLocation(cwd, planName).filePath;
}

function pickKnownPlanFrontMatter(attrs: PlanFrontMatterInput): PlanFrontMatterInput {
    const picked: Record<string, PlanFrontMatterInput[string]> = {};
    for (const key of PLAN_FRONT_MATTER_KEY_ORDER) {
        if (Object.hasOwn(attrs, key)) {
            picked[key] = attrs[key];
        }
    }
    return picked;
}

/** @param {string} filePath */
function planControllerLocation(filePath: string) {
    const path = resolve(filePath).replaceAll("\\", "/");
    const marker = `/${PLANS_DIR_NAME}/`;
    const split = path.lastIndexOf(marker);
    if (split < 0) return null;
    return { cwd: path.slice(0, split), planName: path.slice(split + marker.length).replace(/\.md$/, "") };
}

/** Directory that owns the selected document and its lock. @param {string} filePath */
export function getPlanDocumentRoot(filePath: string) {
    const owner = currentPackageProject();
    if (owner) {
        const root = join(owner.executionAccountHome, ".wld", "projects", owner.projectId, "plans");
        const child = relative(root, resolve(filePath));
        if (child && !child.startsWith("../") && child !== ".." && !isAbsolute(child))
            return projects.home.storeLocation(owner);
    }
    if (/^[^:]+:docs\/plans\//.test(filePath)) {
        throw new Error(`Published Plan snapshot is not a writable document path: ${filePath}`);
    }
    const location = planControllerLocation(filePath);
    if (!location) throw new Error(`Not a stored Plan path: ${filePath}`);
    return location.cwd;
}

/** @returns {PlanReadAvailability} */
function pendingPlanReadAvailability(): PlanReadAvailability {
    return { kind: "pending", message: WORKFLOW_DETAILS_PENDING };
}

/** @param {PlanFrontMatter} attrs @param {PendingControllerRepair[]} [pendingControllerRepairs] */
function pendingControllerMetadata(attrs: PlanFrontMatter, pendingControllerRepairs: PendingControllerRepair[] = []) {
    return {
        attrs: effectivePlanLifecycleAttrs(attrs, {}),
        controllerRevision: 0,
        readAvailability: pendingPlanReadAvailability(),
        pendingControllerRepairs,
    };
}

/** @param {string} filePath @param {PlanFrontMatter} attrs */
async function withControllerMetadata(filePath: string, attrs: PlanFrontMatter) {
    const location = planControllerLocation(filePath);
    if (!location) return pendingControllerMetadata(attrs);
    try {
        const view = await inspectControllerView(
            location.cwd,
            { planId: attrs.planId, planName: location.planName },
            attrs,
        );
        const readAvailability: PlanReadAvailability =
            attrs.planId && !view.pendingRepairs.length ? { kind: "ready" } : pendingPlanReadAvailability();
        return {
            attrs: effectivePlanLifecycleAttrs(attrs, view.state, view.publicationConfirmed),
            controllerRevision: view.revision,
            readAvailability,
            pendingControllerRepairs: view.pendingRepairs,
        };
    } catch (error) {
        if (error instanceof ProjectRuntimeReadPendingError) return pendingControllerMetadata(attrs);
        throw error;
    }
}

/** Explicit write preparation must not use a pending read projection for guards.
 * @param {string} filePath
 * @param {PlanFrontMatter} attrs
 */
async function prepareControllerMetadata(filePath: string, attrs: PlanFrontMatter) {
    const location = planControllerLocation(filePath);
    if (!location) throw new Error(`Not a stored Plan path: ${filePath}`);
    const view = await prepareControllerView(
        location.cwd,
        { planId: attrs.planId, planName: location.planName },
        attrs,
    );
    return {
        attrs: effectivePlanLifecycleAttrs(attrs, view.state, view.publicationConfirmed),
        controllerRevision: view.revision,
    };
}

/** @param {string} filePath */
async function preparePlanFileStrict(filePath: string) {
    const parsed = await loadPlanFileStrict(filePath, true);
    if (parsed.kind !== "loaded") return parsed;
    return { ...parsed, ...(await prepareControllerMetadata(filePath, parsed.attrs)) };
}

/** @param {string} cwd @param {string} planName */
async function prepareStoredPlan(cwd: string, planName: string) {
    const plan = await loadPlan(cwd, planName);
    if (!plan) return null;
    return { ...plan, ...(await prepareControllerMetadata(plan.path, parsePlanFrontMatter(plan.markdown).attrs)) };
}

/**
 * @param {unknown} error
 * @returns {string}
 */
function formatErrorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

export class PlanFileIssueError extends Error {
    declare path: string;
    declare kind: string;

    constructor(path: string, kind: string, message: string) {
        super(message);
        this.name = "PlanFileIssueError";
        this.path = path;
        this.kind = kind;
    }
}

/** @param {string} value */
function lockSafeSegment(value: string) {
    return (
        String(value || "plan")
            .replace(/[^a-zA-Z0-9._-]+/g, "-")
            .replace(/^-+|-+$/g, "") || "plan"
    );
}

const PLAN_LOCK_WAIT_TIMEOUT_MS = 5 * 60_000;

const PLAN_LOCK_HEARTBEAT_MS = 10_000;

const PLAN_LOCK_ABANDONED_MS = 3 * PLAN_LOCK_HEARTBEAT_MS;

export class PlanLockTimeoutError extends Error {
    constructor(lockPath: string) {
        super(`Timed out waiting for the Plan lock at ${lockPath}.`);
        this.name = "PlanLockTimeoutError";
    }
}

/** @param {string} lockPath */
async function acquireSimpleLock(lockPath: string) {
    await fsMkdir(dirname(lockPath), { recursive: true });
    const deadline = Date.now() + PLAN_LOCK_WAIT_TIMEOUT_MS;
    const token = crypto.randomUUID();
    while (true) {
        try {
            const file = openNativeFileLock(lockPath, "exclusive");
            try {
                file.lockSync(true);
                const writeHeartbeat = () => {
                    // Hostname scopes the pid to this machine; stale recovery still
                    // requires the real OS lock and matching ownership evidence.
                    file.replaceTextSync(
                        JSON.stringify({
                            token,
                            pid,
                            hostname: getLockHostname(),
                            updatedAtMs: Date.now(),
                        }),
                    );
                };
                await writeHeartbeat();
                let heartbeatWrite = Promise.resolve();
                const heartbeat = setInterval(() => {
                    heartbeatWrite = heartbeatWrite.then(writeHeartbeat).catch(() => {});
                }, PLAN_LOCK_HEARTBEAT_MS);
                return async () => {
                    clearInterval(heartbeat);
                    // A heartbeat already in flight can leave truncated bytes if
                    // release closes its descriptor between truncate and write.
                    await heartbeatWrite;
                    file.close();
                    const snapshot = await readLockFileSnapshot(lockPath);
                    if (snapshot?.token !== token) return;
                    await removeLockFileIfSnapshotMatches(lockPath, snapshot);
                };
            } catch (setupError) {
                file.close();
                throw setupError;
            }
        } catch (error) {
            if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;
            let snapshot;
            try {
                snapshot = await readLockFileSnapshot(lockPath);
            } catch (readError) {
                if (!(
                    platform === "win32" &&
                    readError instanceof Error &&
                    "code" in readError &&
                    readError.code === "EBUSY"
                )) {
                    throw readError;
                }
                if (Date.now() > deadline) throw new PlanLockTimeoutError(lockPath);
                await new Promise((resolve) => setTimeout(resolve, 50));
                continue;
            }
            if (!snapshot) continue;
            // Deliberately no same-process shortcut here. Re-entrancy is handled by
            // the AsyncLocalStorage guard in withProcessAwarePlanLock, which knows
            // whether *this* call chain already holds the lock. Treating any lock
            // written by this pid as already-held would let two concurrent tasks in
            // one process both proceed, which is the mutual exclusion this lock
            // exists to provide.
            //
            // A dead holder is reclaimed at once. Age alone cannot tell a crash from
            // legitimate work, so waiting it out made a killed process block every
            // operation on this Plan for the whole stale window — RunWield's own
            // bookkeeping locking the user out of their Plan.
            // A long-lived Workspace process can abandon a file without exiting.
            // Age only permits an ownership check: removal must still acquire the
            // OS lock and match the snapshot, so a paused live holder stays safe.
            // Windows removal cannot retain that OS lock across unlink.
            const abandoned =
                platform !== "win32" &&
                Date.now() - Math.max(snapshot.mtime, snapshot.updatedAt || 0) > PLAN_LOCK_ABANDONED_MS;
            const stale = abandoned || (await isLockHolderGone(snapshot.text));
            if (stale && (await removeLockFileIfSnapshotMatches(lockPath, snapshot))) {
                continue;
            }
            if (Date.now() > deadline) {
                throw new PlanLockTimeoutError(lockPath);
            }
            await new Promise((resolve) => setTimeout(resolve, 50));
        }
    }
}

/** @type {AsyncLocalStorage<Set<string>>} */
const ACTIVE_PROCESS_PLAN_LOCKS: AsyncLocalStorage<Set<string>> = new AsyncLocalStorage();

/**
 * @template T
 * @param {string} key
 * @param {string} lockPath
 * @param {() => Promise<T>} fn
 * @returns {Promise<T>}
 */
async function withProcessAwarePlanLock<T>(key: string, lockPath: string, fn: () => Promise<T>): Promise<T> {
    const activeLocks = ACTIVE_PROCESS_PLAN_LOCKS.getStore();
    if (activeLocks?.has(key)) return await fn();
    const release = await acquireSimpleLock(lockPath);
    const nestedLocks = new Set(activeLocks || []);
    nestedLocks.add(key);
    try {
        return await ACTIVE_PROCESS_PLAN_LOCKS.run(nestedLocks, fn);
    } finally {
        await release();
    }
}

/**
 * @template T
 * @param {string} cwd
 * @param {string} planName
 * @param {() => Promise<T>} fn
 * @returns {Promise<T>}
 */
export async function withPlanLock<T>(cwd: string, planName: string, fn: () => Promise<T>): Promise<T> {
    if (currentPackageProject() && !planName.startsWith("__")) return await packageWorkflowLocks([planName], fn);
    return await withCheckoutPlanLock(await enterProjectRuntime(cwd), planName, fn);
}

function withCheckoutPlanLock<T>(layout: ProjectRuntimeLayout, planName: string, fn: () => Promise<T>) {
    const path = join(layout.selected.planLocksDir, `${lockSafeSegment(planName)}.lock`);
    return withProcessAwarePlanLock(resolve(path), path, fn);
}

/**
 * @template T
 * @param {string} cwd
 * @param {() => Promise<T>} fn
 * @returns {Promise<T>}
 */
export async function withPlanCatalogLock<T>(cwd: string, fn: () => Promise<T>): Promise<T> {
    if (currentPackageProject()) return await packageWorkflowLocks([], fn);
    return await withCheckoutCatalogLock(await enterProjectRuntime(cwd), fn);
}

function withCheckoutCatalogLock<T>(layout: ProjectRuntimeLayout, fn: () => Promise<T>) {
    const { planCatalogLockPath } = layout.selected;
    return withProcessAwarePlanLock(resolve(planCatalogLockPath), planCatalogLockPath, fn);
}

/** Read one Plan document without controller imports or writes.
 * @param {string} filePath
 */
export async function inspectPlanFileStrict(filePath: string) {
    const result = await loadPlanFileStrict(filePath);
    return result.kind === "loaded"
        ? { ...result, pendingControllerRepairs: result.pendingControllerRepairs || [] }
        : result;
}

/**
 * Join strict document bytes with checked local controller evidence, without writes.
 * @param {string} markdown
 * @param {string} filePath
 * @param {string} [controllerPath] - Local document location for a Git snapshot.
 * @returns {Promise<PlanTextLoaded | PlanTextMalformed>}
 */
export async function inspectPlanTextStrict(
    markdown: string,
    filePath: string,
    controllerPath: string = filePath,
): Promise<PlanTextLoaded | PlanTextMalformed> {
    const parsed = await parsePlanTextStrict(markdown, filePath);
    if (parsed.kind !== "loaded") return parsed;
    const body =
        parsed.hasFrontMatter && isRetainedOriginalDocument(filePath, parsed.attrs.planId)
            ? splitPlanMarkdownBody(markdown).body
            : parsed.body;
    return { ...parsed, body, ...(await withControllerMetadata(controllerPath, parsed.attrs)) };
}

/**
 * @param {string} filePath
 * @param {boolean} [documentOnly]
 * @returns {Promise<PlanTextLoaded | PlanTextMalformed | { kind: "not_found", path: string } | { kind: "not_file", path: string, message: string } | { kind: "unreadable", path: string, error: Error }>}
 */
export async function loadPlanFileStrict(
    filePath: string,
    documentOnly: boolean = false,
): Promise<
    | PlanTextLoaded
    | PlanTextMalformed
    | { kind: "not_found"; path: string }
    | { kind: "not_file"; path: string; message: string }
    | { kind: "unreadable"; path: string; error: Error }
> {
    const owner = currentPackageProject();
    if (owner) {
        const catalog = await listPlanPackages(owner, true);
        const selected = catalog.packages.find((plan) => resolve(join(plan.path, "context.md")) === resolve(filePath));
        if (selected) return await loadPackageWorkflowPlan({ planId: selected.metadata.planId });
    }
    let stat;
    try {
        stat = await fsLstat(filePath);
    } catch (error) {
        if (error instanceof Error && "code" in error && error.code === "ENOENT") {
            return { kind: "not_found", path: filePath };
        }
        return { kind: "unreadable", path: filePath, error: error instanceof Error ? error : new Error(String(error)) };
    }
    if (!stat.isFile()) {
        return { kind: "not_file", path: filePath, message: `Plan path is not a regular file: ${filePath}` };
    }
    try {
        const markdown = await fsReadFile(filePath, "utf8");
        return documentOnly
            ? await parsePlanTextStrict(markdown, filePath)
            : await inspectPlanTextStrict(markdown, filePath);
    } catch (error) {
        if (error instanceof ProjectRuntimeEntryRefusedError) throw error;
        return { kind: "unreadable", path: filePath, error: error instanceof Error ? error : new Error(String(error)) };
    }
}

/** @param {unknown} result */
function planIssueMessage(result: PlanFileIssue | null | undefined) {
    const issue: PlanFileIssue = result || {};
    return issue.message || issue.error?.message || issue.path || "Plan file issue";
}

/**
 * Load a plan with typed fail-closed outcomes.
 * @param {string} cwd
 * @param {string} planName
 * @returns {Promise<Awaited<ReturnType<typeof loadPlanFileStrict>>>}
 */
export async function loadPlanStrict(
    cwd: string,
    planName: string,
): Promise<Awaited<ReturnType<typeof loadPlanFileStrict>>> {
    return await readLocalHomeStore(
        cwd,
        () => loadPlanStrictInProject(cwd, planName),
        () => missingHomePlan(getStoredPlanPath(cwd, planName)),
    );
}

/**
 * @param {string} cwd
 * @param {string} planName
 * @returns {ReturnType<typeof loadPlanStrict>}
 */
async function loadPlanStrictInProject(
    cwd: string,
    planName: string,
): Promise<Awaited<ReturnType<typeof loadPlanFileStrict>>> {
    const project = currentPackageProject();
    if (project) return await projectPlanFiles.forOwner(project).readActiveWorkflowByName(planName);
    const { name, filePath } = getStoredPlanLocation(cwd, planName);
    if (isEpicArtifactPlanName(name)) return { kind: "not_found", path: filePath };
    return await loadPlanFileStrict(filePath);
}

/** Read raw Plan facts without controller imports or cleanup.
 * @param {string} cwd
 * @param {string} planName
 */
export async function inspectPlanStrict(cwd: string, planName: string) {
    return await readLocalHomeStore(
        cwd,
        () => inspectPlanStrictInProject(cwd, planName),
        () => missingHomePlan(getStoredPlanPath(cwd, planName)),
    );
}

/**
 * @param {string} cwd
 * @param {string} planName
 * @returns {ReturnType<typeof loadPlanStrict>}
 */
async function inspectPlanStrictInProject(cwd: string, planName: string) {
    const project = currentPackageProject();
    if (project) return await projectPlanFiles.forOwner(project).readActiveWorkflowByName(planName);
    const { name, filePath } = getStoredPlanLocation(cwd, planName);
    if (isEpicArtifactPlanName(name)) return { kind: "not_found", path: filePath };
    return await inspectPlanFileStrict(filePath);
}

/** @param {string} filePath */
function workspaceSearchRootForPlanPath(filePath: string) {
    const normalizedPath = resolve(filePath).replaceAll("\\", "/");
    const marker = `/${PLANS_DIR_NAME}/`;
    const markerIndex = normalizedPath.lastIndexOf(marker);
    if (markerIndex < 0) return null;
    return projects.checkout.primaryRoot(normalizedPath.slice(0, markerIndex));
}

/**
 * Atomically replace an existing Plan after verifying its byte revision.
 * @param {string} filePath
 * @param {string} nextMarkdown
 * @param {string|undefined} expectedRevision
 * @returns {Promise<string>}
 */
export async function writePlanMarkdownWithRevision(
    filePath: string,
    nextMarkdown: string,
    expectedRevision: string | undefined,
): Promise<string> {
    return await replacePlanMarkdownWithRevision(filePath, nextMarkdown, expectedRevision);
}

async function replacePlanMarkdownWithRevision(
    filePath: string,
    nextMarkdown: string,
    expectedRevision: string | undefined,
    editTarget?: ContainedFileSnapshot,
): Promise<string> {
    if (expectedRevision !== undefined) {
        const current = await loadPlanFileStrict(filePath, Boolean(editTarget));
        if (current.kind !== "loaded") {
            if (current.kind === "malformed") throw current.error;
            throw new Error(
                current.kind === "not_found"
                    ? `Plan not found: ${filePath}`
                    : planIssueMessage(current) || `Plan is not writable: ${filePath}`,
            );
        }
        if (current.revision !== expectedRevision) {
            throw new StalePlanWriteError(expectedRevision, current.revision);
        }
    }
    if (!editTarget) nextMarkdown = planDocumentMarkdown(nextMarkdown);
    await atomicWriteTextFile(filePath, nextMarkdown, editTarget);
    const { revision, frontMatterRevision } = await observePlanRevisions(nextMarkdown);
    recordPlanWriteRevision(filePath, revision, frontMatterRevision);
    const searchRoot = workspaceSearchRootForPlanPath(filePath);
    if (searchRoot) await requestWorkspaceSearchRefresh(searchRoot);
    return revision;
}

/**
 * Revisions this process wrote, keyed by Plan path.
 *
 * Every RunWield-owned Plan write funnels through
 * `replacePlanMarkdownWithRevision`, so this is a complete record of what RunWield
 * itself put on disk. It lets a failed transaction tell its own partial write
 * apart from an unmanaged external edit: if the file still holds exactly the
 * bytes RunWield last wrote, restoring the pre-transaction bytes cannot destroy
 * anyone else's work. Anything else stays fail-closed.
 *
 * Deliberately in-process and non-durable. After a crash the map is empty, so no
 * restore is attempted and recovery goes through the journal instead.
 *
 * The Front Matter revision is recorded alongside the whole-file one because the
 * two answer different questions. Whole-file authorship proves nothing was
 * touched at all; Front Matter authorship proves RunWield still owns the half it
 * is allowed to rewrite, which is what lets a failed transition undo its own
 * metadata on top of a body the user edited meanwhile.
 *
 * @type {Map<string, { revision: string, frontMatterRevision?: string }>}
 */
const planWriteRevisions = new Map<string, WrittenPlanRevisions>();

/** Bound the map so a long-lived Workspace server cannot grow it without limit. */
const PLAN_WRITE_REVISION_LIMIT = 512;

/** @param {string} filePath @param {string} revision @param {string} [frontMatterRevision] */
function recordPlanWriteRevision(filePath: string, revision: string, frontMatterRevision?: string) {
    planWriteRevisions.delete(filePath);
    planWriteRevisions.set(filePath, { revision, frontMatterRevision });
    while (planWriteRevisions.size > PLAN_WRITE_REVISION_LIMIT) {
        const oldest = planWriteRevisions.keys().next();
        if (oldest.done) break;
        planWriteRevisions.delete(oldest.value);
    }
}

/**
 * The revision RunWield last wrote to this Plan path in this process, if any.
 *
 * @param {string} filePath
 * @returns {string | undefined}
 */
export function getRecordedPlanWriteRevision(filePath: string): string | undefined {
    return planWriteRevisions.get(filePath)?.revision;
}

/**
 * The Front Matter revision RunWield last wrote to this Plan path, if any.
 *
 * @param {string} filePath
 * @returns {string | undefined}
 */
export function getRecordedPlanWriteFrontMatterRevision(filePath: string): string | undefined {
    return planWriteRevisions.get(filePath)?.frontMatterRevision;
}

/**
 * Run a revision-checked Plan markdown write while holding the canonical Plan lock.
 * Use this for Agent structured file edits that edit Plan markdown directly.
 *
 * @param {string} cwd
 * @param {string} planName
 * @param {string} filePath
 * @param {string} nextMarkdown
 * @param {string|undefined} expectedRevision
 * @returns {Promise<string>}
 */
export async function writePlanMarkdownWithRevisionLocked(
    cwd: string,
    planName: string,
    filePath: string,
    nextMarkdown: string,
    expectedRevision: string | undefined,
    source?: "generated-epic-projection",
): Promise<string> {
    return await readLocalHomeStore(
        cwd,
        async () => {
            const project = currentPackageProject();
            if (project) {
                if (source === "generated-epic-projection") {
                    return await packageWorkflowLocks([planName], async () => {
                        const current = await loadPackageWorkflowPlan(planName);
                        if (resolve(filePath) !== resolve(current.path))
                            throw new Error("Plan path does not match its canonical owner.");
                        if (expectedRevision !== undefined && current.revision !== expectedRevision)
                            throw new StalePlanWriteError(expectedRevision, current.revision);
                        const { saveReviewedPlanDocument } = await import("./plan-store/documents.ts");
                        await saveReviewedPlanDocument(planName, current.markdown, nextMarkdown);
                        return (await loadPackageWorkflowPlan(planName)).revision;
                    });
                }
                return await projectPlanDocuments
                    .forOwner(project)
                    .writeMarkdown(
                        planName,
                        { path: filePath, markdown: nextMarkdown, expectedRevision },
                        currentPackageSelection(),
                    );
            }
            return await withPlanLock(
                cwd,
                planName,
                async () => await writePlanMarkdownWithRevision(filePath, nextMarkdown, expectedRevision),
            );
        },
        () => {
            throw new Error(`Plan not found: ${planName}`);
        },
    );
}

/**
 * @param {string} markdown
 * @returns {string | undefined}
 */
function leadingFrontMatterCandidate(markdown: string): string | undefined {
    const lines = markdown.split(/\r?\n/);
    if (lines[0] !== "---") return undefined;
    const bodyStart = lines.findIndex((line, index) => index > 0 && /^(---|\.\.\.)\s*$/.test(line));
    return lines.slice(1, bodyStart === -1 ? lines.length : bodyStart).join("\n");
}

/**
 * @param {string} markdown
 * @returns {boolean}
 */
function hasRemoteCanonicalCollaborationMarker(markdown: string): boolean {
    const frontMatter = leadingFrontMatterCandidate(markdown);
    if (frontMatter === undefined) return false;
    return frontMatter
        .split("\n")
        .some((line) => /^\s*["']?collaborationState["']?\s*:\s*["']?remote_canonical["']?(?:\s+#.*)?\s*$/.test(line));
}

/**
 * @param {string} markdown
 * @param {PlanWriteOptions} [options]
 */
function assertPlanMarkdownWriteAllowed(markdown: string, options: PlanWriteOptions = {}) {
    try {
        const { attrs } = parsePlanFrontMatter(markdown);
        assertSharedPlanWriteAllowed(attrs, options);
    } catch (error) {
        if (error instanceof Error && error.name === "SharedPlanLockError") throw error;
        if (hasRemoteCanonicalCollaborationMarker(markdown)) {
            assertSharedPlanWriteAllowed({ collaborationState: COLLABORATION_STATE_REMOTE_CANONICAL }, options);
        }
    }
}

// ─── Save / Load / List ──────────────────────────────────────────────

/**
 * Convert a title into a filesystem-safe plan-name segment.
 * @param {string} title
 * @returns {string}
 */
function slugifyPlanTitle(title: string): string {
    return String(title || "")
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-+|-+$/g, "");
}

/**
 * @param {unknown} child
 * @returns {ChildFeaturePlanDescriptor}
 */
function validateChildFeaturePlanDescriptor(child: ChildFeaturePlanDescriptor): ChildFeaturePlanDescriptor {
    if (!child || typeof child !== "object") {
        throw new Error("Child plan descriptor must be an object");
    }

    const descriptor = child;
    if (typeof descriptor.title !== "string") throw new Error("Child plan title must be a string");
    if (typeof descriptor.summary !== "string") throw new Error("Child plan summary must be a string");
    if (!Array.isArray(descriptor.affectedPaths)) throw new Error("Child plan affectedPaths must be an array");
    if (!Array.isArray(descriptor.dependencies)) throw new Error("Child plan dependencies must be an array");
    if (typeof descriptor.content !== "string") throw new Error("Child plan content must be a string");

    const rawOrder = Object.hasOwn(descriptor, "order") ? descriptor.order : descriptor.sequence;
    const order = normalizeNonNegativeInteger(rawOrder);
    if (rawOrder !== undefined && order === undefined) {
        throw new Error(`Child plan order must be a non-negative integer: ${rawOrder}`);
    }
    descriptor.order = order;
    if (Object.hasOwn(descriptor, "tickets")) {
        descriptor.tickets = normalizeTicketReferences(descriptor.tickets) || [];
    }

    return descriptor;
}

/**
 * Resolve child names before writes so materialization and finalization lock the same files.
 * Exact descriptive names take precedence; unique legacy numbered names keep their identity.
 *
 * @param {string} cwd
 * @param {string} epicPlanName
 * @param {ChildFeaturePlanDescriptor[]} children
 * @returns {Promise<string[]>}
 */
export async function resolveChildPlanNames(
    cwd: string,
    epicPlanName: string,
    children: ChildFeaturePlanDescriptor[],
): Promise<string[]> {
    const { name: parent, segments } = canonicalizeStoredPlanName(epicPlanName);
    if (segments.length !== 1) {
        throw new Error(`Parent Epic plan name must be a top-level plan: ${epicPlanName}`);
    }
    if (!Array.isArray(children)) throw new Error("Child plans must be an array");
    const existing = await listPlans(cwd);
    const names = new Set(existing.map((plan) => plan.name));
    const seen = new Set<string>();
    return children.map((rawChild) => {
        const child = validateChildFeaturePlanDescriptor(rawChild);
        const slug = slugifyPlanTitle(child.title);
        if (!slug) throw new Error(`Child plan title must produce a valid plan name: ${child.title}`);
        let name = `${parent}/${slug}`;
        if (!names.has(name)) {
            const matches = existing.filter((plan) => {
                const parts = plan.name.split("/");
                return parts.length === 2 && parts[0] === parent && parts[1].replace(/^\d{2,}-/, "") === slug;
            });
            if (matches.length > 1) throw new Error(`Ambiguous legacy child plan name: ${name}`);
            if (matches.length === 1) name = matches[0].name;
        }
        if (seen.has(name)) throw new Error(`Duplicate child plan name: ${name}`);
        seen.add(name);
        return name;
    });
}

/**
 * Save draft child FEATURE plans below `docs/plans/<epicPlanName>/`.
 *
 * This helper intentionally overwrites existing draft files at the derived
 * child path. Conflict detection/finalization belongs to the Slicer flow that
 * promotes the decomposition, not to draft materialization.
 *
 * @param {string} cwd - Project root.
 * @param {string} epicPlanName - Parent Epic plan name.
 * @param {ChildFeaturePlanDescriptor[]} children - Child FEATURE descriptors.
 * @param {PlanWriteOptions} [options]
 * @returns {Promise<SavedChildFeaturePlan[]>}
 */
export async function saveChildFeaturePlans(
    cwd: string,
    epicPlanName: string,
    children: ChildFeaturePlanDescriptor[],
    options: PlanWriteOptions = {},
): Promise<SavedChildFeaturePlan[]> {
    if (!currentPackageProject()) {
        const owner = await inspectLocalHomeStore(cwd);
        if (owner.kind === "local" || owner.kind === "empty")
            return await withLocalProjectAction(cwd, () => saveChildFeaturePlans(cwd, epicPlanName, children, options));
    }
    if (currentPackageProject()) {
        const { authorPackageChildren } = await import("./plan-store/children.ts");
        return await authorPackageChildren(cwd, epicPlanName, children, options);
    }
    await prepareWorktreeRegistry(cwd);
    const { name: parentPlanName, segments: parentSegments } = canonicalizeStoredPlanName(epicPlanName);
    if (parentSegments.length !== 1) {
        throw new Error(`Parent Epic plan name must be a top-level plan: ${epicPlanName}`);
    }
    if (!Array.isArray(children)) throw new Error("Child plans must be an array");

    /** @type {Array<{ child: ChildFeaturePlanDescriptor, name: string, filePath: string }>} */
    const validatedChildren: ValidatedChildPlan[] = [];
    const childNames = await resolveChildPlanNames(cwd, parentPlanName, children);

    for (const [index, rawChild] of children.entries()) {
        const child = validateChildFeaturePlanDescriptor(rawChild);
        const childPlanName = childNames[index];
        const { name, filePath, segments } = getStoredPlanLocation(cwd, childPlanName);
        if (segments.length !== 2 || segments[0] !== parentPlanName) {
            throw new Error(`Invalid child plan name: ${childPlanName}`);
        }
        const policy = resolvePlanExecutionPolicy({
            classification: "PLANNED_CHANGE",
            executionAgent: child.executionAgent,
            collaborationRecommendation: child.collaborationRecommendation,
            frontend: child.frontend,
        });
        if (!policy.ok) throw new Error(`Invalid child plan execution policy for ${child.title}: ${policy.error}`);
        validatedChildren.push({ child, name, filePath });
    }

    /** @type {Map<string, ChildPlanWritePrecondition>} */
    const writePreconditions: Map<string, ChildPlanWritePrecondition> = new Map();
    for (const { name, filePath } of validatedChildren) {
        let action: ChildPlanWritePrecondition["action"] = "created";
        /** @type {string | undefined} */
        let childExpectedRevision = options.expectedRevisions?.[name] || options.expectedRevision;
        const existingChild = currentPackageProject()
            ? await loadPlanStrict(cwd, name)
            : await preparePlanFileStrict(filePath);
        if (existingChild.kind === "loaded") {
            assertSharedPlanWriteAllowed(existingChild.attrs, options);
            if (existingChild.attrs.status !== "draft") {
                throw new Error(`Cannot regenerate non-draft child plan: ${name}`);
            }
            action = "updated";
            childExpectedRevision = childExpectedRevision || existingChild.revision;
            if (childExpectedRevision !== existingChild.revision) {
                throw new StalePlanWriteError(childExpectedRevision, existingChild.revision);
            }
        } else if (existingChild.kind === "malformed") {
            throw existingChild.error;
        } else if (existingChild.kind !== "not_found") {
            throw new PlanFileIssueError(
                filePath,
                existingChild.kind,
                planIssueMessage(existingChild) || `Plan is not writable: ${filePath}`,
            );
        }
        writePreconditions.set(name, {
            action,
            expectedRevision: childExpectedRevision,
            planId: existingChild.kind === "loaded" ? existingChild.attrs.planId : undefined,
        });
    }

    /** @type {SavedChildFeaturePlan[]} */
    const results: SavedChildFeaturePlan[] = [];

    for (const { child, name, filePath } of validatedChildren) {
        const precondition = writePreconditions.get(name) || { action: /** @type {const} */ "created" };
        const action = precondition.action;
        const childExpectedRevision = precondition.expectedRevision;

        const dependencies = normalizeStringList(child.dependencies) || [];
        const affectedPaths = normalizeStringList(child.affectedPaths) || [];
        const metadata: SavedChildFeaturePlan["metadata"] = {
            classification: "PLANNED_CHANGE",
            status: /** @type {const} */ "draft",
            parentPlan: parentPlanName,
            order: child.order,
            affectedPaths,
        };
        if (precondition.planId) metadata.planId = precondition.planId;
        const workKind = toolRegistry.get("triage_report").normalizeWorkKind(child.workKind);
        if (workKind) metadata.workKind = workKind;
        const policyResult = resolvePlanExecutionPolicy({
            classification: "PLANNED_CHANGE",
            executionAgent: child.executionAgent,
            collaborationRecommendation: child.collaborationRecommendation,
            frontend: child.frontend,
        });
        if (!policyResult.ok) throw new Error(policyResult.error);
        const devServerCommand =
            typeof child.devServerCommand === "string"
                ? child.devServerCommand
                : child.devServerCommand === null
                  ? null
                  : undefined;
        const devServerUrl =
            typeof child.devServerUrl === "string"
                ? child.devServerUrl
                : child.devServerUrl === null
                  ? null
                  : undefined;
        const devServerHmr = child.devServerHmr === null ? null : normalizeOptionalBoolean(child.devServerHmr);
        const worktreeBaseBranch =
            typeof child.targetBranch === "string"
                ? child.targetBranch
                : typeof child.worktreeBaseBranch === "string"
                  ? child.worktreeBaseBranch
                  : child.worktreeBaseBranch === null
                    ? null
                    : undefined;
        metadata.executionAgent = policyResult.policy.executionAgent;
        if (policyResult.policy.executionAgent === "frontend-engineer") {
            metadata.collaborationRecommendation = policyResult.policy.collaborationRecommendation;
        }
        if (devServerCommand !== undefined) metadata.devServerCommand = devServerCommand;
        if (devServerUrl !== undefined) metadata.devServerUrl = devServerUrl;
        if (devServerHmr !== undefined) metadata.devServerHmr = devServerHmr;
        if (worktreeBaseBranch) metadata.targetBranch = worktreeBaseBranch;
        if (Object.hasOwn(child, "tickets")) {
            metadata.tickets = normalizeTicketReferences(child.tickets);
        } else if (action === "updated") {
            try {
                const existing = currentPackageProject()
                    ? (await loadPlan(cwd, name))?.attrs
                    : parsePlanFrontMatter(await fsReadFile(filePath, "utf8")).attrs;
                const tickets = normalizeTicketReferences(existing?.tickets);
                if (tickets) metadata.tickets = tickets;
            } catch {
                // Best-effort preservation; savePlan will surface unreadable-file errors.
            }
        }
        const path = await savePlan(
            cwd,
            name,
            child.content,
            {
                ...metadata,
                summary: child.summary,
                dependencies,
                origin: "internal",
            },
            { ...options, expectedRevision: childExpectedRevision },
        );
        const result = { name, path, title: child.title, action, dependencies, metadata };
        results.push(result);
        await options.onChildPlanWritten?.(result);
    }

    return results;
}

/**
 * Save a plan to the plans directory with front matter.
 *
 * @param {string} cwd - Project root
 * @param {string} planName - Filename without .md (e.g., "add-dark-mode-toggle")
 * @param {string} content - Plan markdown content
 * @param {PlanFrontMatterInput} [fmOverrides] - Front matter fields, including preserved unknown metadata
 * @param {PlanWriteOptions} [options]
 * @returns {Promise<string>} The full path where the plan was saved
 */
export async function savePlan(
    cwd: string,
    planName: string,
    content: string,
    fmOverrides: PlanFrontMatterInput = {},
    options: PlanWriteOptions = {},
): Promise<string> {
    const localPath = await saveLocalHomePlan(cwd, {
        name: planName,
        markdown: content,
        overrides: fmOverrides,
        options,
    });
    if (localPath !== null) return localPath;
    assertNotReservedEpicArtifactPlanName(planName);
    await prepareWorktreeRegistry(cwd);
    return await withPlanCatalogLock(
        cwd,
        async () =>
            await withPlanLock(cwd, planName, async () => {
                const dir = await ensurePlansDir(cwd);
                const { filePath, segments } = getStoredPlanLocation(cwd, planName);
                const existing = await preparePlanFileStrict(filePath);
                if (existing.kind === "loaded") assertSharedPlanWriteAllowed(existing.attrs, options);
                else if (existing.kind === "malformed") {
                    assertPlanMarkdownWriteAllowed(existing.markdown, options);
                    throw existing.error;
                } else if (existing.kind !== "not_found") {
                    throw new PlanFileIssueError(
                        filePath,
                        existing.kind,
                        planIssueMessage(existing) || `Plan is not writable: ${filePath}`,
                    );
                }
                if (segments.length > 1) {
                    await fsMkdir(join(dir, ...segments.slice(0, -1)), { recursive: true });
                }
                if (existing.kind === "loaded" && options.expectedRevision === undefined) {
                    throw new StalePlanWriteError("required", existing.revision);
                }
                const withFm = injectFrontMatter(content, {
                    ...(existing.kind === "loaded" && existing.attrs.planId ? { planId: existing.attrs.planId } : {}),
                    ...fmOverrides,
                });
                const documentAttrs = parsePlanFrontMatter(withFm).attrs;
                if (existing.kind === "loaded" && existing.revision !== options.expectedRevision) {
                    throw new StalePlanWriteError(options.expectedRevision || "required", existing.revision);
                }
                // Import once from the authoritative copy; an ordinary document save
                // can never overwrite workflow state with an old in-memory snapshot.
                const controller = await prepareControllerView(
                    cwd,
                    { planName, planId: documentAttrs.planId },
                    documentAttrs,
                );
                // Normalizing legacy CI status removes its phase from Markdown. Keep
                // that already-passed gate durably before replacing the old document.
                // Other saves still cannot overwrite controller state from a snapshot.
                if (
                    existing.kind === "loaded" &&
                    getDeclaredPlanStatus(existing.markdown) === "validated_ci" &&
                    documentAttrs.status === "implemented" &&
                    controller.state.validationPhase === undefined
                ) {
                    await writeControllerState(
                        cwd,
                        { planName, planId: documentAttrs.planId },
                        {
                            validationPhase: "semantic",
                        },
                        {
                            expectedRevision: controller.revision,
                        },
                    );
                }
                if (existing.kind === "not_found") {
                    await atomicWriteTextFileIfAbsent(filePath, planDocumentMarkdown(withFm));
                    await requestWorkspaceSearchRefresh(projects.checkout.primaryRoot(cwd));
                } else {
                    await writePlanMarkdownWithRevision(filePath, withFm, options.expectedRevision);
                }
                return filePath;
            }),
    );
}

/**
 * Create a local locked Plan from a decrypted remote collaboration payload.
 *
 * @param {string} cwd
 * @param {{ preferredName?: string, title?: string, body: string, attrs: Partial<PlanFrontMatter> }} options
 * @returns {Promise<{ planName: string, path: string, attrs: PlanFrontMatter, body: string, markdown: string }>}
 */
export async function createPulledCollaborationPlan(
    cwd: string,
    options: CreatePulledCollaborationPlanOptions,
): Promise<CreatePulledCollaborationPlanResult> {
    const planName = await choosePulledCollaborationName(cwd, options);
    return await saveNewPulledCollaborationPlan(cwd, planName, options);
}

/** Choose the import name under the caller's Project catalog lock. */
export async function choosePulledCollaborationName(
    cwd: string,
    options: Pick<CreatePulledCollaborationPlanOptions, "preferredName" | "title">,
    reservedNames: ReadonlySet<string> = new Set(),
): Promise<string> {
    const generatedName = slugifyPlanTitle(options.title || "shared-plan") || "shared-plan";
    const baseName = canonicalizeStoredPlanName(options.preferredName || generatedName).name;
    const explicitName = Boolean(options.preferredName);
    let planName = baseName;
    let suffix = 2;
    while (reservedNames.has(planName) || (await loadPlan(cwd, planName))) {
        if (explicitName) throw new Error(`Plan already exists: ${planName}`);
        planName = `${baseName}-${suffix++}`;
    }
    return planName;
}

/** Commit the new Plan and its shared lock together under the owner catalog. */
export async function saveNewPulledCollaborationPlan(
    cwd: string,
    planName: string,
    options: Pick<CreatePulledCollaborationPlanOptions, "body" | "attrs">,
): Promise<CreatePulledCollaborationPlanResult> {
    const planId = normalizePlanId(options.attrs.planId);
    if (!planId) throw new Error("Pulled collaboration Plan requires a planId");
    let path = await saveLocalHomePlan(cwd, {
        name: planName,
        markdown: options.body,
        overrides: options.attrs,
        options: { authoredPlanId: planId, pulledCollaboration: normalizeCollaborationFrontMatter(options.attrs) },
    });
    if (path === null) {
        path = await savePlan(cwd, planName, options.body, options.attrs, {
            collaborationLockBypass: COLLABORATION_LOCK_BYPASS.pull,
        });
        await updatePlanCollaborationMetadata(cwd, planName, options.attrs, COLLABORATION_LOCK_BYPASS.pull);
    }
    const loaded = await loadPlan(cwd, planName);
    if (!loaded) throw new Error(`Failed to create pulled Plan: ${planName}`);
    return { planName, path, attrs: loaded.attrs, body: loaded.body, markdown: loaded.markdown };
}

/**
 * Load a plan by name from the plans directory.
 *
 * @param {string} cwd
 * @param {string} planName - Filename without .md
 * @returns {Promise<{ path: string, markdown: string, attrs: PlanFrontMatter, controllerRevision: number, readAvailability?: PlanReadAvailability, body: string, revision: string, frontMatterRevision?: string, hasFrontMatter?: boolean } | null>}
 */
export async function loadPlan(cwd: string, planName: string): Promise<LoadedPlan | null> {
    if (isEpicArtifactPlanName(planName)) return null;
    const result = await loadPlanStrict(cwd, planName);
    if (result.kind === "not_found") return null;
    if (result.kind === "loaded") {
        return {
            path: result.path,
            markdown: result.markdown,
            attrs: result.attrs,
            controllerRevision: result.controllerRevision,
            readAvailability: result.readAvailability,
            body: result.body,
            revision: result.revision,
            frontMatterRevision: result.frontMatterRevision,
            hasFrontMatter: result.hasFrontMatter,
        };
    }
    if (result.kind === "malformed") throw result.error;
    throw new PlanFileIssueError(
        result.path,
        result.kind,
        planIssueMessage(result) || `Plan could not be loaded: ${result.path}`,
    );
}

/**
 * Load an external plan (a pre-existing markdown file not created by RunWield)
 * from any path. Applies defaults if front matter is missing.
 *
 * @param {string} absolutePath - Absolute path to the plan file
 * @returns {Promise<{ path: string, markdown: string, attrs: PlanFrontMatter, body: string, revision: string }>}
 */
export async function loadExternalPlan(absolutePath: string): Promise<LoadExternalPlanResult> {
    const markdown = await fsReadFile(absolutePath, "utf8");
    const { attrs, body } = parsePlanFrontMatter(markdown, {
        missingOrigin: "external",
    });
    // If front matter was missing, rewrite with defaults injected
    if (!hasFrontMatter(markdown)) {
        const withFm = injectFrontMatter(markdown, { origin: "external" });
        return {
            path: absolutePath,
            markdown: withFm,
            attrs,
            body,
            revision: await getPlanRevisionForText(withFm),
        };
    }
    return { path: absolutePath, markdown, attrs, body, revision: await getPlanRevisionForText(markdown) };
}

/**
 * Update the status field in a plan's front matter.
 *
 * If the plan file exists but has malformed front matter,
 * this function self-heals by rewriting front matter using
 * provided recovery metadata and then applying the target status.
 *
 * @param {string} cwd
 * @param {string} planName
 * @param {PlanFrontMatter["status"]} status
 * @param {Partial<PlanFrontMatter>} [recoveryAttrs]
 * @param {PlanWriteOptions} [options]
 * @returns {Promise<void>}
 */
export async function updatePlanStatus(
    cwd: string,
    planName: string,
    status: PlanFrontMatter["status"],
    recoveryAttrs: Partial<PlanFrontMatter> = {},
    options: PlanWriteOptions = {},
): Promise<void> {
    await updatePlanFrontMatter(cwd, planName, { ...recoveryAttrs, status }, {}, options);
}

/**
 * Update arbitrary plan front matter fields while preserving the body.
 * Passing null for optional fields clears them.
 *
 * @param {string} cwd
 * @param {string} planName
 * @param {Partial<PlanFrontMatter>} updates
 * @param {Partial<PlanFrontMatter>} [recoveryAttrs]
 * @param {PlanWriteOptions} [options]
 * @returns {Promise<PlanFrontMatter>}
 */
export async function updatePlanFrontMatter(
    cwd: string,
    planName: string,
    updates: Partial<PlanFrontMatter>,
    recoveryAttrs: Partial<PlanFrontMatter> = {},
    options: PlanWriteOptions = {},
): Promise<PlanFrontMatterWithCustomFields> {
    if (requiresPlanWorkflow(cwd))
        return await withLocalPlanWorkflow(cwd, planName, () =>
            updatePlanFrontMatter(cwd, planName, updates, recoveryAttrs, options),
        );
    if (currentPackageProject())
        return await updatePackageWorkflowMetadata(planName, updates, options.expectedRevision);
    return (await updateRetainedPlanFrontMatter(cwd, planName, updates, recoveryAttrs, options)).attrs;
}

/** The retained checkout event needs the revision written under its Plan lock. */
export async function updateRetainedPlanFrontMatter(
    cwd: string,
    planName: string,
    updates: Partial<PlanFrontMatter>,
    recoveryAttrs: Partial<PlanFrontMatter>,
    options: PlanWriteOptions,
) {
    return await withPlanLock(cwd, planName, async () => {
        const result = await preparePlanFileStrict(getStoredPlanPath(cwd, planName));
        if (result.kind === "not_found") throw new Error(`Plan not found: ${planName}`);
        if (result.kind === "malformed") throw result.error;
        if (result.kind !== "loaded") {
            throw new PlanFileIssueError(
                result.path,
                result.kind,
                planIssueMessage(result) || `Plan could not be updated: ${result.path}`,
            );
        }
        if (options.expectedPlanId !== undefined && result.attrs.planId !== options.expectedPlanId)
            throw new Error("Plan write source changed Plan ID.");
        assertSharedPlanWriteAllowed(result.attrs, options);
        if (options.expectedRevision === undefined) {
            throw new Error(`Plan Front Matter update for ${planName} requires expectedRevision.`);
        }
        if (result.revision !== options.expectedRevision) {
            throw new StalePlanWriteError(options.expectedRevision, result.revision);
        }
        const attrs = { ...recoveryAttrs, ...updates, updatedAt: updates.updatedAt ?? new Date().toISOString() };
        const normalizedAttrs: PlanFrontMatterWithCustomFields = parsePlanFrontMatter(
            injectFrontMatter(result.markdown, attrs),
        ).attrs;
        const previousValues = new Map(Object.entries(result.attrs));
        const storedValues = new Map(
            Object.entries(hasFrontMatter(result.markdown) ? extractYaml(result.markdown).attrs : {}),
        );
        const nextValues = new Map(Object.entries(normalizedAttrs));
        /** @type {Partial<PlanFrontMatter>} */
        const normalizedOverrides: PlanFrontMatterInput = {};
        for (const key of Object.keys(attrs)) {
            // Recovery attributes often contain the entire loaded Plan. Replacing
            // unchanged fields reformats YAML lists and invalidates sealed commits
            // during controller-only operations such as claiming a retry.
            // Explicit document updates must compare against the stored value:
            // parsing may already normalize a retired status that still needs
            // to be repaired on disk. Recovery defaults are not explicit edits.
            const previous = Object.hasOwn(updates, key) ? storedValues.get(key) : previousValues.get(key);
            if (JSON.stringify(nextValues.get(key)) === JSON.stringify(previous)) continue;
            /** @type {Record<string, unknown>} */ normalizedOverrides[key] =
                /** @type {Record<string, unknown>} */ normalizedAttrs[key];
        }
        await writeControllerState(
            cwd,
            { planName, planId: result.attrs.planId },
            pickControllerState({ ...updates, updatedAt: attrs.updatedAt }),
            {
                expectedRevision: options.expectedControllerRevision,
                ...(updates.worktreeId === null ? { recovery: null } : {}),
            },
        );
        const changesDocument = Object.keys(stripRuntimeFields(updates)).some((key) => key !== "summary");
        const withFm = planDocumentMarkdown(
            changesDocument ? mergeFrontMatterText(result.markdown, normalizedOverrides) : result.markdown,
        );
        const revision =
            withFm === result.markdown
                ? result.revision
                : await writePlanMarkdownWithRevision(result.path, withFm, result.revision);
        const { attrs: committedAttrs } = await prepareControllerMetadata(
            result.path,
            parsePlanFrontMatter(withFm).attrs,
        );
        return { attrs: committedAttrs, revision };
    });
}

/**
 * Future collaboration commands can use this narrow helper to update collaboration metadata
 * with an explicit lock bypass. When body is provided, the body and collaborationBodyHash
 * are updated together.
 *
 * @param {string} cwd
 * @param {string} planName
 * @param {Partial<PlanFrontMatter>} updates
 * @param {symbol} collaborationLockBypass
 * @param {{ body?: string }} [options]
 * @returns {Promise<PlanFrontMatter>}
 */
export async function updatePlanCollaborationMetadata(
    cwd: string,
    planName: string,
    updates: PlanFrontMatterInput,
    collaborationLockBypass: symbol,
    options: UpdatePlanCollaborationMetadataOptions = {},
): Promise<PlanFrontMatterWithCustomFields> {
    if (!currentPackageProject() && inspectLocalHomeStore(cwd).kind === "local")
        return await withLocalPlanWorkflow(cwd, planName, () =>
            updatePlanCollaborationMetadata(cwd, planName, updates, collaborationLockBypass, options),
        );
    const selection = currentPackageProject();
    if (selection)
        return await packageWorkflowLocks([planName], async () => {
            const plan = await selectedPackage(planName);
            if (options.expectedPlanId !== undefined && options.expectedPlanId !== plan.metadata.planId)
                throw new Error("Plan identity changed while updating collaboration metadata.");
            const view = await loadPackageWorkflowPlan({ planId: plan.metadata.planId });
            if (options.expectedRevision !== undefined && options.expectedRevision !== view.revision)
                throw new StalePlanWriteError(options.expectedRevision, view.revision);
            assertSharedPlanWriteAllowed(view.attrs, { collaborationLockBypass });
            const collaboration = normalizeCollaborationFrontMatter(updates);
            const next = Object.fromEntries(Object.entries(collaboration).filter(([, value]) => value !== undefined));
            if (typeof options.body === "string") {
                next.collaborationBodyHash = await hashPlanBody(options.body);
                if (collaborationLockBypass === COLLABORATION_LOCK_BYPASS.pull) {
                    const documents = packageDocumentText(plan.documents);
                    const update = await projectPlanFiles
                        .forOwner(selection)
                        .prepareWorkflowMetadataUpdate(plan, view.attrs, next);
                    await commitPulledPlanPackage(selection, {
                        before: { metadata: plan.metadata, documents },
                        metadata: { ...plan.metadata, ...update, revision: plan.metadata.revision + 1 },
                        documents: { ...documents, "context.md": options.body },
                    });
                    return (await loadPackageWorkflowPlan({ planId: plan.metadata.planId })).attrs;
                }
                const document = plan.documents.find((entry) => entry.name === "context.md");
                if (!document) throw new Error("Plan context is unavailable.");
                await savePlanPackageDocument(
                    selection,
                    plan.metadata.planId,
                    "context.md",
                    document.hash,
                    options.body,
                );
            }
            // Remote metadata never replaces the local lifecycle, controller, or execution binding.
            return await updatePackageWorkflowMetadata({ planId: plan.metadata.planId }, next);
        });
    cwd = (await resolveWorkflowPlanLocation(cwd, planName)).documentRoot;
    return await withPlanLock(cwd, planName, async () => {
        const plan = await prepareStoredPlan(cwd, planName);
        if (!plan) throw new Error(`Plan not found: ${planName}`);
        if (options.expectedPlanId !== undefined && options.expectedPlanId !== plan.attrs.planId)
            throw new Error("Plan identity changed while updating collaboration metadata.");
        if (options.expectedRevision !== undefined && options.expectedRevision !== plan.revision)
            throw new StalePlanWriteError(options.expectedRevision, plan.revision);
        const hasControlledBodyWrite = typeof options.body === "string";
        const nextBody = hasControlledBodyWrite ? options.body! : plan.body;
        const collaborationUpdates = normalizeCollaborationFrontMatter(updates);
        // Publishing records the uploaded snapshot even if local prose changed during the request.
        if (
            !hasControlledBodyWrite &&
            collaborationLockBypass !== COLLABORATION_LOCK_BYPASS.share &&
            collaborationLockBypass !== COLLABORATION_LOCK_BYPASS.push
        ) {
            delete collaborationUpdates.collaborationBodyHash;
        }
        const planMetadataUpdates = pickKnownPlanFrontMatter(updates);
        for (const key of [
            "collaborationState",
            "collaborationServerUrl",
            "collaborationSpaceId",
            "collaborationRevision",
            "collaborationBodyHash",
            "collaborationSyncedAt",
        ]) {
            delete (/** @type {Record<string, unknown>} */ planMetadataUpdates[key]);
        }
        const definedCollaborationUpdates = Object.fromEntries(
            Object.entries(collaborationUpdates).filter(([, value]) => value !== undefined),
        );
        const attrs = {
            ...pickKnownPlanFrontMatter(plan.attrs),
            ...planMetadataUpdates,
            ...definedCollaborationUpdates,
            bearerCapability: undefined,
            contentKey: undefined,
            reviewerUrl: undefined,
            collaborationSyncedAt: collaborationUpdates.collaborationSyncedAt ?? new Date().toISOString(),
            updatedAt: updates.updatedAt ?? new Date().toISOString(),
        };
        if (hasControlledBodyWrite) {
            attrs.collaborationBodyHash = await hashPlanBody(nextBody);
        }
        assertSharedPlanWriteAllowed(plan.attrs, { collaborationLockBypass });
        const sourceMarkdown = hasControlledBodyWrite ? injectFrontMatter(nextBody, plan.attrs) : plan.markdown;
        const markdown = mergeFrontMatterText(sourceMarkdown, attrs);
        await writePlanDocumentAndController({
            projectRoot: cwd,
            planName,
            operation: "collaboration_update",
            markdown,
            controllerUpdates: pickControllerState(attrs),
            expectedRevision: plan.revision,
            expectedControllerRevision: plan.controllerRevision,
        });
        return (await prepareControllerMetadata(plan.path, parsePlanFrontMatter(planDocumentMarkdown(markdown)).attrs))
            .attrs;
    });
}

/**
 * Clear local collaboration metadata after an intentional unshare cleanup.
 *
 * @param {string} cwd
 * @param {string} planName
 * @param {symbol} collaborationLockBypass
 * @param {{ updatedAt?: string }} [options]
 * @returns {Promise<PlanFrontMatter>}
 */
export async function clearPlanCollaborationMetadata(
    cwd: string,
    planName: string,
    collaborationLockBypass: symbol,
    options: ClearPlanCollaborationMetadataOptions = {},
): Promise<PlanFrontMatter> {
    if (!currentPackageProject() && inspectLocalHomeStore(cwd).kind === "local")
        return await withLocalPlanWorkflow(cwd, planName, () =>
            clearPlanCollaborationMetadata(cwd, planName, collaborationLockBypass, options),
        );
    if (collaborationLockBypass !== COLLABORATION_LOCK_BYPASS.unshare) {
        throw new Error("Clearing collaboration metadata requires the unshare collaboration lock bypass.");
    }
    if (currentPackageProject())
        return await packageWorkflowLocks([planName], async () => {
            const plan = await selectedPackage(planName);
            const view = await loadPackageWorkflowPlan({ planId: plan.metadata.planId });
            assertSharedPlanWriteAllowed(view.attrs, { collaborationLockBypass });
            const updates = Object.fromEntries(
                Object.values(COLLABORATION_FRONT_MATTER_KEYS).map((key) => [key, undefined]),
            );
            return await updatePackageWorkflowMetadata({ planId: plan.metadata.planId }, updates);
        });
    cwd = (await resolveWorkflowPlanLocation(cwd, planName)).documentRoot;
    return await withPlanLock(cwd, planName, async () => {
        const plan = await prepareStoredPlan(cwd, planName);
        if (!plan) throw new Error(`Plan not found: ${planName}`);
        assertSharedPlanWriteAllowed(plan.attrs, { collaborationLockBypass });
        const attrs: PlanFrontMatterInput = {
            updatedAt: options.updatedAt ?? new Date().toISOString(),
        };
        for (const key of Object.values(COLLABORATION_FRONT_MATTER_KEYS)) {
            /** @type {Record<string, unknown>} */ attrs[key] = undefined;
        }
        const markdown = mergeFrontMatterText(plan.markdown, attrs);
        await writePlanDocumentAndController({
            projectRoot: cwd,
            planName,
            operation: "collaboration_clear",
            markdown,
            controllerUpdates: pickControllerState(attrs),
            expectedRevision: plan.revision,
            expectedControllerRevision: plan.controllerRevision,
        });
        return (await prepareControllerMetadata(plan.path, parsePlanFrontMatter(planDocumentMarkdown(markdown)).attrs))
            .attrs;
    });
}

/**
 * @param {PlanParseIssue} issue
 * @returns {PlanDocumentDiagnostic}
 */
function documentDiagnostic(issue: PlanParseIssue): PlanDocumentDiagnostic {
    return {
        name: issue.name,
        path: issue.path,
        kind:
            issue.error instanceof PlanFrontMatterParseError
                ? "malformed"
                : issue.error instanceof PlanFileIssueError && issue.error.kind === "not_file"
                  ? "not_file"
                  : "unreadable",
        message: issue.message,
    };
}

/**
 * @param {string} dir
 * @param {string[]} prefix
 * @param {Array<{ name: string, path: string, attrs: PlanFrontMatter, readAvailability?: PlanReadAvailability }>} results
 * @param {PlanParseIssue[]} [parseIssues]
 * @param {boolean} [documentOnly] Read file metadata without entering runtime storage.
 * @returns {Promise<void>}
 */
async function collectPlans(
    dir: string,
    prefix: string[],
    results: Array<PlanListEntry>,
    parseIssues?: PlanParseIssue[],
    documentOnly: boolean = false,
): Promise<void> {
    for await (const entry of await fsReaddir(dir, { withFileTypes: true })) {
        const entryPath = join(dir, entry.name);
        const name = [...prefix, entry.name.replace(/\.md$/, "")].join("/");
        if (entry.isDirectory()) {
            if (entry.name.endsWith(".md")) {
                parseIssues?.push({
                    name,
                    path: entryPath,
                    message: `Plan path is a directory, not a markdown file: ${entryPath}`,
                    error: new PlanFileIssueError(
                        entryPath,
                        "not_file",
                        `Plan path is a directory, not a markdown file: ${entryPath}`,
                    ),
                });
                continue;
            }
            if (prefix.length === 0 && isHiddenPlanName(entry.name)) continue;
            await collectPlans(entryPath, [...prefix, entry.name], results, parseIssues, documentOnly);
            continue;
        }
        if (!entry.name.endsWith(".md")) continue;
        if (isEpicArtifactPlanName(name)) continue;
        if (!entry.isFile()) {
            parseIssues?.push({
                name,
                path: entryPath,
                message: `Plan path is not a regular markdown file: ${entryPath}`,
                error: new PlanFileIssueError(
                    entryPath,
                    "not_file",
                    `Plan path is not a regular markdown file: ${entryPath}`,
                ),
            });
            continue;
        }
        try {
            const markdown = await fsReadFile(entryPath, "utf8");
            try {
                const { attrs } = parsePlanFrontMatter(markdown);
                const current = documentOnly ? { attrs } : await withControllerMetadata(entryPath, attrs);
                results.push({ name, path: entryPath, ...current });
            } catch (error) {
                if (error instanceof ProjectRuntimeEntryRefusedError) throw error;
                const wrapped = new PlanFrontMatterParseError(entryPath, { cause: error });
                parseIssues?.push({ name, path: entryPath, message: formatErrorMessage(error), error: wrapped });
            }
        } catch (error) {
            if (error instanceof ProjectRuntimeEntryRefusedError) throw error;
            parseIssues?.push({ name, path: entryPath, message: formatErrorMessage(error), error });
        }
    }
}

/**
 * List all saved plans in the project's plans directory in canonical UI order.
 *
 * @param {string} cwd
 * @returns {Promise<Array<{ name: string, path: string, attrs: PlanFrontMatter, readAvailability?: PlanReadAvailability }>>}
 */
export async function listPlans(cwd: string): Promise<Array<PlanListEntry>> {
    return await readLocalHomeStore(
        cwd,
        () => listPlansInProject(cwd),
        () => [],
    );
}

/**
 * @param {string} cwd
 * @returns {ReturnType<typeof listPlans>}
 */
async function listPlansInProject(cwd: string): Promise<Array<PlanListEntry>> {
    const owner = currentPackageProject();
    if (owner) return await projectPlanFiles.forOwner(owner).listWorkflowPlans(currentPackageSelection());
    return await listPlansWithTargetChildren(cwd, null);
}

/**
 * Replace the same-name projection first, leaving conflicting IDs visible to identity checks.
 * An ID-only match remains a fallback for a renamed Plan's stale projection.
 * @param {Pick<PlanResourceEntry, "name" | "attrs">[]} plans
 * @param {string} name
 * @param {string | undefined} planId
 * @returns {number}
 */
function findCatalogPlanIndex(
    plans: Pick<PlanResourceEntry, "name" | "attrs">[],
    name: string,
    planId: string | undefined,
): number {
    const named = plans.findIndex((plan) => plan.name === name);
    return named >= 0 ? named : planId ? plans.findIndex((plan) => plan.attrs.planId === planId) : -1;
}

/**
 * List saved plans, reading target-branch children only for `onlyEpic` when it
 * is given. Catalog evidence uses existing Git snapshots; remote refresh belongs
 * to the selected Epic's workflow. A scoped lookup also avoids reading every
 * Plan on unrelated Epic branches.
 *
 * @param {string} cwd
 * @param {string | null} onlyEpic
 * @returns {Promise<Array<{ name: string, path: string, attrs: PlanFrontMatter, readAvailability?: PlanReadAvailability }>>}
 */
async function listPlansWithTargetChildren(cwd: string, onlyEpic: string | null): Promise<Array<PlanListEntry>> {
    return (await readPlansWithTargetChildren(cwd, onlyEpic, false)).plans;
}

/**
 * @param {string} cwd
 * @param {string | null} onlyEpic
 * @param {boolean} display
 */
async function readPlansWithTargetChildren(cwd: string, onlyEpic: string | null, display: boolean) {
    return await withProjectRuntimeReadScope(async () => {
        const dir = getPlansDir(cwd);
        const results: Array<PlanListEntry> = [];
        const parseIssues: PlanParseIssue[] = [];
        const diagnostics: Map<string, PlanDocumentDiagnostic> = new Map();
        try {
            await assertContainedProjectPath(cwd, dir);
            await collectPlans(dir, [], results, parseIssues);
        } catch (error) {
            if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
        }
        const access = await inspectProjectRuntimeReadAccess(cwd);
        if (access.kind === "blocked") throw new ProjectRuntimeEntryRefusedError(access);
        if (access.kind === "pending") {
            if (!display && parseIssues.length) throw parseIssues[0].error;
            return { plans: results.sort(comparePlansForList), diagnostics: parseIssues.map(documentDiagnostic) };
        }
        const unavailableTargets = new Map<string | undefined, string>();
        for (const projectPlan of [...results]) {
            const targetBranch =
                typeof projectPlan.attrs.targetBranch === "string" ? projectPlan.attrs.targetBranch.trim() : "";
            if (!targetBranch || !isProjectPlan(projectPlan.attrs)) continue;
            if (onlyEpic !== null && projectPlan.name !== onlyEpic) continue;
            const repository = await probeGitRepository(cwd);
            if (repository.state === "not_git") continue;
            if (!repository.ok) throw new Error(repository.message);
            let targetChildren;
            try {
                if (display) {
                    const catalog = await readTargetBranchPlanCatalogByParent(cwd, targetBranch, projectPlan.name);
                    targetChildren = catalog.plans;
                    for (const diagnostic of catalog.diagnostics) {
                        diagnostics.set(diagnostic.name, diagnostic);
                        const index = findCatalogPlanIndex(results, diagnostic.name, diagnostic.planId);
                        if (index >= 0) results.splice(index, 1);
                    }
                } else targetChildren = await findTargetBranchPlansByParent(cwd, targetBranch, projectPlan.name);
            } catch (error) {
                if (error instanceof TargetBranchSnapshotUnavailableError) {
                    unavailableTargets.set(projectPlan.name, `${WORKFLOW_DETAILS_PENDING} ${error.message}`);
                    continue;
                }
                throw error;
            }
            for (const child of targetChildren) {
                const index = findCatalogPlanIndex(results, child.name, child.attrs.planId);
                if (
                    index >= 0 &&
                    results[index].name === child.name &&
                    results[index].attrs.planId &&
                    child.attrs.planId &&
                    results[index].attrs.planId !== child.attrs.planId
                ) {
                    throw new Error(
                        `Target Plan ${child.name} has a different Plan ID. Your files have not been changed.`,
                    );
                }
                if (display) {
                    diagnostics.delete(child.name);
                    for (let i = parseIssues.length - 1; i >= 0; i--) {
                        if (parseIssues[i].name === child.name) parseIssues.splice(i, 1);
                    }
                }
                const metadata = await withControllerMetadata(getStoredPlanPath(cwd, child.name), child.attrs);
                const item = { name: child.name, path: child.path, ...metadata };
                if (index < 0) results.push(item);
                else results[index] = item;
            }
        }
        const attempts = await listControllerDocumentWorktrees(cwd);
        for (const attempt of attempts) {
            if (attempts.filter((entry) => entry.planName === attempt.planName).length !== 1) continue;
            let execution;
            try {
                execution = attempt.documentUnavailable ? null : await loadPlan(attempt.path, attempt.planName);
            } catch (error) {
                if (!display || !(error instanceof PlanFrontMatterParseError)) throw error;
                const index = findCatalogPlanIndex(results, attempt.planName, attempt.planId);
                if (index >= 0) results.splice(index, 1);
                for (let i = parseIssues.length - 1; i >= 0; i--) {
                    if (parseIssues[i].name === attempt.planName) parseIssues.splice(i, 1);
                }
                diagnostics.set(attempt.planName, {
                    name: attempt.planName,
                    path: error.path,
                    kind: "malformed",
                    message: error.cause instanceof Error ? error.cause.message : error.message,
                    ...(attempt.planId ? { planId: attempt.planId } : {}),
                });
                continue;
            }
            if (display) diagnostics.delete(attempt.planName);
            if (!execution) {
                // A missing or archived authority cannot expose a stale primary copy.
                // Direct Plan loading owns the recovery error, not the project catalog.
                const index = findCatalogPlanIndex(results, attempt.planName, attempt.planId);
                if (index >= 0) results.splice(index, 1);
                const issueIndex = parseIssues.findIndex((issue) => issue.name === attempt.planName);
                if (issueIndex >= 0) parseIssues.splice(issueIndex, 1);
                continue;
            }
            if (attempt.planId && execution.attrs.planId && execution.attrs.planId !== attempt.planId) {
                throw new Error(
                    `The execution directory contains a different Plan at ${execution.path}. Your files have not been changed.`,
                );
            }
            const index = findCatalogPlanIndex(results, attempt.planName, attempt.planId);
            const item = {
                name: attempt.planName,
                path: execution.path,
                attrs: execution.attrs,
                readAvailability: execution.readAvailability,
            };
            if (index < 0) results.push(item);
            else results[index] = item;
            const issueIndex = parseIssues.findIndex((issue) => issue.name === attempt.planName);
            if (issueIndex >= 0) parseIssues.splice(issueIndex, 1);
        }
        if (!display && parseIssues.length > 0) {
            const issue = parseIssues[0];
            if (issue.error instanceof Error) throw issue.error;
            throw new PlanFileIssueError(issue.path, "malformed", issue.message);
        }
        for (const plan of results) {
            const message = unavailableTargets.get(plan.name) || unavailableTargets.get(plan.attrs.parentPlan);
            if (message) plan.readAvailability = { kind: "pending", message };
        }
        for (const issue of parseIssues) {
            if (!diagnostics.has(issue.name)) diagnostics.set(issue.name, documentDiagnostic(issue));
        }
        return { plans: results.sort(comparePlansForList), diagnostics: [...diagnostics.values()] };
    });
}

/**
 * List local Plan documents for selection. Deliberately does not enter runtime
 * storage, fetch Git refs, repair worktrees, or adopt external Markdown files.
 * Loading the selected Plan is a separate command phase.
 * @param {string} cwd
 * @returns {Promise<Array<{ name: string, path: string, attrs: PlanFrontMatter, readAvailability?: PlanReadAvailability }>>}
 */
export async function listPlanDocuments(cwd: string): Promise<Array<PlanListEntry>> {
    return await readLocalHomeStore(
        cwd,
        () => listPlanDocumentsInProject(cwd),
        () => [],
    );
}

/**
 * @param {string} cwd
 * @returns {ReturnType<typeof listPlanDocuments>}
 */
async function listPlanDocumentsInProject(cwd: string): Promise<Array<PlanListEntry>> {
    const owner = currentPackageProject();
    if (owner) {
        const catalog = await listPlanPackageHeaders(owner);
        if (catalog.issues.length) throw new Error(catalog.issues[0].message);
        const names = new Map(catalog.packages.map(({ metadata }) => [metadata.planId, metadata.name]));
        return catalog.packages
            .filter(({ metadata }) => !metadata.archive || metadata.archive.restoredAt)
            .map(({ path, metadata }) => ({
                name: metadata.name,
                path: join(path, "context.md"),
                attrs: {
                    ...metadata.definition,
                    ...metadata.controller,
                    planId: metadata.planId,
                    createdAt: metadata.createdAt,
                    parentPlan: metadata.parentPlanId
                        ? names.get(metadata.parentPlanId) || metadata.parentPlanId
                        : undefined,
                    dependencies: metadata.dependencyPlanIds.map((id) => names.get(id) || id),
                    worktreeId: metadata.workflow?.attempt?.attemptId,
                } as PlanFrontMatter,
            }))
            .sort(comparePlansForList);
    }
    /** @type {Array<{ name: string, path: string, attrs: PlanFrontMatter, readAvailability?: PlanReadAvailability }>} */
    const plans: Array<PlanListEntry> = [];
    /** @type {PlanParseIssue[]} */
    const issues: PlanParseIssue[] = [];
    try {
        await collectPlans(getPlansDir(cwd), [], plans, issues, true);
    } catch (error) {
        if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
    }
    for (const issue of issues) {
        if (issue.error instanceof Error) throw issue.error;
        throw new PlanFileIssueError(issue.path, "malformed", issue.message);
    }
    return plans.sort(comparePlansForList);
}

const ARCHIVED_DIR_NAME = "archived";

/**
 * @param {string} cwd
 * @returns {string}
 */
function getArchivedPlansDir(cwd: string): string {
    return join(getPlansDir(cwd), ARCHIVED_DIR_NAME);
}

/**
 * @param {string} cwd
 * @param {string} absolutePath
 * @returns {string}
 */
function projectRelativePath(cwd: string, absolutePath: string): string {
    return relative(cwd, absolutePath).replaceAll("\\", "/");
}

/**
 * @param {string} cwd
 * @param {string} planName
 * @returns {{ name: string, segments: string[], filePath: string }}
 */
function getArchivedPlanLocation(cwd: string, planName: string): StoredPlanLocation {
    const { segments } = canonicalizeStoredPlanName(planName);
    const archiveSegments = segments[0] === ARCHIVED_DIR_NAME ? segments.slice(1) : segments;
    if (archiveSegments.length === 0) throw new Error("Archived plan name cannot be empty");
    return {
        name: archiveSegments.join("/"),
        segments: archiveSegments,
        filePath: join(getArchivedPlansDir(cwd), ...archiveSegments) + ".md",
    };
}

/**
 * @param {string} path
 * @returns {Promise<boolean>}
 */
async function fileExists(path: string): Promise<boolean> {
    try {
        const stat = await fsStat(path);
        return stat.isFile();
    } catch {
        return false;
    }
}

/**
 * @param {string} cwd
 * @param {string} planNameOrId
 * @returns {Promise<{ name: string, path: string, attrs: PlanFrontMatter, body: string, markdown: string }>}
 */
async function resolveActivePlanNameOrId(cwd: string, planNameOrId: string): Promise<ResolveActivePlanNameOrIdResult> {
    if (isHiddenPlanName(canonicalizeStoredPlanName(planNameOrId).name)) {
        throw new Error(`Use an active Plan name, not ${ARCHIVED_DIR_NAME}/...: ${planNameOrId}`);
    }
    const { preparePlanWorkflow } = await import("./plan-store/preparation.ts");
    await preparePlanWorkflow(cwd, planNameOrId);
    // Archive and restore move documents; resolving a name must not start a planning attempt.
    const location = await resolveWorkflowPlanLocation(cwd, planNameOrId, { readOnly: true });
    const byName = location.plan;
    if (byName) {
        if ("publishedSnapshot" in location && location.publishedSnapshot) {
            throw new Error(
                `Plan ${planNameOrId} exists only as a published read snapshot. Restore a local document before archiving.`,
            );
        }
        const { name } = canonicalizeStoredPlanName(planNameOrId);
        if (isHiddenPlanName(name)) {
            throw new Error(`Use an active Plan name, not ${ARCHIVED_DIR_NAME}/...: ${planNameOrId}`);
        }
        return {
            name,
            ...byName,
            ...(await prepareControllerMetadata(byName.path, parsePlanFrontMatter(byName.markdown).attrs)),
        };
    }

    const planId = normalizePlanId(planNameOrId);
    if (planId) {
        const matches = (await listPlans(cwd)).filter((plan) => plan.attrs.planId === planId);
        if (matches.length > 1) {
            throw new Error(`Duplicate planId values found for ${planId}; repair plan front matter before continuing.`);
        }
        if (matches.length === 1) {
            await preparePlanWorkflow(cwd, matches[0].name);
            const loaded = await prepareStoredPlan(getPlanDocumentRoot(matches[0].path), matches[0].name);
            if (loaded) return { name: matches[0].name, ...loaded };
        }
    }

    throw new Error(`Active Plan not found: ${planNameOrId}`);
}

/**
 * @param {string} cwd
 * @param {string} archivedPlanNameOrId
 * @returns {Promise<{ name: string, path: string, attrs: PlanFrontMatter, body: string, markdown: string }>}
 */
async function resolveArchivedPlanNameOrId(
    cwd: string,
    archivedPlanNameOrId: string,
): Promise<ResolveActivePlanNameOrIdResult> {
    const archived = await loadArchivedPlan(cwd, archivedPlanNameOrId);
    if (archived) return archived;
    throw new Error(`Archived Plan not found: ${archivedPlanNameOrId}`);
}

/**
 * Archive an active Plan by name or planId into docs/plans/archived/.
 * @param {string} cwd
 * @param {string} planNameOrId
 * @param {ArchivePlanOptions} [options]
 * @returns {Promise<{ name: string, fromPath: string, toPath: string, relativePath: string, attrs: PlanFrontMatter, artifacts?: Array<{ fileName: string, relativePath: string }> }>}
 */
export async function archivePlan(
    cwd: string,
    planNameOrId: string,
    options: ArchivePlanOptions = {},
): Promise<ArchivePlanResult> {
    if (!currentPackageProject() && (await inspectLocalHomeStore(cwd)).kind === "local")
        return await withLocalPlanWorkflow(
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
        const source = await projectPlanFiles.forOwner(owner).readResource({ planId }, undefined, true);
        await (
            await import("./plan-store/archiving.ts")
        ).archiveProjectCatalogPlan(owner, planId, {
            ...options,
            expectedRevision: options.expectedRevision ?? source.revision,
        });
        return {
            name: source.name,
            fromPath: source.path,
            toPath: source.path,
            relativePath: projectRelativePath(cwd, source.path),
            attrs: source.attrs,
            artifacts: [],
        };
    }
    const source = await resolveActivePlanNameOrId(cwd, planNameOrId);
    if (options.expectedPlanId !== undefined && source.attrs.planId !== options.expectedPlanId)
        throw new Error("Archive source changed Plan ID.");
    cwd = getPlanDocumentRoot(source.path);
    if (source.name.split("/")[0] === ARCHIVED_DIR_NAME) {
        throw new Error(`Cannot archive from ${ARCHIVED_DIR_NAME}/...; choose an active Plan name.`);
    }

    const worktreeStatus = options.abandonedWorktree ? "abandoned" : source.attrs.worktreeStatus;
    if (isRecoverableWorktreeStatus(worktreeStatus)) {
        throw new Error(
            `Cannot archive ${source.name}: worktreeStatus ${worktreeStatus} is recoverable. Resolve or abandon the worktree before archiving; --force does not bypass recoverable worktree guards.`,
        );
    }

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
    /** @type {Partial<PlanFrontMatter>} */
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
    return await withPlanCatalogLock(
        cwd,
        async () =>
            await withPlanLock(cwd, source.name, async () => {
                const lockedSource = await resolveActivePlanNameOrId(cwd, source.name);
                if (
                    (await getPlanRevisionForText(lockedSource.markdown)) !==
                    (await getPlanRevisionForText(source.markdown))
                ) {
                    throw new StalePlanWriteError(
                        await getPlanRevisionForText(source.markdown),
                        await getPlanRevisionForText(lockedSource.markdown),
                    );
                }
                await fsMkdir(join(getArchivedPlansDir(cwd), ...destination.segments.slice(0, -1)), {
                    recursive: true,
                });
                await atomicWriteTextFileIfAbsent(destination.filePath, markdown);
                /** @type {MoveEpicArtifactResult[]} */
                let movedArtifacts: MoveEpicArtifactResult[] = [];
                try {
                    movedArtifacts =
                        source.attrs.classification === "PROJECT" && source.name.split("/").length === 1
                            ? await moveCheckoutEpicArtifacts(cwd, source.name, true)
                            : [];
                    await fsRm(source.path);
                    await syncDirectory(dirname(source.path));
                    await syncDirectory(dirname(destination.filePath));
                    for (const artifact of movedArtifacts) await syncDirectory(dirname(artifact.toPath));
                } catch (error) {
                    for (const artifact of movedArtifacts.toReversed()) {
                        await fs.rename(artifact.toPath, artifact.fromPath).catch(() => {});
                    }
                    await fsRm(destination.filePath).catch(() => {});
                    throw error;
                }
                return {
                    name: source.name,
                    fromPath: source.path,
                    toPath: destination.filePath,
                    relativePath: projectRelativePath(cwd, destination.filePath),
                    attrs: parsePlanFrontMatter(markdown).attrs,
                    artifacts: movedArtifacts.map((artifact) => ({
                        fileName: artifact.fileName,
                        relativePath: artifact.relativePath,
                    })),
                };
            }),
    );
}

/**
 * Archive active parent or standalone Plans whose status exactly matches the requested lifecycle status.
 *
 * Child FEATURE statuses are ignored for matching. When a parent Plan matches,
 * its child FEATURE Plans are archived with it regardless of child lifecycle status.
 * Best-effort semantics: successful archives are moved even when another matching
 * parent or child Plan fails.
 *
 * @param {string} cwd
 * @param {PlanFrontMatter["status"]} status
 * @param {ArchivePlanOptions} [options]
 * @returns {Promise<BulkArchivePlansResult>}
 */
export async function archivePlansByStatus(
    cwd: string,
    status: PlanFrontMatter["status"],
    options: ArchivePlanOptions = {},
): Promise<BulkArchivePlansResult> {
    return await (await import("./plan-store/archiving.ts")).archivePlansByStatus(cwd, status, options);
}

/**
 * List archived Plans under docs/plans/archived/.
 * @param {string} cwd
 * @returns {Promise<ArchivedPlanEntry[]>}
 */
export async function listArchivedPlans(cwd: string): Promise<ArchivedPlanEntry[]> {
    return await readLocalHomeStore(
        cwd,
        () => listArchivedPlansInProject(cwd),
        () => [],
    );
}

/** @param {string} cwd @returns {Promise<ArchivedPlanEntry[]>} */
async function listArchivedPlansInProject(cwd: string): Promise<ArchivedPlanEntry[]> {
    const owner = currentPackageProject();
    if (owner) {
        const plans = await projectPlanFiles.forOwner(owner).listArchived();
        return plans.map((plan) => ({ ...plan, relativePath: projectRelativePath(cwd, plan.path) }));
    }
    const dir = getArchivedPlansDir(cwd);
    /** @type {Array<{ name: string, path: string, attrs: PlanFrontMatter, readAvailability?: PlanReadAvailability }>} */
    const results: Array<PlanListEntry> = [];
    /** @type {PlanParseIssue[]} */
    const parseIssues: PlanParseIssue[] = [];
    try {
        await collectPlans(dir, [], results, parseIssues);
    } catch (error) {
        if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
    }
    /** @type {import("./plan-store/controllers.ts").ControllerDocumentWorktree[]} */
    let attempts: ControllerDocumentWorktree[];
    try {
        attempts = await listControllerDocumentWorktrees(cwd);
    } catch (error) {
        if (!(error instanceof ProjectRuntimeReadPendingError)) throw error;
        // Local documents already carry a pending notice; unknown workflow authority cannot replace them.
        attempts = [];
    }
    for (const attempt of attempts) {
        if (attempts.filter((entry) => entry.planName === attempt.planName).length !== 1) continue;
        if (attempt.documentUnavailable) {
            const index = results.findIndex((plan) => plan.name === attempt.planName);
            if (index >= 0) results.splice(index, 1);
            continue;
        }
        const archived = await loadArchivedPlanByName(attempt.path, attempt.planName);
        if (!archived || (attempt.planId && archived.attrs.planId !== attempt.planId)) continue;
        const index = results.findIndex((plan) => plan.name === attempt.planName);
        const item = {
            name: attempt.planName,
            path: archived.path,
            attrs: archived.attrs,
            readAvailability: archived.readAvailability,
        };
        if (index < 0) results.push(item);
        else results[index] = item;
    }
    for (const issue of parseIssues) {
        console.warn(`Skipping malformed archived Plan ${projectRelativePath(cwd, issue.path)}: ${issue.message}`);
    }
    return results
        .sort((a, b) => a.name.localeCompare(b.name))
        .map((plan) => ({
            name: plan.name,
            planName: plan.name,
            relativePath: projectRelativePath(cwd, plan.path),
            path: plan.path,
            attrs: plan.attrs,
            readAvailability: plan.readAvailability,
            status: plan.attrs.status,
            summary: plan.attrs.summary || "",
            planId: plan.attrs.planId,
        }));
}

/**
 * Delete one top-level archived Plan unit. If the Plan has an archived child
 * directory, every file in that directory must be markdown and is removed with
 * the parent Plan.
 *
 * @param {string} cwd
 * @param {string} archivedPlanName
 * @returns {Promise<string[]>}
 */
export async function deleteArchivedPlanUnit(cwd: string, archivedPlanName: string): Promise<string[]> {
    const owner = inspectLocalHomeStore(cwd);
    if (owner.kind === "local" || owner.kind === "empty")
        throw new Error("Pruning home Plans requires a confirmed retention preview.");
    const location = getArchivedPlanLocation(cwd, archivedPlanName);
    if (location.segments.length !== 1) {
        throw new Error(`Archived Plan prune target must be top-level: ${archivedPlanName}`);
    }
    const directoryPath = join(getArchivedPlansDir(cwd), location.name);

    return await withPlanCatalogLock(cwd, async () => {
        const removedPaths = [];
        let planStat;
        try {
            planStat = await fsStat(location.filePath);
        } catch (error) {
            if (error instanceof Error && "code" in error && error.code === "ENOENT") {
                throw new Error(`Archived Plan not found: ${location.name}`);
            }
            throw error;
        }
        if (!planStat.isFile()) {
            throw new Error(`Archived Plan is not a file: ${projectRelativePath(cwd, location.filePath)}`);
        }

        let directoryExists = false;
        const directoryEntries = [];
        try {
            const directoryStat = await fsStat(directoryPath);
            if (!directoryStat.isDirectory()) {
                throw new Error(
                    `Refusing to prune ${location.name}: archived Plan directory path is not a directory ${projectRelativePath(
                        cwd,
                        directoryPath,
                    )}`,
                );
            }
            directoryExists = true;
            for await (const entry of await fsReaddir(directoryPath, { withFileTypes: true })) {
                const entryPath = join(directoryPath, entry.name);
                if (!entry.isFile() || !entry.name.endsWith(".md")) {
                    throw new Error(
                        `Refusing to prune ${location.name}: archived Plan directory contains non-markdown entry ${projectRelativePath(
                            cwd,
                            entryPath,
                        )}`,
                    );
                }
                directoryEntries.push(entryPath);
            }
        } catch (error) {
            if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
        }

        await fsRm(location.filePath);
        removedPaths.push(projectRelativePath(cwd, location.filePath));
        if (directoryExists) {
            await fsRm(directoryPath, { recursive: true });
            removedPaths.push(...directoryEntries.map((entryPath) => projectRelativePath(cwd, entryPath)));
        }
        await syncDirectory(dirname(location.filePath));
        if (directoryExists) await syncDirectory(dirname(directoryPath));
        return removedPaths.sort((a, b) => a.localeCompare(b));
    });
}

/**
 * @param {string} cwd
 * @param {string} archivedPlanName
 * @returns {Promise<ArchivedPlanDocument | null>}
 */
async function loadArchivedPlanByName(cwd: string, archivedPlanName: string): Promise<ArchivedPlanDocument | null> {
    const { name, filePath } = getArchivedPlanLocation(cwd, archivedPlanName);
    let markdown;
    try {
        markdown = await fsReadFile(filePath, "utf8");
    } catch (error) {
        if (error instanceof Error && "code" in error && error.code === "ENOENT") return null;
        throw error;
    }

    try {
        const { attrs, body } = parsePlanFrontMatter(markdown);
        const current = await withControllerMetadata(filePath, attrs);
        return {
            name,
            path: filePath,
            markdown,
            attrs: current.attrs,
            readAvailability: current.readAvailability,
            body,
            revision: await getPlanRevisionForText(markdown),
        };
    } catch (error) {
        if (error instanceof ProjectRuntimeEntryRefusedError) throw error;
        throw new Error(`Malformed archived Plan ${projectRelativePath(cwd, filePath)}: ${formatErrorMessage(error)}`);
    }
}

/**
 * Load an archived Plan by archived name/path or durable planId.
 * @param {string} cwd
 * @param {string} archivedPlanNameOrId
 * @returns {Promise<ArchivedPlanDocument | null>}
 */
export async function loadArchivedPlan(
    cwd: string,
    archivedPlanNameOrId: string,
    byId = false,
): Promise<ArchivedPlanDocument | null> {
    return await readLocalHomeStore(
        cwd,
        () => loadArchivedPlanInProject(cwd, archivedPlanNameOrId, byId),
        () => null,
    );
}

/** @param {string} cwd @param {string} archivedPlanNameOrId @returns {Promise<ArchivedPlanDocument | null>} */
async function loadArchivedPlanInProject(
    cwd: string,
    archivedPlanNameOrId: string,
    byId: boolean,
): Promise<ArchivedPlanDocument | null> {
    const owner = currentPackageProject();
    if (owner)
        return await projectPlanFiles
            .forOwner(owner)
            .readArchivedResource(byId ? { planId: archivedPlanNameOrId } : archivedPlanNameOrId);
    if (byId) {
        const matches = (await listArchivedPlans(cwd)).filter((plan) => plan.planId === archivedPlanNameOrId);
        if (matches.length > 1) throw new Error(`Duplicate archived Plan ID: ${archivedPlanNameOrId}`);
        const result = matches[0]
            ? await loadArchivedPlanByName(getPlanDocumentRoot(matches[0].path), matches[0].name)
            : null;
        return result?.attrs.planId === archivedPlanNameOrId ? result : null;
    }
    const name = getArchivedPlanLocation(cwd, archivedPlanNameOrId).name;
    let attempts;
    try {
        attempts = (await listControllerDocumentWorktrees(cwd)).filter((entry) => entry.planName === name);
    } catch (error) {
        if (!(error instanceof ProjectRuntimeReadPendingError)) throw error;
        return await loadArchivedPlanByName(cwd, archivedPlanNameOrId);
    }
    if (attempts.length === 1) {
        assertControllerDocumentAvailable(attempts[0]);
        const archived = await loadArchivedPlanByName(attempts[0].path, name);
        if (archived && (!attempts[0].planId || archived.attrs.planId === attempts[0].planId)) return archived;
    }
    const byName = await loadArchivedPlanByName(cwd, archivedPlanNameOrId);
    if (byName) return byName;

    const planId = normalizePlanId(archivedPlanNameOrId);
    if (!planId) return null;

    const matches = (await listArchivedPlans(cwd)).filter((plan) => plan.planId === planId);
    if (matches.length > 1) {
        throw new Error(`Duplicate archived planId values found for ${planId}; use an archived Plan name instead.`);
    }
    if (matches.length === 0) return null;
    return await loadArchivedPlanByName(getPlanDocumentRoot(matches[0].path), matches[0].name);
}

/**
 * Update front matter for an archived Plan without restoring it.
 * @param {string} cwd
 * @param {string} archivedPlanNameOrId
 * @param {Partial<PlanFrontMatter>} updates
 * @returns {Promise<PlanFrontMatter>}
 */
export async function updateArchivedPlanFrontMatter(
    cwd: string,
    archivedPlanNameOrId: string,
    updates: Partial<PlanFrontMatter>,
): Promise<PlanFrontMatter> {
    if (!currentPackageProject() && inspectLocalHomeStore(cwd).kind === "local")
        return await withLocalProjectAction(cwd, () =>
            updateArchivedPlanFrontMatter(cwd, archivedPlanNameOrId, updates),
        );
    if (currentPackageProject()) {
        const archived = await loadArchivedPlan(cwd, archivedPlanNameOrId);
        if (!archived) throw new Error(`Archived Plan not found: ${archivedPlanNameOrId}`);
        const current = await loadPackageWorkflowPlan(archived.name);
        return await updatePackageWorkflowMetadata(archived.name, updates, current.revision);
    }
    await prepareWorktreeRegistry(cwd);
    const plan = await loadArchivedPlan(cwd, archivedPlanNameOrId);
    if (!plan) throw new Error(`Archived Plan not found: ${archivedPlanNameOrId}`);
    const prepared = await prepareControllerMetadata(plan.path, parsePlanFrontMatter(plan.markdown).attrs);
    const attrs = { ...prepared.attrs, ...updates, updatedAt: updates.updatedAt ?? new Date().toISOString() };
    const withFm = injectFrontMatter(plan.body, attrs);
    await writePlanMarkdownWithRevision(plan.path, withFm, await getPlanRevisionForText(plan.markdown));
    return parsePlanFrontMatter(withFm).attrs;
}

/**
 * Restore an archived Plan with its saved name and ID.
 */
export async function restoreArchivedPlan(
    cwd: string,
    archivedPlanNameOrId: string,
    options: RestoreArchivedPlanOptions = {},
): Promise<ArchivePlanResult> {
    if (!currentPackageProject() && (await inspectLocalHomeStore(cwd)).kind === "local")
        return await withLocalProjectAction(cwd, () => restoreArchivedPlan(cwd, archivedPlanNameOrId, options));
    const owner = currentPackageProject();
    if (owner) {
        const archived = await loadArchivedPlan(cwd, archivedPlanNameOrId, options.byId);
        if (!archived) throw new Error(`Archived Plan not found: ${archivedPlanNameOrId}`);
        const planId = archived.attrs.planId;
        if (!isPlanId(planId)) throw new Error("Restore requires a durable Plan ID.");
        if (options.expectedPlanId !== undefined && options.expectedPlanId !== planId)
            throw new Error("Restore source changed Plan ID.");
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
    }
    await prepareWorktreeRegistry(cwd);
    const archived = options.byId
        ? await loadArchivedPlan(cwd, archivedPlanNameOrId, true)
        : await resolveArchivedPlanNameOrId(cwd, archivedPlanNameOrId);
    if (!archived) throw new Error(`Archived Plan not found: ${archivedPlanNameOrId}`);
    if (options.expectedPlanId !== undefined && archived.attrs.planId !== options.expectedPlanId)
        throw new Error("Restore source changed Plan ID.");
    if (options.expectedRevision !== undefined) {
        const revision = await getPlanRevisionForText(archived.markdown);
        if (revision !== options.expectedRevision) throw new StalePlanWriteError(options.expectedRevision, revision);
    }
    cwd = getPlanDocumentRoot(archived.path);
    const destination = getStoredPlanLocation(cwd, archived.name);
    if (destination.segments[0] === ARCHIVED_DIR_NAME) {
        throw new Error("Restore destination must be an active Plan name, not archived/...");
    }
    if (await fileExists(destination.filePath)) {
        throw new Error(`Active Plan already exists: ${projectRelativePath(cwd, destination.filePath)}`);
    }

    await prepareControllerMetadata(archived.path, parsePlanFrontMatter(archived.markdown).attrs);
    const now = options.now || new Date().toISOString();
    const markdown = planDocumentMarkdown(
        mergeFrontMatterText(archived.markdown, {
            archivedAt: undefined,
            archiveReason: undefined,
            archivedFromStatus: undefined,
            archivedFromPath: undefined,
            restoredAt: now,
            restoredFromPath: projectRelativePath(cwd, archived.path),
            updatedAt: now,
        }),
    );
    return await withPlanCatalogLock(
        cwd,
        async () =>
            await withPlanLock(cwd, destination.name, async () => {
                const lockedArchived = await resolveArchivedPlanNameOrId(cwd, archived.name);
                if (
                    (await getPlanRevisionForText(lockedArchived.markdown)) !==
                    (await getPlanRevisionForText(archived.markdown))
                ) {
                    throw new StalePlanWriteError(
                        await getPlanRevisionForText(archived.markdown),
                        await getPlanRevisionForText(lockedArchived.markdown),
                    );
                }
                if (await fileExists(destination.filePath)) {
                    throw new Error(`Active Plan already exists: ${projectRelativePath(cwd, destination.filePath)}`);
                }
                await fsMkdir(join(getPlansDir(cwd), ...destination.segments.slice(0, -1)), { recursive: true });
                await atomicWriteTextFileIfAbsent(destination.filePath, markdown);
                /** @type {MoveEpicArtifactResult[]} */
                let movedArtifacts: MoveEpicArtifactResult[] = [];
                let sourceRemoved = false;
                try {
                    movedArtifacts =
                        archived.attrs.classification === "PROJECT" && archived.name.split("/").length === 1
                            ? await moveCheckoutEpicArtifacts(cwd, archived.name, false)
                            : [];
                    await syncDirectory(dirname(destination.filePath));
                    await fsRm(archived.path);
                    sourceRemoved = true;
                    await syncDirectory(dirname(archived.path));
                    await syncDirectory(dirname(destination.filePath));
                    for (const artifact of movedArtifacts) await syncDirectory(dirname(artifact.toPath));
                } catch (error) {
                    // Once the archive was removed, the destination is the only copy.
                    // Keep it even if directory syncing failed.
                    if (sourceRemoved) throw error;
                    for (const artifact of movedArtifacts.toReversed()) {
                        await fs.rename(artifact.toPath, artifact.fromPath).catch(() => {});
                    }
                    await fsRm(destination.filePath).catch(() => {});
                    throw error;
                }
                return {
                    name: destination.name,
                    fromPath: archived.path,
                    toPath: destination.filePath,
                    relativePath: projectRelativePath(cwd, destination.filePath),
                    attrs: parsePlanFrontMatter(markdown).attrs,
                    artifacts: movedArtifacts.map((artifact) => ({
                        fileName: artifact.fileName,
                        relativePath: artifact.relativePath,
                    })),
                };
            }),
    );
}

/**
 * @param {Array<{ name: string, path: string, attrs: PlanFrontMatter, readAvailability?: PlanReadAvailability }>} plans
 * @returns {Map<string, Array<{ name: string, path: string, attrs: PlanFrontMatter, readAvailability?: PlanReadAvailability }>>}
 */
function groupExistingPlanIds(plans: Array<PlanListEntry>): Map<string, Array<PlanListEntry>> {
    const byId: Map<string, Array<PlanListEntry>> = new Map();
    for (const plan of plans) {
        if (!plan.attrs.planId) continue;
        const entries = byId.get(plan.attrs.planId) || [];
        entries.push(plan);
        byId.set(plan.attrs.planId, entries);
    }
    return byId;
}

/**
 * @param {Map<string, Array<{ name: string }>>} byId
 */
function assertNoDuplicatePlanIds(byId: Map<string, Array<{ name: string }>>) {
    const duplicates = [...byId.entries()].filter(([, plans]) => plans.length > 1);
    if (duplicates.length === 0) return;
    const details = duplicates
        .map(([planId, plans]) => `${planId}: ${plans.map((plan) => plan.name).join(", ")}`)
        .join("; ");
    throw new Error(`Duplicate planId values found; repair plan front matter before continuing: ${details}`);
}

/**
 * Ensure a single saved Plan has a durable planId.
 *
 * @param {string} cwd
 * @param {string} planName
 * @param {{ idGenerator?: () => string, reservedPlanIds?: Set<string>, collaborationLockBypass?: symbol, onboardExternal?: boolean }} [options]
 * @returns {Promise<PlanResource>}
 */
async function ensurePlanIdentityLocked(
    cwd: string,
    planName: string,
    options: EnsurePlanIdentityLockedOptions = {},
): Promise<PlanResource> {
    const { name } = canonicalizeStoredPlanName(planName);
    return await withPlanLock(cwd, name, async () => {
        const plan = await prepareStoredPlan(cwd, name);
        if (!plan) throw new Error(`Plan not found: ${planName}`);
        if (isHiddenPlanName(name)) {
            throw new Error(`Plan is archived or hidden and cannot be assigned a planId: ${name}`);
        }

        const attempts = await listControllerDocumentWorktrees(cwd);
        const registered = attempts.filter((attempt) => attempt.planName === name);
        for (const entry of registered) assertControllerDocumentAvailable(entry);
        if (registered.length > 1) {
            throw new Error(
                `Registered Plan ${name} has ambiguous document authority. Your files have not been changed.`,
            );
        }
        const registeredPlanId = normalizePlanId(registered[0]?.planId);
        let planId = normalizePlanId(plan.attrs.planId);
        if (registeredPlanId && planId && registeredPlanId !== planId) {
            throw new Error(
                `Registered Plan ${name} does not match the saved Plan ID. Your files have not been changed.`,
            );
        }
        if (
            registeredPlanId &&
            attempts.some(
                (attempt) => attempt.planName !== name && normalizePlanId(attempt.planId) === registeredPlanId,
            )
        ) {
            throw new Error(
                `Registered Plan ID ${registeredPlanId} belongs to multiple Plans. Your files have not been changed.`,
            );
        }
        const plans = await listPlans(cwd);
        const byId = groupExistingPlanIds(plans);
        assertNoDuplicatePlanIds(byId);
        if (registeredPlanId && byId.get(registeredPlanId)?.some((other) => other.name !== name)) {
            throw new Error(
                `Registered Plan ID ${registeredPlanId} belongs to another Plan. Your files have not been changed.`,
            );
        }
        const reservedPlanIds = options.reservedPlanIds || new Set(byId.keys());
        // Registry IDs are already assigned identities, not just collision reservations.
        // Reserve them even when their document is missing from the catalog.
        for (const attempt of attempts) {
            const id = normalizePlanId(attempt.planId);
            if (id) reservedPlanIds.add(id);
        }
        const idGenerator = options.idGenerator || (() => crypto.randomUUID());
        let markdown = plan.markdown;
        let attrs = { ...plan.attrs, planId };

        // A file with no Front Matter has not been onboarded, and a listing is not
        // consent to onboard it. Backfilling here would let opening a Plan Board or
        // reading the worktree registry stamp RunWield metadata into a markdown file
        // the user merely dropped in docs/plans/. Onboarding is deliberate: see
        // onboardExternalPlan(), which /load-plan calls.
        if (!plan.hasFrontMatter && !options.onboardExternal) {
            return {
                planName: name,
                name,
                relativePath: `${PLANS_DIR_NAME}/${name}.md`,
                path: plan.path,
                planId: "",
                attrs: plan.attrs,
                body: plan.body,
                markdown: plan.markdown,
                revision: plan.revision,
            };
        }

        if (!planId) {
            planId = registeredPlanId;
            if (!planId) {
                do {
                    planId = normalizePlanId(idGenerator());
                } while (!planId || reservedPlanIds.has(planId));
            }
            assertSharedPlanWriteAllowed(plan.attrs, options);
            attrs = { ...plan.attrs, planId };
            await bindControllerPlanIdentity(cwd, { planName: name, planId });
            markdown = planDocumentMarkdown(mergeFrontMatterText(plan.markdown, { planId }));
            await writePlanMarkdownWithRevision(plan.path, markdown, plan.revision);
        }

        await finishControllerPlanIdentity(cwd, { planName: name, planId });

        return {
            planName: name,
            name,
            relativePath: `${PLANS_DIR_NAME}/${name}.md`,
            path: plan.path,
            planId,
            attrs: attrs,
            body: parsePlanFrontMatter(markdown).body,
            markdown,
            revision: await getPlanRevisionForText(markdown),
        };
    });
}

/**
 * Ensure a single saved Plan has a durable planId under the shared catalog/Plan lock boundary.
 *
 * @param {string} cwd
 * @param {string} planName
 * @param {{ idGenerator?: () => string, reservedPlanIds?: Set<string>, collaborationLockBypass?: symbol, onboardExternal?: boolean }} [options]
 * @returns {Promise<PlanResource>}
 */
export async function ensurePlanIdentity(
    cwd: string,
    planName: string,
    options: EnsurePlanIdentityLockedOptions = {},
): Promise<PlanResource> {
    if (requiresPlanWorkflow(cwd))
        return await withLocalPlanWorkflow(cwd, planName, () => ensurePlanIdentity(cwd, planName, options));
    if (currentPackageProject())
        return await findPlanEvidenceById(cwd, (await selectedPackage(planName)).metadata.planId);
    return await withPlanCatalogLock(cwd, async () => await ensurePlanIdentityLocked(cwd, planName, options));
}

/**
 * Adopt a plain markdown file in `docs/plans/` as a RunWield Plan.
 *
 * Users write Plans in their own editors and drop them in `docs/plans/`. Such a file
 * has no Front Matter, and every read path already tolerates that — parsing
 * yields defaults so nothing panics. What it must not stay is anonymous: without
 * durable metadata it has no identity, no status, and no place in the lifecycle.
 *
 * This is the one place that writes metadata into such a file, and it only ever
 * runs from a deliberate user action (`/load-plan`), never from a listing. The
 * body is preserved byte for byte — the user owns it. `createdAt` comes from the
 * file's own creation time rather than the clock, because the Plan existed before
 * RunWield learned about it and its age is real history.
 *
 * Idempotent: a file that already has Front Matter is returned untouched, so
 * loading a Plan twice cannot rewrite metadata the lifecycle has since set.
 *
 * @param {string} cwd
 * @param {string} planName
 * @param {{ idGenerator?: () => string, now?: () => Date }} [options]
 * @returns {Promise<{ resource: PlanResource, onboarded: boolean }>}
 */
export async function onboardExternalPlan(
    cwd: string,
    planName: string,
    options: OnboardExternalPlanOptions = {},
): Promise<OnboardExternalPlanResult> {
    if (requiresPlanWorkflow(cwd))
        return await withLocalPlanWorkflow(cwd, planName, () => onboardExternalPlan(cwd, planName, options));
    if (currentPackageProject()) return { resource: await ensurePlanIdentity(cwd, planName), onboarded: false };
    const { name } = canonicalizeStoredPlanName(planName);
    const existing = await loadPlan(cwd, name);
    if (!existing) throw new Error(`Plan not found: ${planName}`);
    if (existing.hasFrontMatter) {
        return {
            resource: await ensurePlanIdentity(cwd, name, { idGenerator: options.idGenerator }),
            onboarded: false,
        };
    }

    const fileCreatedAt = await fsStat(existing.path)
        .then((info) => (info.birthtimeMs > 0 ? info.birthtime : info.mtime))
        .catch(() => null);
    const now = options.now ? options.now() : new Date();
    return await withPlanCatalogLock(cwd, async () => {
        const resource = await withPlanLock(cwd, name, async () => {
            const plan = await prepareStoredPlan(cwd, name);
            if (!plan) throw new Error(`Plan not found: ${planName}`);
            // Re-checked under the lock: another onboarding may have won the race, and
            // adopting twice would overwrite the identity the first one established.
            if (plan.hasFrontMatter) return null;
            const markdown = injectFrontMatter(plan.markdown, {
                affectedPaths: [],
                createdAt: (fileCreatedAt || now).toISOString(),
                updatedAt: now.toISOString(),
                status: "draft",
                origin: "external",
            });
            await writeControllerState(cwd, { planName: name }, { updatedAt: now.toISOString() });
            await writePlanMarkdownWithRevision(plan.path, markdown, plan.revision);
            return true;
        });
        // planId generation belongs to the identity writer, which already handles
        // collision retry against the whole catalog. Onboarding sets the metadata that
        // makes this file a Plan; that call gives it a durable id.
        return {
            resource: await ensurePlanIdentityLocked(cwd, name, {
                idGenerator: options.idGenerator,
                onboardExternal: true,
            }),
            onboarded: Boolean(resource),
        };
    });
}

/**
 * List non-archived resources without assigning identities or preparing runtime.
 * @param {string} cwd
 * @returns {Promise<PlanResource[]>}
 */
export async function listPlanResources(cwd: string): Promise<PlanResource[]> {
    return await readLocalHomeStore(
        cwd,
        () => listPlanResourcesInProject(cwd),
        () => [],
    );
}

/**
 * @param {string} cwd
 * @returns {ReturnType<typeof listPlanResources>}
 */
async function listPlanResourcesInProject(cwd: string): Promise<PlanResource[]> {
    if (currentPackageProject()) return (await readPlanResourceCatalog(cwd)).resources;
    return (await readPlanResources(cwd, false)).resources;
}

/**
 * Read a partial display catalog. This result never authorizes actions or identity writes.
 * @param {string} cwd
 * @returns {Promise<{ resources: PlanResource[], diagnostics: PlanDocumentDiagnostic[] }>}
 */
export async function readPlanResourceCatalog(cwd: string): Promise<ReadPlanResourceCatalogResult> {
    return await readLocalHomeStore(
        cwd,
        () => readPlanResourceCatalogInProject(cwd),
        () => ({ resources: [], diagnostics: [] }),
    );
}

/**
 * @param {string} cwd
 * @returns {ReturnType<typeof readPlanResourceCatalog>}
 */
async function readPlanResourceCatalogInProject(cwd: string): Promise<ReadPlanResourceCatalogResult> {
    const owner = currentPackageProject();
    if (owner) return await projectPlanFiles.forOwner(owner).readResourceCatalog();
    return await readPlanResources(cwd, true);
}

/**
 * @param {string} cwd
 * @param {boolean} display
 */
async function readPlanResources(cwd: string, display: boolean) {
    return await withProjectRuntimeReadScope(async () => {
        const { plans, diagnostics } = await readPlansWithTargetChildren(cwd, null, display);
        assertNoDuplicatePlanIds(groupExistingPlanIds(plans));
        const resources: PlanResource[] = [];
        for (const plan of plans) {
            const snapshot = /^([a-f0-9]{40,64}):docs\/plans\//.exec(plan.path);
            let loaded;
            try {
                loaded = snapshot
                    ? await loadTargetPlan(cwd, plan.name, snapshot[1])
                    : await loadPlanFileStrict(plan.path);
            } catch (error) {
                if (!display || !(error instanceof PlanFrontMatterParseError)) throw error;
                diagnostics.push({
                    name: plan.name,
                    path: plan.path,
                    kind: "malformed",
                    message: error.cause instanceof Error ? error.cause.message : error.message,
                });
                continue;
            }
            if (!loaded || loaded.kind !== "loaded") {
                if (display && loaded && loaded.kind !== "not_found") {
                    diagnostics.push({
                        name: plan.name,
                        path: plan.path,
                        kind: loaded.kind,
                        message:
                            loaded.kind === "malformed"
                                ? loaded.error.cause instanceof Error
                                    ? loaded.error.cause.message
                                    : loaded.error.message
                                : loaded.kind === "unreadable"
                                  ? loaded.error.message
                                  : loaded.message,
                    });
                }
                continue;
            }
            resources.push({
                planName: plan.name,
                name: plan.name,
                relativePath: `${PLANS_DIR_NAME}/${plan.name}.md`,
                path: plan.path,
                planId: plan.attrs.planId || "",
                attrs: plan.attrs,
                body: loaded.body,
                markdown: loaded.markdown,
                revision: loaded.revision,
                readAvailability: plan.readAvailability,
            });
        }
        return { resources, diagnostics };
    });
}

/**
 * @param {Array<PlanResource>} resources
 * @param {string} normalized
 * @returns {Array<PlanResource>}
 */
function findPlanResourceMatchesById(resources: Array<PlanResource>, normalized: string): Array<PlanResource> {
    const directMatches = resources.filter((resource) => resource.planId === normalized);
    if (directMatches.length > 0) return directMatches;
    return resources.filter((resource) => stripSequencePrefix(resource.planId) === normalized);
}

/** A missing durable ID is distinct from an unreadable or unsafe Plan catalog. */
/**
 * Find a non-archived Plan resource by durable planId.
 *
 * @param {string} cwd
 * @param {string} planId
 * @returns {Promise<PlanResource>}
 */
export async function findPlanById(cwd: string, planId: string): Promise<PlanResource> {
    const normalized = normalizePlanId(planId);
    if (!normalized) throw new Error("Plan ID cannot be empty");
    const resources = await listPlanResources(cwd);
    const matches = findPlanResourceMatchesById(resources, normalized);
    if (matches.length > 1) {
        throw new Error(`Duplicate planId values found for ${normalized}; repair plan front matter before continuing.`);
    }
    if (matches.length === 0) throw new PlanNotFoundError(normalized);
    return matches[0];
}

/**
 * Find a Plan by durable ID without writing missing identity metadata.
 *
 * @param {string} cwd
 * @param {string} planId
 * @returns {Promise<PlanResource>}
 */
export async function findPlanEvidenceById(cwd: string, planId: string): Promise<PlanResource> {
    return await readLocalHomeStore(
        cwd,
        () => findPlanEvidenceByIdInProject(cwd, planId),
        () => {
            throw new PlanNotFoundError(planId);
        },
    );
}

/** @param {string} cwd @param {string} planId @returns {Promise<PlanResource>} */
async function findPlanEvidenceByIdInProject(cwd: string, planId: string): Promise<PlanResource> {
    const owner = currentPackageProject();
    if (owner) return await projectPlanFiles.forOwner(owner).readResource({ planId });
    return await withProjectRuntimeReadScope(async () => {
        const normalized = normalizePlanId(planId);
        if (!normalized) throw new Error("Plan ID cannot be empty");
        const plans = await listPlans(cwd);
        const matches = plans.filter((plan) => {
            if (plan.attrs.planId === normalized) return true;
            const stripped = stripSequencePrefix(plan.attrs.planId || "");
            return stripped === normalized;
        });
        if (matches.length > 1) {
            throw new Error(
                `Duplicate planId values found for ${normalized}; repair plan front matter before continuing.`,
            );
        }
        if (matches.length === 0) throw new Error(`Plan not found for planId: ${normalized}`);
        // Catalog entries can be Git snapshots. Resolve their document authority without writing or fetching.
        const { plan: loaded } = await resolveWorkflowPlanLocation(cwd, matches[0].name, { readOnly: true });
        if (!loaded) throw new Error(`Plan not found for planId: ${normalized}`);
        const durableId = loaded.attrs.planId;
        if (!durableId) {
            throw new Error(
                "Plan is missing durable planId metadata; adopt or repair it locally before remote action.",
            );
        }
        return {
            planName: matches[0].name,
            name: matches[0].name,
            relativePath: `${PLANS_DIR_NAME}/${matches[0].name}.md`,
            path: loaded.path,
            planId: durableId,
            attrs: loaded.attrs,
            body: loaded.body,
            markdown: loaded.markdown,
            revision: loaded.revision,
            readAvailability: loaded.readAvailability,
        };
    });
}

/**
 * Load editable body metadata for a non-archived Plan by durable planId.
 * @param {string} cwd
 * @param {string} planId
 * @returns {Promise<PlanBodyResource>}
 */
export async function loadPlanBodyById(cwd: string, planId: string): Promise<PlanBodyResource> {
    return await readLocalHomeStore(
        cwd,
        () => loadPlanBodyByIdInProject(cwd, planId),
        () => {
            throw new PlanNotFoundError(planId);
        },
    );
}

/** @param {string} cwd @param {string} planId @returns {Promise<PlanBodyResource>} */
async function loadPlanBodyByIdInProject(cwd: string, planId: string): Promise<PlanBodyResource> {
    const resource = await findPlanById(cwd, planId);
    if (!currentPackageProject() && isProjectPlan(resource.attrs)) {
        throw new Error("Epic Plan bodies are not editable in the workspace body editor.");
    }
    const markdown = resource.markdown;
    if (!currentPackageProject()) parsePlanFrontMatter(markdown);
    const body = currentPackageProject() ? markdown : splitPlanMarkdownBody(markdown).body;
    return {
        ...resource,
        body,
        markdown,
        bodyHash: await hashPlanBody(body),
    };
}

/** Save the active Project editor's observed document through its current owner. */
export async function editBoundLocalPlanBody(
    owner: ProjectStoreIdentity,
    planId: PlanId,
    input: EditProjectPlanBody,
    expectedBodyHash?: string,
) {
    const files = projectPlanFiles.forOwner(owner);
    const { retained } = await files.readEditorResource(planId);
    if (!retained) {
        return await projectPlanDocuments
            .forOwner(owner)
            .editBody(planId, input, expectedBodyHash === undefined ? undefined : { expectedBodyHash });
    }
    if (input.expectedRevision !== retained.projectRevision)
        throw new StalePlanWriteError(input.expectedRevision, retained.projectRevision);
    const checkout = retained.checkout;
    if (!checkout || projects.home.isOwner(owner))
        throw new Error("The original Plan checkout is unavailable for editing. Restore it and reopen the Plan.");

    const admittedCheckout = owner;
    async function saveCurrent() {
        projects.launch.verifyAccountHome(admittedCheckout);
        const admitted = projects.checkout.inspect(admittedCheckout.checkoutRoot, { context: admittedCheckout });
        if (
            admitted.kind !== "existing" ||
            admitted.identity.projectId !== admittedCheckout.projectId ||
            admitted.identity.repositoryId !== admittedCheckout.repositoryId ||
            admitted.identity.checkoutId !== admittedCheckout.checkoutId ||
            admitted.identity.personalOwner.identity !== admittedCheckout.personalOwner.identity
        )
            throw new Error("Project Plan authority changed.");
        const { selected, retained: current, editTarget, resource } = await files.readEditorResource(planId);
        const revision = current?.projectRevision ?? resource.revision;
        if (input.expectedRevision !== revision || !current?.checkout || !editTarget)
            throw new StalePlanWriteError(input.expectedRevision, revision);
        if (current.readAvailability.kind === "pending")
            throw new Error(current.readAvailability.message || WORKFLOW_DETAILS_PENDING);
        assertSharedPlanWriteAllowed(await files.readController(selected));
        assertSharedPlanWriteAllowed(current.attrs);
        if (expectedBodyHash !== undefined) {
            const actual = await hashPlanBody(current.body);
            if (actual !== expectedBodyHash) throw new StalePlanBodyError(expectedBodyHash, actual);
        }
        let committedRevision = current.revision;
        let committedBody = current.body;
        if (current.body !== input.body) {
            const { frontMatterBlock } = splitPlanMarkdownBody(current.markdown);
            const separator =
                frontMatterBlock.endsWith("\n") || !input.body ? "" : frontMatterBlock.includes("\r\n") ? "\r\n" : "\n";
            const markdown = `${frontMatterBlock}${separator}${input.body}`;
            const next = await parsePlanTextStrict(markdown, current.path);
            if (next.kind === "malformed") throw next.error;
            committedRevision = await withRetainedCheckoutSource(current.checkout, () =>
                replacePlanMarkdownWithRevision(current.path, markdown, current.revision, editTarget),
            );
            committedBody = splitPlanMarkdownBody(markdown).body;
        }
        const plan: ProjectPlanDocument = {
            ...projectPlanDocumentFields({
                ...resource,
                body: committedBody,
                projectRevision: editTarget.projectRevisionFor(committedRevision),
            }),
            planId,
        };
        return {
            plan,
            document: {
                planId,
                planName: plan.name,
                resource: "context.md",
                body: plan.body,
                bodyHash: await hashPlanBody(plan.body),
                revision: plan.revision,
                metadataRevision: selected.metadata.revision,
                writable: true,
                documents: selected.documents.map(({ name, role }) => ({ name, role })),
            },
        };
    }

    return await projects.launch.withContext(owner, async () => {
        const catalog = await checkedProjectRuntimeLayout(owner.checkoutRoot);
        const original = await checkedProjectRuntimeLayout(checkout.checkoutRoot);
        // Use the same checkout locks as the resumed workflow, then freeze the import and attempt.
        return await withCheckoutCatalogLock(catalog, () =>
            withCheckoutPlanLock(original, retained.planName, () =>
                files.withFamilyLocks([{ planId }], () => withWorktreeRegistryMutation(catalog, saveCurrent)),
            ),
        );
    });
}

/**
 * Save only the markdown body while preserving the exact raw front matter block.
 * @param {string} cwd
 * @param {string} planId
 * @param {string} newBody
 * @param {string} expectedBodyHash
 * @param {PlanWriteOptions} [options]
 * @returns {Promise<PlanBodyResource>}
 */
export async function savePlanBodyById(
    cwd: string,
    planId: string,
    newBody: string,
    expectedBodyHash: string,
    options: PlanWriteOptions = {},
): Promise<PlanBodyResource> {
    if (!currentPackageProject() && inspectLocalHomeStore(cwd).kind === "local")
        return await withLocalProjectAction(cwd, () =>
            savePlanBodyById(cwd, planId, newBody, expectedBodyHash, options),
        );
    if (currentPackageProject()) {
        return await readLocalHomeStore(
            cwd,
            () =>
                projectPlanDocuments.forOwner(currentPackageProject()!).saveBodyById(planId, {
                    body: newBody,
                    expectedBodyHash,
                    expectedRevision: options.expectedRevision,
                    collaborationLockBypass: options.collaborationLockBypass,
                }),
            () => {
                throw new PlanNotFoundError(planId);
            },
        );
    }
    await prepareWorktreeRegistry(cwd);
    return await withPlanCatalogLock(cwd, async () => {
        const resource = await findPlanById(cwd, planId);
        return await withPlanLock(getPlanDocumentRoot(resource.path), resource.planName || resource.name, async () => {
            const selected = await findPlanById(cwd, planId);
            if (selected.path !== resource.path) throw new StalePlanWriteError(resource.revision, selected.revision);
            if (isProjectPlan(resource.attrs)) {
                throw new Error("Epic Plan bodies are not editable in the workspace body editor.");
            }
            const result = await preparePlanFileStrict(resource.path);
            if (result.kind === "malformed") throw result.error;
            if (result.kind !== "loaded") {
                throw new PlanFileIssueError(
                    result.path,
                    result.kind,
                    planIssueMessage(result) || `Plan could not be saved: ${result.path}`,
                );
            }
            const { attrs } = result;
            assertSharedPlanWriteAllowed(attrs, options);
            if (options.expectedRevision === undefined) {
                throw new Error(`Plan body write for ${resource.planName || resource.name} requires expectedRevision.`);
            }
            if (result.revision !== options.expectedRevision) {
                throw new StalePlanWriteError(options.expectedRevision, result.revision);
            }
            const { frontMatterBlock, body } = splitPlanMarkdownBody(result.markdown);
            const currentBodyHash = await hashPlanBody(body);
            if (currentBodyHash !== expectedBodyHash) {
                throw new StalePlanBodyError(expectedBodyHash, currentBodyHash);
            }

            const nextMarkdown = planDocumentMarkdown(`${frontMatterBlock}${newBody}`);
            await writePlanMarkdownWithRevision(result.path, nextMarkdown, result.revision);
            return {
                ...resource,
                attrs,
                body: newBody,
                markdown: nextMarkdown,
                revision: await getPlanRevisionForText(nextMarkdown),
                bodyHash: await hashPlanBody(newBody),
            };
        });
    });
}

/**
 * Find child plans by their loose parentPlan pointer.
 *
 * @param {string} cwd
 * @param {string} parentPlan
 * @returns {Promise<Array<{ name: string, path: string, attrs: PlanFrontMatter, readAvailability?: PlanReadAvailability }>>}
 */
export async function findPlansByParent(cwd: string, parentPlan: string): Promise<Array<PlanListEntry>> {
    return await readLocalHomeStore(
        cwd,
        () => findPlansByParentInProject(cwd, parentPlan),
        () => [],
    );
}

/**
 * @param {string} cwd
 * @param {string} parentPlan
 * @returns {ReturnType<typeof findPlansByParent>}
 */
async function findPlansByParentInProject(cwd: string, parentPlan: string): Promise<Array<PlanListEntry>> {
    const packageSelection = currentPackageProject();
    if (packageSelection) {
        const parent = await selectedPackage(parentPlan);
        const catalog = await listPlanPackages(packageSelection);
        if (catalog.issues.length) throw new Error(catalog.issues[0].message);
        return (
            await Promise.all(
                catalog.packages
                    .filter((p) => p.metadata.parentPlanId === parent.metadata.planId)
                    .map(async (p) => ({ name: p.metadata.name, ...(await loadPackageWorkflowPlan(p.metadata.name)) })),
            )
        ).sort(compareChildPlansByOrder);
    }
    const { name } = canonicalizeStoredPlanName(parentPlan);
    const plans = await listPlansWithTargetChildren(cwd, name);
    return plans.filter((plan) => plan.attrs.parentPlan === name).sort(compareChildPlansByOrder);
}

/**
 * Resolve child FEATURE dependencies relative to a shared parent Epic.
 *
 * @param {string} cwd
 * @param {string} parentPlan
 * @param {unknown} dependencies
 * @returns {Promise<Array<{ dependency: string, planId?: string, planName?: string, path?: string, status?: string, state: "verified" | "user_verified" | "unverified" | "missing" }>>}
 */
export async function resolveSiblingChildPlanDependencies(
    cwd: string,
    parentPlan: string,
    dependencies: PlanDependencyInput,
): Promise<PlanDependencyState[]> {
    const { name: parentPlanName } = canonicalizeStoredPlanName(parentPlan);
    const siblings = await findPlansByParent(cwd, parentPlanName);
    return resolveSiblingChildPlanDependencyStates(parentPlanName, dependencies, siblings);
}

/**
 * Resolve a plan name or path argument to a loadable plan.
 * Stored plans are tried first, including nested names such as
 * `project-breakdown-epic/feature1`. If no stored plan matches and the
 * argument looks like a path (contains / or \, or ends with .md), load it as
 * an external markdown file.
 *
 * @param {string} cwd
 * @param {string} arg - Plan name (e.g., "add-dark-mode" or "epic/feature1") or file path
 * @returns {Promise<{ path: string, markdown: string, attrs: PlanFrontMatter, body: string, revision: string, planName: string, hasFrontMatter?: boolean, readAvailability?: PlanReadAvailability }>}
 */
export async function resolvePlan(cwd: string, arg: string): Promise<ResolvePlanResult> {
    return await readLocalHomeStore(
        cwd,
        () => resolvePlanInProject(cwd, arg),
        () => {
            throw new Error(`Plan not found: ${arg}. Import an external Plan explicitly first.`);
        },
    );
}

/** @param {string} cwd @param {string} arg */
async function resolvePlanInProject(cwd: string, arg: string): Promise<ResolvePlanResult> {
    if (currentPackageProject()) return { ...(await loadPackageWorkflowPlan(arg)), planName: arg };
    try {
        const plan = await loadPlan(cwd, arg);
        if (plan) {
            const { name } = canonicalizeStoredPlanName(arg);
            return { ...plan, planName: name };
        }
    } catch (error) {
        if (error instanceof ProjectRuntimeEntryRefusedError) throw error;
        // Not a valid stored plan name. Fall through to external path handling.
    }

    const isPath = arg.includes("/") || arg.includes("\\") || arg.endsWith(".md");

    if (isPath) {
        const absPath = resolve(cwd, arg);
        const projectRelative = relative(cwd, absPath).replaceAll("\\", "/");
        if (projectRelative === "plans" || projectRelative.startsWith("plans/")) {
            throw new Error(
                `Legacy Plan path is not supported: ${projectRelative}. RunWield reads Plans only from ${PLANS_DIR_NAME}/.`,
            );
        }
        const plan = await loadExternalPlan(absPath);
        const planName = basename(absPath, ".md");
        return { ...plan, planName };
    }

    throw new Error(`Plan not found: ${arg}. Use '${CLI_BIN} plans' to list available plans.`);
}
