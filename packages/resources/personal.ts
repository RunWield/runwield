import { lstatSync, readFileSync } from "node:fs";
import { realpathSync as fsRealpathSync, type BigIntStats, statSync as fsStatSync } from "node:fs";
import { lstat as fsLstat, realpath as fsRealpath, stat as fsStat } from "node:fs/promises";
import { platform } from "node:process";
import { dirname, isAbsolute, join, normalize, relative, win32 } from "node:path";
import { getHomeDir } from "./home.ts";

export interface ProjectPersonalOwner {
    kind: "execution-account" | "managed-remote";
    /** Explicit laptop account identity for managed launches; account home for ordinary launches. */
    identity: string;
}

/** Resource roots for one explicitly activated remote connection. Never set during connection-only startup. */
export interface RemotePersonalResources {
    globalRoot: string;
    agentsRoot?: string;
    /** Only laptop-verified installed global package roots; never resolve from the remote profile. */
    packageRoots?: Record<string, string>;
    personalOwner?: ProjectPersonalOwner;
}

let active: Readonly<RemotePersonalResources> | undefined;
let mountedGlobalRoot: string | undefined;

interface RootIdentity {
    dev: bigint;
    ino: bigint;
}

interface MountedPlanStore {
    path: string;
    mountId: string;
    owner: ProjectPersonalOwner;
    directory: RootIdentity;
}

export const PERSONAL_PLAN_STORE_ROOT_ENV = "WLD_PERSONAL_STORE_ROOT";
export const PERSONAL_PLAN_STORE_OWNER_ENV = "WLD_PERSONAL_STORE_OWNER";

let shellPlanStore: MountedPlanStore | undefined;

let activeRootIdentities: ReadonlyMap<string, RootIdentity> | undefined;

function rootIdentity(root: string, info: BigIntStats): RootIdentity {
    // A device alone cannot distinguish a detached mount from its local
    // directory. Keep both identifiers exact: NTFS file IDs can exceed 2^53.
    if (!info.isDirectory() || typeof info.dev !== "bigint" || typeof info.ino !== "bigint") {
        throw new PersonalResourcePathError("Personal root", root, "directory identity is unavailable");
    }
    return { dev: info.dev, ino: info.ino };
}

function assertRootIdentity(
    root: string,
    resource: string,
    path: string,
    info: BigIntStats,
    expected = activeRootIdentities?.get(root),
): void {
    if (!expected) throw new PersonalResourcePathError(resource, path, `root "${root}" was not activated`);
    const current = rootIdentity(root, info);
    if (current.dev !== expected.dev || current.ino !== expected.ino) {
        throw new PersonalResourcePathError(resource, path, `mounted root "${root}" changed identity`);
    }
}

function assertRootIdentitiesSync(roots: string[], resource: string, path: string): void {
    for (const root of roots) {
        try {
            if (shellPlanStore?.path === root) assertShellPlanStore(shellPlanStore);
            else assertRootIdentity(root, resource, path, fsStatSync(root, { bigint: true }));
        } catch (error) {
            if (error instanceof PersonalResourcePathError) throw error;
            throw new PersonalResourcePathError(
                resource,
                path,
                `mounted root "${root}" is unavailable: ${String(error)}`,
            );
        }
    }
}

async function assertRootIdentities(roots: string[], resource: string, path: string): Promise<void> {
    for (const root of roots) {
        try {
            if (shellPlanStore?.path === root) assertShellPlanStore(shellPlanStore);
            else assertRootIdentity(root, resource, path, await fsStat(root, { bigint: true }));
        } catch (error) {
            if (error instanceof PersonalResourcePathError) throw error;
            throw new PersonalResourcePathError(
                resource,
                path,
                `mounted root "${root}" is unavailable: ${String(error)}`,
            );
        }
    }
}

/** Call only in the remote process after the connection supplies verified mounts and owner context. */
export function configureRemotePersonalResources(resources: RemotePersonalResources): void {
    const { personalOwner } = resources;
    if (personalOwner && (personalOwner.kind !== "managed-remote" || !personalOwner.identity)) {
        throw new Error("Managed remote Project owner identity is required");
    }
    if (
        !isAbsolute(resources.globalRoot) ||
        (resources.agentsRoot && !isAbsolute(resources.agentsRoot)) ||
        Object.values(resources.packageRoots ?? {}).some((path) => !isAbsolute(path))
    ) {
        throw new Error("Remote personal resource roots must be absolute");
    }
    if (active || shellPlanStore) throw new Error("Remote personal resources are already configured");
    const configured = Object.freeze({
        globalRoot: normalize(resources.globalRoot),
        ...(resources.agentsRoot ? { agentsRoot: normalize(resources.agentsRoot) } : {}),
        ...(resources.packageRoots
            ? {
                  packageRoots: Object.freeze(
                      Object.fromEntries(
                          Object.entries(resources.packageRoots).map(([source, path]) => [source, normalize(path)]),
                      ),
                  ),
              }
            : {}),
        ...(personalOwner ? { personalOwner: Object.freeze({ ...personalOwner }) } : {}),
    });
    const identities = new Map<string, RootIdentity>();
    for (const root of [
        configured.globalRoot,
        ...(configured.agentsRoot ? [configured.agentsRoot] : []),
        ...Object.values(configured.packageRoots ?? {}),
    ]) {
        try {
            identities.set(root, rootIdentity(root, fsStatSync(root, { bigint: true })));
        } catch (error) {
            if (error instanceof PersonalResourcePathError) throw error;
            throw new PersonalResourcePathError("Personal root", root, String(error));
        }
    }
    mountedGlobalRoot = fsRealpathSync(configured.globalRoot);
    activeRootIdentities = identities;
    active = configured;
}

function mountedFilesystemId(path: string): string | undefined {
    const target = path
        .replaceAll("\\", "\\134")
        .replaceAll(" ", "\\040")
        .replaceAll("\t", "\\011")
        .replaceAll("\n", "\\012");
    return readFileSync("/proc/self/mountinfo", "utf8")
        .split("\n")
        .map((line) => line.split(" ", 6))
        .findLast((fields) => fields[4] === target)?.[0];
}

function assertShellPlanStore(store: MountedPlanStore): string {
    const resource = "Personal Plan Store";
    if (mountedFilesystemId(store.path) !== store.mountId)
        throw new PersonalResourcePathError(resource, store.path, "mounted filesystem changed or was detached");
    assertRootIdentity(store.path, resource, store.path, fsStatSync(store.path, { bigint: true }), store.directory);
    return store.path;
}

/** Select only personal Plan and Work Record files for a process in an existing SSH shell. */
export function configureShellPlanStore(path: string | undefined, identity: string | undefined): void {
    if (path === undefined && identity === undefined) return;
    if (
        platform !== "linux" ||
        !path ||
        !isAbsolute(path) ||
        !identity ||
        (!isAbsolute(identity) && !win32.isAbsolute(identity)) ||
        path.includes("\0") ||
        identity.includes("\0")
    )
        throw new Error(
            `Set ${PERSONAL_PLAN_STORE_ROOT_ENV} to a Linux mountpoint and ${PERSONAL_PLAN_STORE_OWNER_ENV} to the owner's absolute home path.`,
        );
    if (active || shellPlanStore) throw new Error("Personal Plan Store is already configured.");
    const root = fsRealpathSync(path);
    const mountId = mountedFilesystemId(root);
    if (!mountId) throw new PersonalResourcePathError("Personal Plan Store", root, "path is not mounted");
    const store: MountedPlanStore = {
        path: root,
        mountId,
        owner: Object.freeze({ kind: "managed-remote", identity }),
        directory: rootIdentity(root, fsStatSync(root, { bigint: true })),
    };
    assertShellPlanStore(store);
    shellPlanStore = store;
}

/** Owner context comes from verified remote activation. */
export function remoteProjectOwner(): ProjectPersonalOwner | undefined {
    if (shellPlanStore) {
        assertShellPlanStore(shellPlanStore);
        return shellPlanStore.owner;
    }
    if (!active) return undefined;
    assertRootIdentitiesSync(mountedRoots(), "Project owner", active.globalRoot);
    if (!active.personalOwner)
        throw new Error("Managed remote Project identity requires explicit laptop owner context");
    return active.personalOwner;
}

/** Resolve the Plan Store only for the owner activated against this mount. */
export function mountedPersonalPlanRoot(owner: ProjectPersonalOwner): string | undefined {
    if (shellPlanStore && owner.kind === "managed-remote" && owner.identity === shellPlanStore.owner.identity)
        return assertShellPlanStore(shellPlanStore);
    if (!active || owner.kind !== "managed-remote" || owner.identity !== active.personalOwner?.identity)
        return undefined;
    assertRootIdentitiesSync([active.globalRoot], "Personal Plan Store", active.globalRoot);
    return mountedGlobalRoot;
}

/** Use the owner's original spelling in records that historically stored absolute personal paths. */
export function personalOwnerPath(path: string): string {
    const owner = active?.personalOwner ?? shellPlanStore?.owner;
    const root = mountedPersonalGlobalRoot();
    if (!owner || !root || !within(path, root)) return path;
    const mounted = mountedPersonalPlanRoot(owner)!;
    const segments = relative(mounted, path).split("/");
    const joinOwnerPath = win32.isAbsolute(owner.identity) && !owner.identity.startsWith("/") ? win32.join : join;
    return joinOwnerPath(owner.identity, ".wld", ...segments);
}

export function personalPackageRoots(): Readonly<Record<string, string>> {
    return active?.packageRoots ?? {};
}

export function remotePersonalResourcesActive(): boolean {
    return active !== undefined;
}

/** A manual mount applies to Plans and Work Records. */
export function shellPlanStoreConfigured(): boolean {
    return shellPlanStore !== undefined;
}

export function personalGlobalRoot(): string {
    return active?.globalRoot ?? join(getHomeDir(), ".wld");
}

/** The canonical mount path observed at activation. Reading it does not access the mount. */
export function mountedPersonalGlobalRoot(): string | undefined {
    return mountedGlobalRoot ?? shellPlanStore?.path;
}

export function personalAgentsRoot(): string | undefined {
    return active ? active.agentsRoot : join(getHomeDir(), ".agents");
}

/** A mounted personal path that cannot safely be read on this remote machine. */
export class PersonalResourcePathError extends Error {
    constructor(resource: string, path: string, reason: string) {
        super(`${resource} at "${path}" cannot be read from the laptop mount: ${reason}`);
        this.name = "PersonalResourcePathError";
    }
}

function within(path: string, root: string): boolean {
    const remainder = relative(root, path);
    return (
        remainder === "" ||
        (remainder !== ".." &&
            !remainder.startsWith(`..${platform === "win32" ? "\\" : "/"}`) &&
            !isAbsolute(remainder))
    );
}

function mountedRoots(): string[] {
    if (!active) return [];
    return [
        active.globalRoot,
        ...(active.agentsRoot ? [active.agentsRoot] : []),
        ...Object.values(active.packageRoots ?? {}),
    ];
}

function checkedRoots(path: string, resource: string, packageResource: boolean): string[] {
    if (!active)
        return shellPlanStore && !packageResource && within(path, shellPlanStore.path) ? [shellPlanStore.path] : [];
    const roots = mountedRoots();
    if (packageResource && !Object.values(active.packageRoots ?? {}).some((root) => within(path, root))) {
        throw new PersonalResourcePathError(resource, path, "path is outside verified package roots");
    }
    return roots.filter((root) => within(path, root));
}

/** Check a file before reading it. Project and bundled paths are not mounted personal resources. */
export async function assertPersonalResourcePath(
    path: string,
    resource: string,
    options: { packageResource?: boolean } = {},
): Promise<void> {
    const roots = checkedRoots(path, resource, options.packageResource === true);
    if (!roots.length) return;
    await assertRootIdentities(roots, resource, path);
    try {
        const target = await fsRealpath(path);
        const realRoots = await Promise.all(roots.map((root) => fsRealpath(root)));
        if (!realRoots.some((root) => within(target, root))) {
            throw new PersonalResourcePathError(resource, path, `resolved outside mounted roots to "${target}"`);
        }
    } catch (error) {
        if (error instanceof PersonalResourcePathError) throw error;
        if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) {
            throw new PersonalResourcePathError(resource, path, String(error));
        }
        // Missing ordinary files are optional. A broken symlink is not: it may
        // point at a laptop absolute path which exists on another remote account.
        for (let current = path; roots.some((root) => within(current, root)); current = dirname(current)) {
            try {
                if ((await fsLstat(current)).isSymbolicLink()) {
                    throw new PersonalResourcePathError(resource, path, `unresolved symlink at "${current}"`);
                }
            } catch (linkError) {
                if (linkError instanceof PersonalResourcePathError) throw linkError;
                if (!(linkError instanceof Error && "code" in linkError && linkError.code === "ENOENT")) {
                    throw linkError;
                }
            }
        }
    }
}

/** Synchronous variant for personal resource readers that cannot await. */
export function assertPersonalResourcePathSync(path: string, resource: string): void {
    const roots = checkedRoots(path, resource, false);
    if (!roots.length) return;
    assertRootIdentitiesSync(roots, resource, path);
    try {
        const target = fsRealpathSync(path);
        if (!roots.map((root) => fsRealpathSync(root)).some((root) => within(target, root))) {
            throw new PersonalResourcePathError(resource, path, `resolved outside mounted roots to "${target}"`);
        }
    } catch (error) {
        if (error instanceof PersonalResourcePathError) throw error;
        if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) {
            throw new PersonalResourcePathError(resource, path, String(error));
        }
        for (let current = path; roots.some((root) => within(current, root)); current = dirname(current)) {
            try {
                if (lstatSync(current).isSymbolicLink()) {
                    throw new PersonalResourcePathError(resource, path, `unresolved symlink at "${current}"`);
                }
            } catch (linkError) {
                if (linkError instanceof PersonalResourcePathError) throw linkError;
                if (!(linkError instanceof Error && "code" in linkError && linkError.code === "ENOENT")) {
                    throw linkError;
                }
            }
        }
    }
}
