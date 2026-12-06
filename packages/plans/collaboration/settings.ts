import {
    getMergedCustomSetting,
    PLAN_SERVER_URL_SETTING_KEY,
    setCustomSetting,
    type SettingsScope,
} from "@runwield/pi-ai/settings";
import { getCwd } from "@runwield/resources/home";
import { normalizePlanServerUrl } from "../format.ts";

export function getDefaultPlanServerUrl(projectRoot: string = getCwd()): string | undefined {
    const value = getMergedCustomSetting(PLAN_SERVER_URL_SETTING_KEY, projectRoot);
    return value === undefined ? undefined : normalizePlanServerUrl(value);
}

export async function setDefaultPlanServerUrl(value: string, scope: SettingsScope = "project") {
    await setCustomSetting(PLAN_SERVER_URL_SETTING_KEY, normalizePlanServerUrl(value), scope);
}
