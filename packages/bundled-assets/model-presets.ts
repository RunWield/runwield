import claudeCodex from "./model-presets/claude-codex.json";
import claudeOpus from "./model-presets/claude-opus.json";
import claude from "./model-presets/claude.json";
import codex from "./model-presets/codex.json";
import geminiCodex from "./model-presets/gemini-codex.json";
import gemini from "./model-presets/gemini.json";
import opencode from "./model-presets/opencode.json";

export const renamedBundledModelPresets = new Map([
    ["codex-claude", "claude-codex"],
    ["claude-mixed", "claude"],
]);

/** Static imports make these defaults available in source, server bundles, and stand-alone CLI builds. */
export function readBundledModelPresetDefinitions() {
    return structuredClone({
        codex,
        "claude-codex": claudeCodex,
        claude,
        "claude-opus": claudeOpus,
        opencode,
        gemini,
        "gemini-codex": geminiCodex,
    });
}
