import type { GuidedReviewMode } from "@runwield/workflow/review";
import type { JsonRecord, JsonValue } from "@runwield/parsing/jsonc";
import { normalizePlanServerUrl } from "@runwield/plans/format";
import { getCwd } from "../constants.ts";
import { getBundledModelPresets, type ModelPresetsMap, type ModelPresetVisionFallback } from "./model-presets.ts";
import {
    __resetSettingsForTests as resetSettingsStorage,
    getCustomSetting,
    PLAN_SERVER_URL_SETTING_KEY,
    setCustomSetting as writeCustomSetting,
    setExactProjectCustomSetting as writeExactProjectCustomSetting,
    type SettingsScope,
} from "@runwield/pi-ai/settings";

export interface ArchiveRetentionPolicy {
    retentionDays: number;
    keepLast: number;
}

const mascotEnabledCache: Map<string, boolean> = new Map();

/** Clear cached visibility after settings reloads or writes. */
export function clearMascotEnabledCache() {
    mascotEnabledCache.clear();
}

/** Only a literal false disables the mascot. Reads are cached for animation renders. */
export function isMascotEnabled(projectRoot: string): boolean {
    const cached = mascotEnabledCache.get(projectRoot);
    if (cached !== undefined) return cached;
    const enabled = getMergedCustomSetting("mascot", projectRoot) !== false;
    mascotEnabledCache.set(projectRoot, enabled);
    return enabled;
}

export function __resetSettingsForTests() {
    clearMascotEnabledCache();
    resetSettingsStorage();
}

export async function setCustomSetting(
    key: string,
    value: JsonValue | undefined,
    scope: SettingsScope = "project",
    projectRoot: string = getCwd(),
) {
    clearMascotEnabledCache();
    await writeCustomSetting(key, value, scope, projectRoot);
    clearMascotEnabledCache();
}

export function setExactProjectCustomSetting(key: string, value: JsonValue | undefined, projectRoot: string) {
    clearMascotEnabledCache();
    writeExactProjectCustomSetting(key, value, projectRoot);
}

/**
 * Merged custom key lookup: reads a key from both global and project scopes
 * and returns the value with project scope taking precedence.
 *
 * For object-valued keys (e.g. `agents`, `modelPresets`), project values
 * override global values at the top level. Model presets also include bundled
 * defaults, with a same-name user preset replacing the bundled definition.
 * For scalar keys, project value wins if present.
 * Merged value from global + project scopes, or undefined if neither has it.
 */
export function getMergedCustomSetting(key: string, projectRoot: string = getCwd()): JsonValue | undefined {
    const globalVal = getCustomSetting(key, "global", projectRoot);
    const projectVal = getCustomSetting(key, "project", projectRoot);

    if (key === "modelPresets") {
        return {
            ...getBundledModelPresets(),
            ...(globalVal as JsonRecord),
            ...(projectVal as JsonRecord),
        } as JsonRecord;
    }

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

export function getDefaultPlanServerUrl(projectRoot: string = getCwd()): string | undefined {
    const value = getMergedCustomSetting(PLAN_SERVER_URL_SETTING_KEY, projectRoot);
    if (value === undefined) return undefined;
    return normalizePlanServerUrl(value);
}

export async function setDefaultPlanServerUrl(value: string, scope: SettingsScope = "project") {
    await setCustomSetting(PLAN_SERVER_URL_SETTING_KEY, normalizePlanServerUrl(value), scope);
}

/**
 * Resolve the configured vision fallback model string.
 *
 * Resolution order:
 * 1. Active preset `modelPresets.<activeModelPreset>.visionFallback.model`
 * 2. Top-level `visionFallback.model`
 * 3. Disabled when unset or not a string
 */
export function getResolvedVisionFallbackModelSetting(projectRoot: string): string | undefined {
    const activeModelPreset = getMergedCustomSetting("activeModelPreset", projectRoot) as string | undefined;
    if (activeModelPreset) {
        const modelPresets = getMergedCustomSetting("modelPresets", projectRoot) as ModelPresetsMap | undefined;
        const presetModel = modelPresets?.[activeModelPreset]?.visionFallback?.model;
        if (typeof presetModel === "string" && presetModel.trim()) return presetModel.trim();
    }

    const visionFallback = getMergedCustomSetting("visionFallback", projectRoot) as
        ModelPresetVisionFallback | undefined;
    const model = visionFallback?.model;
    return typeof model === "string" && model.trim() ? model.trim() : undefined;
}

/**
 * Whether merged execution worktrees should be removed after successful merge-back.
 * Defaults to true; set `cleanupMergedWorktrees: false` in global or project
 * settings to keep merged worktree checkouts for inspection.
 */
export function shouldCleanupMergedWorktrees(projectRoot: string): boolean {
    if (!projectRoot) throw new Error("shouldCleanupMergedWorktrees: projectRoot is required");
    return getMergedCustomSetting("cleanupMergedWorktrees", projectRoot) !== false;
}

/**
 * Whether completed top-level Plans should automatically generate or reconcile Work Records.
 * Defaults to true; only a literal nested `workRecords.autoGenerateOnPlanCompletion: false` disables it.
 */
export function shouldAutoGenerateWorkRecordsOnPlanCompletion(projectRoot: string): boolean {
    if (!projectRoot) throw new Error("shouldAutoGenerateWorkRecordsOnPlanCompletion: projectRoot is required");
    const workRecords = getMergedCustomSetting("workRecords", projectRoot);
    if (!workRecords || typeof workRecords !== "object" || Array.isArray(workRecords)) return true;
    return workRecords.autoGenerateOnPlanCompletion !== false;
}

/**
 * Whether standalone Planned Changes merge into their authored target branch.
 * Defaults to false: deliver to a Plan Branch instead.
 */
export function shouldAutoMergePlansIntoTargetBranch(projectRoot: string): boolean {
    if (!projectRoot) throw new Error("shouldAutoMergePlansIntoTargetBranch: projectRoot is required");
    const plans = getMergedCustomSetting("plans", projectRoot);
    return Boolean(
        plans && typeof plans === "object" && !Array.isArray(plans) && plans.autoMergeIntoTargetBranch === true,
    );
}

function validateNonNegativeIntegerSetting(value: JsonValue | undefined, key: string): number {
    const numberValue = typeof value === "string" && value.trim() !== "" ? Number(value) : value;
    if (typeof numberValue !== "number" || !Number.isInteger(numberValue) || numberValue < 0) {
        throw new Error(`${key} must be an integer of zero or more.`);
    }
    return numberValue;
}

/** Resolve archived Plan retention policy from project settings only. */
export function getPlanArchiveRetentionPolicy(projectRoot: string): ArchiveRetentionPolicy {
    if (!projectRoot) throw new Error("getPlanArchiveRetentionPolicy: projectRoot is required");
    const plans = getCustomSetting("plans", "project", projectRoot);
    if (!plans || typeof plans !== "object" || Array.isArray(plans)) {
        return { retentionDays: 14, keepLast: 10 };
    }
    const retentionDays = Object.prototype.hasOwnProperty.call(plans, "archiveRetentionDays")
        ? validateNonNegativeIntegerSetting(plans.archiveRetentionDays, "plans.archiveRetentionDays")
        : 14;
    const keepLast = Object.prototype.hasOwnProperty.call(plans, "archiveKeepLast")
        ? validateNonNegativeIntegerSetting(plans.archiveKeepLast, "plans.archiveKeepLast")
        : 10;
    return { retentionDays, keepLast };
}

/** @param {string} projectRoot */
export function getWorkRecordRetentionPolicy(projectRoot: string) {
    const records = getCustomSetting("workRecords", "project", projectRoot);
    const setting = (key: string, fallback: number) =>
        records && typeof records === "object" && !Array.isArray(records) && Object.hasOwn(records, key)
            ? validateNonNegativeIntegerSetting(records[key], `workRecords.${key}`)
            : fallback;
    return { keepLast: setting("retentionKeepLast", 100), retentionDays: setting("retentionDays", 90) };
}

/** Resolve the optional human code review gate mode. */
export function getCodeReviewMode(projectRoot: string): "none" | "ask" | "always" {
    if (!projectRoot) throw new Error("getCodeReviewMode: projectRoot is required");
    const mode = getMergedCustomSetting("codereview", projectRoot);
    if (mode === undefined) return "ask";
    if (typeof mode !== "string") return "none";

    const normalized = mode.trim().toLowerCase();
    if (normalized === "ask" || normalized === "always") return normalized;
    return "none";
}

/** Resolve the optional Guided Review generation mode. */
export function getGuidedReviewMode(projectRoot: string): GuidedReviewMode {
    if (!projectRoot) throw new Error("getGuidedReviewMode: projectRoot is required");
    const mode = getMergedCustomSetting("guidedReview", projectRoot);
    if (mode === undefined) return "auto";
    if (typeof mode !== "string") return "none";

    const normalized = mode.trim().toLowerCase();
    if (normalized === "none" || normalized === "ask" || normalized === "auto" || normalized === "always") {
        return normalized;
    }
    return "none";
}

/** Internal publication policy, resolved at the executing repository binding.
 * @param {string} projectRoot
 */
export function getDeliveryCopyPolicy(projectRoot: string) {
    const plans = getMergedCustomSetting("plans", projectRoot);
    const records = getMergedCustomSetting("workRecords", projectRoot);
    return {
        plans: Boolean(plans && typeof plans === "object" && !Array.isArray(plans) && plans.deliveryCopies === true),
        workRecords: !(
            records &&
            typeof records === "object" &&
            !Array.isArray(records) &&
            records.deliveryCopies === false
        ),
    };
}

/** Read the execution repository's settings before the owner freezes publication policy. */
export function getExecutionPublicationPolicy(projectRoot: string) {
    return {
        ...getDeliveryCopyPolicy(projectRoot),
        autoGenerateRecords: shouldAutoGenerateWorkRecordsOnPlanCompletion(projectRoot),
    };
}
