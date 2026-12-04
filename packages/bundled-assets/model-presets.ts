import claudeMixed from "./model-presets/claude-mixed.json";
import claudeOpus from "./model-presets/claude-opus.json";
import codexClaude from "./model-presets/codex-claude.json";
import codex from "./model-presets/codex.json";
import opencode from "./model-presets/opencode.json";

/** Static imports make these defaults available in source, server bundles, and stand-alone CLI builds. */
export function readBundledModelPresetDefinitions() {
    return structuredClone({
        "claude-mixed": claudeMixed,
        "claude-opus": claudeOpus,
        codex,
        "codex-claude": codexClaude,
        opencode,
    });
}
