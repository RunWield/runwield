import { normalizePlanServerUrl } from "@runwield/plans/format";
import { PLAN_SERVER_URL_SETTING_KEY, setCustomSetting, type SettingsScope } from "@runwield/pi-ai/settings";

export async function setDefaultPlanServerUrl(value: string, scope: SettingsScope = "project") {
    await setCustomSetting(PLAN_SERVER_URL_SETTING_KEY, normalizePlanServerUrl(value), scope);
}
