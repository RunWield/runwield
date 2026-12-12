import {
    projects,
    type ProjectIdentity,
    type ProjectLaunchContext,
    type ProjectStoreIdentity,
} from "@runwield/projects";
import { recoverLegacyPlanControllers } from "./controller-recovery.ts";
/** Home-owned ordinary runtime. A durable inventory separates copying, publication, and retirement. */
import {
    gitWorktreeListEvidence,
    gitIndexEvidence,
    observeGitEvidence,
    observeGitWorktreeAdmission,
    reusedGitRead,
    rememberGitRead,
} from "./git-evidence-cache.ts";
import { readLockFileSnapshot, lockFileSnapshotMatches, type LockFileSnapshot } from "@runwield/resources/locks";
import { DatabaseSync } from "@runwield/resources/sqlite";
import { isLockHolderGone } from "@runwield/resources/locks";
import { getRunWieldRuntimeDir } from "./legacy-paths.ts";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import { basename, dirname, join, relative, isAbsolute, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { lstatSync, readdirSync, realpathSync, type Stats } from "node:fs";
import { openNativeFileLock, type NativeFileLock } from "@runwield/resources/fs";
import { ensurePrivateDir, syncParentDirectory } from "@runwield/resources/fs";
import { isRunWieldOwnedRuntimePath, LEGACY_PROJECT_RUNTIME_HAZARD_PATHS } from "./owned-paths.ts";
import { inspectWorktreeRegistryAtPath } from "./registry-inspection.ts";
import { recoverLegacyRuntimeFiles } from "./recovery.ts";
import { isOwnedPublicationMetadataCheckout } from "./publication-checkout-ownership.ts";
import {
    collaborationSecretStoreLockPath,
    ProjectRuntimeEntryRefusedError,
    type ProjectRuntimeLayout,
    type ProjectRuntimeReadInspection,
    type ProjectRuntimeMigrationReadyResult,
    type ProjectRuntimeMigrationBlockedReason,
} from "./layout-contract.ts";

interface RuntimeMapping {
    source: string;
    destination: string;
    repository: boolean;
}
interface RuntimeFile {
    source: string;
    destination: string;
    digest: string;
    mode: number;
    link?: string;
    retired: boolean;
    lock: boolean;
    publishedDigest?: string;
}
interface RuntimeTransfer {
    version: 2;
    projectId: string;
    repositoryId: string;
    owner: string;
    phase: "copying" | "verified" | "published";
    roots: string[];
    mappings: RuntimeMapping[];
    files: RuntimeFile[];
}
interface HomeMarker {
    version: 2;
    checkoutIds?: string[];
    projectId: string;
    repositoryId: string;
    owner: string;
    roots: string[];
}
interface OldJournalOperation {
    action: string;
    source: string;
    destination?: string;
    completed: boolean;
    proof?: LockFileSnapshot;
}
interface OldJournal {
    version: number;
    primaryCheckoutRoot: string;
    selectedCheckoutRoots: string[];
    operations: OldJournalOperation[];
    adoptedSelectedCheckoutRoots?: string[];
}

function ownerKey(identity: ProjectIdentity): string {
    return createHash("sha256")
        .update(`${identity.personalOwner.kind}\0${identity.personalOwner.identity}`)
        .digest("hex");
}
/** Use one personal Project directory for both credentials and unfinished shares. */
export function projectCollaborationDirectory(project: ProjectStoreIdentity): string {
    projects.home.assertStoreIdentity(project);
    const root = projects.home.personalRoot(project);
    const projectRoot = join(root, "projects", project.projectId);
    const internal = join(projectRoot, "internal");
    // Ordinary checkout storage uses the personal account's key. Older checkout-free
    // owners stored the same credentials directly under internal.
    const ownerKey = createHash("sha256").update(`execution-account\0${project.personalOwner.identity}`).digest("hex");
    const ordinary = join(internal, ownerKey);
    function containsAuthority(directory: string): boolean {
        const credentials = lstatSync(join(directory, "collaboration-secrets.json"), { throwIfNoEntry: false });
        const attempts = join(directory, "plan-share-attempts");
        const journal = lstatSync(attempts, { throwIfNoEntry: false });
        if ((credentials && !credentials.isFile()) || (journal && !journal.isDirectory()))
            throw new Error("Project collaboration storage contains an unexpected file type.");
        return Boolean(credentials || (journal && readdirSync(attempts).some((entry) => entry.endsWith(".json"))));
    }
    for (const directory of [root, join(root, "projects"), projectRoot, internal, ordinary]) {
        const entry = lstatSync(directory, { throwIfNoEntry: false });
        if (entry && !entry.isDirectory()) throw new Error("Project collaboration storage must use real directories.");
    }
    const historical = containsAuthority(internal);
    const current = containsAuthority(ordinary);
    if (historical && current) throw new Error("Project collaboration storage contains conflicting authorities.");
    return historical ? internal : ordinary;
}

function projectHome(identity: ProjectIdentity): string {
    return join(identity.executionAccountHome, ".wld", "projects", identity.projectId);
}
function refuse(reason: ProjectRuntimeMigrationBlockedReason, paths: string[], message: string): never {
    throw new ProjectRuntimeEntryRefusedError({
        kind: "blocked",
        reason,
        paths,
        message,
        ...(reason === "tracked_secret"
            ? { securityAction: { rotateCapabilities: true, removeFromRepositoryHistory: true, message } }
            : {}),
    });
}
function inside(root: string, path: string): boolean {
    const sub = relative(root, path);
    return !isAbsolute(sub) && sub !== ".." && !sub.startsWith(`..${process.platform === "win32" ? "\\" : "/"}`);
}
async function info(path: string): Promise<Stats | null> {
    try {
        return await fs.lstat(path);
    } catch (error) {
        if (error instanceof Error && "code" in error && error.code === "ENOENT") return null;
        throw error;
    }
}
async function existingRealpath(path: string): Promise<string | null> {
    try {
        return await fs.realpath(path);
    } catch (error) {
        if (error instanceof Error && "code" in error && error.code === "ENOENT") return null;
        throw error;
    }
}
async function directoryEntries(path: string): Promise<string[]> {
    try {
        return await fs.readdir(path);
    } catch (error) {
        // Publication and transfer cleanup can retire a directory after inspection.
        if (error instanceof Error && "code" in error && error.code === "ENOENT") return [];
        throw error;
    }
}
function git(root: string, args: string[]): string {
    const result = spawnSync("git", args, { cwd: root, encoding: "utf8" });
    if (result.error || result.status !== 0)
        throw new Error(result.error?.message || result.stderr || "Git evidence unavailable");
    return result.stdout.trim();
}
export function homeProjectRuntimeLayout(identity: ProjectIdentity): ProjectRuntimeLayout {
    const primaryRoot = canonicalRuntimeReference(projects.checkout.primaryRoot(identity.checkoutRoot));
    const home = projectHome(identity);
    const owner = ownerKey(identity);
    const internal = join(home, "internal", "legacy", identity.repositoryId, owner);
    const execution = join(home, "execution", identity.repositoryId, owner);
    const checkout = join(execution, "checkouts", identity.checkoutId);
    const locks = join(home, "execution-locks", identity.repositoryId, owner);
    return {
        primary: {
            checkoutRoot: primaryRoot,
            internalRoot: internal,
            layoutMarkerPath: join(internal, "layout.json"),
            layoutMigrationJournalPath: join(internal, "layout-migration.json"),
            layoutMigrationLockPath: join(locks, "runtime-adoption.lock"),
            controllerPlansDir: join(internal, "controller", "plans"),
            worktreeRegistryPath: join(execution, "worktrees.json"),
            worktreeRegistryLockPath: join(locks, "worktrees.lock"),
            worktreeRegistryMigrationIssuesPath: join(execution, "worktree-registry-migration-issues.json"),
            publicationStagingRoot: join(execution, "plan-staging"),
            deliveryEvidenceRoot: join(execution, "delivery-evidence"),
            projectSecretStorePath: join(home, "internal", owner, "collaboration-secrets.json"),
            fallbackWorktreesRoot: join(execution, "worktrees"),
            debugRoot: join(execution, "debug"),
            workRecordIndexDatabasePath: join(home, "internal", owner, "work-records.sqlite3"),
        },
        selected: {
            checkoutRoot: identity.checkoutRoot,
            internalRoot: checkout,
            validationLogsDir: join(checkout, "validation-logs"),
            planLocksDir: join(checkout, "plan-locks"),
            planCatalogLockPath: join(checkout, "plan-locks", "catalog.lock"),
            transitionJournalsDir: join(checkout, "plan-transitions"),
            planBackupsDir: join(checkout, "plan-backups"),
            workRecordSupersessionLockPath: join(checkout, "work-record-supersession.lock"),
            workRecordSupersessionRecoveryLockPath: join(checkout, "work-record-supersession-recovery.lock"),
        },
    };
}
function readGitWorktreeList(primary: string): string {
    return projects.checkout.normalizeWorktreeList(git(primary, ["worktree", "list", "--porcelain", "-z"]));
}

interface GitWorktreeEntry {
    root: string;
    prunable: boolean;
    locked: boolean;
}

function* gitWorktreeEntries(records: string): Generator<GitWorktreeEntry> {
    for (const record of records.split("\0\0")) {
        const [worktree, ...fields] = record.split("\0");
        if (!worktree.startsWith("worktree ")) continue;
        yield {
            root: worktree.slice(9),
            prunable: fields.some((field) => field === "prunable" || field.startsWith("prunable ")),
            locked: fields.some((field) => field === "locked" || field.startsWith("locked ")),
        };
    }
}

async function checkoutRecords(primary: string, admission: boolean): Promise<string> {
    const admissionEvidence = admission ? await observeGitWorktreeAdmission(primary) : null;
    const evidence = admission
        ? admissionEvidence
        : await observeGitEvidence(`home-worktree-list\0${primary}`, await gitWorktreeListEvidence(primary));
    const reused = evidence && reusedGitRead<string>(evidence);
    if (reused != null) {
        if (!admissionEvidence) return reused;
        const confirmed = await observeGitWorktreeAdmission(primary);
        if (confirmed?.fingerprint === admissionEvidence.fingerprint) return reused;
    }

    let records: string;
    try {
        records = readGitWorktreeList(primary);
    } catch {
        await new Promise((resolve) => setTimeout(resolve, 50));
        records = readGitWorktreeList(primary);
    }
    if (admissionEvidence) {
        const entries = [...gitWorktreeEntries(records)];
        const roots = entries.map(({ root }) => resolve(root)).sort();
        // A second discovery catches arrivals and changes to backlinks while Git
        // was running. A raced listing still goes through admission's live checks.
        const confirmed = await observeGitWorktreeAdmission(primary);
        if (
            confirmed?.fingerprint === admissionEvidence.fingerprint &&
            !entries.some(({ prunable }) => prunable) &&
            roots.length === admissionEvidence.roots.length &&
            roots.every((root, index) => root === admissionEvidence.roots[index])
        ) {
            await rememberGitRead(admissionEvidence, records);
        }
    } else if (evidence) await rememberGitRead(evidence, records);
    return records;
}

const disconnectedCheckoutMessage =
    "Git still lists worktrees whose folders exist but whose .git links are missing. " +
    "From the main checkout, run `git worktree prune --dry-run --verbose` to review stale registrations. " +
    "For worktrees you still use, restore their Git links first. " +
    "If every listed registration is obsolete, run `git worktree prune --verbose` and retry.";

function requiredCheckout(root: string, identity: ProjectIdentity, primary: string): boolean {
    return root === primary || root === identity.checkoutRoot;
}

interface CheckoutInventory {
    roots: string[];
    primary: string;
    git: boolean;
}

async function checkoutRoots(identity: ProjectIdentity, admission = false): Promise<CheckoutInventory> {
    const primary = projects.checkout.primaryRoot(identity.checkoutRoot);
    const primaryLink = await info(join(primary, ".git"));
    if (!primaryLink) {
        if (admission && primary !== identity.checkoutRoot)
            refuse("invalid_registered_checkout", [primary], "The primary checkout's Git link is unavailable.");
        return { roots: [identity.checkoutRoot], primary, git: false };
    }
    return await inspectCheckoutRoots(
        identity,
        primary,
        await checkoutRecords(primary, admission),
        admission,
        primaryLink,
    );
}

async function inspectCheckoutRoots(
    identity: ProjectIdentity,
    primary: string,
    records: string,
    admission: boolean,
    primaryLink: Stats,
    // An inventory can retry each of its original sibling paths once.
    unexaminedRetirements = new Set(
        [...gitWorktreeEntries(records)]
            .map(({ root }) => resolve(root))
            .filter((root) => !requiredCheckout(root, identity, primary)),
    ),
    observedRoots: ReadonlySet<string> = new Set(),
): Promise<CheckoutInventory> {
    const currentRoots = new Set([primary, identity.checkoutRoot]);
    const prunable = new Set<string>();
    for (const entry of gitWorktreeEntries(records)) {
        currentRoots.add(entry.root);
        if (entry.prunable) prunable.add(entry.root);
    }
    // Git retains prunable registrations after a checkout disappears. Recovery owns
    // those attempts; absence supplies no source tree to admit or migrate.
    const present: string[] = [];
    const disconnected: string[] = [];
    const roots = new Set([...currentRoots, ...observedRoots]);
    for (const root of [...roots].sort()) {
        if (!currentRoots.has(root)) {
            // A concurrent prune can discard a registration while leaving its locator behind.
            if (await info(root))
                refuse(
                    "invalid_registered_checkout",
                    [root],
                    "A previously registered checkout path still exists after Git dropped its registration.",
                );
            continue;
        }
        const path = await existingRealpath(root);
        const required =
            requiredCheckout(root, identity, primary) || Boolean(path && requiredCheckout(path, identity, primary));
        if (!path) {
            if (required)
                refuse("invalid_registered_checkout", [root], "The selected or primary checkout is unavailable.");
            if (!admission) continue;
            if (prunable.has(root) && !(await info(root))) continue;
            throw new MissingSiblingCheckoutLinkError(root);
        }
        if (!required && (await isOwnedPublicationMetadataCheckout(primary, path))) continue;
        if (!admission && !(await info(join(path, ".git")))) {
            if (required)
                refuse(
                    "invalid_registered_checkout",
                    [root],
                    "The selected or primary checkout's Git link is unavailable.",
                );
            // The checkout can retire after realpath or the ownership probe. Check
            // Git again only for a remaining locator with missing checkout evidence.
            if (!(await info(root))) continue;
            let currentRecords: string;
            try {
                currentRecords = readGitWorktreeList(primary);
            } catch (error) {
                if (!(error instanceof Error) || !unexaminedRetirements.delete(resolve(root))) throw error;
                currentRecords = await reobserveRetiredWorktree(identity, primary, primaryLink, root, error);
                return await inspectCheckoutRoots(
                    identity,
                    primary,
                    currentRecords,
                    admission,
                    primaryLink,
                    unexaminedRetirements,
                    roots,
                );
            }
            if (!(await info(root))) continue;
            const current = [...gitWorktreeEntries(currentRecords)].find(
                (entry) => resolve(entry.root) === resolve(root),
            );
            const currentPath = current ? await existingRealpath(root) : null;
            if (currentPath && (await info(join(currentPath, ".git")))) present.push(currentPath);
            else if (await info(root)) {
                // Git can unlink .git while the worktree directory and registration still exist.
                if (current?.prunable && !current.locked && unexaminedRetirements.delete(resolve(root))) {
                    await new Promise((resolve) => setTimeout(resolve, 50));
                    if (!(await info(root))) {
                        const disconnectedCheckout = new ProjectRuntimeEntryRefusedError({
                            kind: "blocked",
                            reason: "invalid_registered_checkout",
                            paths: [root],
                            message: disconnectedCheckoutMessage,
                        });
                        currentRecords = await reobserveRetiredWorktree(
                            identity,
                            primary,
                            primaryLink,
                            root,
                            disconnectedCheckout,
                        );
                        return await inspectCheckoutRoots(
                            identity,
                            primary,
                            currentRecords,
                            admission,
                            primaryLink,
                            unexaminedRetirements,
                            roots,
                        );
                    }
                }
                disconnected.push(root);
            }
            continue;
        }
        if (admission && prunable.has(root) && !(await info(join(path, ".git"))))
            refuseMissingCheckoutGitLink(path, identity, primary, disconnectedCheckoutMessage);
        present.push(path);
    }
    if (disconnected.length) refuse("invalid_registered_checkout", disconnected, disconnectedCheckoutMessage);
    return { roots: present, primary, git: true };
}
async function reobserveRetiredWorktree(
    identity: ProjectIdentity,
    primary: string,
    primaryLink: Stats,
    root: string,
    error: Error,
): Promise<string> {
    if (requiredCheckout(root, identity, primary) || (await info(root))) throw error;
    // Git can list a registration just before retirement removes its admin directory.
    verifyAdmittedCheckout(identity);
    if (projects.checkout.primaryRoot(identity.checkoutRoot) !== primary)
        refuse("invalid_registered_checkout", [primary], "The primary checkout changed during inspection.");
    const checkout = { identity, primary, links: new Map([[primary, primaryLink]]) };
    await verifyCheckoutGitLink(primary, checkout);
    const current = readGitWorktreeList(primary);
    await verifyCheckoutGitLink(primary, checkout);
    verifyAdmittedCheckout(identity);
    if (await info(root))
        refuse("invalid_registered_checkout", [root], "The retired checkout path was replaced during inspection.");
    for (const entry of gitWorktreeEntries(current)) {
        if (resolve(entry.root) === resolve(root) && (!entry.prunable || entry.locked)) throw error;
    }
    return current;
}

async function assertSafePath(path: string, stop: string): Promise<void> {
    for (let current = path; ; current = dirname(current)) {
        const stat = await info(current);
        if (stat?.isSymbolicLink()) refuse("symlink", [current], "Runtime authority uses a symbolic link.");
        if (current === stop || !inside(stop, current)) break;
    }
}
async function validateHomeAuthorities(
    identity: ProjectIdentity,
    layout: ProjectRuntimeLayout,
    transfer: RuntimeTransfer | null,
): Promise<void> {
    const payloadLinks = new Map(
        transfer?.files.filter((file) => file.link !== undefined).map((file) => [file.destination, file]),
    );
    if (transfer?.phase === "copying") {
        for (const file of transfer.files.filter((file) => file.link !== undefined)) {
            const stage = `${file.destination}.runtime-copy`;
            if (!payloadLinks.has(stage)) payloadLinks.set(stage, file);
        }
    }
    async function walk(path: string, repositories = false): Promise<void> {
        const payload = payloadLinks.get(path);
        await assertSafePath(payload ? dirname(path) : path, projectHome(identity));
        const stat = await info(path);
        if (stat?.isSymbolicLink() && payload && (await fileDigest(path, payload.link)) === payload.digest) return;
        if (!stat) return;
        if (stat.isDirectory()) {
            if (repositories && (await info(join(path, ".git")))) return;
            for (const name of await directoryEntries(path))
                await walk(join(path, name), repositories || name === "worktrees" || name === "plan-staging");
        } else if (!stat.isFile())
            refuse("malformed_migration_evidence", [path], "Home authority has an unsupported file type.");
    }
    await walk(layout.primary.internalRoot);
    await walk(dirname(layout.primary.projectSecretStorePath));
    await walk(dirname(layout.primary.worktreeRegistryPath));
    await walk(dirname(layout.primary.worktreeRegistryLockPath));
}
interface CheckoutGitLinks {
    identity: ProjectIdentity;
    primary: string;
    links: ReadonlyMap<string, Stats>;
}

function refuseMissingCheckoutGitLink(
    root: string,
    identity: ProjectIdentity,
    primary: string,
    message?: string,
): never {
    if (!requiredCheckout(root, identity, primary)) throw new MissingSiblingCheckoutLinkError(root, message);
    refuse("invalid_registered_checkout", [root], "The selected or primary checkout's Git link is unavailable.");
}

async function requireCheckoutGitLink(root: string, identity: ProjectIdentity, primary: string): Promise<Stats> {
    const marker = await info(join(root, ".git"));
    if (marker) return marker;
    refuseMissingCheckoutGitLink(root, identity, primary);
}

async function verifyCheckoutGitLink(root: string, inventory: CheckoutGitLinks): Promise<void> {
    const original = inventory.links.get(root);
    if (!original) return;
    const current = await requireCheckoutGitLink(root, inventory.identity, inventory.primary);
    if (
        current.dev !== original.dev ||
        current.ino !== original.ino ||
        (original.isFile() && (current.mtimeMs !== original.mtimeMs || current.size !== original.size))
    )
        refuse("invalid_registered_checkout", [root], "The registered checkout's Git link changed during admission.");
}

async function verifyCheckoutGitLinks(inventory: CheckoutGitLinks): Promise<void> {
    for (const root of inventory.links.keys()) await verifyCheckoutGitLink(root, inventory);
}

async function assertUntracked(roots: string[], inventory?: CheckoutGitLinks): Promise<void> {
    for (const root of roots) {
        const gitLink = join(root, ".git");
        if (inventory?.links.has(root)) await verifyCheckoutGitLink(root, inventory);
        else if (!(await info(gitLink))) continue;
        const evidence = await observeGitEvidence(`home-runtime-index\0${root}`, await gitIndexEvidence(root));
        let tracked = reusedGitRead<string>(evidence);
        if (tracked === undefined) {
            try {
                tracked = git(root, ["ls-files", "-z", "--", ".wld"]);
            } catch (error) {
                // Publication can remove .git before it removes the linked checkout directory.
                // Identity inspection leaves the stale root pending until the next read.
                if (inventory?.links.has(root)) await verifyCheckoutGitLink(root, inventory);
                else if (!(await info(gitLink))) continue;
                throw error;
            }
            await rememberGitRead(evidence, tracked);
        }
        if (inventory) await verifyCheckoutGitLink(root, inventory);
        const paths = tracked.split("\0").filter(isRunWieldOwnedRuntimePath);
        if (paths.length) {
            const secret = paths.some((path) => path.includes("collaboration-secrets.json"));
            refuse(
                secret ? "tracked_secret" : "tracked_runtime",
                paths.map((path) => join(root, path)),
                secret
                    ? "A collaboration secret is tracked. Untrack it, remove it from history, and rotate the capability."
                    : "Runtime files are tracked or staged. Untrack them before adoption.",
            );
        }
    }
}
interface LegacyRuntimeSource {
    /** The checkout's `.wld/` or `.wld/internal/` directory. */
    base: string;
    name: string;
}

/** List the paths in a checkout that entry moves into home storage when they exist. */
async function legacyRuntimeSources(root: string): Promise<LegacyRuntimeSource[]> {
    const sources: LegacyRuntimeSource[] = [];
    for (const base of [getRunWieldRuntimeDir(root), join(getRunWieldRuntimeDir(root), "internal")]) {
        await assertSafePath(base, root);
        for (const name of ["worktrees", "plan-staging"]) sources.push({ base, name });
        if (!(await info(base))) continue;
        for (const name of await directoryEntries(base)) {
            if (["worktrees", "plan-staging"].includes(name)) continue;
            if (base === getRunWieldRuntimeDir(root) && !LEGACY_PROJECT_RUNTIME_HAZARD_PATHS.includes(`.wld/${name}`))
                continue;
            sources.push({ base, name });
        }
    }
    return sources;
}

/** Whether an unadmitted checkout holds runtime input that only entry can adopt. */
async function holdsLegacyRuntimeInput(root: string): Promise<boolean> {
    for (const { base, name } of await legacyRuntimeSources(root)) {
        if (await info(join(base, name))) return true;
    }
    return false;
}

async function sourceMappings(identity: ProjectIdentity, identities: ProjectIdentity[]): Promise<RuntimeMapping[]> {
    const mappings: RuntimeMapping[] = [];
    const primary = homeProjectRuntimeLayout(identity).primary;
    for (const selectedIdentity of identities) {
        const root = selectedIdentity.checkoutRoot;
        if (
            selectedIdentity.projectId !== identity.projectId ||
            selectedIdentity.repositoryId !== identity.repositoryId
        )
            refuse(
                "invalid_registered_checkout",
                [root],
                "Checkout identity does not match the repository runtime owner.",
            );
        const selected = homeProjectRuntimeLayout(selectedIdentity).selected;
        const named: Record<string, string> = {
            controller: dirname(primary.controllerPlansDir),
            "worktrees.json": primary.worktreeRegistryPath,
            "worktree-registry-migration-issues.json": primary.worktreeRegistryMigrationIssuesPath,
            "plan-staging": primary.publicationStagingRoot,
            "delivery-evidence": primary.deliveryEvidenceRoot,
            "collaboration-secrets.json": primary.projectSecretStorePath,
            worktrees: primary.fallbackWorktreesRoot,
            debug: root === primary.checkoutRoot ? primary.debugRoot : join(selected.internalRoot, "debug"),
            "work-records.sqlite3": primary.workRecordIndexDatabasePath,
            "work-records.sqlite3-wal": `${primary.workRecordIndexDatabasePath}-wal`,
            "work-records.sqlite3-shm": `${primary.workRecordIndexDatabasePath}-shm`,
            "plan-locks": selected.planLocksDir,
            "plan-transitions": selected.transitionJournalsDir,
            "plan-backups": selected.planBackupsDir,
            "execution-setup.json": join(selected.internalRoot, "execution-setup.json"),
            "worktree-project-context.json": join(selected.internalRoot, "worktree-project-context.json"),
            "project-context-publication.json": join(selected.internalRoot, "project-context-publication.json"),
        };
        for (const { base, name } of await legacyRuntimeSources(root)) {
            const source = join(base, name);
            if (name === "worktrees" || name === "plan-staging") {
                mappings.push({ source, destination: named[name], repository: true });
                continue;
            }
            if (
                identity.personalOwner.kind === "managed-remote" &&
                [
                    "controller",
                    "collaboration-secrets.json",
                    "work-records.sqlite3",
                    "work-records.sqlite3-wal",
                    "work-records.sqlite3-shm",
                    "plan-backups",
                ].includes(name)
            )
                refuse(
                    "authority_conflict",
                    [source],
                    "Personal runtime transfer must settle with the laptop owner before execution runtime adoption.",
                );
            const destination =
                named[name] ??
                join(
                    primary.internalRoot,
                    "legacy-recovery",
                    selectedIdentity.checkoutId,
                    base.endsWith("internal") ? "internal" : "flat",
                    name,
                );
            mappings.push({ source, destination, repository: false });
        }
    }
    return mappings;
}
async function readMarker(layout: ProjectRuntimeLayout, identity: ProjectIdentity): Promise<HomeMarker | null> {
    await assertSafePath(layout.primary.layoutMarkerPath, projectHome(identity));
    if (!(await info(layout.primary.layoutMarkerPath))) return null;
    let marker: HomeMarker;
    try {
        marker = JSON.parse(await fs.readFile(layout.primary.layoutMarkerPath, "utf8"));
    } catch {
        return refuse(
            "malformed_migration_evidence",
            [layout.primary.layoutMarkerPath],
            "Home runtime marker is unreadable.",
        );
    }
    if (marker.version > 2)
        refuse("newer_layout", [layout.primary.layoutMarkerPath], "Home runtime requires a newer RunWield version.");
    if (
        Object.keys(marker).some(
            (key) => !["version", "projectId", "repositoryId", "owner", "roots", "checkoutIds"].includes(key),
        ) ||
        (marker.checkoutIds !== undefined &&
            (!Array.isArray(marker.checkoutIds) || marker.checkoutIds.some((id) => typeof id !== "string" || !id))) ||
        marker.version !== 2 ||
        marker.projectId !== identity.projectId ||
        marker.repositoryId !== identity.repositoryId ||
        marker.owner !== ownerKey(identity) ||
        !Array.isArray(marker.roots) ||
        marker.roots.some((root) => typeof root !== "string" || !isAbsolute(root))
    )
        refuse(
            "malformed_migration_evidence",
            [layout.primary.layoutMarkerPath],
            "Home runtime marker has conflicting ownership.",
        );
    return marker;
}
async function validateLegacyEvidence(
    mappings: RuntimeMapping[],
    roots: string[],
    transfer: RuntimeTransfer | null,
): Promise<void> {
    for (const mapping of mappings) {
        const name = mapping.source.split(/[\\/]/).at(-1);
        if (name === "worktrees.json") {
            const registry = await inspectWorktreeRegistryAtPath(mapping.source);
            if (registry.readError || registry.integrityIssues.length)
                refuse(
                    "malformed_registry",
                    [mapping.source],
                    registry.readError?.message ?? registry.integrityIssues[0].message,
                );
            for (const entry of registry.entries) {
                await assertSafePath(entry.path, entry.path);
                const existing = await existingRealpath(entry.path);
                const original = existing ?? entry.path;
                const moved =
                    transfer && transfer.roots.includes(original) ? relocated(original, transfer.mappings) : original;
                if (
                    existing &&
                    !roots.includes(original) &&
                    !(moved !== original && roots.includes(canonicalRuntimeReference(moved)))
                )
                    refuse(
                        "invalid_registered_checkout",
                        [entry.path],
                        "Legacy attempt does not name a registered checkout.",
                    );
            }
        }
        if (name !== "layout.json" && name !== "layout-migration.json") continue;
        let saved: OldJournal;
        try {
            saved = JSON.parse(await fs.readFile(mapping.source, "utf8"));
        } catch {
            return refuse("malformed_migration_evidence", [mapping.source], "Legacy migration evidence is unreadable.");
        }
        if (saved.version > 1) refuse("newer_layout", [mapping.source], "Legacy runtime requires a newer version.");
        if (
            saved.version !== 1 ||
            typeof saved.primaryCheckoutRoot !== "string" ||
            !isAbsolute(saved.primaryCheckoutRoot) ||
            resolve(saved.primaryCheckoutRoot) !== saved.primaryCheckoutRoot ||
            (name === "layout-migration.json" && !roots.includes(saved.primaryCheckoutRoot))
        )
            refuse("malformed_migration_evidence", [mapping.source], "Legacy migration ownership is invalid.");
        if (
            name === "layout.json" &&
            (!Array.isArray(saved.adoptedSelectedCheckoutRoots) ||
                saved.adoptedSelectedCheckoutRoots.some(
                    (root, index, all) =>
                        typeof root !== "string" ||
                        !isAbsolute(root) ||
                        resolve(root) !== root ||
                        (index > 0 && all[index - 1] >= root),
                ))
        )
            refuse("malformed_migration_evidence", [mapping.source], "Legacy marker checkout roots are invalid.");
        if (name === "layout-migration.json") {
            if (
                !Array.isArray(saved.operations) ||
                !Array.isArray(saved.selectedCheckoutRoots) ||
                saved.selectedCheckoutRoots.some((root) => !roots.includes(root))
            )
                refuse("malformed_migration_evidence", [mapping.source], "Legacy migration roots are invalid.");
            for (const op of saved.operations) {
                if (
                    !["rename", "retire", "reconcile"].includes(op.action) ||
                    typeof op.source !== "string" ||
                    !roots.some(
                        (root) =>
                            inside(join(getRunWieldRuntimeDir(root), "internal"), op.source) ||
                            LEGACY_PROJECT_RUNTIME_HAZARD_PATHS.some((name) =>
                                inside(join(getRunWieldRuntimeDir(root), name.replace(/^\.wld\//, "")), op.source),
                            ),
                    ) ||
                    (op.destination &&
                        !roots.some((root) => inside(join(getRunWieldRuntimeDir(root), "internal"), op.destination!)))
                )
                    refuse(
                        "malformed_migration_evidence",
                        [mapping.source],
                        "Legacy migration operation escapes its recorded runtime sources.",
                    );
                if (op.action === "retire" && !op.completed) {
                    const snapshot = await readLockFileSnapshot(op.source);
                    if (snapshot && (!op.proof || !lockFileSnapshotMatches(snapshot, op.proof)))
                        refuse(
                            "active_legacy_writer",
                            [op.source],
                            "Legacy lock changed after its retirement proof was recorded.",
                        );
                }
            }
        }
    }
}

function isRuntimeLock(mapping: RuntimeMapping, path: string): boolean {
    if (mapping.repository || !path.endsWith(".lock")) return false;
    const name = basename(mapping.source);
    if (name === "controller") return inside(join(mapping.source, "plans"), path) && path.endsWith(".json.lock");
    if (name === "plan-locks") return path !== mapping.source;
    return (
        path === mapping.source &&
        [
            "worktrees.lock",
            "layout-migration.lock",
            "work-record-supersession.lock",
            "work-record-supersession-recovery.lock",
            "local-publication.lock",
        ].includes(name)
    );
}
async function inventory(
    mapping: RuntimeMapping,
    result: RuntimeFile[],
    path = mapping.source,
    repository = false,
): Promise<void> {
    const stat = await info(path);
    if (!stat) return;
    const destination = join(mapping.destination, relative(mapping.source, path));
    if (stat.isSymbolicLink()) {
        if (!repository) refuse("symlink", [path], "Runtime authority uses a symbolic link.");
        const link = await fs.readlink(path);
        result.push({
            source: path,
            destination,
            digest: hash(link),
            mode: stat.mode & 0o777,
            link,
            retired: false,
            lock: isRuntimeLock(mapping, path),
        });
    } else if (stat.isDirectory()) {
        if (isRuntimeLock(mapping, path) && Date.now() - stat.mtimeMs < 30_000)
            refuse("active_legacy_writer", [path], "A legacy publication writer is active. Retry after it settles.");
        const inRepository = repository || (mapping.repository && Boolean(await info(join(path, ".git"))));
        for (const entry of (await directoryEntries(path)).sort()) {
            // Checkout-owned runtime is inventoried separately, never carried as a second authority with code.
            if (
                inRepository &&
                entry === "internal" &&
                path.endsWith(`${process.platform === "win32" ? "\\" : "/"}.wld`)
            )
                continue;
            await inventory(mapping, result, join(path, entry), inRepository);
        }
    } else if (stat.isFile()) {
        result.push({
            source: path,
            destination,
            digest: hash(await fs.readFile(path)),
            mode: repository ? stat.mode & 0o777 : 0o600,
            retired: false,
            lock: isRuntimeLock(mapping, path),
        });
    } else refuse("malformed_migration_evidence", [path], "Runtime contains an unsupported filesystem object.");
}
function hash(bytes: string | Uint8Array): string {
    return createHash("sha256").update(bytes).digest("hex");
}
async function fileDigest(path: string, link?: string): Promise<string> {
    return hash(link === undefined ? await fs.readFile(path) : await fs.readlink(path));
}
async function save(path: string, value: RuntimeTransfer | HomeMarker): Promise<void> {
    ensurePrivateDir(dirname(path));
    const temp = `${path}.transfer-tmp`;
    const file = await fs.open(temp, "w", 0o600);
    try {
        await file.writeFile(`${JSON.stringify(value, null, 2)}\n`);
        await file.sync();
    } finally {
        await file.close();
    }
    await fs.rename(temp, path);
    syncParentDirectory(path);
}
async function readTransfer(
    layout: ProjectRuntimeLayout,
    identity: ProjectIdentity,
    mappings: RuntimeMapping[],
    admittedRoots?: string[],
): Promise<RuntimeTransfer | null> {
    const path = layout.primary.layoutMigrationJournalPath;
    await assertSafePath(path, projectHome(identity));
    let journal: RuntimeTransfer;
    try {
        journal = JSON.parse(await fs.readFile(path, "utf8"));
    } catch (error) {
        // A concurrent transfer removes its journal after publishing the completed marker.
        if (error instanceof Error && "code" in error && error.code === "ENOENT") return null;
        throw error;
    }
    if (
        journal.version !== 2 ||
        journal.projectId !== identity.projectId ||
        journal.repositoryId !== identity.repositoryId ||
        journal.owner !== ownerKey(identity) ||
        !["copying", "verified", "published"].includes(journal.phase) ||
        !Array.isArray(journal.files) ||
        !Array.isArray(journal.mappings) ||
        !Array.isArray(journal.roots)
    )
        refuse("malformed_migration_evidence", [path], "Home transfer journal has invalid ownership or format.");
    const actualRoots = admittedRoots ?? (await checkoutRoots(identity)).roots;
    for (const root of journal.roots) {
        if (typeof root !== "string" || !isAbsolute(root))
            refuse("malformed_migration_evidence", [path], "Transfer contains a noncanonical checkout root.");
        const oldFallback = mappings.some(
            (mapping) => mapping.repository && inside(canonicalRuntimeReference(mapping.source), root),
        );
        if (!actualRoots.includes(root) && !oldFallback)
            refuse("malformed_migration_evidence", [root], "Transfer root is no longer a registered checkout.");
    }
    for (const mapping of journal.mappings) {
        if (
            typeof mapping.source !== "string" ||
            typeof mapping.destination !== "string" ||
            !journal.roots.some(
                (root) =>
                    inside(join(getRunWieldRuntimeDir(root), "internal"), mapping.source) ||
                    LEGACY_PROJECT_RUNTIME_HAZARD_PATHS.some(
                        (name) => mapping.source === join(getRunWieldRuntimeDir(root), name.replace(/^\.wld\//, "")),
                    ),
            ) ||
            !inside(projectHome(identity), mapping.destination)
        )
            refuse("malformed_migration_evidence", [path], "Transfer mapping escapes its runtime owner.");
        const observed = mappings.find((candidate) => candidate.source === mapping.source);
        if (observed && observed.destination !== mapping.destination)
            refuse(
                "malformed_migration_evidence",
                [path],
                "Transfer destination conflicts with the current runtime layout.",
            );
    }
    for (const file of journal.files) {
        const mapping = journal.mappings
            .filter((candidate) => inside(candidate.source, file.source))
            .sort((a, b) => b.source.length - a.source.length)[0];
        if (
            !mapping ||
            file.destination !== join(mapping.destination, relative(mapping.source, file.source)) ||
            (file.link !== undefined && (typeof file.link !== "string" || !mapping.repository)) ||
            !/^[a-f0-9]{64}$/.test(file.digest) ||
            !Number.isInteger(file.mode) ||
            typeof file.retired !== "boolean"
        )
            refuse("malformed_migration_evidence", [path], "Transfer inventory contains an invalid path or digest.");
    }
    return journal;
}

/** Pure inspection reads no locks and never finishes a transfer. */
export async function inspectHomeProjectRuntime(
    identity: ProjectIdentity,
    options: { registryDiagnostics?: true } = {},
): Promise<ProjectRuntimeReadInspection> {
    const layout = homeProjectRuntimeLayout(identity);
    try {
        await assertSafePath(projectHome(identity), identity.executionAccountHome);
        const { roots } = await checkoutRoots(identity);
        await assertUntracked(roots);
        const adopted = Boolean(await readMarker(layout, identity));
        const transferring = Boolean(await info(layout.primary.layoutMigrationJournalPath));
        // An unbound linked checkout is pending until deliberate entry admits it, unless the
        // Project is adopted and the checkout holds no legacy runtime input for entry to adopt.
        // Reads then keep the adopted authority, and the next entry admits the checkout.
        const identities: ProjectIdentity[] = [];
        for (const root of roots) {
            const known =
                root === identity.checkoutRoot
                    ? { kind: "existing" as const, identity }
                    : projects.checkout.inspect(root, {
                          context: {
                              personalOwner: identity.personalOwner,
                              executionAccountHome: identity.executionAccountHome,
                          },
                      });
            if (known.kind !== "existing" && adopted && !transferring && !(await holdsLegacyRuntimeInput(root)))
                continue;
            if (known.kind !== "existing") {
                if (!options.registryDiagnostics) return { kind: "pending", layout };
                // An unadmitted linked checkout prevents a full migration inventory.
                // A retained registry or transfer journal can still be authoritative.
                if (await info(layout.primary.layoutMigrationJournalPath)) return { kind: "pending", layout };
                for (const candidate of roots) {
                    const metadata = getRunWieldRuntimeDir(candidate);
                    for (const source of [
                        join(metadata, "worktrees.json"),
                        join(metadata, "internal", "worktrees.json"),
                    ]) {
                        await assertSafePath(source, candidate);
                        if (await info(source)) return { kind: "pending", layout };
                    }
                }
                await assertSafePath(layout.primary.worktreeRegistryPath, projectHome(identity));
                return {
                    kind: "pending",
                    layout,
                    worktreeRegistry: await inspectWorktreeRegistryAtPath(layout.primary.worktreeRegistryPath),
                };
            }
            if (
                known.identity.projectId !== identity.projectId ||
                known.identity.repositoryId !== identity.repositoryId
            )
                refuse(
                    "invalid_registered_checkout",
                    [root],
                    "Linked checkout identity does not match its Project owner.",
                );
            identities.push(known.identity);
        }
        const mappings = await sourceMappings(identity, identities);
        const journal = await readTransfer(layout, identity, mappings);
        // Read the marker after the journal: a transfer that completes during this read
        // removes its journal only after publishing the marker.
        const marker = await readMarker(layout, identity);
        await validateHomeAuthorities(identity, layout, journal);
        await validateLegacyEvidence(mappings, roots, journal);
        const files: RuntimeFile[] = [];
        for (const mapping of mappings) await inventory(mapping, files);
        const currentRegistry = await inspectWorktreeRegistryAtPath(layout.primary.worktreeRegistryPath);
        if (
            !options.registryDiagnostics &&
            (currentRegistry.readError ||
                currentRegistry.integrityIssues.some((issue) =>
                    ["malformed_registry", "unsupported_schema_version"].includes(issue.kind),
                ))
        )
            refuse(
                "malformed_registry",
                [layout.primary.worktreeRegistryPath],
                currentRegistry.readError?.message ?? currentRegistry.integrityIssues[0].message,
            );
        const pending =
            Boolean(journal) ||
            (!marker && files.length > 0) ||
            Boolean(
                marker &&
                !marker.roots.includes(identity.checkoutRoot) &&
                (!marker.checkoutIds?.includes(identity.checkoutId) || files.length > 0),
            );
        return {
            kind: pending ? "pending" : marker ? "ready" : "fresh",
            layout,
            // Until registry transfer settles, neither side alone proves absence.
            ...(pending &&
            [...files, ...(journal?.files ?? [])].some(
                (file) => file.destination === layout.primary.worktreeRegistryPath,
            )
                ? {}
                : { worktreeRegistry: currentRegistry }),
            ...(marker ? { adoptedSelectedCheckoutRoots: marker.roots } : {}),
        };
    } catch (error) {
        if (error instanceof ProjectRuntimeEntryRefusedError)
            return { kind: "blocked", reason: error.reason, paths: error.paths, message: error.message };
        throw error;
    }
}

async function holdSourceLocks(files: RuntimeFile[]): Promise<NativeFileLock[]> {
    const locks: NativeFileLock[] = [];
    try {
        for (const file of files.filter((file) => file.lock)) {
            if (!(await info(file.source))) continue;
            if (file.source.endsWith("worktrees.lock") || file.source.endsWith("layout-migration.lock")) {
                const snapshot = await fs.readFile(file.source, "utf8");
                if (!(await isLockHolderGone(snapshot)))
                    refuse(
                        "active_legacy_writer",
                        [file.source],
                        "A legacy registry or migration writer is active. Retry after it settles.",
                    );
            }
            const lock = openNativeFileLock(file.source, false);
            locks.push(lock);
            if (!lock.tryLockSync(true))
                refuse(
                    "active_legacy_writer",
                    [file.source],
                    "A legacy runtime writer is active. Retry after it settles.",
                );
        }
        return locks;
    } catch (error) {
        for (const lock of locks.reverse()) lock.close();
        throw error;
    }
}
async function copyFile(file: RuntimeFile, home: string): Promise<void> {
    if (file.lock) return; // Native ownership is acquired afresh; lock bytes never transfer.
    await assertSafePath(file.link === undefined ? file.destination : dirname(file.destination), home);
    const source = await info(file.source);
    const destination = await info(file.destination);
    if (!source && destination && (await fileDigest(file.destination, file.link)) === file.digest) return;
    if (!source || (await fileDigest(file.source, file.link)) !== file.digest)
        refuse(
            "authority_conflict",
            [file.source],
            "Runtime source changed after inventory. Both copies were retained.",
        );
    if (destination) {
        if ((await fileDigest(file.destination, file.link)) !== file.digest)
            refuse(
                "authority_conflict",
                [file.source, file.destination],
                "Runtime destination differs from the recorded source. Both copies were retained.",
            );
        if (file.link === undefined) {
            await fs.chmod(file.destination, file.mode);
            if (process.platform !== "win32" && ((await fs.stat(file.destination)).mode & 0o777) !== file.mode)
                refuse("authority_conflict", [file.destination], "Destination permissions could not be verified.");
        }
        return;
    }
    ensurePrivateDir(dirname(file.destination));
    const stage = `${file.destination}.runtime-copy`;
    if (await info(stage)) await fs.rm(stage);
    if (file.link !== undefined) await fs.symlink(file.link, stage);
    else {
        await fs.copyFile(file.source, stage);
        await fs.chmod(stage, file.mode);
        if (process.platform !== "win32" && ((await fs.stat(stage)).mode & 0o777) !== file.mode)
            refuse("authority_conflict", [stage], "Destination permissions could not be verified.");
        const fd = await fs.open(stage, "r");
        try {
            await fd.sync();
        } finally {
            await fd.close();
        }
    }
    if ((await fileDigest(stage, file.link)) !== file.digest)
        refuse(
            "authority_conflict",
            [file.source, stage],
            "Copied runtime bytes failed verification. The source was retained.",
        );
    await fs.rename(stage, file.destination);
    syncParentDirectory(file.destination);
}
function canonicalRuntimeReference(path: string): string {
    let ancestor = path;
    const suffix: string[] = [];
    while (true) {
        try {
            return join(realpathSync(ancestor), ...suffix);
        } catch (error) {
            if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
            const parent = dirname(ancestor);
            if (parent === ancestor) throw error;
            suffix.unshift(basename(ancestor));
            ancestor = parent;
        }
    }
}
function relocated(path: string, mappings: RuntimeMapping[]): string {
    const canonical = canonicalRuntimeReference(path);
    const mapping = mappings
        .filter((entry) => entry.repository)
        .map((entry) => ({ ...entry, source: canonicalRuntimeReference(entry.source) }))
        .filter((entry) => inside(entry.source, canonical))
        .sort((a, b) => b.source.length - a.source.length)[0];
    return mapping ? join(mapping.destination, relative(mapping.source, canonical)) : path;
}
async function repairRepositories(journal: RuntimeTransfer, primary: string): Promise<void> {
    for (const mapping of journal.mappings.filter((entry) => entry.repository)) {
        if (!(await info(mapping.destination))) continue;
        for (const entry of await fs.readdir(mapping.destination)) {
            const root = join(mapping.destination, entry);
            if (!(await info(root))?.isDirectory()) continue;
            const gitInfo = await info(join(root, ".git"));
            if (!gitInfo) continue;
            if (gitInfo.isFile()) git(primary, ["worktree", "repair", root]);
            git(root, ["rev-parse", "--verify", "HEAD"]);
        }
    }
}
async function relocateRegistry(layout: ProjectRuntimeLayout, journal: RuntimeTransfer): Promise<void> {
    if (!(await info(layout.primary.worktreeRegistryPath))) return;
    const registry = await inspectWorktreeRegistryAtPath(layout.primary.worktreeRegistryPath);
    // Existing home authority may need registry recovery. Mapping paths preserves
    // every attempt; uniqueness remains the registry action boundary's decision.
    if (
        registry.readError ||
        registry.integrityIssues.some(
            (issue) => !["duplicate_worktree_id", "duplicate_live_attempt"].includes(issue.kind),
        )
    )
        refuse("malformed_registry", [layout.primary.worktreeRegistryPath], "Copied registry could not be validated.");
    let changed = false;
    for (const entry of registry.entries) {
        const move = (path: string) => {
            const next = relocated(path, journal.mappings);
            if (next !== path) changed = true;
            return next;
        };
        entry.path = move(entry.path);
        if (entry.publication) {
            entry.publication.executionCwd = move(entry.publication.executionCwd);
            entry.publication.publicationRoot = move(entry.publication.publicationRoot);
            if (entry.publication.failure?.repairRoot)
                entry.publication.failure.repairRoot = move(entry.publication.failure.repairRoot);
            if (entry.publication.revalidation)
                entry.publication.revalidation.archiveRoot = move(entry.publication.revalidation.archiveRoot);
        }
    }
    if (changed) {
        const path = layout.primary.worktreeRegistryPath;
        const contents = `${JSON.stringify({ version: 2, entries: registry.entries }, null, 2)}\n`;
        // Persist the exact authorized rewrite before changing destination bytes.
        for (const file of journal.files.filter((file) => file.destination === path))
            file.publishedDigest = hash(contents);
        await save(layout.primary.layoutMigrationJournalPath, journal);
        const fd = await fs.open(`${path}.runtime-mapping`, "w", 0o600);
        try {
            await fd.writeFile(contents);
            await fd.sync();
        } finally {
            await fd.close();
        }
        await fs.rename(`${path}.runtime-mapping`, path);
        syncParentDirectory(path);
    }
}
async function removeEmptyTree(path: string): Promise<void> {
    const stat = await info(path);
    if (!stat?.isDirectory()) return;
    for (const entry of await fs.readdir(path)) await removeEmptyTree(join(path, entry));
    if ((await fs.readdir(path)).length === 0) {
        await fs.rmdir(path);
        syncParentDirectory(path);
    }
}
function checkoutLaunchContext(checkout: ProjectIdentity): ProjectLaunchContext {
    return {
        personalOwner: checkout.personalOwner,
        executionAccountHome: checkout.executionAccountHome,
        configuredExecutionAccountHome: checkout.configuredExecutionAccountHome,
        accountHomeDirectory: checkout.accountHomeDirectory,
    };
}

function verifyAdmittedCheckout(checkout: ProjectIdentity): void {
    const context = checkoutLaunchContext(checkout);
    projects.launch.verifyAccountHome(context);
    // An ordinary checkout has a registration in its account home. The laptop
    // owner of a managed checkout comes from the trusted launch on this host.
    const inspected = projects.checkout.inspect(
        checkout.checkoutRoot,
        checkout.personalOwner.kind === "execution-account" ? { context } : {},
    );
    if (
        inspected.kind !== "existing" ||
        inspected.identity.checkoutRoot !== checkout.checkoutRoot ||
        inspected.identity.projectId !== checkout.projectId ||
        inspected.identity.repositoryId !== checkout.repositoryId ||
        inspected.identity.checkoutId !== checkout.checkoutId ||
        inspected.identity.executionAccountHome !== checkout.executionAccountHome ||
        inspected.identity.personalOwner.kind !== checkout.personalOwner.kind ||
        inspected.identity.personalOwner.identity !== checkout.personalOwner.identity ||
        (checkout.personalOwner.kind === "execution-account" &&
            projects.checkout.historicalRoots(checkout)[0] !== checkout.checkoutRoot)
    )
        refuse("invalid_registered_checkout", [checkout.checkoutRoot], "Admitted Project checkout authority changed.");
}

class MissingSiblingCheckoutLinkError extends ProjectRuntimeEntryRefusedError {
    constructor(
        readonly root: string,
        message = "Linked checkout identity could not be admitted.",
    ) {
        super({
            kind: "blocked",
            reason: "invalid_registered_checkout",
            paths: [root],
            message,
        });
    }
}

async function siblingCanBeSkipped(identity: ProjectIdentity, root: string): Promise<boolean> {
    const primary = projects.checkout.primaryRoot(identity.checkoutRoot);
    if (requiredCheckout(root, identity, primary)) return false;
    for (const entry of gitWorktreeEntries(readGitWorktreeList(primary))) {
        if (entry.root === root || (await existingRealpath(entry.root)) === root) {
            return entry.prunable && (await info(root)) === null;
        }
    }
    return true;
}

export async function enterHomeProjectRuntime(identity: ProjectIdentity): Promise<ProjectRuntimeMigrationReadyResult> {
    for (let attempt = 0; ; attempt++) {
        verifyAdmittedCheckout(identity);
        try {
            const result = await enterPinnedProjectRuntime(identity);
            verifyAdmittedCheckout(identity);
            return result;
        } catch (error) {
            if (error instanceof MissingSiblingCheckoutLinkError) {
                // Confirm the sibling is gone or prunable before rebuilding the inventory without migration locks.
                verifyAdmittedCheckout(identity);
                if (attempt >= 3 || !(await siblingCanBeSkipped(identity, error.root))) throw error;
                continue;
            }
            // A legacy migration can release its registry lock while admission inventories the checkout.
            // Rebuild the inventory after releasing our own locks before transferring any files.
            const lockPath =
                error instanceof ProjectRuntimeEntryRefusedError && error.reason === "active_legacy_writer"
                    ? error.paths[0]
                    : error instanceof Error && "code" in error && error.code === "ENOENT" && "path" in error
                      ? error.path
                      : undefined;
            if (
                attempt >= 3 ||
                typeof lockPath !== "string" ||
                !["worktrees.lock", "layout-migration.lock"].includes(basename(lockPath))
            )
                throw error;
            await new Promise((resolveTimer) => setTimeout(resolveTimer, 100));
        }
    }
}
async function enterPinnedProjectRuntime(identity: ProjectIdentity): Promise<ProjectRuntimeMigrationReadyResult> {
    const layout = homeProjectRuntimeLayout(identity);
    await assertSafePath(projectHome(identity), identity.executionAccountHome);
    await assertSafePath(layout.primary.layoutMigrationLockPath, projectHome(identity));
    ensurePrivateDir(dirname(layout.primary.layoutMigrationLockPath));
    const migrationLock = openNativeFileLock(layout.primary.layoutMigrationLockPath);
    await migrationLock.lock(true);
    let sourceLocks: NativeFileLock[] = [];
    let registryLock: NativeFileLock | undefined;
    let secretStoreLock: NativeFileLock | undefined;
    const indexes: DatabaseSync[] = [];
    try {
        verifyAdmittedCheckout(identity);
        const { roots, primary, git } = await checkoutRoots(identity, true);
        const links = new Map<string, Stats>();
        const inventoryAuthority: CheckoutGitLinks = { identity, primary, links };
        const identities: ProjectIdentity[] = [];
        for (const root of roots) {
            if (git) links.set(root, await requireCheckoutGitLink(root, identity, primary));
            if (root === identity.checkoutRoot) {
                identities.push(identity);
                continue;
            }
            const admission = await projects.checkout.admitRegisteredGitCheckout(root, identity);
            await verifyCheckoutGitLink(root, inventoryAuthority);
            if (admission.kind !== "existing")
                refuse("invalid_registered_checkout", [root], "Linked checkout identity could not be admitted.");
            const linked = admission.identity;
            if (
                linked.checkoutRoot !== root ||
                linked.projectId !== identity.projectId ||
                linked.repositoryId !== identity.repositoryId ||
                ownerKey(linked) !== ownerKey(identity) ||
                linked.executionAccountHome !== identity.executionAccountHome
            )
                refuse(
                    "invalid_registered_checkout",
                    [root],
                    "Linked checkout identity does not match its Project owner.",
                );
            identities.push(linked);
        }
        await assertUntracked(roots, inventoryAuthority);
        await verifyCheckoutGitLinks(inventoryAuthority);
        let mappings = await sourceMappings(identity, identities);
        for (const mapping of mappings.filter((entry) => entry.source.endsWith("work-records.sqlite3"))) {
            const database = new DatabaseSync(mapping.source);
            indexes.push(database);
            try {
                const checkpoint = database.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get();
                if (checkpoint && Number(checkpoint.busy) !== 0) throw new Error("SQLite checkpoint is busy");
                database.exec("BEGIN EXCLUSIVE");
            } catch (error) {
                refuse("active_legacy_writer", [mapping.source], `Work Record index is in use: ${String(error)}`);
            }
        }
        mappings = await sourceMappings(identity, identities);
        const marker = await readMarker(layout, identity);
        let journal = await readTransfer(layout, identity, mappings, roots);
        const startTransfer = journal === null;
        await validateHomeAuthorities(identity, layout, journal);
        ensurePrivateDir(dirname(layout.primary.worktreeRegistryPath));
        await validateLegacyEvidence(mappings, roots, journal);
        if (!journal) {
            const files: RuntimeFile[] = [];
            for (const mapping of mappings) await inventory(mapping, files);
            sourceLocks = await holdSourceLocks(files);
            if (files.length) {
                registryLock = openNativeFileLock(layout.primary.worktreeRegistryLockPath);
                await registryLock.lock(true);
            }
            // The registry lock now excludes RunWield's own cleanup while
            // this transaction copies or retires its verified source files.
            await verifyCheckoutGitLinks(inventoryAuthority);
            // Returning old controller/registry input preserves the already-adopted decisions.
            if (marker) {
                // Recovery takes the source and destination controller locks together.
                for (const lock of sourceLocks.reverse()) lock.close();
                sourceLocks = [];
                for (const mapping of mappings.filter(
                    (m) =>
                        m.destination === dirname(layout.primary.controllerPlansDir) ||
                        m.destination === layout.primary.worktreeRegistryPath,
                )) {
                    try {
                        await (
                            mapping.destination === dirname(layout.primary.controllerPlansDir)
                                ? recoverLegacyPlanControllers
                                : recoverLegacyRuntimeFiles
                        )({
                            ...mapping,
                            archiveRoot: join(layout.primary.internalRoot, "legacy-recovery"),
                            registry: mapping.destination === layout.primary.worktreeRegistryPath,
                        });
                    } catch (error) {
                        if (mapping.destination !== layout.primary.worktreeRegistryPath) throw error;
                        refuse("malformed_registry", [mapping.source, mapping.destination], String(error));
                    }
                }
                files.length = 0;
                for (const mapping of mappings) await inventory(mapping, files);
                sourceLocks = await holdSourceLocks(files);
            }
            const registry = await inspectWorktreeRegistryAtPath(layout.primary.worktreeRegistryPath);
            const references = registry.entries
                .flatMap((entry) => [
                    entry.path,
                    entry.publication?.executionCwd,
                    entry.publication?.publicationRoot,
                    entry.publication?.failure?.repairRoot,
                    entry.publication?.revalidation?.archiveRoot,
                ])
                .filter((path): path is string => Boolean(path));
            const relocating = references.some((path) => relocated(path, mappings) !== path);
            await verifyCheckoutGitLinks(inventoryAuthority);
            if (!files.length && !relocating && marker && roots.every((root) => marker.roots.includes(root))) {
                for (const root of roots) await removeEmptyTree(join(getRunWieldRuntimeDir(root), "internal"));
                return { kind: "ready", layout, migrated: false, adoptedSelectedCheckoutRoots: marker.roots };
            }
            journal = {
                version: 2,
                projectId: identity.projectId,
                repositoryId: identity.repositoryId,
                owner: ownerKey(identity),
                phase: "copying",
                roots,
                mappings,
                files,
            };
        } else sourceLocks = await holdSourceLocks(journal.files);
        if (!registryLock) {
            registryLock = openNativeFileLock(layout.primary.worktreeRegistryLockPath);
            await registryLock.lock(true);
        }
        await verifyCheckoutGitLinks(inventoryAuthority);
        if (startTransfer) await save(layout.primary.layoutMigrationJournalPath, journal);
        if (journal.files.some((file) => !file.retired && file.destination === layout.primary.projectSecretStorePath)) {
            const path = collaborationSecretStoreLockPath(layout.primary.projectSecretStorePath);
            await assertSafePath(path, projectHome(identity));
            ensurePrivateDir(dirname(path));
            secretStoreLock = openNativeFileLock(path);
            await secretStoreLock.lock(true);
        }
        if (journal.phase === "copying") {
            for (const file of journal.files) await copyFile(file, projectHome(identity));
            journal.phase = "verified";
            await save(layout.primary.layoutMigrationJournalPath, journal);
        }
        if (journal.phase === "verified") {
            for (const file of journal.files.filter((file) => !file.lock)) {
                await assertSafePath(
                    file.link === undefined ? file.destination : dirname(file.destination),
                    projectHome(identity),
                );
                const digest = await fileDigest(file.destination, file.link);
                // A journaled registry rewrite may have stopped on either side of its atomic rename.
                const originalRegistry =
                    file.destination === layout.primary.worktreeRegistryPath && digest === file.digest;
                if (digest !== (file.publishedDigest ?? file.digest) && !originalRegistry)
                    refuse(
                        "authority_conflict",
                        [file.source, file.destination],
                        "Runtime destination changed after verification. Both copies were retained.",
                    );
                file.publishedDigest ??= file.digest;
            }
            await verifyCheckoutGitLinks(inventoryAuthority);
            await repairRepositories(journal, layout.primary.checkoutRoot);
            await relocateRegistry(layout, journal);
            journal.phase = "published";
            await save(layout.primary.layoutMigrationJournalPath, journal);
        }
        for (const index of indexes.splice(0)) index.close();
        if (process.platform === "win32") {
            for (const lock of sourceLocks.reverse()) lock.close();
            sourceLocks = [];
        }
        let retiredSinceCheckpoint = 0;
        for (const file of journal.files) {
            if (file.retired) continue;
            if (!file.lock) {
                await assertSafePath(
                    file.link === undefined ? file.destination : dirname(file.destination),
                    projectHome(identity),
                );
                const destination = await info(file.destination);
                if (
                    !destination ||
                    !file.publishedDigest ||
                    (await fileDigest(file.destination, file.link)) !== file.publishedDigest ||
                    (file.link === undefined &&
                        process.platform !== "win32" &&
                        (destination.mode & 0o777) !== file.mode)
                )
                    refuse(
                        "authority_conflict",
                        [file.source, file.destination],
                        "Published runtime destination changed before retirement. The source was retained.",
                    );
            }
            if (await info(file.source)) {
                if ((await fileDigest(file.source, file.link)) !== file.digest)
                    refuse(
                        "authority_conflict",
                        [file.source],
                        "Runtime source changed before retirement. It was retained.",
                    );
                await fs.rm(file.source);
                syncParentDirectory(file.source);
            }
            file.retired = true;
            // A restart verifies the published destination even if the source was already removed.
            // Batch checkpoints because each save rewrites the entire inventory.
            retiredSinceCheckpoint++;
            if (retiredSinceCheckpoint < 4096) continue;
            await save(layout.primary.layoutMigrationJournalPath, journal);
            retiredSinceCheckpoint = 0;
        }
        if (retiredSinceCheckpoint) await save(layout.primary.layoutMigrationJournalPath, journal);
        for (const mapping of journal.mappings) await removeEmptyTree(mapping.source);
        for (const root of journal.roots) await removeEmptyTree(join(getRunWieldRuntimeDir(root), "internal"));
        await save(layout.primary.layoutMarkerPath, {
            version: 2,
            projectId: identity.projectId,
            repositoryId: identity.repositoryId,
            owner: ownerKey(identity),
            roots: [...new Set([...(marker?.roots ?? []), ...roots])],
            checkoutIds: [
                ...new Set([...(marker?.checkoutIds ?? []), ...identities.map(({ checkoutId }) => checkoutId)]),
            ],
        });
        await fs.rm(layout.primary.layoutMigrationJournalPath);
        syncParentDirectory(layout.primary.layoutMigrationJournalPath);
        return {
            kind: "ready",
            layout,
            migrated: true,
            adoptedSelectedCheckoutRoots: [...new Set([...(marker?.roots ?? []), ...roots])],
        };
    } finally {
        secretStoreLock?.close();
        for (const lock of sourceLocks.reverse()) lock.close();
        registryLock?.close();
        for (const index of indexes) index.close();
        migrationLock.close();
    }
}
