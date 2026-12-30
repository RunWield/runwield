import { parse as parseJsonc } from "@runwield/parsing/jsonc";
import { assertEquals, assertRejects } from "../../assertions.ts";
import { readdirSync } from "node:fs";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { captureForegroundProcess } from "@runwield/resources/process";
import {
    chmod as fsChmod,
    mkdir as fsMkdir,
    mkdtemp as fsMkdtemp,
    readFile as fsReadFile,
    readdir as fsReaddir,
    rm as fsRm,
    writeFile as fsWriteFile,
} from "node:fs/promises";
import { test } from "node:test";
import { tmpdir } from "node:os";
import { ok as assert } from "node:assert/strict";
import { join } from "node:path";
import { withRuntimeCommandFixture } from "../../../apps/cli/cmd/testing/runtime-command-fixture.ts";
import { modelPreferences } from "@runwield/pi-ai/model-presets";
import { RunWieldModelRegistry } from "@runwield/pi-ai/models";
import {
    __resetSettingsForTests,
    getCustomSetting,
    getSettingsManager,
    setCustomSetting,
} from "@runwield/pi-ai/settings";
import { hostedInvocationModel } from "@runwield/session-runtime/host/invocation-model";

test("model request limits prefer Agent overrides to the preset and global limits", async () => {
    await withRuntimeCommandFixture("model-request-limit-", async ({ projectRoot }) => {
        assertEquals(modelPreferences.maxModelRequests(projectRoot, "plan-engineer"), 100);
        await setCustomSetting("maxModelRequests", 120, "global", projectRoot);
        await setCustomSetting("agents", { "plan-engineer": { maxModelRequests: 240 } }, "global", projectRoot);
        await setCustomSetting(
            "modelPresets",
            {
                focused: {
                    maxModelRequests: 180,
                    agents: {
                        "plan-engineer": { maxModelRequests: 300 },
                        guide: { maxModelRequests: 0 },
                        router: { maxModelRequests: -1 },
                    },
                },
                base: { maxModelRequests: 200 },
            },
            "global",
            projectRoot,
        );
        await modelPreferences.selectPersonalPreset(projectRoot, "focused");
        assertEquals(modelPreferences.maxModelRequests(projectRoot, "plan-engineer"), 300);
        assertEquals(modelPreferences.maxModelRequests(projectRoot, "guide"), 0);
        assertEquals(modelPreferences.maxModelRequests(projectRoot, "router"), 180);
        await modelPreferences.selectPersonalPreset(projectRoot, "base");
        assertEquals(modelPreferences.maxModelRequests(projectRoot, "plan-engineer"), 240);
        assertEquals(modelPreferences.maxModelRequests(projectRoot, "guide"), 200);
        await modelPreferences.selectPersonalPreset(projectRoot, null);
        assertEquals(modelPreferences.maxModelRequests(projectRoot, "guide"), 120);
        await setCustomSetting("maxModelRequests", 0, "global", projectRoot);
        assertEquals(modelPreferences.maxModelRequests(projectRoot, "guide"), 0);
        assertEquals(modelPreferences.maxModelRequests(projectRoot, "plan-engineer"), 240);
    });
});

test("CORE-CODEMODE-3: codemode settings resolve each field across preset, Agent, project, and global scopes", async () => {
    await withRuntimeCommandFixture("codemode-precedence-", async ({ projectRoot }) => {
        const settings = () => modelPreferences.codemode(projectRoot, "engineer");
        assertEquals(settings(), { mode: "on", inlineBudget: 3000 });
        await setCustomSetting("codemode", { mode: "off", inlineBudget: 2000 }, "global", projectRoot);
        assertEquals(settings(), { mode: "off", inlineBudget: 2000 });
        await setCustomSetting("codemode", { mode: "invalid", inlineBudget: 1250 }, "project", projectRoot);
        assertEquals(settings(), { mode: "off", inlineBudget: 1250 });
        await setCustomSetting(
            "modelPresets",
            {
                local: { codemode: { mode: "only", inlineBudget: -1 } },
                override: {
                    codemode: { mode: "only", inlineBudget: 500 },
                    agents: { engineer: { codemode: { inlineBudget: 0 } } },
                },
            },
            "project",
            projectRoot,
        );
        await modelPreferences.selectPersonalPreset(projectRoot, "local");
        assertEquals(settings(), { mode: "only", inlineBudget: 1250 });
        await setCustomSetting(
            "agents",
            { engineer: { codemode: { mode: "on", inlineBudget: 250 } } },
            "project",
            projectRoot,
        );
        assertEquals(settings(), { mode: "on", inlineBudget: 250 });
        await modelPreferences.selectPersonalPreset(projectRoot, "override");
        assertEquals(settings(), { mode: "on", inlineBudget: 0 });
        assertEquals(modelPreferences.codemode(projectRoot, "router"), { mode: "only", inlineBudget: 500 });
    });
});

test("bundled presets refresh disposable files and preserve personal settings", async () => {
    await withRuntimeCommandFixture("bundled-presets-", async ({ homeDir, projectRoot, settingsPath }) => {
        const before = await fsReadFile(settingsPath, "utf8");
        const directory = join(homeDir, ".wld", "bundled-model-presets");
        await fsMkdir(directory, { recursive: true });
        await fsWriteFile(join(directory, "codex.json"), "stale");
        await fsWriteFile(join(directory, "retired.json"), "{}");

        const { presets } = modelPreferences.listPresets(projectRoot);
        assertEquals(Object.keys(presets).sort(), [
            "claude",
            "claude-codex",
            "claude-opus",
            "codex",
            "gemini",
            "gemini-codex",
            "opencode",
        ]);
        assertEquals(
            JSON.parse(await fsReadFile(join(directory, "codex.json"), "utf8")),
            JSON.parse(JSON.stringify(presets.codex)),
        );
        assertEquals(
            Array.from(readdirSync(directory, { withFileTypes: true }))
                .map((entry) => entry.name)
                .sort(),
            Object.keys(presets)
                .map((name) => `${name}.json`)
                .sort(),
        );
        assertEquals(await fsReadFile(settingsPath, "utf8"), before);
        assertEquals(getCustomSetting("modelPresets", "global", projectRoot), undefined);

        // Callers and cache edits cannot mutate the bundled source of truth.
        presets.codex.agents = {};
        await fsWriteFile(join(directory, "codex.json"), "{}");
        assertEquals(
            modelPreferences.listPresets(projectRoot).presets.codex.agents?.engineer.model,
            "openai-codex/gpt-6.2-sol",
        );
    });
});

test("every bundled definition file is available in the effective preset catalog", async () => {
    const definitions = new URL("../../../packages/bundled-assets/model-presets/", import.meta.url);
    await withRuntimeCommandFixture("bundled-presets-inventory-", async ({ projectRoot }) => {
        const { presets } = modelPreferences.listPresets(projectRoot);
        const files = (await fsReaddir(definitions)).filter((file) => file.endsWith(".json")).sort();
        assertEquals(
            Object.keys(presets)
                .map((name) => `${name}.json`)
                .sort(),
            files,
        );
        for (const file of files) {
            const expected = JSON.parse(await fsReadFile(new URL(file, definitions), "utf8"));
            assertEquals(JSON.parse(JSON.stringify(presets[file.slice(0, -5)])), expected);
        }
    });
});

test("bundled presets remain usable when the extraction cache cannot be created", async () => {
    await withRuntimeCommandFixture("bundled-presets-no-cache-", async ({ homeDir, projectRoot }) => {
        await fsWriteFile(join(homeDir, ".wld", "bundled-model-presets"), "occupied");
        assertEquals(
            modelPreferences.listPresets(projectRoot).presets["claude-opus"].agents?.router.model,
            "claude-cli/opus",
        );
    });
});

test("preset names layer project over personal over bundled without inheriting replaced presets", async () => {
    await withRuntimeCommandFixture("bundled-presets-layers-", async ({ projectRoot }) => {
        await modelPreferences.selectPersonalPreset(projectRoot, "codex");
        assertEquals(modelPreferences.forAgent(projectRoot, "engineer").model, "openai-codex/gpt-6.2-sol");
        assertEquals(modelPreferences.forAgent(projectRoot, "planner").thinkingLevel, "high");

        await setCustomSetting("agents", { router: { model: "base/router" } }, "global", projectRoot);
        await setCustomSetting(
            "modelPresets",
            {
                codex: { agents: { engineer: { model: "personal/engineer" } } },
                custom: { agents: { engineer: { model: "personal/custom" } } },
            },
            "global",
            projectRoot,
        );
        assertEquals(modelPreferences.forAgent(projectRoot, "engineer").model, "personal/engineer");
        assertEquals(modelPreferences.forAgent(projectRoot, "router").model, "base/router");

        await setCustomSetting(
            "modelPresets",
            {
                codex: { agents: { engineer: { model: "project/engineer" } } },
            },
            "project",
            projectRoot,
        );
        assertEquals(modelPreferences.forAgent(projectRoot, "engineer").model, "project/engineer");
        const { presets } = modelPreferences.listPresets(projectRoot);
        assertEquals(presets.custom.agents?.engineer.model, "personal/custom");
        assertEquals(presets.claude.agents?.router.model, "claude-cli/sonnet");

        await modelPreferences.selectPersonalPreset(projectRoot, null);
        assertEquals(modelPreferences.forAgent(projectRoot, "router").model, "base/router");
        await modelPreferences.selectPersonalPreset(projectRoot, "missing");
        assertEquals(modelPreferences.forAgent(projectRoot, "router").model, "base/router");
    });
});

test("Agent model fields fall back independently to the effective base declarations", async () => {
    await withRuntimeCommandFixture("agent-model-fields-", async ({ projectRoot }) => {
        await setCustomSetting(
            "agents",
            {
                engineer: { model: "personal/model", thinkingLevel: "high", temperature: 0.6 },
                router: { model: "personal/router", thinkingLevel: "low", temperature: 0.2 },
            },
            "global",
            projectRoot,
        );
        await setCustomSetting(
            "agents",
            {
                engineer: { model: "project/model", thinkingLevel: "medium" },
            },
            "project",
            projectRoot,
        );
        await setCustomSetting(
            "modelPresets",
            {
                opted: {
                    agents: {
                        engineer: { model: "", thinkingLevel: "max", temperature: 0 },
                        router: { model: "personal/preset-router", temperature: 2.1 },
                    },
                },
            },
            "global",
            projectRoot,
        );
        await modelPreferences.selectPersonalPreset(projectRoot, "opted");

        assertEquals(modelPreferences.forAgent(projectRoot, "engineer"), {
            model: "project/model",
            thinkingLevel: "max",
            temperature: 0,
        });
        assertEquals(modelPreferences.forAgent(projectRoot, "router"), {
            model: "personal/preset-router",
            thinkingLevel: "low",
            temperature: 0.2,
        });

        await setCustomSetting("activeModelPreset", null, "project", projectRoot);
        assertEquals(modelPreferences.forAgent(projectRoot, "engineer"), {
            model: "project/model",
            thinkingLevel: "medium",
            temperature: undefined,
        });
    });
});

test("malformed preset fields leave valid fields and scoped fallbacks usable", async () => {
    await withRuntimeCommandFixture("partially-invalid-preset-", async ({ projectRoot }) => {
        await setCustomSetting(
            "agents",
            {
                engineer: { model: "personal/model", temperature: 0.3 },
                router: null,
            },
            "global",
            projectRoot,
        );
        await setCustomSetting(
            "modelPresets",
            {
                partial: {
                    description: 123,
                    agents: { router: null, engineer: { model: false, thinkingLevel: "high", temperature: "0.4" } },
                    visionFallback: { model: false },
                },
            },
            "global",
            projectRoot,
        );
        await setCustomSetting("visionFallback", { model: " base/vision " }, "project", projectRoot);
        await modelPreferences.selectPersonalPreset(projectRoot, "partial");
        assertEquals(modelPreferences.listPresets(projectRoot).presets.partial.description, undefined);
        assertEquals(modelPreferences.listPresets(projectRoot).presets.partial.agents?.router, undefined);
        assertEquals(modelPreferences.forAgent(projectRoot, "engineer"), {
            model: "personal/model",
            thinkingLevel: "high",
            temperature: 0.3,
        });
        assertEquals(modelPreferences.visionFallback(projectRoot), "base/vision");
    });
});

test("persisted defaults refresh two loaded Projects and keep their own overrides", async () => {
    await withRuntimeCommandFixture("model-defaults-", async ({ projectRoot, alternateRoot, settingsPath }) => {
        await setCustomSetting("defaultProvider", "project-provider", "project", alternateRoot);
        await setCustomSetting("defaultThinkingLevel", "low", "project", alternateRoot);
        const writer = getSettingsManager(projectRoot);
        const other = getSettingsManager(alternateRoot);
        await modelPreferences.setDefaultModel(projectRoot, "personal-model", "personal-provider");
        await modelPreferences.setDefaultThinkingLevel("high", projectRoot);
        assertEquals(modelPreferences.defaults(projectRoot), {
            model: "personal-model",
            provider: "personal-provider",
            thinkingLevel: "high",
        });
        assertEquals(
            {
                model: other.getDefaultModel(),
                provider: other.getDefaultProvider(),
                level: other.getDefaultThinkingLevel(),
            },
            {
                model: "personal-model",
                provider: "project-provider",
                level: "low",
            },
        );
        assertEquals(other.getGlobalSettings().defaultThinkingLevel, "high");
        assertEquals(writer.getDefaultProvider(), "personal-provider");
        const paired = parseJsonc(await fsReadFile(settingsPath, "utf8"));
        assert(paired && typeof paired === "object" && !Array.isArray(paired));
        assertEquals(
            [paired.defaultModel, paired.defaultProvider, paired.defaultThinkingLevel],
            ["personal-model", "personal-provider", "high"],
        );

        await modelPreferences.setDefaultModel(alternateRoot, "model-only");
        const modelOnly = parseJsonc(await fsReadFile(settingsPath, "utf8"));
        assert(modelOnly && typeof modelOnly === "object" && !Array.isArray(modelOnly));
        assertEquals([modelOnly.defaultModel, modelOnly.defaultProvider], ["model-only", "personal-provider"]);
        assertEquals(writer.getDefaultModel(), "model-only");
        assertEquals(other.getDefaultModel(), "model-only");
        assertEquals(other.getDefaultProvider(), "project-provider");

        __resetSettingsForTests();
        assertEquals(modelPreferences.defaults(projectRoot), {
            model: "model-only",
            provider: "personal-provider",
            thinkingLevel: "high",
        });
        assertEquals(modelPreferences.defaults(alternateRoot), {
            model: "model-only",
            provider: "project-provider",
            thinkingLevel: "low",
        });
        await modelPreferences.setDefaultModel(projectRoot, "explicit-empty-provider", "");
        assertEquals(modelPreferences.defaults(projectRoot).provider, "");
        assertEquals(modelPreferences.defaults(alternateRoot).provider, "project-provider");
    });
});

test("a delayed first-use settings reader preserves a competing writer's committed defaults", async () => {
    await withRuntimeCommandFixture("pi-settings-migration-race-", async ({ homeDir, projectRoot, settingsPath }) => {
        const legacyDirectory = join(homeDir, ".pi", "agent");
        const legacy = join(legacyDirectory, "settings.json");
        await fsMkdir(legacyDirectory, { recursive: true });
        await fsWriteFile(legacy, '{"defaultModel":"legacy","defaultProvider":"legacy","theme":"light"}');
        await fsRm(settingsPath);
        const runner = fileURLToPath(new URL("./testing/settings-migration-race.ts", import.meta.url));
        const result = await captureForegroundProcess(process.execPath, {
            cwd: projectRoot,
            args: ["run", runner, "read", projectRoot, settingsPath, legacy],
        });
        assertEquals(result.code, 0, new TextDecoder().decode(result.stderr));
        assertEquals(parseJsonc(new TextDecoder().decode(result.stdout)), "committed-model");
        assertEquals(parseJsonc(await fsReadFile(settingsPath, "utf8")), {
            defaultModel: "committed-model",
            defaultProvider: "committed-provider",
            theme: "light",
        });
        assertEquals(
            (await fsReaddir(join(homeDir, ".wld"))).filter((entry) => entry.startsWith("settings.json.migration-")),
            [],
        );
    });
});

test("model and provider become durable in the same native settings publication", async () => {
    await withRuntimeCommandFixture("paired-model-defaults-", async ({ projectRoot, settingsPath }) => {
        await fsWriteFile(settingsPath, '{"defaultModel":"old","defaultProvider":"previous","other":true}');
        const writer = fileURLToPath(new URL("./testing/model-settings-transaction.ts", import.meta.url));
        const processResult = await captureForegroundProcess(process.execPath, {
            cwd: projectRoot,
            args: ["run", writer, projectRoot, settingsPath],
        });
        assertEquals(processResult.code, 0, new TextDecoder().decode(processResult.stderr));
        const expected = { defaultModel: "paired-model", defaultProvider: "paired-provider", other: true };
        assertEquals(parseJsonc(new TextDecoder().decode(processResult.stdout)), [expected]);
        assertEquals(parseJsonc(await fsReadFile(settingsPath, "utf8")), expected);
    });
});

test("personal preset selection and clearing reject malformed settings without replacing them", async () => {
    await withRuntimeCommandFixture("model-presets-invalid-", async ({ projectRoot, settingsPath }) => {
        for (const malformed of ['{"modelPresets":', "[]", ""]) {
            await fsWriteFile(settingsPath, malformed);
            await assertRejects(() => modelPreferences.selectPersonalPreset(projectRoot, "codex"), SyntaxError);
            await assertRejects(() => modelPreferences.selectPersonalPreset(projectRoot, null), SyntaxError);
            assertEquals(await fsReadFile(settingsPath, "utf8"), malformed);
        }
    });
});

test("model default updates report malformed settings and preserve the original file and cached values", async () => {
    await withRuntimeCommandFixture("model-defaults-invalid-", async ({ projectRoot, settingsPath }) => {
        const previous = modelPreferences.defaults(projectRoot);
        for (const malformed of ['{"defaultModel":', "[]", ""]) {
            await fsWriteFile(settingsPath, malformed);
            await assertRejects(() => modelPreferences.setDefaultModel(projectRoot, "new", "provider"), SyntaxError);
            await assertRejects(() => modelPreferences.setDefaultThinkingLevel("high", projectRoot), SyntaxError);
            assertEquals(await fsReadFile(settingsPath, "utf8"), malformed);
            assertEquals(modelPreferences.defaults(projectRoot), previous);
        }
    });
});

test(
    "model default updates report denied writes and preserve the original file",
    { skip: process.platform === "win32" || process.getuid?.() === 0 },
    async () => {
        await withRuntimeCommandFixture("model-defaults-denied-", async ({ projectRoot, settingsPath }) => {
            const old = await fsReadFile(settingsPath, "utf8");
            const previous = modelPreferences.defaults(projectRoot);
            await fsChmod(settingsPath, 0o400);
            try {
                await assertRejects(
                    () => modelPreferences.setDefaultModel(projectRoot, "new", "provider"),
                    Error,
                    "EACCES",
                );
                await assertRejects(
                    () => modelPreferences.setDefaultThinkingLevel("high", projectRoot),
                    Error,
                    "EACCES",
                );
                assertEquals(await fsReadFile(settingsPath, "utf8"), old);
                assertEquals(modelPreferences.defaults(projectRoot), previous);
            } finally {
                await fsChmod(settingsPath, 0o600);
            }
        });
    },
);

test("a successful default update leaves unrelated queued Pi errors with their original manager", async () => {
    await withRuntimeCommandFixture("model-defaults-queued-errors-", async ({ projectRoot, alternateRoot }) => {
        const settingsDirectory = join(alternateRoot, ".wld");
        await fsMkdir(settingsDirectory, { recursive: true });
        await fsWriteFile(join(settingsDirectory, "settings.json"), "{");
        const other = getSettingsManager(alternateRoot);
        await fsWriteFile(join(settingsDirectory, "settings.json"), "{}");
        await modelPreferences.setDefaultModel(projectRoot, "new", "provider");
        assertEquals(modelPreferences.defaults(projectRoot).model, "new");
        assert(other.drainErrors().some((error) => error.scope === "project"));
    });
});

test("retired bundled selection never falls back, but personal and project presets named agy still work", async () => {
    await withRuntimeCommandFixture("retired-agy-preset-", async ({ projectRoot }) => {
        const modelRef = "runtime-command-fixture/fixture-model";
        await modelPreferences.selectPersonalPreset(projectRoot, "agy");
        const agent = { name: "engineer" };
        const resolve = async (modelOverride?: string) =>
            (await hostedInvocationModel.select({ projectRoot, agent, agentName: "engineer", modelOverride })).model;
        await assertRejects(() => resolve(), Error, "Change or remove activeModelPreset");
        assertEquals((await resolve(modelRef)).id, "fixture-model");

        await setCustomSetting(
            "modelPresets",
            { agy: { agents: { engineer: { model: modelRef } } } },
            "global",
            projectRoot,
        );
        assertEquals(modelPreferences.forAgent(projectRoot, "engineer").model, modelRef);
        assertEquals((await resolve()).id, "fixture-model");

        await setCustomSetting(
            "modelPresets",
            { agy: { agents: { engineer: { model: "agy-cli/gemini-3.8-flash" } } } },
            "global",
            projectRoot,
        );
        await assertRejects(() => resolve(), Error, "Antigravity (agy-cli) was removed");
        await setCustomSetting(
            "modelPresets",
            { agy: { agents: { engineer: { model: modelRef } } } },
            "project",
            projectRoot,
        );
        assertEquals((await resolve()).id, "fixture-model");
    });
});

test("bundled presets cover shipped roles using registered models from their advertised providers", async () => {
    const providers: Record<string, string[]> = {
        codex: ["openai-codex"],
        opencode: ["opencode"],
        claude: ["claude-cli"],
        "claude-opus": ["claude-cli"],
        "claude-codex": ["openai-codex", "claude-cli"],
        gemini: ["google"],
        "gemini-codex": ["google", "openai-codex"],
    };
    const roles = [
        "architect",
        "engineer",
        "frontend-engineer",
        "guide",
        "ideator",
        "init",
        "operator",
        "plan-engineer",
        "planner",
        "product-planner",
        "reviewer",
        "router",
        "slicer",
    ];
    const directory = await fsMkdtemp(join(tmpdir(), "preset-model-registry-"));
    const registry = new RunWieldModelRegistry({
        configDir: directory,
    });
    try {
        const { presets } = await withRuntimeCommandFixture("bundled-preset-models-", ({ projectRoot }) =>
            Promise.resolve(modelPreferences.listPresets(projectRoot)),
        );
        for (const [name, preset] of Object.entries(presets)) {
            assert(preset.description);
            assertEquals(Object.keys(preset.agents ?? {}).sort(), roles);
            for (const [role, config] of Object.entries(preset.agents ?? {})) {
                assert(config.model && providers[name].includes(config.model.split("/")[0]), `${name}: ${role}`);
                const [provider, model] = config.model.split("/");
                assert(registry.find(provider, model), `${name}: unregistered model ${config.model}`);
                if (name === "claude-opus") assertEquals(config.model, "claude-cli/opus");
            }
        }
    } finally {
        await fsRm(directory, { recursive: true });
    }
});

test("CORE-MODEL-6: renamed bundled selections keep working", async () => {
    await withRuntimeCommandFixture("renamed-presets-", async ({ projectRoot, settingsPath }) => {
        for (const [oldName, newName, model] of [
            ["codex-claude", "claude-codex", "openai-codex/gpt-6.2-sol"],
            ["claude-mixed", "claude", "claude-cli/sonnet"],
        ]) {
            await modelPreferences.selectPersonalPreset(projectRoot, oldName);
            const saved = await fsReadFile(settingsPath, "utf8");
            assertEquals(modelPreferences.listPresets(projectRoot).activeName, newName);
            assertEquals(modelPreferences.forAgent(projectRoot, "engineer").model, model);
            assertEquals(await fsReadFile(settingsPath, "utf8"), saved);
        }
        for (const scope of ["global", "project"] as const) {
            const model = `${scope}/engineer`;
            await setCustomSetting(
                "modelPresets",
                {
                    "claude-mixed": { agents: { engineer: { model } } },
                },
                scope,
                projectRoot,
            );
            assertEquals(modelPreferences.listPresets(projectRoot).activeName, "claude-mixed");
            assertEquals(modelPreferences.forAgent(projectRoot, "engineer").model, model);
        }
    });
});

test("CORE-MODEL-2: OpenAI speed resolves across Agent, preset, and personal settings", async () => {
    await withRuntimeCommandFixture("speed-precedence-", async ({ projectRoot }) => {
        const speed = (agent = "engineer") => modelPreferences.openaiSpeed(projectRoot, agent);
        assertEquals(speed(), "standard");
        await setCustomSetting("openaiSpeed", "turbo", "global", projectRoot);
        await setCustomSetting("openaiSpeed", "ultrafast", "project", projectRoot);
        assertEquals(speed(), "standard");
        await setCustomSetting("openaiSpeed", "fast", "global", projectRoot);
        assertEquals(speed(), "fast");
        await setCustomSetting(
            "modelPresets",
            {
                custom: {
                    openaiSpeed: "ultrafast",
                    agents: { engineer: { openaiSpeed: "fast" }, architect: { openaiSpeed: false } },
                },
            },
            "project",
            projectRoot,
        );
        await modelPreferences.selectPersonalPreset(projectRoot, "custom");
        assertEquals(speed(), "fast");
        assertEquals(speed("router"), "ultrafast");
        assertEquals(speed("architect"), "ultrafast");
        await setCustomSetting(
            "agents",
            {
                engineer: { openaiSpeed: "standard" },
                architect: { openaiSpeed: "standard" },
                router: { openaiSpeed: "invalid" },
            },
            "global",
            projectRoot,
        );
        assertEquals(speed(), "fast");
        assertEquals(speed("architect"), "standard");
        assertEquals(speed("router"), "ultrafast");
        const { presets } = modelPreferences.listPresets(projectRoot);
        assertEquals(presets.custom.openaiSpeed, "ultrafast");
        assertEquals(presets.custom.agents?.engineer.openaiSpeed, "fast");
        assertEquals(presets.custom.agents?.architect.openaiSpeed, undefined);
        await modelPreferences.selectPersonalPreset(projectRoot, null);
        assertEquals(speed(), "standard");
        assertEquals(speed("router"), "fast");
    });
});

test("gemini-codex selects Neon for planning and Codex Sol for execution with clean settings", async () => {
    await withRuntimeCommandFixture("gemini-codex-preset-", async ({ projectRoot }) => {
        await modelPreferences.selectPersonalPreset(projectRoot, "gemini-codex");
        for (const role of ["planner", "product-planner", "architect", "ideator", "slicer"]) {
            const { model, thinkingLevel } = modelPreferences.forAgent(projectRoot, role);
            assertEquals([model, thinkingLevel], ["google/gemini-4-neon", "high"]);
        }
        for (const role of ["engineer", "plan-engineer", "frontend-engineer", "guide", "init"]) {
            const { model, thinkingLevel } = modelPreferences.forAgent(projectRoot, role);
            assertEquals([model, thinkingLevel], ["openai-codex/gpt-6.2-sol", "medium"]);
        }
    });
});
