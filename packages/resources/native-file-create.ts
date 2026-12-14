import { Buffer } from "node:buffer";
import { closeSync, constants, fstatSync, openSync, type BigIntStats } from "node:fs";
import { createRequire } from "node:module";
import { basename, dirname, toNamespacedPath } from "node:path";
import { platform, versions } from "node:process";
import { getSystemErrorName } from "node:util";

interface NativeFunction {
    args: string[];
    returns: string;
}
interface PosixCreate {
    rename(from: number, source: Uint8Array, to: number, target: Uint8Array, flags: number): number;
    errno(): number;
}
interface WindowsCreate {
    MoveFileExW(source: Uint8Array, target: Uint8Array, flags: number): number;
    GetLastError(): number;
}
interface NativeCreateFFI {
    dlopen<Symbols>(library: string, functions: Record<string, NativeFunction>): { symbols: Symbols };
    read: { i32(pointer: number): number };
}
let posix: PosixCreate | undefined;
let windows: WindowsCreate | undefined;

function nativeFailure(code: string, syscall: string, path: string): NodeJS.ErrnoException {
    return Object.assign(new Error(`${syscall}: ${code}: ${path}`), { code, syscall, path });
}

function openObservedDirectory(parent: string, expected?: BigIntStats): number {
    const directory = openSync(parent, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try {
        if (expected) {
            const observed = fstatSync(directory, { bigint: true });
            if (
                observed.dev !== expected.dev ||
                observed.ino !== expected.ino ||
                observed.birthtimeNs !== expected.birthtimeNs
            )
                throw new Error("The original Plan document directory changed before saving.");
        }
        return directory;
    } catch (error) {
        closeSync(directory);
        throw error;
    }
}

/** Publish a complete same-volume temporary file on filesystems without hard links. */
export function renameFileIfAbsent(
    source: string,
    target: string,
    expectedParent?: BigIntStats,
    expectedSourceParent?: BigIntStats,
): void {
    if (
        !versions.bun ||
        source.includes("\0") ||
        target.includes("\0") ||
        !["linux", "darwin", "win32"].includes(platform)
    )
        throw nativeFailure("ENOTSUP", "rename", target);

    const ffi: NativeCreateFFI = createRequire(import.meta.url)("bun:ffi");
    if (platform === "win32") {
        windows ??= ffi.dlopen<WindowsCreate>("kernel32.dll", {
            MoveFileExW: { args: ["buffer", "buffer", "u32"], returns: "i32" },
            GetLastError: { args: [], returns: "u32" },
        }).symbols;
        // Zero flags disallow both replacement and copying across volumes.
        if (
            windows.MoveFileExW(
                Buffer.from(toNamespacedPath(source) + "\0", "utf16le"),
                Buffer.from(toNamespacedPath(target) + "\0", "utf16le"),
                0,
            )
        )
            return;
        const error = windows.GetLastError();
        throw nativeFailure(error === 80 || error === 183 ? "EEXIST" : `Win32 ${error}`, "MoveFileExW", target);
    }

    const mac = platform === "darwin";
    if (!posix) {
        const renameName = mac ? "renameatx_np" : "renameat2";
        const errnoName = mac ? "__error" : "__errno_location";
        type Symbols = Record<typeof renameName, PosixCreate["rename"]> & Record<typeof errnoName, () => number>;
        const { symbols } = ffi.dlopen<Symbols>(mac ? "/usr/lib/libSystem.B.dylib" : "libc.so.6", {
            [renameName]: { args: ["i32", "buffer", "i32", "buffer", "u32"], returns: "i32" },
            [errnoName]: { args: [], returns: "ptr" },
        });
        posix = { rename: symbols[renameName], errno: () => ffi.read.i32(symbols[errnoName]()) };
    }
    const targetDirectory = openObservedDirectory(dirname(target), expectedParent);
    try {
        const sourceDirectory = openObservedDirectory(dirname(source), expectedSourceParent);
        try {
            const from = Buffer.from(basename(source) + "\0");
            const to = Buffer.from(basename(target) + "\0");
            // Darwin RENAME_EXCL and Linux RENAME_NOREPLACE.
            if (posix.rename(sourceDirectory, from, targetDirectory, to, mac ? 4 : 1) !== 0)
                throw nativeFailure(getSystemErrorName(-posix.errno()), "rename", target);
        } finally {
            closeSync(sourceDirectory);
        }
    } finally {
        closeSync(targetDirectory);
    }
}
