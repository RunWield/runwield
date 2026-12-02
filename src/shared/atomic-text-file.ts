import { lstatSync, renameSync } from "node:fs";
import type { ContainedFileSnapshot } from "@runwield/resources/fs";
import fs, { open as fsOpen, mkdir as fsMkdir, rm as fsRm, link as fsLink } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { recoverWindowsRename } from "./native-file-replace-windows.ts";

/** @param {string} path */
export async function syncDirectory(path: string) {
    try {
        const dir = await fsOpen(path, "r");
        try {
            await dir.sync();
        } finally {
            await dir.close();
        }
    } catch {
        // Directory fsync is unavailable on some platforms/filesystems; atomic rename still protects torn writes.
    }
}

function assertReplacementTarget(path: string, parent: string, expected: ContainedFileSnapshot) {
    const directory = lstatSync(parent, { bigint: true, throwIfNoEntry: false });
    const file = lstatSync(path, { bigint: true, throwIfNoEntry: false });
    if (
        !directory?.isDirectory() ||
        directory.dev !== expected.parent.dev ||
        directory.ino !== expected.parent.ino ||
        directory.birthtimeNs !== expected.parent.birthtimeNs ||
        !file?.isFile() ||
        file.dev !== expected.file.dev ||
        file.ino !== expected.file.ino ||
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
        file = await fsOpen(tmp, "wx");
        if (expected) assertReplacementTarget(path, parent, expected);
        await file.writeFile(content);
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

/**
 * Write text only when the target path is still absent. Unlike atomicWriteTextFile,
 * this never renames over a concurrently-created file, preserving external
 * evidence for callers that need create-if-absent semantics.
 * @param {string} path
 * @param {string} content
 */
export async function atomicWriteTextFileIfAbsent(path: string, content: string) {
    const parent = dirname(path);
    await fsMkdir(parent, { recursive: true });
    const temporaryPath = join(parent, `.rw-create-${crypto.randomUUID()}.tmp`);
    let file;
    try {
        file = await fsOpen(temporaryPath, "wx", 0o600);
        await file.writeFile(content);
        await file.sync();
        await file.close();
        file = undefined;
        // Linking a complete same-filesystem file publishes all bytes at once and
        // still fails when another writer already owns the target path.
        await fsLink(temporaryPath, path);
        await syncDirectory(parent);
    } catch (error) {
        if (file) await file.close();
        throw error;
    } finally {
        await fsRm(temporaryPath).catch(() => {});
    }
}
