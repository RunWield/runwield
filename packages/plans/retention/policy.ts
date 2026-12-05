import type { JsonValue } from "@runwield/parsing/jsonc";
import { getCustomSetting } from "@runwield/pi-ai/settings";

export type RetentionKind = "plans" | "records";

export interface ArchiveRetentionPolicy {
    retentionDays: number;
    keepLast: number;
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
