import { projects } from "@runwield/projects";
import {
    accessSync,
    closeSync,
    constants,
    copyFileSync,
    fsyncSync,
    linkSync,
    lstatSync,
    mkdirSync,
    openSync,
    readFileSync,
    realpathSync,
    rmSync,
    statSync,
    writeFileSync,
} from "node:fs";
import { randomUUID } from "node:crypto";
import { platform } from "node:process";
import type { SettingsManager } from "@earendil-works/pi-coding-agent";
import { dirname, join } from "node:path";
import { parse as parseJsonc, type JsonRecord, type JsonValue } from "@runwield/parsing/jsonc";
import lockfile from "proper-lockfile";
import { replaceTextAtomically, syncParentDirectory } from "@runwield/resources/fs";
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
    /** Read the current settings without importing legacy Pi settings. */
    skipMigration?: true;
}

const projectSettingsRootMemo: Map<string, string> = new Map();

interface CachedMascotVisibility {
    personalRoot: string;
    enabled: boolean;
}

const mascotVisibilityByProject = new Map<string, CachedMascotVisibility>();

/** Discard cached native settings values for every Project. The next read resolves them again. */
export function refreshNativeSettings(): void {
    mascotVisibilityByProject.clear();
}

/** Cached for animation renders. Only a literal false disables the mascot. */
export function isMascotEnabled(projectRoot: string): boolean {
    const personalRoot = personalGlobalRoot();
    const cached = mascotVisibilityByProject.get(projectRoot);
    if (cached?.personalRoot === personalRoot) return cached.enabled;
    const enabled = getMergedCustomSetting("mascot", projectRoot) !== false;
    mascotVisibilityByProject.set(projectRoot, { personalRoot, enabled });
    return enabled;
}

const RUNWIELD_CUSTOM_SETTING_KEYS = [
    "agents",
    "connect",
    "activeModelPreset",
    "modelPresets",
    "visionFallback",
    "maxModelRequests",
    "openaiSpeed",
    "imageGeneration",
    "compactOnResumeThresholdPercent",
    "verification_command",
    "affected_tests_command",
    "mechanicalValidation",
    "test_results_path",
    "worktree_setup_command",
    "codereview",
    "guidedReview",
    "generateManualQaChecklist",
    "cleanupMergedWorktrees",
    "workflowMetrics",
    "metricsExport",
    "metricsExporterApprovals",
    "workRecords",
    "plans",
    "notifications",
    "terminalStatus",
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
        resolvedRoot = projects.primaryRoot(projectRoot);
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
    if (statSync(path, { throwIfNoEntry: false })) return;
    mkdirSync(dirname(path), { recursive: true });
    try {
        writeFileSync(path, "{}", { flag: "wx" });
    } catch (error) {
        // Another settings writer may have just published the first settings file.
        if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;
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
        const staged = `${runwieldPath}.migration-${randomUUID()}`;
        copyFileSync(piPath, staged, constants.COPYFILE_EXCL);
        try {
            // Flush the complete copy before publishing it. Windows requires a writable
            // descriptor to flush, but the legacy file's permissions must stay intact.
            if (platform !== "win32") {
                const file = openSync(staged, "r");
                try {
                    fsyncSync(file);
                } finally {
                    closeSync(file);
                }
            }
            try {
                linkSync(staged, runwieldPath);
            } catch (error) {
                if (error instanceof Error && "code" in error && error.code === "EEXIST" && fileExists(runwieldPath)) {
                    return { copied: false, skipped: true };
                }
                throw error;
            }
            syncParentDirectory(runwieldPath);
            return { copied: true, skipped: false };
        } finally {
            rmSync(staged, { force: true });
        }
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

/** Apply one structured change under the personal settings lock and return the committed snapshot. */
export function applyLaptopGlobalSettingsUpdate(update: SettingsUpdate): string {
    refreshNativeSettings();
    if (remotePersonalResourcesActive()) throw new Error("Laptop settings writer cannot use a remote mount");
    const path = join(getHomeDir(), ".wld", "settings.json");
    migratePiSettingsOnce({ runwieldPath: path });
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    const release = acquireSettingsLockSyncWithRetry(path);
    try {
        const existing = lstatSync(path, { throwIfNoEntry: false });
        const destination = existing ? realpathSync(path) : path;
        const target = existing ? statSync(destination) : undefined;
        if (target && !target.isFile()) throw new Error("Personal settings must be a regular file.");
        const content = existing ? readSettingsContent(destination, true) : undefined;
        const parsed = content === undefined ? {} : parseJsonc(content);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
            throw new SyntaxError("Personal settings must be a JSONC object.");
        }
        if (update.kind === "set") parsed[update.key] = update.value;
        else if (update.kind === "patch") patchSettingsSection(parsed, update.key, update.fields);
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
        // Replacing a file by rename requires directory permission. Honor an existing
        // file's own write permission and leave a settings symlink in place.
        if (target) accessSync(destination, constants.W_OK);
        const mode = target ? target.mode & 0o777 : 0o600;
        replaceTextAtomically(destination, snapshot, mode);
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
    #readSettings(scope: SettingsScope, options: CustomSettingReadOptions = {}): string | undefined {
        const path = this.#resolvePath(scope);
        if (scope === "global") {
            if (remotePersonalResourcesActive()) return readRemoteSettingsSnapshot();
            if (!options.skipMigration) migratePiSettingsOnce({ runwieldPath: path });
        }
        return readSettingsContent(path, options.strict);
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

        const content = this.#readSettings(scope, options);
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

function makeSettingsManager(storage: RunWieldSettingsStorage): SettingsManager {
    // Import the engine only when a caller needs Pi's manager. Native custom
    // settings reads and writes also serve Git-only workflow operations.
    const { SettingsManager }: typeof import("./settings-manager.ts") = require("./settings-manager.ts");
    return SettingsManager.fromStorage(storage);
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
    const manager = makeSettingsManager(getSettingsStorage(projectRoot));
    manager.getCacheWarmingMode = () => "off";
    projectSettingsManagers.set(projectRoot, manager);
    remoteManagerSnapshots.set(projectRoot, snapshot);
}

/** Initializes a settings manager for the requested project root. */
export function initSettings(projectRoot: string = getCwd()) {
    if (!projectSettingsManagers.has(projectRoot)) {
        const storage = getSettingsStorage(projectRoot);
        const manager = makeSettingsManager(storage);
        // Pi 0.87 reads cache warming directly from global settings, so its
        // ordinary override API cannot enforce RunWield's no-warming policy.
        // Keep the policy in memory and do not rewrite the user's settings.
        manager.getCacheWarmingMode = () => "off";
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
    if (!projectStorageInstances.has(projectRoot)) {
        projectStorageInstances.set(projectRoot, new RunWieldSettingsStorage(projectRoot));
    }
    return projectStorageInstances.get(projectRoot)!;
}

/**
 * Test-only escape hatch for tests that need to change HOME or cwd before
 * exercising settings-backed behavior.
 */
export function __resetSettingsForTests() {
    refreshNativeSettings();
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
    return readCustomSettings(scope, projectRoot, options)[key];
}

/**
 * Merged custom key lookup: reads a key from both global and project scopes
 * and returns the value with project scope taking precedence.
 *
 * For object-valued keys, project values override global values at the top level.
 * For scalar keys, project value wins if present.
 * Merged value from global + project scopes, or undefined if neither has it.
 */
export function getMergedCustomSetting(key: string, projectRoot: string = getCwd()): JsonValue | undefined {
    const globalVal = getCustomSetting(key, "global", projectRoot);
    const projectVal = getCustomSetting(key, "project", projectRoot);

    if (globalVal === undefined && projectVal === undefined) return undefined;
    if (globalVal === undefined) return projectVal;
    if (projectVal === undefined) return globalVal;

    // Both present: merge if both are plain objects, otherwise project wins.
    if (
        typeof globalVal === "object" &&
        globalVal !== null &&
        !Array.isArray(globalVal) &&
        typeof projectVal === "object" &&
        projectVal !== null &&
        !Array.isArray(projectVal)
    ) {
        return { ...globalVal, ...projectVal };
    }

    return projectVal;
}

/** Read a scoped custom settings snapshot without creating a Pi manager. */
export function readCustomSettings(
    scope: SettingsScope,
    projectRoot: string,
    options: CustomSettingReadOptions = {},
): JsonRecord {
    const storage = getSettingsStorage(projectRoot);
    let result: JsonRecord = {};
    storage.withLock(
        scope,
        (content) => {
            if (content !== undefined) {
                try {
                    const parsed = parseJsonc(content);
                    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) result = parsed;
                    else if (options.strict) throw new SyntaxError("Settings must be a JSONC object.");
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
    refreshNativeSettings();
    if (scope === "global" && remotePersonalResourcesActive()) {
        // The remote protocol requires a value. Keep its existing rejection of an omitted value.
        await updateRemoteGlobalSetting({ kind: "set", key, value: value! });
    } else {
        getSettingsStorage(projectRoot).withLock(scope, (content) => {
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
    }

    // Force Pi's manager to reload from disk so it doesn't accidentally
    // overwrite our custom key during its next flush() operation.
    await getSettingsManager(projectRoot).reload();
    refreshNativeSettings();
}

/** Save a planning-time choice only if the Project has no verification command. */
export async function saveProjectVerificationCommandIfMissing(projectRoot: string, command: string): Promise<boolean> {
    if (getExactProjectCustomSetting("verification_command", projectRoot) !== undefined) return false;
    let saved = false;
    getSettingsStorage(projectRoot).withLock(
        "project",
        (content) => {
            const settings = content === undefined ? {} : parseJsonc(content);
            if (!settings || typeof settings !== "object" || Array.isArray(settings))
                throw new SyntaxError("Settings must be a JSONC object.");
            saved = !Object.hasOwn(settings, "verification_command");
            if (saved) return JSON.stringify({ ...settings, verification_command: command }, null, 2);
        },
        { strict: true },
    );
    if (saved && projectSettingsManagers.has(projectRoot)) await getSettingsManager(projectRoot).reload();
    refreshNativeSettings();
    return saved;
}

function patchSettingsSection(settings: CustomSettingsValues, key: string, fields: JsonRecord): void {
    const prior = settings[key];
    settings[key] = {
        ...(prior && typeof prior === "object" && !Array.isArray(prior) ? prior : {}),
        ...fields,
    };
}

function parseWritableSettings(content: string | undefined): JsonRecord {
    if (content) {
        try {
            const parsed = parseJsonc(content);
            if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
        } catch {
            // Keep the ordinary local settings writer's recovery behavior.
        }
    }
    return {};
}

/** Apply a native custom setting update without starting a Pi manager. */
export async function updateCustomSetting(
    update: Extract<SettingsUpdate, { kind: "set" | "patch" }>,
    scope: SettingsScope,
    projectRoot: string,
): Promise<void> {
    refreshNativeSettings();
    if (scope === "global" && remotePersonalResourcesActive()) {
        await updateRemoteGlobalSetting(update);
    } else {
        getSettingsStorage(projectRoot).withLock(scope, (content) => {
            const settings = parseWritableSettings(content);
            if (update.kind === "patch") patchSettingsSection(settings, update.key, update.fields);
            else settings[update.key] = update.value;
            return JSON.stringify(settings, null, 2);
        });
    }
    // Only refresh a manager that the caller already uses.
    if (projectSettingsManagers.has(projectRoot)) await getSettingsManager(projectRoot).reload();
    refreshNativeSettings();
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
    withProjectSettingsFile(getExactProjectSettingsPath(projectRoot), (path, content) => {
        const settings: CustomSettingsValues = parseWritableSettings(content);
        settings[key] = value;
        writeSettingsContent(path, preserveRunWieldCustomSettingsForWrite(content, JSON.stringify(settings, null, 2)));
    });
}

/** Patch fields in the specified checkout's settings under a single file lock. */
export function patchExactProjectCustomSetting(key: string, fields: JsonRecord, projectRoot: string): void {
    updateProjectSettingsFileSection(getExactProjectSettingsPath(projectRoot), key, (section) => ({
        ...section,
        ...fields,
    }));
}

/** Atomically edit a section in the same primary Project settings used for scoped reads. */
export function updateProjectSettingSection(
    key: string,
    projectRoot: string,
    update: (section: JsonRecord) => JsonRecord,
): JsonRecord {
    return updateProjectSettingsFileSection(join(getSettingsDir("project", projectRoot), "settings.json"), key, update);
}

function updateProjectSettingsFileSection(
    path: string,
    key: string,
    update: (section: JsonRecord) => JsonRecord,
): JsonRecord {
    return withProjectSettingsFile(path, (path, content) => {
        const settings = parseWritableSettings(content);
        const previous = settings[key];
        const section = previous && typeof previous === "object" && !Array.isArray(previous) ? previous : {};
        const next = update(section);
        if (next === previous) return next;
        settings[key] = next;
        const destination = realpathSync(path);
        accessSync(destination, constants.W_OK);
        replaceTextAtomically(destination, JSON.stringify(settings, null, 2), statSync(destination).mode & 0o777);
        return next;
    });
}

function withProjectSettingsFile<Result>(
    path: string,
    use: (path: string, content: string | undefined) => Result,
): Result {
    refreshNativeSettings();
    ensureSettingsFileForLock(path);

    const release = acquireSettingsLockSyncWithRetry(path);
    try {
        return use(path, readSettingsContent(path));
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

type PersonalModelPreferencesUpdate =
    | Extract<SettingsUpdate, { kind: "model" }>
    | { kind: "set"; key: "defaultModel" | "defaultThinkingLevel"; value: string }
    | { kind: "set"; key: "activeModelPreset"; value: string | null };

/** Commit personal model preferences before refreshing loaded Projects with their overrides intact. */
export async function updatePersonalModelPreferences(update: PersonalModelPreferencesUpdate, projectRoot: string) {
    if (remotePersonalResourcesActive()) {
        await updateRemoteGlobalSetting(update);
        await getSettingsManager(projectRoot).reload();
        return;
    }
    // A queued Pi write can update other fields. Settle it before transforming the
    // persisted settings, and let the owning caller retain its own queued errors.
    await Promise.all(Array.from(projectSettingsManagers.values(), (manager) => manager.flush()));
    applyLaptopGlobalSettingsUpdate(update);
    await Promise.all(Array.from(projectSettingsManagers.values(), (manager) => manager.reload()));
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
