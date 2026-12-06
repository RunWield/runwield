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
