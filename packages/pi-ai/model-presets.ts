import { lstatSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { readBundledModelPresetDefinitions } from "@runwield/bundled-assets/model-presets";
import type { JsonRecord, JsonValue } from "@runwield/parsing/jsonc";
import { getCwd, getHomeDir } from "@runwield/resources/home";
import {
    getCustomSetting,
    getSettingsManager,
    setExactProjectCustomSetting,
    updatePersonalModelPreferences,
} from "./settings.ts";

/** Thinking levels accepted by the native settings manager. */
export type ModelThinkingLevel = NonNullable<
    ReturnType<ReturnType<typeof getSettingsManager>["getDefaultThinkingLevel"]>
>;

/** Model declarations that can be set independently for an Agent. */
export interface AgentModelSettings {
    /** Provider/model reference. */
    model?: string;
    /** Thinking level declaration, checked against the selected backend by the Session. */
    thinkingLevel?: string;
    /** Finite sampling temperature between zero and two. */
    temperature?: number;
}

/** One preset as displayed by the settings menu. */
export interface ModelPreset {
    /** Optional description explaining what this preset configures. */
    description?: string;
    /** Declared overrides by Agent name. */
    agents?: Record<string, AgentModelSettings>;
    /** Preset-specific vision model, when declared. */
    visionFallback?: ModelPresetVisionFallback;
    /** Image declaration as entered. The image settings owner applies its validation and merge rules. */
    imageGeneration?: JsonValue;
}

interface ModelPresetVisionFallback {
    /** Provider/model reference for the vision fallback. */
    model: string;
}

/** Effective preset definitions keyed by their configured names. */
export type ModelPresetsMap = Record<string, ModelPreset>;

/** The selected preset name and catalog for a Project. */
export interface ModelPresetSelection {
    /** The configured name, even if its definition is missing. A null value explicitly clears the selection. */
    activeName: string | null | undefined;
    /** Definitions keyed by name. Project replaces personal, which replaces bundled. */
    presets: ModelPresetsMap;
}

/** The settings-only outcome for an Agent lookup. */
export interface ConfiguredAgentModel extends AgentModelSettings {
    /** A retired built-in selection whose name has no user definition. An explicit Session choice can supersede it. */
    retiredPreset?: string;
}

/** Persisted model defaults as seen from a Project. */
export interface ModelDefaults {
    /** Default model ID or reference, as configured. */
    model: string | undefined;
    /** Default provider, as configured. */
    provider: string | undefined;
    /** Default thinking level read by the native settings manager. */
    thinkingLevel: ModelThinkingLevel | undefined;
}

/** Effective model preferences over RunWield's native or authenticated SSH settings. */
export interface ModelPreferences {
    /** Prepare readable copies of bundled presets during onboarding. */
    initialize(): void;
    /** Read the effective catalog and selected name. */
    listPresets(projectRoot: string): ModelPresetSelection;
    /** Set or clear the personal selection. A Project selection still wins. */
    selectPersonalPreset(projectRoot: string, name: string | null): Promise<void>;
    /** Resolve the active preset, then the base declaration, independently for each field. */
    forAgent(projectRoot: string, agentName?: string): ConfiguredAgentModel;
    /** Read the preset vision model, then the top-level scoped vision model. */
    visionFallback(projectRoot: string): string | undefined;
    /** Read the active image declaration for the image settings owner's own validation. */
    activeImageGeneration(projectRoot: string): JsonValue | undefined;
    /** Read the persisted default model, provider, and thinking level. */
    defaults(projectRoot?: string): ModelDefaults;
    /** Persist a personal default model. A supplied provider is written with it and an omitted provider stays as set. */
    setDefaultModel(projectRoot: string, model: string, provider?: string): Promise<void>;
    /** Persist the personal thinking level for future Sessions. */
    setDefaultThinkingLevel(level: ModelThinkingLevel, projectRoot?: string): Promise<void>;
    /** Write captured model settings and disable an inherited preset on a dedicated review checkout. */
    setCheckoutAgent(projectRoot: string, agentName: string, settings: AgentModelSettings): void;
}

const extractedDirectories = new Set<string>();

/** Refresh disposable copies without writing personal settings or preset overrides. */
function initialize(): void {
    const homeDir = getHomeDir();
    if (!homeDir) return;
    const directory = join(homeDir, ".wld", "bundled-model-presets");
    if (extractedDirectories.has(directory)) return;
    const presets = readBundledModelPresetDefinitions();
    try {
        mkdirSync(directory, { recursive: true });
        for (const [name, preset] of Object.entries(presets)) {
            const path = join(directory, `${name}.json`);
            try {
                const stat = lstatSync(path);
                if (stat.isDirectory()) rmSync(path, { recursive: true });
                else if (stat.isSymbolicLink()) rmSync(path);
            } catch (error) {
                if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
            }
            writeFileSync(path, JSON.stringify(preset, null, 4) + "\n");
        }
        for (const entry of readdirSync(directory, { withFileTypes: true })) {
            if (entry.name.endsWith(".json") && !Object.hasOwn(presets, entry.name.slice(0, -5))) {
                rmSync(join(directory, entry.name), { recursive: true });
            }
        }
        extractedDirectories.add(directory);
    } catch {
        // Embedded definitions remain usable when the home cache is unwritable.
    }
}

type ModelSettingKey = "activeModelPreset" | "agents" | "visionFallback";

function asRecord(value: JsonValue | undefined): JsonRecord | undefined {
    if (value && typeof value === "object" && !Array.isArray(value)) return value;
}

/** The project replaces the personal value, or overlays the top-level entries of a record. */
function getScopedModelSetting(key: ModelSettingKey, projectRoot: string): JsonValue | undefined {
    const personal = getCustomSetting(key, "global", projectRoot);
    const project = getCustomSetting(key, "project", projectRoot);
    const personalRecord = asRecord(personal);
    const projectRecord = asRecord(project);
    if (personalRecord && projectRecord) return { ...personalRecord, ...projectRecord };
    return project === undefined ? personal : project;
}

function readPresets(projectRoot: string): JsonRecord {
    const personal = getCustomSetting("modelPresets", "global", projectRoot);
    const project = getCustomSetting("modelPresets", "project", projectRoot);
    initialize();
    return { ...readBundledModelPresetDefinitions(), ...asRecord(personal), ...asRecord(project) };
}

function readActiveName(projectRoot: string): string | null | undefined {
    const activeName = getScopedModelSetting("activeModelPreset", projectRoot);
    if (activeName === null || typeof activeName === "string") return activeName;
}

interface ActivePreset {
    name?: string;
    definition?: JsonRecord;
    retiredName?: string;
}

function readActivePreset(projectRoot: string): ActivePreset {
    const name = readActiveName(projectRoot);
    if (typeof name !== "string") return {};
    const presets = readPresets(projectRoot);
    if (Object.hasOwn(presets, name)) return { name, definition: asRecord(presets[name]) };
    return name === "agy" ? { name, retiredName: name } : { name };
}

function asString(value: JsonValue | undefined): string | undefined {
    return typeof value === "string" ? value : undefined;
}

function asTemperature(value: JsonValue | undefined): number | undefined {
    if (typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 2) return value;
}

function parseAgentSettings(declaration: JsonRecord | undefined): AgentModelSettings {
    return {
        model: asString(declaration?.model),
        thinkingLevel: asString(declaration?.thinkingLevel),
        temperature: asTemperature(declaration?.temperature),
    };
}

function parsePreset(value: JsonValue): ModelPreset {
    const preset = asRecord(value);
    const agents = asRecord(preset?.agents);
    const visionModel = asString(asRecord(preset?.visionFallback)?.model);
    return {
        description: asString(preset?.description),
        agents:
            agents &&
            Object.fromEntries(
                Object.entries(agents).flatMap(([name, declaration]): [string, AgentModelSettings][] => {
                    const agent = asRecord(declaration);
                    return agent ? [[name, parseAgentSettings(agent)]] : [];
                }),
            ),
        visionFallback: visionModel === undefined ? undefined : { model: visionModel },
        imageGeneration: preset?.imageGeneration,
    };
}

function listPresets(projectRoot: string): ModelPresetSelection {
    const activeName = readActiveName(projectRoot);
    const presets = Object.fromEntries(
        Object.entries(readPresets(projectRoot)).map(([name, value]) => [name, parsePreset(value)]),
    );
    return { activeName, presets };
}

function forAgent(projectRoot: string, agentName?: string): ConfiguredAgentModel {
    if (!projectRoot) throw new Error("Model preferences require a Project root.");
    const active = readActivePreset(projectRoot);
    const base = agentName
        ? parseAgentSettings(asRecord(asRecord(getScopedModelSetting("agents", projectRoot))?.[agentName]))
        : {};
    const preset =
        agentName && active.name ? parseAgentSettings(asRecord(asRecord(active.definition?.agents)?.[agentName])) : {};
    return {
        model: preset.model || base.model,
        thinkingLevel: preset.thinkingLevel || base.thinkingLevel,
        temperature: preset.temperature ?? base.temperature,
        ...(active.retiredName ? { retiredPreset: active.retiredName } : {}),
    };
}

function visionFallback(projectRoot: string): string | undefined {
    const active = readActivePreset(projectRoot);
    const presetModel = active.name && asString(asRecord(active.definition?.visionFallback)?.model)?.trim();
    if (presetModel) return presetModel;
    return asString(asRecord(getScopedModelSetting("visionFallback", projectRoot))?.model)?.trim() || undefined;
}

async function selectPersonalPreset(projectRoot: string, name: string | null): Promise<void> {
    await updatePersonalModelPreferences({ kind: "set", key: "activeModelPreset", value: name }, projectRoot);
}

function setCheckoutAgent(projectRoot: string, agentName: string, settings: AgentModelSettings): void {
    const { model, thinkingLevel, temperature } = settings;
    setExactProjectCustomSetting("activeModelPreset", "", projectRoot);
    setExactProjectCustomSetting(
        "agents",
        {
            [agentName]: {
                ...(model === undefined ? {} : { model }),
                ...(thinkingLevel === undefined ? {} : { thinkingLevel }),
                ...(temperature === undefined ? {} : { temperature }),
            },
        },
        projectRoot,
    );
}

function defaults(projectRoot: string = getCwd()): ModelDefaults {
    const settings = getSettingsManager(projectRoot);
    return {
        model: asString(settings.getDefaultModel()),
        provider: asString(settings.getDefaultProvider()),
        thinkingLevel: settings.getDefaultThinkingLevel(),
    };
}

async function setDefaultModel(projectRoot: string, model: string, provider?: string): Promise<void> {
    await updatePersonalModelPreferences(
        provider === undefined
            ? { kind: "set", key: "defaultModel", value: model }
            : { kind: "model", model, provider },
        projectRoot,
    );
}

async function setDefaultThinkingLevel(level: ModelThinkingLevel, projectRoot: string = getCwd()): Promise<void> {
    await updatePersonalModelPreferences({ kind: "set", key: "defaultThinkingLevel", value: level }, projectRoot);
}

export const modelPreferences: ModelPreferences = {
    initialize,
    listPresets,
    selectPersonalPreset,
    forAgent,
    visionFallback,
    activeImageGeneration(projectRoot) {
        return readActivePreset(projectRoot).definition?.imageGeneration;
    },
    defaults,
    setDefaultModel,
    setDefaultThinkingLevel,
    setCheckoutAgent,
};
