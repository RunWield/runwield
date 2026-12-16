import { createHash } from "node:crypto";
import { lstat, mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { getuid, platform } from "node:process";
import { getHomeDir } from "@runwield/resources/home";

export const LIVE_SESSION_WIRE_VERSION = 1;

/** A connection hint for one operation in one Runtime execution. */
export interface LiveSessionTarget {
    wireVersion: typeof LIVE_SESSION_WIRE_VERSION;
    runwieldSessionId: string;
    projectId: string;
    runtimeSessionId: string;
    operationId: string;
    cwd: string;
}

export type LiveSessionDiscovery = Partial<Omit<LiveSessionTarget, "wireVersion">>;

function digest(value: string) {
    return createHash("sha256").update(value).digest("hex");
}

export function targetKey(target: LiveSessionTarget) {
    return digest(
        JSON.stringify([
            target.wireVersion,
            target.runwieldSessionId,
            target.projectId,
            target.runtimeSessionId,
            target.operationId,
            target.cwd,
        ]),
    );
}

function requireHome() {
    const home = getHomeDir();
    if (!isAbsolute(home)) throw new Error("An absolute HOME is required for live Session connections.");
    return home;
}

function socketDirectory(home: string) {
    // Keep Unix socket addresses below the OS length limit even with a long HOME.
    return `/tmp/runwield-${digest(home).slice(0, 24)}`;
}

export function liveSocketPath(runwieldSessionId: string, operationId: string, home = requireHome()) {
    const key = digest(JSON.stringify([home, runwieldSessionId, operationId])).slice(0, 40);
    return platform === "win32" ? `\\\\.\\pipe\\runwield-${key}` : `${socketDirectory(home)}/${key}.sock`;
}

/** Older hosts did not publish descriptors. Only explicit Workspace reads use this address. */
export function legacyLiveSocketPath(runwieldSessionId: string, operationId: string) {
    const key = digest(`${requireHome()}:${runwieldSessionId}:${operationId}`).slice(0, 40);
    return platform === "win32" ? `\\\\.\\pipe\\runwield-${key}` : `/tmp/runwield-${key}.sock`;
}

async function privateDirectory(directory: string, create: boolean) {
    if (create) await mkdir(directory, { recursive: true, mode: 0o700 });
    const info = await lstat(directory);
    if (!info.isDirectory() || (platform !== "win32" && (info.uid !== getuid?.() || (info.mode & 0o077) !== 0))) {
        throw new Error("The live Session connection directory is not private.");
    }
    return directory;
}

function descriptorDirectory() {
    return join(requireHome(), ".wld", "live-operations");
}

export async function prepareSocketPath(target: LiveSessionTarget) {
    const home = requireHome();
    if (platform !== "win32") await privateDirectory(socketDirectory(home), true);
    return liveSocketPath(target.runwieldSessionId, target.operationId, home);
}

export async function publishLiveSessionTarget(target: LiveSessionTarget) {
    const directory = await privateDirectory(descriptorDirectory(), true);
    const path = join(directory, `${targetKey(target)}.json`);
    const pending = `${path}.${crypto.randomUUID()}.tmp`;
    try {
        await writeFile(pending, JSON.stringify(target), { flag: "wx", mode: 0o600 });
        await rename(pending, path);
    } catch (error) {
        await rm(pending, { force: true }).catch(() => {});
        throw error;
    }
    return () => rm(path, { force: true });
}

/** Read hints only on explicit discovery. Reachability is checked by the caller. */
export async function readLiveSessionTargets(
    filter: LiveSessionDiscovery,
    probe: (target: LiveSessionTarget) => Promise<boolean>,
): Promise<LiveSessionTarget[]> {
    const directory = descriptorDirectory();
    const entries = await privateDirectory(directory, false)
        .then((path) => readdir(path, { withFileTypes: true }))
        .catch((error) => {
            if (error?.code === "ENOENT") return [];
            throw error;
        });
    const reachable: LiveSessionTarget[] = [];
    let next = 0;
    async function readAndProbe() {
        while (next < entries.length) {
            const entry = entries[next++];
            if (!entry.isFile() || !/^[a-f0-9]{64}\.json$/.test(entry.name)) continue;
            try {
                const target: Partial<LiveSessionTarget> | null = JSON.parse(
                    await readFile(join(directory, entry.name), "utf8"),
                );
                if (!isTarget(target) || `${targetKey(target)}.json` !== entry.name) continue;
                if (
                    Object.entries(filter).some(
                        ([key, value]) => value !== undefined && target[key as keyof LiveSessionDiscovery] !== value,
                    )
                )
                    continue;
                if (await probe(target)) reachable.push(target);
            } catch {
                // A hint can disappear or become stale before the caller reaches it.
            }
        }
    }
    await Promise.all(Array.from({ length: Math.min(8, entries.length) }, readAndProbe));
    return reachable.sort((left, right) => left.operationId.localeCompare(right.operationId));
}

function isTarget(target: Partial<LiveSessionTarget> | null): target is LiveSessionTarget {
    return Boolean(
        target &&
        target.wireVersion === LIVE_SESSION_WIRE_VERSION &&
        [target.runwieldSessionId, target.projectId, target.runtimeSessionId, target.operationId].every(
            (id) => typeof id === "string" && id.length > 0,
        ) &&
        typeof target.cwd === "string" &&
        isAbsolute(target.cwd),
    );
}
