import { SETTINGS } from "../../../third_party/plannotator/packages/ui/config/settings.ts";

// Plannotator seeds missing preferences on first use. Set RunWield's default before that read.
SETTINGS.planWidth.defaultValue = "wide";

export { getUIPreferences as getPlanReviewPreferences } from "../../../third_party/plannotator/packages/ui/utils/uiPreferences.ts";
