import { linkSync, lstatSync, renameSync, type BigIntStats } from "node:fs";
import type { ContainedFileSnapshot } from "./contained-path.ts";
import fs, { mkdir as fsMkdir, rm as fsRm, link as fsLink } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { renameFileIfAbsent } from "./native-file-create.ts";
import { recoverWindowsRename } from "./native-file-replace-windows.ts";

/** @param {string} path */
export async function syncDirectory(path: string) {
    try {
        const dir = await fs.open(path, "r");
        try {
            await dir.sync();
        } finally {
            await dir.close();
        }
    } catch {
        // Directory fsync is unavailable on some platforms/filesystems; atomic rename still protects torn writes.
    }
}

function assertObservedDirectory(parent: string, expected: BigIntStats) {
    const directory = lstatSync(parent, { bigint: true, throwIfNoEntry: false });
    if (
        !directory?.isDirectory() ||
        directory.dev !== expected.dev ||
        directory.ino !== expected.ino ||
        directory.birthtimeNs !== expected.birthtimeNs
    )
        throw new Error("The original Plan document directory changed before saving.");
}

function assertReplacementTarget(path: string, parent: string, expected: ContainedFileSnapshot) {
    assertObservedDirectory(parent, expected.parent);
    const file = lstatSync(path, { bigint: true, throwIfNoEntry: false });
    if (
        !file?.isFile() ||
        file.dev !== expected.file.dev ||
        file.ino !== expected.file.ino ||
        file.mode !== expected.file.mode ||
        file.ctimeNs !== expected.file.ctimeNs ||
        file.mtimeNs !== expected.file.mtimeNs ||
        file.size !== expected.file.size
    )
        throw new Error("The original Plan document or its directory changed before saving.");
}

/** Write atomically, requiring the observed file and directory when replacing a contained document. */
export async function atomicWriteTextFile(path: string, content: string, expected?: ContainedFileSnapshot) {
    const parent = dirname(path);
    if (expected) assertReplacementTarget(path, parent, expected);
    else await fsMkdir(parent, { recursive: true });
    const tmp = join(parent, `.${basename(path)}.${crypto.randomUUID()}.tmp`);
    let file;
    try {
        file = await fs.open(tmp, "wx", expected ? 0o600 : undefined);
        if (expected) assertReplacementTarget(path, parent, expected);
        await file.writeFile(content);
        if (expected) {
            const mode = expected.file.mode & 0o7777n;
            if (((await file.stat({ bigint: true })).mode & 0o7777n) !== mode) {
                await file.chmod(Number(mode));
                if (((await file.stat({ bigint: true })).mode & 0o7777n) !== mode)
                    throw new Error("Could not preserve the original Plan document's permissions.");
            }
        }
        await file.sync();
        await file.close();
        file = undefined;
        // Check again after staging and commit without yielding to another local task.
        if (expected) assertReplacementTarget(path, parent, expected);
        try {
            if (expected) renameSync(tmp, path);
            else await fs.rename(tmp, path);
        } catch (error) {
            if (expected) assertReplacementTarget(path, parent, expected);
            if (!(error instanceof Error && recoverWindowsRename(error, tmp, path))) throw error;
        }
        await syncDirectory(parent);
    } catch (error) {
        if (file) await file.close();
        await fsRm(tmp).catch(() => {});
        throw error;
    }
}

/** A checked worktree staging directory outside the publishable document paths. */
export interface CheckedTextFileStaging {
    path: string;
    identity: BigIntStats;
}

interface PrivateTextFileStaging extends CheckedTextFileStaging {
    operation: CheckedTextFileStaging;
}

function sameFileIdentity(expected: BigIntStats, observed: BigIntStats | undefined) {
    return Boolean(
        observed?.isFile() &&
        expected.dev === observed.dev &&
        expected.ino === observed.ino &&
        expected.birthtimeNs === observed.birthtimeNs,
    );
}

async function preparePrivateStaging(parent: string, observed: BigIntStats): Promise<PrivateTextFileStaging> {
    assertObservedDirectory(parent, observed);
    const operationPath = await fs.mkdtemp(join(parent, ".rw-stage-"));
    const operation = { path: operationPath, identity: await fs.lstat(operationPath, { bigint: true }) };
    assertObservedDirectory(parent, observed);
    assertObservedDirectory(operation.path, operation.identity);
    // Git reserves this directory name. Install it before any Plan bytes are written.
    const path = join(operation.path, ".git");
    await fsMkdir(path, { mode: 0o700 });
    const identity = await fs.lstat(path, { bigint: true });
    assertObservedDirectory(operation.path, operation.identity);
    assertObservedDirectory(path, identity);
    await syncDirectory(operation.path);
    return { path, identity, operation };
}

async function removePrivateStaging(staging: PrivateTextFileStaging) {
    assertObservedDirectory(staging.path, staging.identity);
    assertObservedDirectory(staging.operation.path, staging.operation.identity);
    await fs.rmdir(staging.path);
    await fs.rmdir(staging.operation.path);
}

/** Publish complete text only while the target path remains absent. */
export async function atomicWriteTextFileIfAbsent(
    path: string,
    content: string,
    expectedParent?: BigIntStats,
    runtimeStaging?: CheckedTextFileStaging,
) {
    try {
        await writeTextFromStaging(path, content, expectedParent, runtimeStaging);
    } catch (error) {
        if (
            !expectedParent ||
            !runtimeStaging ||
            !(error instanceof Error && "code" in error && "syscall" in error) ||
            error.code !== "EXDEV" ||
            (error.syscall !== "link" && error.syscall !== "rename")
        )
            throw error;
        // A bind mount can reject a hard link even when both directories report the same device.
        await writeTextFromStaging(path, content, expectedParent);
    }
}

async function writeTextFromStaging(
    path: string,
    content: string,
    expectedParent?: BigIntStats,
    runtimeStaging?: CheckedTextFileStaging,
) {
    const parent = dirname(path);
    if (expectedParent) assertObservedDirectory(parent, expectedParent);
    else await fsMkdir(parent, { recursive: true });
    const privateStaging =
        expectedParent && !runtimeStaging ? await preparePrivateStaging(parent, expectedParent) : undefined;
    const staging = runtimeStaging ?? privateStaging;
    const temporaryPath = join(staging?.path ?? parent, `.rw-create-${crypto.randomUUID()}.tmp`);
    let file;
    let identity: BigIntStats | undefined;
    const verifyStaging = () => {
        if (staging) assertObservedDirectory(staging.path, staging.identity);
    };
    try {
        verifyStaging();
        file = await fs.open(temporaryPath, "wx", 0o600);
        identity = await file.stat({ bigint: true });
        verifyStaging();
        await file.writeFile(content);
        await file.sync();
        const written = await file.stat({ bigint: true });
        await file.close();
        file = undefined;
        // Check staged bytes and their path before publishing the complete same-volume file.
        const verifyWritten = () => {
            verifyStaging();
            const staged = lstatSync(temporaryPath, { bigint: true, throwIfNoEntry: false });
            if (
                !staged ||
                !sameFileIdentity(written, staged) ||
                written.size !== staged.size ||
                written.mtimeNs !== staged.mtimeNs ||
                written.ctimeNs !== staged.ctimeNs
            )
                throw new Error("The staged Plan document changed before saving.");
        };
        try {
            verifyWritten();
            if (expectedParent) {
                assertObservedDirectory(parent, expectedParent);
                linkSync(temporaryPath, path);
            } else await fsLink(temporaryPath, path);
        } catch (error) {
            if (
                !(error instanceof Error && "code" in error) ||
                !["EACCES", "EINVAL", "ENOSYS", "ENOTSUP", "EOPNOTSUPP", "EPERM", "UNKNOWN"].includes(
                    String(error.code),
                )
            )
                throw error;
            verifyWritten();
            if (expectedParent) assertObservedDirectory(parent, expectedParent);
            renameFileIfAbsent(temporaryPath, path, expectedParent, staging?.identity);
        }
        await syncDirectory(parent);
    } catch (error) {
        if (file) await file.close();
        throw error;
    } finally {
        // Remove this operation's exact file only while the checked staging directory is still attached.
        try {
            verifyStaging();
            if (
                identity &&
                sameFileIdentity(identity, lstatSync(temporaryPath, { bigint: true, throwIfNoEntry: false }))
            )
                await fsRm(temporaryPath, { force: true });
            if (privateStaging) await removePrivateStaging(privateStaging);
        } catch {
            // The target verdict stands. Detached or interrupted staging remains ignored.
        }
    }
}
