import { createHash } from "node:crypto";
import { lstat, realpath, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { projects } from "@runwield/projects";
import { openNativeFileLock } from "@runwield/resources/fs";

async function ownershipPath(primary: string, checkout: string): Promise<string | null> {
    try {
        const root = await realpath(checkout);
        const stat = await lstat(root);
        if (!stat.isDirectory()) return null;
        const repository = await realpath(primary);
        const key = createHash("sha256").update(`${repository}\0${root}\0${stat.dev}\0${stat.ino}`).digest("hex");
        return join(dirname(root), `.runwield-publication-${key}.lock`);
    } catch (error) {
        if (error instanceof Error && "code" in error && error.code === "ENOENT") return null;
        throw error;
    }
}

/** Claim a newly allocated publication checkout before adding its Git registration. */
export async function ownPublicationMetadataCheckout(cwd: string, checkout: string): Promise<() => Promise<void>> {
    const path = await ownershipPath(projects.checkout.primaryRoot(cwd), checkout);
    if (!path) throw new Error("The publication metadata checkout directory is unavailable.");
    const lock = openNativeFileLock(path, "exclusive");
    try {
        if (!lock.tryLockSync(true)) throw new Error("The publication metadata checkout is already in use.");
    } catch (error) {
        lock.close();
        await rm(path, { force: true });
        throw error;
    }
    return async () => {
        lock.close();
        await rm(path, { force: true });
    };
}

/** A held lock binds the live scratch directory to this repository for this publication. */
export async function isOwnedPublicationMetadataCheckout(primary: string, checkout: string): Promise<boolean> {
    try {
        const path = await ownershipPath(primary, checkout);
        if (!path) return false;
        if (!(await lstat(path)).isFile()) return false;
        const lock = openNativeFileLock(path, false);
        try {
            if (lock.tryLockSync()) return false;
            return path === (await ownershipPath(primary, checkout)) && !lock.tryLockSync();
        } finally {
            lock.close();
        }
    } catch (error) {
        if (error instanceof Error && "code" in error && ["ENOENT", "EACCES", "EPERM"].includes(String(error.code)))
            return false;
        throw error;
    }
}
