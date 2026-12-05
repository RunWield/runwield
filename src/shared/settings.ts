import type { GuidedReviewMode } from "@runwield/workflow/review";
import type { JsonValue } from "@runwield/parsing/jsonc";
import { normalizePlanServerUrl } from "@runwield/plans/format";
import { getCwd } from "../constants.ts";
import {
    getCustomSetting,
    getMergedCustomSetting,
    PLAN_SERVER_URL_SETTING_KEY,
    setCustomSetting,
    type SettingsScope,
} from "@runwield/pi-ai/settings";

export interface ArchiveRetentionPolicy {
    retentionDays: number;
    keepLast: number;
}

export function getDefaultPlanServerUrl(projectRoot: string = getCwd()): string | undefined {
    const value = getMergedCustomSetting(PLAN_SERVER_URL_SETTING_KEY, projectRoot);
    if (value === undefined) return undefined;
    return normalizePlanServerUrl(value);
}

export async function setDefaultPlanServerUrl(value: string, scope: SettingsScope = "project") {
    await setCustomSetting(PLAN_SERVER_URL_SETTING_KEY, normalizePlanServerUrl(value), scope);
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
