import { modelPreferences } from "@runwield/pi-ai/model-presets";
import type { JsonRecord, JsonValue } from "@runwield/parsing/jsonc";
import { getCustomSetting } from "@runwield/pi-ai/settings";

/** Validated model and generation options for the selected image backend. */
export interface ImageGenerationSettings {
    model: string;
    thinkingLevel?: string;
    temperature?: number;
    enabled?: boolean;
}

/** Model changes replace the old route's options instead of inheriting them. */
function mergeSettings(base: JsonRecord | undefined, next: JsonValue | undefined): JsonRecord | undefined {
    if (next === undefined) return base;
    if (!next || typeof next !== "object" || Array.isArray(next)) {
        throw new Error("imageGeneration must be an object with a model.");
    }
    return next.model !== undefined && next.model !== base?.model ? next : { ...base, ...next };
}

/** The same global, project and active-preset scopes as visionFallback. */
export function resolveImageGenerationSettings(cwd: string): ImageGenerationSettings | undefined {
    const global = getCustomSetting("imageGeneration", "global", cwd);
    const project = getCustomSetting("imageGeneration", "project", cwd);
    const base = mergeSettings(mergeSettings(undefined, global), project);
    const settings = mergeSettings(base, modelPreferences.activeImageGeneration(cwd));
    if (!settings || settings.enabled === false) return undefined;
    if (typeof settings.model !== "string" || !settings.model.trim()) {
        throw new Error("imageGeneration.model must be a provider/model reference.");
    }
    if (settings.enabled !== undefined && typeof settings.enabled !== "boolean") {
        throw new Error("imageGeneration.enabled must be a boolean.");
    }
    if (settings.thinkingLevel !== undefined && typeof settings.thinkingLevel !== "string") {
        throw new Error("imageGeneration.thinkingLevel must be a supported thinking level.");
    }
    if (
        settings.temperature !== undefined &&
        (typeof settings.temperature !== "number" ||
            !Number.isFinite(settings.temperature) ||
            settings.temperature < 0 ||
            settings.temperature > 2)
    ) {
        throw new Error("imageGeneration.temperature must be a finite number between 0 and 2.");
    }
    for (const key of Object.keys(settings)) {
        if (!["model", "thinkingLevel", "temperature", "enabled"].includes(key)) {
            throw new Error(`Unsupported imageGeneration setting: ${key}. Use model, thinkingLevel or temperature.`);
        }
    }
    return { ...settings, model: settings.model.trim() };
}
