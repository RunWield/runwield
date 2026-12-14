/** Private directories and durable JSON replacement using portable filesystem APIs. */
import {
    chmodSync,
    closeSync,
    fchmodSync,
    fsyncSync,
    mkdirSync,
    openSync,
    renameSync,
    rmSync,
    writeSync,
} from "node:fs";
import { dirname } from "node:path";
import { recoverWindowsRename } from "./native-file-replace-windows.ts";
import { randomUUID } from "node:crypto";

export function ensurePrivateDir(path: string): void {
    mkdirSync(path, { recursive: true, mode: 0o700 });
    try {
        chmodSync(path, 0o700);
    } catch {
        // Creation mode remains the best available protection on this filesystem.
    }
}

export function syncParentDirectory(path: string): void {
    try {
        const directory = openSync(dirname(path), "r");
        try {
            fsyncSync(directory);
        } finally {
            closeSync(directory);
        }
    } catch (error) {
        const code = error instanceof Error && "code" in error ? error.code : undefined;
        if (code === "EINVAL" || code === "ENOTSUP" || code === "EOPNOTSUPP") return;
        if (process.platform === "win32" && (code === "EACCES" || code === "EPERM" || code === "EISDIR")) return;
        throw error;
    }
}

/** Replace a JSON document without exposing a partial write to readers. */
export function writeJsonAtomically<Value>(path: string, value: Value): void {
    writeTextAtomically(path, `${JSON.stringify(value, null, 2)}\n`);
}

/** Replace a private file with durable, complete text or bytes. */
export function writeTextAtomically(path: string, text: string | Uint8Array): void {
    ensurePrivateDir(dirname(path));
    writeReplacement(path, text);
}

/** Publish complete text or bytes in an existing directory with the caller's file permissions. */
export function replaceTextAtomically(path: string, text: string | Uint8Array, mode: number): void {
    writeReplacement(path, text, mode);
}

function writeReplacement(path: string, text: string | Uint8Array, replacementMode?: number): void {
    const temporaryPath = `${path}.tmp-${randomUUID()}`;
    const file = openSync(temporaryPath, "wx", 0o600);
    try {
        try {
            const bytes = typeof text === "string" ? new TextEncoder().encode(text) : text;
            let written = 0;
            while (written < bytes.byteLength) {
                const count = writeSync(file, bytes.subarray(written));
                if (count === 0) throw new Error("Atomic JSON write made no progress");
                written += count;
            }
            if (replacementMode !== undefined) fchmodSync(file, replacementMode);
            fsyncSync(file);
        } finally {
            closeSync(file);
        }
        try {
            renameSync(temporaryPath, path);
        } catch (error) {
            if (!(error instanceof Error && recoverWindowsRename(error, temporaryPath, path))) throw error;
        }
        syncParentDirectory(path);
    } finally {
        // Private writes retain failed replacement evidence with the original creation mode.
        if (replacementMode !== undefined) rmSync(temporaryPath, { force: true });
    }
}
