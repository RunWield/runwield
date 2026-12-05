import type { GuidedReviewMode } from "@runwield/workflow/review";
import { normalizePlanServerUrl } from "@runwield/plans/format";
import { getCwd } from "../constants.ts";
import {
    getMergedCustomSetting,
    PLAN_SERVER_URL_SETTING_KEY,
    setCustomSetting,
    type SettingsScope,
} from "@runwield/pi-ai/settings";

export function getDefaultPlanServerUrl(projectRoot: string = getCwd()): string | undefined {
    const value = getMergedCustomSetting(PLAN_SERVER_URL_SETTING_KEY, projectRoot);
    if (value === undefined) return undefined;
    return normalizePlanServerUrl(value);
}

export async function setDefaultPlanServerUrl(value: string, scope: SettingsScope = "project") {
    await setCustomSetting(PLAN_SERVER_URL_SETTING_KEY, normalizePlanServerUrl(value), scope);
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
