import { AsyncLocalStorage } from "node:async_hooks";
import { mkdir as fsMkdir } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { pid, platform } from "node:process";
import { enter, enterProjectRuntime, type ProjectRuntimeLayout } from "@runwield/project-runtime/layout";
import type { ProjectIdentity } from "@runwield/projects";
import { openNativeFileLock } from "@runwield/resources/fs";
import {
    getLockHostname,
    isLockHolderGone,
    readLockFileSnapshot,
    removeLockFileIfSnapshotMatches,
} from "@runwield/resources/locks";
import { withControllerWriteTracking } from "./controller-write-tracking.ts";
import { currentPackageProject, packageWorkflowLocks } from "./project-workflow-scope.ts";
import { requireRetainedCheckout, retainedCheckoutIdentity } from "./retained-checkout.ts";
import { PlanLockTimeoutError } from "./store-errors.ts";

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
export async function withPlanLock<T>(
    cwd: string,
    planName: string,
    fn: () => Promise<T>,
    retainedCheckout?: ProjectIdentity,
): Promise<T> {
    if (!retainedCheckout && currentPackageProject() && !planName.startsWith("__"))
        return await packageWorkflowLocks([planName], fn);
    return await withCheckoutRuntimeLock(
        cwd,
        retainedCheckout,
        (layout, run) => withCheckoutPlanLock(layout, planName, run),
        fn,
    );
}

export function withCheckoutPlanLock<T>(layout: ProjectRuntimeLayout, planName: string, fn: () => Promise<T>) {
    const path = join(layout.selected.planLocksDir, `${lockSafeSegment(planName)}.lock`);
    return withProcessAwarePlanLock(resolve(path), path, fn);
}

/**
 * @template T
 * @param {string} cwd
 * @param {() => Promise<T>} fn
 * @returns {Promise<T>}
 */
export async function withPlanCatalogLock<T>(
    cwd: string,
    fn: () => Promise<T>,
    retainedCheckout?: ProjectIdentity,
): Promise<T> {
    if (!retainedCheckout && currentPackageProject()) return await packageWorkflowLocks([], fn);
    return await withCheckoutRuntimeLock(cwd, retainedCheckout, withCheckoutCatalogLock, fn);
}

async function withCheckoutRuntimeLock<T>(
    cwd: string,
    expected: ProjectIdentity | undefined,
    lock: (layout: ProjectRuntimeLayout, run: () => Promise<T>) => Promise<T>,
    run: () => Promise<T>,
): Promise<T> {
    const retained = expected ? requireRetainedCheckout(cwd, expected) : retainedCheckoutIdentity(cwd);
    if (!retained) return await lock(await enterProjectRuntime(cwd), run);
    return await lock(await enter(retained), async () => {
        requireRetainedCheckout(cwd, retained);
        return await run();
    });
}

export function withCheckoutCatalogLock<T>(layout: ProjectRuntimeLayout, fn: () => Promise<T>) {
    const { planCatalogLockPath } = layout.selected;
    return withProcessAwarePlanLock(resolve(planCatalogLockPath), planCatalogLockPath, fn);
}

export interface TransitionResource {
    kind: "catalog" | "plan" | "attempt" | "target_ref";
    id?: string;
    /** The directory that owns this lock, when documents span worktrees. */
    root?: string;
}

export function transitionResourceKey(resource: TransitionResource): string {
    return `${resource.kind}:${resource.id || ""}`;
}

/**
 * Acquire transition resources in deterministic order. Non-Plan resources are
 * represented by lock files in the Plan lock namespace until they get dedicated
 * lock stores; this prevents same-attempt/target-ref races without introducing
 * one global lifecycle lock.
 */
export async function withOrderedTransitionResources<T>(
    projectRoot: string,
    resources: TransitionResource[],
    fn: () => Promise<T>,
): Promise<T> {
    if (currentPackageProject()) {
        const names = resources.filter((resource) => resource.kind === "plan").map((resource) => resource.id!);
        const repositoryResources = resources.filter(
            (resource) => resource.kind !== "catalog" && resource.kind !== "plan",
        );
        return await packageWorkflowLocks(names, () =>
            withRepositoryTransitionResources(projectRoot, repositoryResources, fn),
        );
    }
    return await withRepositoryTransitionResources(projectRoot, resources, fn);
}
async function withRepositoryTransitionResources<T>(
    projectRoot: string,
    resources: TransitionResource[],
    fn: () => Promise<T>,
): Promise<T> {
    const lockKey = (resource: TransitionResource) =>
        `${transitionResourceKey(resource)}:${resolve(resource.root || projectRoot)}`;
    const ordered = [...new Map(resources.map((resource) => [lockKey(resource), resource])).values()].sort((a, b) =>
        lockKey(a).localeCompare(lockKey(b)),
    );
    const acquireAt = async (index: number): Promise<T> => {
        if (index >= ordered.length) return await fn();
        const resource = ordered[index];
        const root = resource.root || projectRoot;
        if (resource.kind === "catalog") return await withPlanCatalogLock(root, () => acquireAt(index + 1));
        const lockName =
            resource.kind === "plan" ? resource.id || "unknown" : `__${resource.kind}:${resource.id || "unknown"}`;
        return await withPlanLock(root, lockName, () => acquireAt(index + 1));
    };
    return await withControllerWriteTracking(() => acquireAt(0));
}
