/** Read only through the file object whose OS-resolved path passed containment. */
import {
    closeSync,
    constants,
    readFileSync,
    readlinkSync,
    fstatSync,
    lstatSync,
    fsyncSync,
    type BigIntStats,
} from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { open } from "node:fs/promises";
import { Buffer } from "node:buffer";
import { createRequire } from "node:module";
import { basename, dirname, isAbsolute, join, resolve, sep, toNamespacedPath } from "node:path";
import { writeJsonAtomically } from "./private-json-file.ts";
import { platform, pid } from "node:process";

interface NativeFunction {
    args: string[];
    returns: string;
}
interface PathSymbols {
    proc_pidfdinfo(pid: number, fd: number, flavor: number, buffer: Uint8Array, size: number): number;
}
interface ObjectPathSymbols {
    fsgetpath(buffer: Uint8Array, size: bigint, fsid: Uint8Array, inode: bigint): bigint;
}
interface ObjectPathFFI {
    dlopen(path: string, functions: Record<string, NativeFunction>): { symbols: ObjectPathSymbols };
}
interface WindowsSymbols {
    SetFileInformationByHandle(handle: bigint, kind: number, buffer: Uint8Array, size: number): number;
    CreateFileW(
        path: Uint8Array,
        access: number,
        share: number,
        security: number,
        disposition: number,
        flags: number,
        template: bigint,
    ): bigint;
    GetFinalPathNameByHandleW(handle: bigint, path: Uint8Array, length: number, flags: number): number;
    GetFileType(handle: bigint): number;
    ReadFile(handle: bigint, buffer: Uint8Array, length: number, count: Uint8Array, overlapped: number): number;
    CloseHandle(handle: bigint): number;
}
interface PathFFI {
    dlopen(path: string, functions: Record<string, NativeFunction>): { symbols: PathSymbols };
}
interface WindowsFFI {
    dlopen(path: string, functions: Record<string, NativeFunction>): { symbols: WindowsSymbols };
}
let macPaths: PathSymbols | undefined;
let macObjectPaths: ObjectPathSymbols | undefined;
let windowsFiles: WindowsSymbols | undefined;

export function isPathInside(path: string, root: string): boolean {
    const resolvedRoot = resolve(root);
    const resolvedPath = resolve(path);
    // Keep case significant, including on Windows case-sensitive directories.
    const prefix = resolvedRoot.endsWith(sep) ? resolvedRoot : resolvedRoot + sep;
    return resolvedPath === resolvedRoot || resolvedPath.startsWith(prefix);
}

function denied(): Error {
    return Object.assign(new Error("Cannot verify opened file containment."), { code: "EACCES" });
}

function descriptorPath(fd: number): string {
    if (platform === "linux") {
        // readlink reports the opened object, without resolving the requested path again.
        const path = readlinkSync(`/proc/self/fd/${fd}`);
        if (!isAbsolute(path) || path.endsWith(" (deleted)")) throw denied();
        return path;
    }
    if (platform === "darwin") {
        if (!macPaths) {
            const ffi: PathFFI = createRequire(import.meta.url)("bun:ffi");
            macPaths = ffi.dlopen("/usr/lib/libproc.dylib", {
                proc_pidfdinfo: { args: ["i32", "i32", "i32", "buffer", "i32"], returns: "i32" },
            }).symbols;
        }
        if (!macObjectPaths) {
            const ffi: ObjectPathFFI = createRequire(import.meta.url)("bun:ffi");
            macObjectPaths = ffi.dlopen("/usr/lib/libSystem.B.dylib", {
                fsgetpath: { args: ["buffer", "u64", "buffer", "u64"], returns: "i64" },
            }).symbols;
        }
        // Darwin sys/proc_info.h (64-bit): PROC_PIDFDVNODEPATHINFO = 2;
        // vnode_fdinfowithpath is 1200 bytes; inode is at 32, fsid_t at 168.
        const information = Buffer.alloc(1200);
        if (macPaths.proc_pidfdinfo(pid, fd, 2, information, information.length) !== information.length) throw denied();
        // Do NOT use libproc's path field: it hides vn_getpath errors and can
        // contain a truncated suffix. fsgetpath reports reconstruction failures.
        const buffer = Buffer.alloc(8192);
        const length = Number(
            macObjectPaths.fsgetpath(
                buffer,
                BigInt(buffer.length),
                information.subarray(168, 176),
                information.readBigUInt64LE(32),
            ),
        );
        if (length <= 1 || length > buffer.length || buffer[length - 1] !== 0) throw denied();
        const path = buffer.toString("utf8", 0, length - 1);
        if (!isAbsolute(path)) throw denied();
        return path;
    }
    throw denied();
}

function windowsAPI(): WindowsSymbols {
    if (windowsFiles) return windowsFiles;
    const ffi: WindowsFFI = createRequire(import.meta.url)("bun:ffi");
    windowsFiles = ffi.dlopen("kernel32.dll", {
        SetFileInformationByHandle: { args: ["u64", "u32", "buffer", "u32"], returns: "i32" },
        CreateFileW: { args: ["buffer", "u32", "u32", "ptr", "u32", "u32", "u64"], returns: "u64" },
        GetFinalPathNameByHandleW: { args: ["u64", "buffer", "u32", "u32"], returns: "u32" },
        GetFileType: { args: ["u64"], returns: "u32" },
        ReadFile: { args: ["u64", "buffer", "u32", "buffer", "ptr"], returns: "i32" },
        CloseHandle: { args: ["u64"], returns: "i32" },
    }).symbols;
    return windowsFiles;
}

function windowsHandlePath(api: WindowsSymbols, handle: bigint) {
    const buffer = Buffer.alloc(32768 * 2);
    const length = api.GetFinalPathNameByHandleW(handle, buffer, buffer.length / 2, 0);
    if (length === 0 || length >= buffer.length / 2) throw denied();
    const finalPath = buffer.toString("utf16le", 0, length * 2);
    const normalized = finalPath.startsWith("\\\\?\\UNC\\")
        ? "\\\\" + finalPath.slice(8)
        : finalPath.startsWith("\\\\?\\")
          ? finalPath.slice(4)
          : finalPath;
    return normalized;
}

function windowsMoveContainedFile(source: string, destination: string) {
    const api = windowsAPI();
    const openPath = (path: string, access: number, flags: number) => {
        // Leaving FILE_SHARE_DELETE unset prevents relocation of the opened object.
        const handle = api.CreateFileW(
            Buffer.from(toNamespacedPath(path) + "\0", "utf16le"),
            access,
            3,
            0,
            3,
            flags,
            0n,
        );
        if (handle === 0n || handle === 0xffffffffffffffffn) throw denied();
        return handle;
    };
    const from = openPath(source, 0x10000, 0x00200000); // DELETE | OPEN_REPARSE_POINT
    try {
        if (api.GetFileType(from) !== 1 || windowsHandlePath(api, from) !== source) throw denied();
        const to = openPath(dirname(destination), 0x80, 0x02200000); // READ_ATTRIBUTES | directory flags
        try {
            if (windowsHandlePath(api, to) !== dirname(destination)) throw denied();
            const name = Buffer.from(basename(destination) + "\0", "utf16le");
            // FILE_RENAME_INFO with ReplaceIfExists false and a verified parent handle.
            const info = Buffer.alloc(20 + name.length);
            info.writeBigUInt64LE(to, 8);
            info.writeUInt32LE(name.length - 2, 16);
            name.copy(info, 20);
            if (!api.SetFileInformationByHandle(from, 3, info, info.length)) throw denied();
        } finally {
            api.CloseHandle(to);
        }
    } finally {
        api.CloseHandle(from);
    }
}

function readWindowsBytes(
    root: string,
    path: string,
    pruneDigest?: string,
    exact = false,
    expectedIdentity?: string,
): Buffer {
    const api = windowsAPI();
    const handle = api.CreateFileW(
        Buffer.from(toNamespacedPath(path) + "\0", "utf16le"),
        pruneDigest ? 0x80010000 : 0x80000000, // Pruning also requires DELETE access.
        pruneDigest ? 1 : 7, // Prevent replacement and writes during the digest check.
        0,
        3, // OPEN_EXISTING.
        pruneDigest ? 0x00200000 : 0, // OPEN_REPARSE_POINT for deletion.
        0n,
    );
    if (handle === 0n || handle === 0xffffffffffffffffn) throw denied();
    try {
        if (api.GetFileType(handle) !== 1) throw denied(); // FILE_TYPE_DISK.
        const normalized = windowsHandlePath(api, handle);
        if (!isPathInside(normalized, root)) throw denied();
        if ((pruneDigest || exact) && normalized !== path) throw denied();
        const chunks: Buffer[] = [];
        const buffer = Buffer.alloc(64 * 1024);
        const count = Buffer.alloc(4);
        for (;;) {
            if (!api.ReadFile(handle, buffer, buffer.length, count, 0)) throw denied();
            const size = count.readUInt32LE(0);
            if (size === 0) break;
            chunks.push(Buffer.from(buffer.subarray(0, size)));
        }
        const bytes = Buffer.concat(chunks);
        if (
            pruneDigest &&
            createHash("sha256").update(bytes).digest("hex") === pruneDigest &&
            (!expectedIdentity || fileIdentity(lstatSync(path, { bigint: true })) === expectedIdentity)
        ) {
            if (!api.SetFileInformationByHandle(handle, 4, Buffer.from([1]), 1)) throw denied();
        }
        return bytes;
    } finally {
        api.CloseHandle(handle);
    }
}

type RenameExclusive = (from: number, source: Uint8Array, to: number, target: Uint8Array, flags: number) => number;
interface UnlinkFFI {
    dlopen(
        path: string,
        functions: Record<string, NativeFunction>,
    ): {
        symbols: {
            renameat2: RenameExclusive;
            renameatx_np: RenameExclusive;
            openat(parent: number, name: Uint8Array, flags: number): number;
            unlinkat(parent: number, name: Uint8Array, flags: number): number;
        };
    };
}
let unlinkLibrary: ReturnType<UnlinkFFI["dlopen"]> | undefined;

interface CopyCleanupJournal {
    path: string;
    digest: string;
    stageId: string;
    parent: string;
    original: string;
    settled: boolean;
    preservedIdentity?: string;
}
export interface RetainedContainedCopy {
    path: string;
    identity: string;
}

function fileIdentity(stat: BigIntStats): string {
    return [stat.dev, stat.ino, stat.birthtimeNs].join("/");
}
function copyJournal(location: string, path: string, digest: string): CopyCleanupJournal | undefined {
    let text: string;
    try {
        text = readFileSync(location, "utf8");
    } catch (error) {
        if (error instanceof Error && "code" in error && error.code === "ENOENT") return;
        throw error;
    }
    const entry: CopyCleanupJournal = JSON.parse(text);
    if (
        entry.path !== path ||
        entry.digest !== digest ||
        !/^[a-f0-9-]{36}$/.test(entry.stageId) ||
        !entry.original ||
        !entry.parent ||
        typeof entry.settled !== "boolean" ||
        (entry.preservedIdentity !== undefined && typeof entry.preservedIdentity !== "string")
    )
        throw denied();
    return entry;
}
function containedFileOperations() {
    if (!unlinkLibrary) {
        const ffi: UnlinkFFI = createRequire(import.meta.url)("bun:ffi");
        unlinkLibrary = ffi.dlopen(platform === "darwin" ? "/usr/lib/libSystem.B.dylib" : "libc.so.6", {
            [platform === "darwin" ? "renameatx_np" : "renameat2"]: {
                args: ["i32", "buffer", "i32", "buffer", "u32"],
                returns: "i32",
            },
            openat: { args: ["i32", "buffer", "i32"], returns: "i32" },
            unlinkat: { args: ["i32", "buffer", "i32"], returns: "i32" },
        });
    }
    return unlinkLibrary.symbols;
}

/** Move a verified original to private staging without overwriting an existing file. */
export async function moveContainedFile(fromRoot: string, source: string, toRoot: string, destination: string) {
    if (!isPathInside(source, fromRoot) || !isPathInside(destination, toRoot)) throw denied();
    if (source.includes("\0") || destination.includes("\0")) throw denied();
    if (platform === "win32") {
        windowsMoveContainedFile(source, destination);
        return;
    }
    if (platform !== "linux" && platform !== "darwin") throw denied();
    const api = containedFileOperations();
    const flags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
    const from = await open(dirname(source), flags);
    try {
        const to = await open(dirname(destination), flags);
        try {
            if (descriptorPath(from.fd) !== dirname(source) || descriptorPath(to.fd) !== dirname(destination))
                throw denied();
            const rename = platform === "darwin" ? api.renameatx_np : api.renameat2;
            const exclusive = platform === "darwin" ? 4 : 1;
            if (
                rename(
                    from.fd,
                    Buffer.from(basename(source) + "\0"),
                    to.fd,
                    Buffer.from(basename(destination) + "\0"),
                    exclusive,
                ) !== 0
            )
                throw denied();
            fsyncSync(from.fd);
            fsyncSync(to.fd);
        } finally {
            await to.close();
        }
    } finally {
        await from.close();
    }
}

interface RemoveContainedCopyOptions {
    signal?: AbortSignal;
    expectedIdentity?: string;
    /** Optional copy cleanup may finish if the native move leaves the original in place. */
    leaveUndetachedCopy?: boolean;
}

/** Keep the validated parent open so removal never resolves its ancestors again. */
export async function removeContainedCopy(
    root: string,
    path: string,
    digest: string,
    journalPath: string,
    options: RemoveContainedCopyOptions = {},
): Promise<RetainedContainedCopy | undefined> {
    const { signal, expectedIdentity, leaveUndetachedCopy } = options;
    signal?.throwIfAborted();
    if (!isPathInside(path, root) || path.includes("\0") || !/^[a-f0-9]{64}$/.test(digest)) throw denied();
    if (platform === "win32") {
        readWindowsBytes(root, path, digest, true, expectedIdentity);
        return;
    }
    if (platform !== "linux" && platform !== "darwin") throw denied();
    const api = containedFileOperations();
    let journal = copyJournal(journalPath, path, digest);
    if (journal && expectedIdentity && journal.original !== expectedIdentity) throw denied();
    const parent = await open(dirname(path), constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW).catch(
        (error: NodeJS.ErrnoException) => {
            if (["ENOENT", "ENOTDIR", "ELOOP"].includes(error.code || "")) return;
            throw error;
        },
    );
    function preserveMovedDirectory() {
        if (journal && !journal.settled) {
            console.warn(
                `Copy directory moved. Preserved any detached save as RunWield recovered copy ${journal.stageId}.md in that directory.`,
            );
            writeJsonAtomically(journalPath, { ...journal, settled: true });
        }
    }
    if (!parent) {
        signal?.throwIfAborted();
        preserveMovedDirectory();
        return;
    }
    try {
        signal?.throwIfAborted();
        const parentId = fileIdentity(fstatSync(parent.fd, { bigint: true }));
        if (descriptorPath(parent.fd) !== dirname(path) || (journal && journal.parent !== parentId)) {
            preserveMovedDirectory();
            return;
        }
        const name = Buffer.from(basename(path) + "\0");
        const flags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
        const inspectCopy = (leaf: Buffer, path: string, expected?: string) => {
            const fd = api.openat(parent.fd, leaf, flags);
            if (fd < 0) return;
            try {
                const info = fstatSync(fd, { bigint: true });
                if (!info.isFile() || descriptorPath(fd) !== path) return;
                const identity = fileIdentity(info);
                if (expected && identity !== expected) return;
                return { identity, unchanged: createHash("sha256").update(readFileSync(fd)).digest("hex") === digest };
            } finally {
                closeSync(fd);
            }
        };
        if (!journal) {
            const original = inspectCopy(name, path, expectedIdentity);
            if (!original?.unchanged) return;
            journal = {
                path,
                digest,
                original: original.identity,
                parent: parentId,
                stageId: randomUUID(),
                settled: false,
            };
            writeJsonAtomically(journalPath, journal);
        }
        const rename = platform === "darwin" ? api.renameatx_np : api.renameat2;
        const exclusive = platform === "darwin" ? 4 : 1; // RENAME_EXCL or RENAME_NOREPLACE.
        const stageName = "RunWield recovered copy " + journal.stageId + ".md";
        const staged = Buffer.from(stageName + "\0");
        const stagePath = join(dirname(path), stageName);

        const retainedCopy = (identity: string): RetainedContainedCopy => {
            console.warn(`Preserved the detached editor save at ${stagePath}.`);
            return { path: stagePath, identity };
        };

        if (journal.settled) {
            const saved = inspectCopy(staged, stagePath, journal.preservedIdentity ?? journal.original);
            return saved && retainedCopy(saved.identity);
        }
        if (!lstatSync(stagePath, { throwIfNoEntry: false }) && inspectCopy(name, path, journal.original)?.unchanged) {
            if (descriptorPath(parent.fd) !== dirname(path)) throw denied();
            if (rename(parent.fd, name, parent.fd, staged, exclusive) !== 0) {
                if (inspectCopy(name, path, journal.original)?.unchanged && !leaveUndetachedCopy)
                    throw new Error("Could not detach the checked copy.");
                // No copy was detached. The original remains with its owner.
                writeJsonAtomically(journalPath, { ...journal, settled: true });
                return;
            }
            fsyncSync(parent.fd);
        }

        let preserved: RetainedContainedCopy | undefined;
        if (descriptorPath(parent.fd) !== dirname(path)) throw denied();
        const detached = inspectCopy(staged, stagePath);
        if (detached?.identity === journal.original && detached.unchanged) {
            // POSIX lets an existing writer keep using its descriptor after this check and unlink.
            if (api.unlinkat(parent.fd, staged, 0) !== 0) throw denied();
        } else if (detached && rename(parent.fd, staged, parent.fd, name, exclusive) !== 0) {
            if (!lstatSync(path, { throwIfNoEntry: false }))
                throw new Error("Could not restore an edited copy. Retry cleanup.");
            preserved = retainedCopy(detached.identity);
        }
        fsyncSync(parent.fd);
        writeJsonAtomically(journalPath, { ...journal, settled: true, preservedIdentity: preserved?.identity });
        return preserved;
    } finally {
        await parent.close();
    }
}

/** Read raw bytes from the exact regular file inside the owner. */
export function readContainedFileBytes(root: string, path: string): Promise<Buffer | null> {
    return readContainedBytes(root, path, true);
}

/** Unknown descriptor paths fail closed; no pathname-read fallback is permitted. */
export async function readContainedTextFile(root: string, path: string): Promise<string | null> {
    return (await readContainedBytes(root, path, false))?.toString("utf8") ?? null;
}

async function readContainedBytes(root: string, path: string, exact: boolean): Promise<Buffer | null> {
    if (platform === "win32") return readWindowsBytes(root, path, undefined, exact);
    // Nonblocking prevents a raced replacement with a FIFO from hanging the reader.
    const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
    try {
        if (!(await file.stat()).isFile()) return null;
        const opened = descriptorPath(file.fd);
        if (!isPathInside(opened, root) || (exact && opened !== path)) throw denied();
        return await file.readFile();
    } finally {
        await file.close();
    }
}
