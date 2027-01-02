import { lstat, mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { assertContainedPath, atomicWriteTextFile, openNativeFileLock } from "@runwield/resources/fs";
import type { Project } from "./index.ts";
import { isPlanningSetup, type PlanningSetupFile } from "./planning-setup.ts";
import { removeUnchangedWorktree, verifyWorktreeBranch } from "./worktree-git.ts";

interface RecreationSetup {
    startCommit: string;
    files: PlanningSetupFile[];
    checkoutComplete?: boolean;
}

export interface Registration {
    worktree?: string;
    /** If absent, use `wld/<checkoutId>` for bound planning checkouts or `wld/<planId>` for legacy worktrees. */
    branch?: string;
    pendingRecreationSetup?: RecreationSetup;
    sessions: string[];
}

/** A managed checkout selected for planning. Its folder is `worktrees/<id>`. */
export interface PlanningCheckout {
    id: string;
    /** The saved Session whose planning created the checkout. */
    sessionId: string;
    /** The branch whose committed files the first planning turn saw. */
    sourceBranch?: string;
    /** The intended target selected when planning started. */
    targetBranch: string;
    /** The checkout's opening commit, or its HEAD after a refresh. */
    baseCommit: string;
    /** Replay starts here when the checkout already contains work beyond its target base. */
    replayBaseCommit?: string;
    createdAt: string;
    /** The Plan that owns the checkout after its first save. */
    planId?: string;
    /** The Plan ID reserved before the checkout binding is complete. */
    pendingPlanId?: string;
    /** The branch to register if a named checkout has not finished binding. */
    pendingBranch?: string;
    /** The name requested on the first write, even if the store had to add a suffix. */
    firstDraftName?: string;
    /** Setup to restore if checkout creation stops before all files are copied. */
    pendingSetup?: PlanningSetupFile[];
}

interface ReleasedPlanningCheckout {
    id: string;
    sessionId: string;
    planId: string;
    released: true;
}

type CheckoutRecord = PlanningCheckout | ReleasedPlanningCheckout;
type SavedCheckout = Omit<PlanningCheckout, "id"> | Omit<ReleasedPlanningCheckout, "id">;

function isActiveCheckout(checkout: CheckoutRecord): checkout is PlanningCheckout {
    return !("released" in checkout);
}

function validateId(id: string) {
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(id)) throw new Error(`Invalid registry ID "${id}".`);
}

function worktreePath(path: string) {
    const [directory, leaf, ...rest] = path.split(/[\\/]/);
    if (directory !== "worktrees" || !leaf || rest.length)
        throw new Error("Expected a worktree directly inside the Project worktrees folder.");
    validateId(leaf);
    return `worktrees/${leaf}`;
}

async function readJson(file: string): Promise<Record<string, SavedCheckout | Registration> | undefined> {
    let entries;
    try {
        entries = JSON.parse(await readFile(file, "utf8"));
    } catch (error) {
        if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
        throw error;
    }
    if (!entries || typeof entries !== "object" || Array.isArray(entries))
        throw new Error(`Invalid Project registry in "${file}".`);
    return entries;
}

async function readRegistry(file: string) {
    const registry = new Map<string, Registration>();
    for (const [id, entry] of Object.entries((await readJson(file)) ?? {}) as [string, Registration][]) {
        validateId(id);
        const setup = entry?.pendingRecreationSetup;
        if (
            !entry ||
            !Array.isArray(entry.sessions) ||
            !entry.sessions.every((session) => typeof session === "string") ||
            (entry.worktree !== undefined && typeof entry.worktree !== "string") ||
            (entry.branch !== undefined && typeof entry.branch !== "string") ||
            (setup !== undefined &&
                (!setup ||
                    typeof setup.startCommit !== "string" ||
                    !isPlanningSetup(setup.files) ||
                    (setup.checkoutComplete !== undefined && typeof setup.checkoutComplete !== "boolean")))
        )
            throw new Error(`Invalid registration for Plan "${id}".`);
        for (const sessionId of entry.sessions) validateId(sessionId);
        const worktree = entry.worktree === undefined ? undefined : worktreePath(entry.worktree);
        registry.set(id, {
            ...(worktree && { worktree }),
            ...(worktree && entry.branch && { branch: entry.branch }),
            ...(setup && { pendingRecreationSetup: setup }),
            sessions: entry.sessions,
        });
    }
    return registry;
}

async function readCheckouts(file: string) {
    const checkouts = new Map<string, CheckoutRecord>();
    for (const [id, entry] of Object.entries((await readJson(file)) ?? {}) as [string, SavedCheckout][]) {
        validateId(id);
        if (entry && "released" in entry) {
            if (entry.released !== true || typeof entry.sessionId !== "string" || typeof entry.planId !== "string")
                throw new Error(`Invalid released planning checkout "${id}".`);
            validateId(entry.sessionId);
            validateId(entry.planId);
            checkouts.set(id, { id, ...entry });
            continue;
        }
        if (
            !entry ||
            typeof entry.sessionId !== "string" ||
            typeof entry.targetBranch !== "string" ||
            (entry.sourceBranch !== undefined && typeof entry.sourceBranch !== "string") ||
            typeof entry.baseCommit !== "string" ||
            (entry.replayBaseCommit !== undefined && typeof entry.replayBaseCommit !== "string") ||
            typeof entry.createdAt !== "string" ||
            (entry.planId !== undefined && typeof entry.planId !== "string") ||
            (entry.pendingPlanId !== undefined && typeof entry.pendingPlanId !== "string") ||
            (entry.pendingBranch !== undefined && typeof entry.pendingBranch !== "string") ||
            (entry.firstDraftName !== undefined && typeof entry.firstDraftName !== "string") ||
            (entry.pendingSetup !== undefined && !isPlanningSetup(entry.pendingSetup))
        )
            throw new Error(`Invalid planning checkout "${id}".`);
        if (entry.planId !== undefined) validateId(entry.planId);
        if (entry.pendingPlanId !== undefined) validateId(entry.pendingPlanId);
        checkouts.set(id, { id, ...entry });
    }
    return checkouts;
}

export function planningCheckoutWorktree(id: string) {
    return `worktrees/${id}`;
}

export function planningCheckoutBranch(id: string) {
    return `wld/${id}`;
}

export function resolveWorktreeRegistration(
    project: Project,
    planId: string,
    worktree: string,
    branch: string | undefined,
    checkouts: PlanningCheckout[],
) {
    const checkout = !branch && checkouts.find(({ planId: owner }) => owner === planId);
    if (checkout && worktree !== planningCheckoutWorktree(checkout.id))
        throw new Error("The Plan's worktree registration conflicts with its planning checkout.");
    return {
        path: join(project.path, worktree),
        branch: branch ?? planningCheckoutBranch(checkout ? checkout.id : planId),
        missingPlanningBranch: checkout ? checkout.id : undefined,
    };
}

export function openRegistry(project: Project) {
    const file = join(project.path, "registry.json");
    const checkoutFile = join(project.path, "checkouts.json");
    const lockFile = join(project.path, "registry.lock");

    async function locked<T>(operation: () => Promise<T>) {
        await mkdir(project.path, { recursive: true, mode: 0o700 });
        const lock = openNativeFileLock(lockFile);
        try {
            await lock.lock(true);
            return await operation();
        } finally {
            lock.close();
        }
    }

    const writeRegistry = (registry: ReadonlyMap<string, Registration>) =>
        atomicWriteTextFile(file, `${JSON.stringify(Object.fromEntries(registry), null, 2)}\n`);
    const writeCheckouts = (checkouts: ReadonlyMap<string, CheckoutRecord>) =>
        atomicWriteTextFile(
            checkoutFile,
            `${JSON.stringify(Object.fromEntries([...checkouts].map(([id, { id: _id, ...saved }]) => [id, saved])), null, 2)}\n`,
        );

    async function update(
        planId: string,
        change: (
            existing: Registration | undefined,
            registry: ReadonlyMap<string, Registration>,
        ) => Registration | undefined | Promise<Registration | undefined>,
    ) {
        validateId(planId);
        await locked(async () => {
            const registry = await readRegistry(file);
            const previous = registry.get(planId);
            const entry = await change(previous, registry);
            if (entry === previous) return;
            if (entry) registry.set(planId, entry);
            else registry.delete(planId);
            await writeRegistry(registry);
        });
    }

    function validateWorktree(path: string) {
        return assertContainedPath(project.path, join(project.path, path));
    }

    function assertUnclaimed(registry: ReadonlyMap<string, Registration>, planId: string, worktree: string) {
        for (const [id, entry] of registry) {
            if (id !== planId && entry.worktree?.toLowerCase() === worktree.toLowerCase())
                throw new Error(`Worktree "${worktree}" is already registered to Plan "${id}".`);
        }
    }

    function forget(planId: string, cleanup?: { baseBranch: string; expectedHead: string }) {
        validateId(planId);
        return locked(async () => {
            const registry = await readRegistry(file);
            const checkouts = await readCheckouts(checkoutFile);
            const owned = [...checkouts.values()].filter((checkout) => checkout.planId === planId);
            const previous = registry.get(planId);
            if (cleanup && previous?.worktree) {
                await validateWorktree(previous.worktree);
                const { path, branch } = resolveWorktreeRegistration(
                    project,
                    planId,
                    previous.worktree,
                    previous.branch,
                    owned.filter(isActiveCheckout),
                );
                await removeUnchangedWorktree(project, path, branch, cleanup.baseBranch, cleanup.expectedHead);
                await validateWorktree(previous.worktree);
                const present = await lstat(path).catch((error: Error & { code?: string }) => {
                    if (error.code !== "ENOENT") throw error;
                    return undefined;
                });
                if (present) throw new Error(`The registered worktree still exists at ${path}.`);
            }
            if (cleanup && previous?.sessions.length) {
                if (previous.worktree) {
                    registry.set(planId, { sessions: previous.sessions });
                    await writeRegistry(registry);
                }
            } else if (registry.delete(planId)) {
                await writeRegistry(registry);
            }
            if (owned.length) {
                for (const { id } of owned) checkouts.delete(id);
                await writeCheckouts(checkouts);
            }
        });
    }

    return {
        async get(planId: string) {
            validateId(planId);
            const entry = (await readRegistry(file)).get(planId);
            if (entry?.worktree) await validateWorktree(entry.worktree);
            return entry;
        },
        async registrations() {
            return await readRegistry(file);
        },
        /** Release a delivered checkout without unlinking any saved Sessions. */
        releaseWorktree(planId: string, inspectedWorktree: string) {
            return update(planId, async (previous, registry) => {
                if (previous?.worktree !== inspectedWorktree)
                    throw new Error("The Plan's worktree registration changed.");
                assertUnclaimed(registry, planId, inspectedWorktree);
                const checkouts = await readCheckouts(checkoutFile);
                const checkout = checkouts.get(inspectedWorktree.slice("worktrees/".length));
                if (checkout && isActiveCheckout(checkout) && (checkout.planId ?? checkout.pendingPlanId) === planId) {
                    // Older Session transcripts may only name the checkout, not the Plan it later acquired.
                    checkouts.set(checkout.id, {
                        id: checkout.id,
                        sessionId: checkout.sessionId,
                        planId,
                        released: true,
                    });
                    await writeCheckouts(checkouts);
                }
                // Keep the worktree link until the release is saved, so a retry can finish.
                return { sessions: previous.sessions };
            });
        },
        setWorktree(planId: string, relativePath: string | undefined, branch?: string) {
            return update(planId, async (previous, registry) => {
                const worktree = relativePath === undefined ? undefined : worktreePath(relativePath);
                if (worktree) {
                    await validateWorktree(worktree);
                    assertUnclaimed(registry, planId, worktree);
                    if (branch !== undefined) await verifyWorktreeBranch(project, join(project.path, worktree), branch);
                }
                if (worktree === previous?.worktree)
                    return previous && branch !== undefined ? { ...previous, branch } : previous;
                const sessions = previous?.sessions ?? [];
                if (!worktree && !sessions.length) return undefined;
                const setup = worktree && previous?.pendingRecreationSetup;
                return {
                    ...(worktree && { worktree, ...(branch !== undefined && { branch }) }),
                    ...(setup && { pendingRecreationSetup: setup }),
                    sessions,
                };
            });
        },
        setRecreationSetup(planId: string, setup: RecreationSetup) {
            return update(planId, (previous) => ({ sessions: [], ...previous, pendingRecreationSetup: setup }));
        },
        finishRecreationSetup(planId: string) {
            return update(planId, (previous) => {
                if (!previous?.pendingRecreationSetup) return previous;
                const { pendingRecreationSetup: _setup, ...ready } = previous;
                return ready;
            });
        },
        setWorktreeBranch(planId: string, worktree: string, branch: string) {
            return update(planId, (previous) => {
                if (previous?.worktree !== worktree) throw new Error("The Plan's worktree registration changed.");
                return { ...previous, branch };
            });
        },
        recoverPlanningBranch(checkoutId: string, planId: string) {
            return update(planId, async (previous, registry) => {
                const checkout = (await readCheckouts(checkoutFile)).get(checkoutId);
                const worktree = planningCheckoutWorktree(checkoutId);
                const branch = planningCheckoutBranch(checkoutId);
                if (
                    !checkout ||
                    !isActiveCheckout(checkout) ||
                    checkout.planId !== planId ||
                    previous?.worktree !== worktree ||
                    (previous.branch && previous.branch !== branch)
                )
                    throw new Error("The Plan's worktree registration changed.");
                assertUnclaimed(registry, planId, worktree);
                await validateWorktree(worktree);
                return previous.branch ? previous : { ...previous, branch };
            });
        },
        async linkSession(planId: string, sessionId: string) {
            validateId(sessionId);
            await update(planId, (previous) => {
                const sessions = previous?.sessions ?? [];
                if (sessions.includes(sessionId)) return previous;
                return { ...previous, sessions: [...sessions, sessionId] };
            });
        },
        /** Hold the registry lock across Git cleanup. Clear checkout ownership only after cleanup succeeds. */
        cleanupWorktree: (planId: string, baseBranch: string, expectedHead: string) =>
            forget(planId, { baseBranch, expectedHead }),
        remove: (planId: string) => forget(planId),
        async checkouts() {
            return [...(await readCheckouts(checkoutFile)).values()].filter(isActiveCheckout);
        },
        async releasedPlanningCheckout(id: string) {
            const checkout = (await readCheckouts(checkoutFile)).get(id);
            if (checkout && !isActiveCheckout(checkout)) return checkout;
        },
        /** Record a planning checkout before Git creates its folder, so an interrupted creation can be resumed. */
        addCheckout(checkout: PlanningCheckout) {
            validateId(checkout.id);
            validateId(checkout.sessionId);
            const owner = checkout.planId ?? checkout.pendingPlanId;
            if (owner) validateId(owner);
            return locked(async () => {
                const checkouts = await readCheckouts(checkoutFile);
                if (checkouts.has(checkout.id)) throw new Error(`Planning checkout "${checkout.id}" already exists.`);
                if (owner) {
                    const registry = await readRegistry(file);
                    const active = [...checkouts.values()].filter(isActiveCheckout);
                    if (
                        active.some(({ planId, pendingPlanId }) => (planId ?? pendingPlanId) === owner) ||
                        registry.get(owner)?.worktree
                    )
                        throw new Error("The Plan already has a worktree. Open the Plan again to use it.");
                    const branch = checkout.pendingBranch;
                    if (branch !== undefined) {
                        const conflicts = (claimed: string | undefined) =>
                            claimed !== undefined &&
                            (claimed === branch ||
                                claimed.startsWith(`${branch}/`) ||
                                branch.startsWith(`${claimed}/`));
                        if (
                            active.some(({ pendingBranch }) => conflicts(pendingBranch)) ||
                            [...registry.values()].some((entry) => conflicts(entry.branch))
                        )
                            throw new Error(`Branch ${branch} is already claimed by another Plan.`);
                    }
                }
                checkouts.set(checkout.id, checkout);
                await writeCheckouts(checkouts);
            });
        },
        finishCheckoutSetup(id: string) {
            validateId(id);
            return locked(async () => {
                const checkouts = await readCheckouts(checkoutFile);
                const checkout = checkouts.get(id);
                if (!checkout || !isActiveCheckout(checkout))
                    throw new Error(`Planning checkout "${id}" is not registered.`);
                if (!checkout.pendingSetup) return;
                const { pendingSetup: _setup, ...ready } = checkout;
                checkouts.set(id, ready);
                await writeCheckouts(checkouts);
            });
        },
        reserveCheckout(id: string, planId: string, firstDraftName: string, previousPlanId?: string) {
            validateId(id);
            validateId(planId);
            return locked(async () => {
                const checkouts = await readCheckouts(checkoutFile);
                const checkout = checkouts.get(id);
                if (
                    !checkout ||
                    !isActiveCheckout(checkout) ||
                    checkout.planId ||
                    checkout.pendingPlanId !== previousPlanId
                )
                    throw new Error("The planning checkout owner changed. Open the draft again.");
                checkouts.set(id, { ...checkout, pendingPlanId: planId, firstDraftName });
                await writeCheckouts(checkouts);
            });
        },
        /** Record the refreshed checkout's HEAD and the base of its replayed commits. */
        setCheckoutBase(id: string, baseCommit: string, replayBase: string) {
            validateId(id);
            return locked(async () => {
                const checkouts = await readCheckouts(checkoutFile);
                const checkout = checkouts.get(id);
                if (!checkout || !isActiveCheckout(checkout))
                    throw new Error(`Planning checkout "${id}" is not registered.`);
                const replayBaseCommit = replayBase === baseCommit ? undefined : replayBase;
                if (checkout.baseCommit === baseCommit && checkout.replayBaseCommit === replayBaseCommit) return;
                checkouts.set(id, { ...checkout, baseCommit, replayBaseCommit });
                await writeCheckouts(checkouts);
            });
        },
        /**
         * Give an unclaimed planning checkout to its first Plan. Returns false when the checkout already
         * belongs to another Plan or the Plan already has another worktree. Repeating a completed binding,
         * or finishing one interrupted between the two files, succeeds without other changes.
         */
        bindCheckout(id: string, planId: string, branch?: string) {
            validateId(id);
            validateId(planId);
            return locked(async () => {
                const registry = await readRegistry(file);
                const checkouts = await readCheckouts(checkoutFile);
                const checkout = checkouts.get(id);
                if (!checkout || !isActiveCheckout(checkout))
                    throw new Error(`Planning checkout "${id}" is not registered.`);
                const owner = checkout.planId ?? checkout.pendingPlanId;
                if (owner && owner !== planId) return false;
                const worktree = planningCheckoutWorktree(id);
                const previous = registry.get(planId);
                if (previous?.worktree && previous.worktree !== worktree) return false;
                assertUnclaimed(registry, planId, worktree);
                await validateWorktree(worktree);
                const selectedBranch = branch ?? checkout.pendingBranch;
                if (selectedBranch !== undefined) {
                    if (previous?.branch && previous.branch !== selectedBranch) return false;
                    await verifyWorktreeBranch(project, join(project.path, worktree), selectedBranch);
                }
                if (previous?.worktree !== worktree || !previous.branch) {
                    registry.set(planId, {
                        ...previous,
                        worktree,
                        branch: selectedBranch ?? planningCheckoutBranch(id),
                        sessions: previous?.sessions ?? [],
                    });
                    await writeRegistry(registry);
                }
                if (checkout.planId !== planId) {
                    const { pendingPlanId: _pending, pendingBranch: _branch, ...saved } = checkout;
                    checkouts.set(id, { ...saved, planId });
                    await writeCheckouts(checkouts);
                }
                return true;
            });
        },
    };
}
