import { closeSync, fsyncSync, openSync, readdirSync, readFileSync, writeSync } from "node:fs";
import {
    openNativeFileLock,
    syncParentDirectory,
    writeTextAtomically,
    type NativeFileLock,
} from "@runwield/resources/fs";
import { statSync, mkdirSync, chmodSync } from "node:fs";
import process from "node:process";
/** Private local export storage. No observation payload is stored here. */
import { dirname, join } from "node:path";
import { getHomeDir } from "@runwield/resources/home";
import { remotePersonalResourcesActive } from "@runwield/resources/personal";

function metricsExportDirectory(): string {
    return join(getHomeDir(), ".wld", "metrics-export");
}

export function exportDestinationDirectory(destinationId: string): string {
    if (!/^[a-zA-Z0-9_-]{1,128}$/.test(destinationId)) throw new Error("Invalid destination ID");
    return join(metricsExportDirectory(), "destinations", destinationId);
}

function ensureExportDirectory(path = metricsExportDirectory()): void {
    try {
        if (statSync(path).isDirectory()) return;
        throw new Error("Export storage is not a directory");
    } catch (error) {
        if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
    }
    ensureExportDirectory(dirname(path));
    try {
        mkdirSync(path, { mode: 0o700 });
    } catch (error) {
        if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;
    }
    syncParentDirectory(path);
}

export function writeExportFile(path: string, content: string, append = false): void {
    ensureExportDirectory(dirname(path));
    const file = openSync(path, append ? "a" : "w", 0o600);
    try {
        if ((process.platform === "win32" ? "windows" : process.platform) !== "windows") chmodSync(path, 0o600);
        const bytes = new TextEncoder().encode(content);
        let offset = 0;
        while (offset < bytes.length) offset += writeSync(file, bytes.subarray(offset));
        fsyncSync(file);
    } finally {
        closeSync(file);
    }
    syncParentDirectory(path);
}

export function replaceExportFile(path: string, content: string): void {
    ensureExportDirectory(dirname(path));
    writeTextAtomically(path, content);
}

function tryExportLock(path: string): NativeFileLock | null {
    ensureExportDirectory(dirname(path));
    const file = openNativeFileLock(path);
    if (file.tryLockSync(true)) return file;
    file.close();
    return null;
}

/** Serialize configuration edits and first creation of the host key across processes. */
export async function withExportConfigurationLock<T>(run: () => T | Promise<T>, signal?: AbortSignal): Promise<T> {
    if (signal?.aborted) throw new Error("lock_canceled");
    const deadline = Date.now() + 1000;
    let lock;
    while (!(lock = tryExportLock(join(metricsExportDirectory(), ".config.lock")))) {
        if (signal?.aborted) throw new Error("lock_canceled");
        if (Date.now() >= deadline) throw new Error("Export configuration is busy");
        await new Promise((resolve) => setTimeout(resolve, 20));
    }
    try {
        return await run();
    } finally {
        lock.close();
    }
}

export function tryMetricsExportSendLock(destinationId: string): NativeFileLock | null {
    return tryExportLock(join(exportDestinationDirectory(destinationId), ".send.lock"));
}

export function listMetricsExportDestinations(): string[] {
    try {
        return readdirSync(join(metricsExportDirectory(), "destinations"), { withFileTypes: true })
            .filter((entry) => entry.isDirectory())
            .map((entry) => entry.name);
    } catch (error) {
        if (error instanceof Error && "code" in error && error.code === "ENOENT") return [];
        throw error;
    }
}

export interface MetricsExportCredentials {
    [key: string]: string;
}
export interface MetricsExportCredentialRecord {
    revision: string;
    credentials: MetricsExportCredentials;
}
interface CredentialFile {
    [destinationId: string]: MetricsExportCredentialRecord;
}
export interface MetricsExportHostIdentity {
    ownerRef: string;
    referenceKey: string;
}
function requireLocal(): void {
    if (remotePersonalResourcesActive()) throw new Error("Export configuration requires the local host");
}

export function readStoredMetricsExportHostIdentity(): MetricsExportHostIdentity | undefined {
    try {
        return JSON.parse(readFileSync(join(metricsExportDirectory(), "host.json"), "utf8"));
    } catch (error) {
        if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
        throw error;
    }
}

function readCredentialFile(): CredentialFile {
    try {
        return JSON.parse(readFileSync(join(metricsExportDirectory(), "credentials.json"), "utf8"));
    } catch (error) {
        if (error instanceof Error && "code" in error && error.code === "ENOENT") return {};
        throw new Error("Export credentials are unavailable");
    }
}
export function readMetricsExportCredentials(destinationId: string): MetricsExportCredentialRecord {
    const saved = readCredentialFile();
    return Object.hasOwn(saved, destinationId) ? saved[destinationId] : { revision: "initial", credentials: {} };
}
export async function setMetricsExportCredentials(
    destinationId: string,
    credentials: MetricsExportCredentials,
): Promise<void> {
    requireLocal();
    await withExportConfigurationLock(() => {
        const saved: CredentialFile = {
            ...readCredentialFile(),
            [destinationId]: { revision: crypto.randomUUID(), credentials: { ...credentials } },
        };
        replaceExportFile(join(metricsExportDirectory(), "credentials.json"), JSON.stringify(saved));
        if (readCredentialFile()[destinationId]?.revision !== saved[destinationId].revision) {
            throw new Error("Export credentials write was not saved");
        }
    });
}
export async function clearMetricsExportCredentials(destinationId: string): Promise<void> {
    await setMetricsExportCredentials(destinationId, {});
}
export async function readMetricsExportHostIdentity(): Promise<MetricsExportHostIdentity> {
    requireLocal();
    return await withExportConfigurationLock(() => {
        const path = join(metricsExportDirectory(), "host.json");
        let saved: MetricsExportHostIdentity | undefined;
        try {
            saved = readStoredMetricsExportHostIdentity();
        } catch {
            throw new Error("Export identity is unavailable");
        }
        if (saved !== undefined) return saved;
        const identity = {
            ownerRef: crypto.randomUUID(),
            referenceKey: Array.from(crypto.getRandomValues(new Uint8Array(32)), (b) =>
                b.toString(16).padStart(2, "0"),
            ).join(""),
        };
        replaceExportFile(path, JSON.stringify(identity));
        return identity;
    });
}
