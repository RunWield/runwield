import { projects } from "@runwield/projects";
import { copyFileSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { SettingsManager } from "@earendil-works/pi-coding-agent";
import { dirname, join } from "node:path";
import { parse as parseJsonc, type JsonRecord, type JsonValue } from "@runwield/parsing/jsonc";
import lockfile from "proper-lockfile";
import { getCwd, getHomeDir } from "@runwield/resources/home";
import { readRemoteSettingsSnapshot, updateRemoteGlobalSetting, type SettingsUpdate } from "./remote-settings.ts";
import { personalGlobalRoot, remotePersonalResourcesActive } from "@runwield/resources/personal";

interface MigratePiSettingsOnceOptions {
    homeDir?: string;
    runwieldPath?: string;
    piPath?: string;
}

interface MigratePiSettingsOnceResult {
    copied: boolean;
    skipped: boolean;
    error?: string;
}

export const PLAN_SERVER_URL_SETTING_KEY = "planServerUrl";
export const ONBOARDING_TUTORIAL_OFFER_HANDLED_SETTING_KEY = "onboardingTutorialOfferHandled";

export interface CustomSettingReadOptions {
    /** Report unreadable or malformed settings instead of treating them as absent. */
    strict?: boolean;
}

const projectSettingsRootMemo: Map<string, string> = new Map();

const RUNWIELD_CUSTOM_SETTING_KEYS = [
    "agents",
    "connect",
    "activeModelPreset",
    "modelPresets",
    "visionFallback",
    "imageGeneration",
    "compactOnResumeThresholdPercent",
    "verification_command",
    "worktree_setup_command",
    "codereview",
    "guidedReview",
    "cleanupMergedWorktrees",
    "workflowMetrics",
    "metricsExport",
    "metricsExporterApprovals",
    "workRecords",
    "plans",
    "notifications",
    "mascot",
    "nonGitExecutionConsent",
    "enableExternalSkills",
    "enableExternalGlobalAgentsMd",
    ONBOARDING_TUTORIAL_OFFER_HANDLED_SETTING_KEY,
    PLAN_SERVER_URL_SETTING_KEY,
];

/** Get the settings directory path for a given scope. */
export function getSettingsDir(scope: string, projectRoot: string = getCwd()): string {
    if (scope === "global") return personalGlobalRoot();
    let resolvedRoot = projectSettingsRootMemo.get(projectRoot);
    if (!resolvedRoot) {
        resolvedRoot = projects.checkout.primaryRoot(projectRoot);
        projectSettingsRootMemo.set(projectRoot, resolvedRoot);
    }
    return join(resolvedRoot, ".wld");
}

/**
 * Get the project settings directory exactly under the supplied root.
 * This bypasses primary-checkout resolution for validation worktrees.
 */
function getExactProjectSettingsDir(projectRoot: string): string {
    return join(projectRoot, ".wld");
}

function getExactProjectSettingsPath(projectRoot: string): string {
    return join(getExactProjectSettingsDir(projectRoot), "settings.json");
}

function fileExists(path: string): boolean {
    try {
        return statSync(path).isFile();
    } catch {
        return false;
    }
}

/**
 * Acquire a sync lock with retry on ELOCKED, mirroring upstream
 * FileSettingsStorage behavior.
 */
function acquireSettingsLockSyncWithRetry(path: string): () => void {
    const maxAttempts = 10;
    const delayMs = 20;
    let lastError;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        try {
            return lockfile.lockSync(path, { realpath: false });
        } catch (error) {
            const code = error && typeof error === "object" && "code" in error ? String(error.code) : undefined;
            if (code !== "ELOCKED" || attempt === maxAttempts) {
                throw error;
            }
            lastError = error;
            const start = Date.now();
            while (Date.now() - start < delayMs) {
                /* busy-wait */
            }
        }
    }

    throw lastError ?? new Error("Failed to acquire settings lock");
}

/** Ensure a settings file exists before acquiring a proper-lockfile lock. */
function ensureSettingsFileForLock(path: string) {
    try {
        statSync(path);
    } catch (_e) {
        const parentDir = dirname(path);
        try {
            mkdirSync(parentDir, { recursive: true });
        } catch (_e2) {
            /* ignore */
        }
        writeFileSync(path, "{}");
    }
}

function readSettingsContent(path: string, strict: boolean = false): string | undefined {
    try {
        const raw = readFileSync(path, "utf8");
        return stripJsoncComments(raw);
    } catch (error) {
        if (strict && !(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
        return undefined;
    }
}

function writeSettingsContent(path: string, content: string) {
    const parentDir = dirname(path);
    try {
        mkdirSync(parentDir, { recursive: true });
    } catch (_e) {
        /* ignore */
    }

    writeFileSync(path, content);
}

/**
 * One-time import of legacy Pi settings into RunWield-owned settings.
 * Existing RunWield settings always win; Pi is never used as a runtime fallback.
 */
export function migratePiSettingsOnce(options: MigratePiSettingsOnceOptions = {}): MigratePiSettingsOnceResult {
    const homeDir = options.homeDir ?? getHomeDir();
    const runwieldPath = options.runwieldPath ?? join(homeDir, ".wld", "settings.json");
    const piPath = options.piPath ?? join(homeDir, ".pi", "agent", "settings.json");

    if (fileExists(runwieldPath) || !fileExists(piPath)) {
        return { copied: false, skipped: true };
    }

    try {
        mkdirSync(dirname(runwieldPath), { recursive: true });
        copyFileSync(piPath, runwieldPath);
        return { copied: true, skipped: false };
    } catch (error) {
        return { copied: false, skipped: false, error: error instanceof Error ? error.message : String(error) };
    }
}

export type SettingsScope = "global" | "project";

interface CustomSettingsValues {
    [key: string]: JsonValue | undefined;
}

/** Return the laptop settings without using a mounted remote path. */
export function readLaptopGlobalSettingsSnapshot() {
    const path = join(getHomeDir(), ".wld", "settings.json");
    migratePiSettingsOnce({ runwieldPath: path });
    if (!fileExists(path)) return "{}";
    const release = acquireSettingsLockSyncWithRetry(path);
    try {
        return readSettingsContent(path) ?? "{}";
    } finally {
        release();
    }
}

/**
 * Apply one structured change under the laptop's own settings lock.
 * The committed snapshot.
 */
export function applyLaptopGlobalSettingsUpdate(update: SettingsUpdate): string {
    if (remotePersonalResourcesActive()) throw new Error("Laptop settings writer cannot use a remote mount");
    const path = join(getHomeDir(), ".wld", "settings.json");
    migratePiSettingsOnce({ runwieldPath: path });
    ensureSettingsFileForLock(path);
    const release = acquireSettingsLockSyncWithRetry(path);
    try {
        const content = readSettingsContent(path);
        let parsed: JsonValue = {};
        if (content) parsed = parseJsonc(content);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("Invalid laptop settings");
        if (update.kind === "set") parsed[update.key] = update.value;
        else if (update.kind === "model") {
            parsed.defaultModel = update.model;
            parsed.defaultProvider = update.provider;
        } else {
            const prior = parsed.compaction;
            parsed.compaction = {
                ...(prior && typeof prior === "object" && !Array.isArray(prior) ? prior : {}),
                [update.key]: update.value,
            };
        }
        const snapshot = JSON.stringify(parsed, null, 2);
        writeSettingsContent(path, snapshot);
        return snapshot;
    } finally {
        release();
    }
}

type SettingsContentUpdate = (content: string | undefined) => string | undefined;

/**
 * RunWield custom storage for SettingsManager.
 *
 * Implementation Details:
 * - Global Scope:
 *     - Read: uses ~/.wld/settings.json only.
 *     - Migration: if ~/.wld/settings.json is missing, copies once from ~/.pi/agent/settings.json.
 *     - Write: always writes to ~/.wld/settings.json.
 * - Project Scope:
 *     - Read/Write: use <primary checkout>/.wld/settings.json when the project root is a linked worktree.
 *       Other roots use <projectRoot>/.wld/settings.json unchanged.
 */
class RunWieldSettingsStorage {
    declare projectRoot: string;

    constructor(projectRoot: string = getCwd()) {
        this.projectRoot = projectRoot;
    }

    /** Resolves the path for a given scope. */
    #resolvePath(scope: SettingsScope): string {
        return getSettingsDir(scope, this.projectRoot) + "/settings.json";
    }

    /**
     * Read settings file content, stripping JSONC comments/trailing commas
     * so callers (Pi's SettingsManager, custom setters) receive valid JSON.
     */
    #readSettings(scope: SettingsScope, strict: boolean = false): string | undefined {
        const path = this.#resolvePath(scope);
        if (scope === "global") {
            if (remotePersonalResourcesActive()) return readRemoteSettingsSnapshot();
            migratePiSettingsOnce({ runwieldPath: path });
        }
        return readSettingsContent(path, strict);
    }

    /** Logic for writing settings. */
    #writeSettings(scope: SettingsScope, content: string) {
        const path = this.#resolvePath(scope);

        writeSettingsContent(path, content);
    }

    /**
     * Implement the lock interface expected by SettingsManager. Must be
     * synchronous: SettingsManager calls this without awaiting.
     */
    withLock(scope: SettingsScope, callback: SettingsContentUpdate, options: CustomSettingReadOptions = {}) {
        const path = this.#resolvePath(scope);

        const content = this.#readSettings(scope, options.strict);
        let newContent = callback(content);
        if (newContent !== undefined) {
            newContent = preserveRunWieldCustomSettingsForWrite(content, newContent);
        }
        if (newContent !== undefined && newContent !== content) {
            if (scope === "global" && remotePersonalResourcesActive()) {
                throw new Error("Remote global settings writes require the laptop settings service");
            }
            // Ensure the file exists before locking; proper-lockfile requires the
            // target to exist.
            ensureSettingsFileForLock(path);

            const release = acquireSettingsLockSyncWithRetry(path);
            try {
                // The first read can be stale. Recompute under the local lock.
                const current = this.#readSettings(scope);
                const changed = callback(current);
                const next =
                    changed === undefined ? undefined : preserveRunWieldCustomSettingsForWrite(current, changed);
                if (next !== undefined && next !== current) this.#writeSettings(scope, next);
            } finally {
                release();
            }
        }
    }
}

let storageInstance: RunWieldSettingsStorage | null = null;

const projectStorageInstances: Map<string, RunWieldSettingsStorage> = new Map();

const projectSettingsManagers: Map<string, SettingsManager> = new Map();

const remoteManagerHandles: Map<string, SettingsManager> = new Map();

const remoteManagerSnapshots: Map<string, string | undefined> = new Map();

/**
 * Pi's reload() awaits its write queue, but its getters are synchronous. Keep
 * the caller's manager reference stable while replacing the loaded manager
 * when the laptop's mounted snapshot or acknowledged receipt changes.
 */
function refreshRemoteSettingsManager(projectRoot: string) {
    if (!remotePersonalResourcesActive()) return;
    const snapshot = readRemoteSettingsSnapshot();
    if (remoteManagerSnapshots.get(projectRoot) === snapshot) return;
    const manager = SettingsManager.fromStorage(getSettingsStorage(projectRoot));
    manager.getCacheWarmingMode = () => "off";
    projectSettingsManagers.set(projectRoot, manager);
    remoteManagerSnapshots.set(projectRoot, snapshot);
}

/** Initializes a settings manager for the requested project root. */
export function initSettings(projectRoot: string = getCwd()) {
    if (!projectSettingsManagers.has(projectRoot)) {
        const storage = new RunWieldSettingsStorage(projectRoot);
        const manager = SettingsManager.fromStorage(storage);
        // Pi 0.87 reads cache warming directly from global settings, so its
        // ordinary override API cannot enforce RunWield's no-warming policy.
        // Keep the policy in memory and do not rewrite the user's settings.
        manager.getCacheWarmingMode = () => "off";
        projectStorageInstances.set(projectRoot, storage);
        projectSettingsManagers.set(projectRoot, manager);
        if (remotePersonalResourcesActive()) {
            remoteManagerSnapshots.set(projectRoot, readRemoteSettingsSnapshot());
            // A held Pi manager must see later laptop writes without an async
            // reload or another call to getSettingsManager(). Forward both
            // property reads and method calls to the latest loaded manager.
            remoteManagerHandles.set(
                projectRoot,
                new Proxy(manager, {
                    get(_target, property) {
                        const current = projectSettingsManagers.get(projectRoot)!;
                        // Inspect the loaded shape without reading the mount. A held
                        // method must refresh at invocation, not at capture as well.
                        if (typeof Reflect.get(current, property, current) === "function") {
                            return <Argument>(...args: Argument[]) => {
                                refreshRemoteSettingsManager(projectRoot);
                                const live = projectSettingsManagers.get(projectRoot)!;
                                return Reflect.apply(Reflect.get(live, property, live), live, args);
                            };
                        }
                        refreshRemoteSettingsManager(projectRoot);
                        const live = projectSettingsManagers.get(projectRoot)!;
                        return Reflect.get(live, property, live);
                    },
                    set(_target, property, value) {
                        refreshRemoteSettingsManager(projectRoot);
                        const current = projectSettingsManagers.get(projectRoot)!;
                        return Reflect.set(current, property, value, current);
                    },
                }),
            );
        }
    }
    storageInstance = projectStorageInstances.get(projectRoot)!;
}

/** Provides the SettingsManager singleton. */
export function getSettingsManager(projectRoot: string = getCwd()): SettingsManager {
    if (!projectSettingsManagers.has(projectRoot)) initSettings(projectRoot);
    // The proxy refreshes each value read, write, or method invocation itself.
    if (remoteManagerHandles.has(projectRoot)) {
        return remoteManagerHandles.get(projectRoot)!;
    }
    refreshRemoteSettingsManager(projectRoot);
    return projectSettingsManagers.get(projectRoot)!;
}

function getSettingsStorage(projectRoot: string): RunWieldSettingsStorage {
    if (!projectStorageInstances.has(projectRoot)) initSettings(projectRoot);
    return projectStorageInstances.get(projectRoot)!;
}

/**
 * Test-only escape hatch for tests that need to change HOME or cwd before
 * exercising settings-backed behavior.
 */
export function __resetSettingsForTests() {
    storageInstance = null;
    projectStorageInstances.clear();
    projectSettingsManagers.clear();
    remoteManagerHandles.clear();
    remoteManagerSnapshots.clear();
    projectSettingsRootMemo.clear();
}

/**
 * Strip JSONC comments/trailing commas from a raw string, producing valid JSON.
 * Uses the shared JSONC parser then re-serializes for callers that expect clean JSON.
 */
function stripJsoncComments(raw: string): string {
    try {
        const parsed = parseJsonc(raw);
        return JSON.stringify(parsed);
    } catch {
        // If JSONC parse fails, return original — let the caller's JSON.parse
        // throw with the real error message.
        return raw;
    }
}

/**
 * Preserve RunWield custom settings when Pi's SettingsManager writes its known
 * schema back to disk. Without this, operations like changing theme/model can
 * silently drop RunWield-only keys such as `modelPresets`.
 */
export function preserveRunWieldCustomSettingsForWrite(
    previousContent: string | undefined,
    nextContent: string,
): string {
    if (!previousContent) return nextContent;

    try {
        const previous = parseJsonc(previousContent);
        const next = parseJsonc(nextContent);
        if (
            !previous ||
            typeof previous !== "object" ||
            Array.isArray(previous) ||
            !next ||
            typeof next !== "object" ||
            Array.isArray(next)
        ) {
            return nextContent;
        }

        let changed = false;
        for (const key of RUNWIELD_CUSTOM_SETTING_KEYS) {
            if (
                Object.prototype.hasOwnProperty.call(previous, key) &&
                !Object.prototype.hasOwnProperty.call(next, key)
            ) {
                next[key] = previous[key];
                changed = true;
            }
        }

        return changed ? JSON.stringify(next, null, 2) : nextContent;
    } catch {
        return nextContent;
    }
}

/**
 * Safely reads a custom key from the underlying JSON file, bypassing SettingsManager types.
 * Content is parsed as JSONC (comments/trailing commas tolerated).
 */
export function getCustomSetting(
    key: string,
    scope: SettingsScope = "project",
    projectRoot: string = getCwd(),
    options: CustomSettingReadOptions = {},
): JsonValue | undefined {
    const storage = getSettingsStorage(projectRoot);
    let result: JsonValue | undefined = undefined;

    storage.withLock(
        scope,
        (content) => {
            if (content !== undefined) {
                try {
                    const parsed = parseJsonc(content) as JsonRecord;
                    if (options.strict && (!parsed || typeof parsed !== "object" || Array.isArray(parsed))) {
                        throw new SyntaxError("Settings must be a JSONC object.");
                    }
                    result = parsed[key];
                } catch (error) {
                    if (options.strict) throw error;
                }
            }

            return undefined; // Return undefined to signify no file changes
        },
        options,
    );

    return result;
}

/**
 * Safely writes a custom key to the underlying JSON file, bypassing SettingsManager types,
 * and forces the SettingsManager to sync its in-memory state.
 *
 * Output is always normalized JSON (no comments).
 */
export async function setCustomSetting(
    key: string,
    value: JsonValue | undefined,
    scope: SettingsScope = "project",
    projectRoot: string = getCwd(),
) {
    if (scope === "global" && remotePersonalResourcesActive()) {
        // The remote protocol requires a value. Keep its existing rejection of an omitted value.
        await updateRemoteGlobalSetting({ kind: "set", key, value: value! });
        await getSettingsManager(projectRoot).reload();
        return;
    }
    const storage = getSettingsStorage(projectRoot);

    storage.withLock(scope, (content) => {
        let parsed: CustomSettingsValues = {};
        if (content) {
            try {
                parsed = parseJsonc(content) as JsonRecord;
            } catch (_e) {
                /* ignore */
            }
        }
        parsed[key] = value;

        return JSON.stringify(parsed, null, 2);
    });

    // Force Pi's manager to reload from disk so it doesn't accidentally
    // overwrite our custom key during its next flush() operation.
    await getSettingsManager(projectRoot).reload();
}

/**
 * Safely reads a custom key from exactly `<projectRoot>/.wld/settings.json`.
 * This bypasses primary-checkout resolution and parses the on-disk file each time.
 */
export function getExactProjectCustomSetting(key: string, projectRoot: string): JsonValue | undefined {
    const content = readSettingsContent(getExactProjectSettingsPath(projectRoot));
    if (!content) return undefined;

    try {
        const parsed = parseJsonc(content) as JsonRecord;
        return parsed[key];
    } catch (_e) {
        return undefined;
    }
}

/**
 * Safely writes a custom key to exactly `<projectRoot>/.wld/settings.json`.
 * Output is always normalized JSON (no comments), matching ordinary custom writes.
 */
export function setExactProjectCustomSetting(key: string, value: JsonValue | undefined, projectRoot: string) {
    const path = getExactProjectSettingsPath(projectRoot);
    ensureSettingsFileForLock(path);

    const release = acquireSettingsLockSyncWithRetry(path);
    try {
        const content = readSettingsContent(path);
        let parsed: CustomSettingsValues = {};
        if (content) {
            try {
                parsed = parseJsonc(content) as JsonRecord;
            } catch (_e) {
                /* ignore */
            }
        }
        parsed[key] = value;
        const nextContent = preserveRunWieldCustomSettingsForWrite(content, JSON.stringify(parsed, null, 2));
        writeSettingsContent(path, nextContent);
    } finally {
        release();
    }
}

function validatePositiveIntegerSetting(value: string | number, label: string): number {
    const numberValue = typeof value === "string" && value.trim() !== "" ? Number(value) : value;
    if (typeof numberValue !== "number" || !Number.isInteger(numberValue) || numberValue < 1) {
        throw new Error(`${label} must be a positive integer.`);
    }
    return numberValue;
}

/** Persist the two parts of a remote model default in one laptop transaction. */
export async function setRemoteDefaultModelSelection(projectRoot: string, model: string, provider: string) {
    if (!remotePersonalResourcesActive()) throw new Error("Remote model settings require a remote connection");
    await updateRemoteGlobalSetting({ kind: "model", model, provider });
    await getSettingsManager(projectRoot).reload();
}

type CompactionSettingKey = Extract<SettingsUpdate, { kind: "compaction" }>["key"];

/** Safely updates one numeric global compaction setting while preserving siblings. */
export async function setGlobalCompactionSetting(key: CompactionSettingKey, value: boolean | number) {
    if (remotePersonalResourcesActive()) {
        await updateRemoteGlobalSetting({ kind: "compaction", key, value });
        await getSettingsManager().reload();
        return;
    }
    if (!storageInstance) initSettings();

    storageInstance!.withLock("global", (content) => {
        let parsed: CustomSettingsValues = {};
        if (content) {
            try {
                parsed = parseJsonc(content) as JsonRecord;
            } catch (_e) {
                /* ignore */
            }
        }

        const existing = parsed.compaction;
        const compaction = existing && typeof existing === "object" && !Array.isArray(existing) ? existing : {};
        parsed.compaction = { ...compaction, [key]: value };

        return JSON.stringify(parsed, null, 2);
    });

    await getSettingsManager().reload();
}

/** Set the global compaction reserve token budget. */
export async function setCompactionReserveTokens(value: string | number) {
    await setGlobalCompactionSetting("reserveTokens", validatePositiveIntegerSetting(value, "Reserve tokens"));
}

/** Set the global compaction keep-recent token window. */
export async function setCompactionKeepRecentTokens(value: string | number) {
    await setGlobalCompactionSetting("keepRecentTokens", validatePositiveIntegerSetting(value, "Keep recent tokens"));
}
