import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import schema from "../../../../config.schema.json" with { type: "json" };
import { withProcessGlobalTestLock } from "../../../../test-support/process-global-lock.ts";
import {
    __resetSettingsForTests,
    setCustomSetting,
    getCustomSetting,
    getSettingsManager,
} from "@runwield/pi-ai/settings";
import { git } from "../../../../test-support/git-test-fixture.ts";
import { resolveAntigravityRoleSettings } from "@runwield/connect/antigravity-role-settings";
import {
    ATTACHED_HOST_ROLES,
    type AttachedJsonObject,
    type AttachedJsonValue,
} from "@runwield/workflow/attached-operations";
import {
    activateInput,
    EVIDENCE,
    pendingTriage,
    spawnAttachedCli,
    runOperation,
    withProject,
} from "./attached-test-fixture.ts";

async function withSettings(body: (root: string, home: string) => Promise<void>) {
    await withProcessGlobalTestLock(async () => {
        const home = await mkdtemp(join(tmpdir(), "antigravity-role-home-"));
        const previousHome = process.env.HOME;
        process.env.HOME = home;
        __resetSettingsForTests();
        try {
            await withProject((root) => body(root, home));
        } finally {
            if (previousHome === undefined) delete process.env.HOME;
            else process.env.HOME = previousHome;
            __resetSettingsForTests();
            await rm(home, { recursive: true, force: true });
        }
    });
}

async function writeSettings(root: string, roles: AttachedJsonObject) {
    await mkdir(join(root, ".wld"), { recursive: true });
    await writeFile(
        join(root, ".wld/settings.json"),
        `// Personal or project JSONC\n${JSON.stringify({ connect: { antigravity: { roles } } })}\n`,
    );
}

test("settings schema exposes exactly the supported Antigravity roles and single model string", () => {
    const roles = schema.properties.connect.properties.antigravity.properties.roles;
    assert.deepEqual(Object.keys(roles.properties), ATTACHED_HOST_ROLES);
    assert.equal(roles.additionalProperties, false);
    const preferences = schema.$defs.antigravityRolePreferences;
    assert.equal(preferences.additionalProperties, false);
    assert.deepEqual(Object.keys(preferences.properties), ["model"]);
    const model = preferences.properties.model;
    assert.equal(model.type, "string");
    assert.equal(model.default, "inherit");
    assert.equal("enum" in model, false);
    assert(new RegExp(model.pattern).test("Gemini Neon (High)"));
    for (const invalid of [" ", " pro ", "pro ", " pro"]) {
        assert.equal(new RegExp(model.pattern).test(invalid), false, JSON.stringify(invalid));
    }
});

test("all supported Antigravity roles inherit without consulting Core presets", async () => {
    await withSettings(async (root) => {
        await setCustomSetting(
            "agents",
            { planner: { model: "provider/core-model", thinkingLevel: "high" } },
            "project",
            root,
        );
        await setCustomSetting("activeModelPreset", "codex", "project", root);
        await setCustomSetting("modelPresets", { codex: { planner: { model: "provider/preset" } } }, "project", root);
        for (const role of ATTACHED_HOST_ROLES) {
            assert.deepEqual(resolveAntigravityRoleSettings(root, role), {
                host: "antigravity",
                role,
                status: "ready",
                model: "inherit",
            });
        }
    });
});

test("personal and project models resolve per role and explicit inherit resets lookup", async () => {
    await withSettings(async (root, home) => {
        await writeSettings(
            home,
            Object.fromEntries(ATTACHED_HOST_ROLES.map((role) => [role, { model: `personal-${role}` }])),
        );
        await writeSettings(root, {
            engineer: { model: "project-model" },
            router: { model: "inherit" },
        });
        for (const role of ATTACHED_HOST_ROLES) {
            const result = resolveAntigravityRoleSettings(root, role);
            assert.equal(result.status, "ready");
            assert(result.status === "ready");
            assert.equal(
                result.model,
                role === "router" ? "inherit" : role === "engineer" ? "project-model" : `personal-${role}`,
            );
        }
    });
});

const malformed: [string, AttachedJsonValue][] = [
    ["connect", false],
    ["connect.antigravity", { antigravity: [] }],
    ["connect.antigravity.role", { antigravity: { role: {} } }],
    ["connect.antigravity.roles", { antigravity: { roles: "planner" } }],
    ["connect.antigravity.roles.planer", { antigravity: { roles: { planer: { model: "pro" } } } }],
    ["connect.antigravity.roles.planner", { antigravity: { roles: { planner: null } } }],
    [
        "connect.antigravity.roles.planner.thinkingLevel",
        { antigravity: { roles: { planner: { thinkingLevel: "high" } } } },
    ],
    ...["", "  ", " pro ", 5, null, [], {}].map((model): [string, AttachedJsonValue] => [
        "connect.antigravity.roles.planner.model",
        { antigravity: { roles: { planner: { model } } } },
    ]),
];
for (const [index, [field, value]] of malformed.entries()) {
    test(`malformed Antigravity preference ${index + 1} names the settings file and field without falling back`, async () => {
        await withSettings(async (root, home) => {
            await writeSettings(home, { planner: { model: "personal-model" } });
            await setCustomSetting("connect", value, "project", root);
            const result = resolveAntigravityRoleSettings(root, "planner");
            assert.equal(result.status, "invalid");
            assert(result.status === "invalid");
            assert(result.diagnostics[0].includes(join(root, ".wld/settings.json")));
            assert(result.diagnostics[0].includes(field));
            assert.equal("model" in result, false);
        });
    });
}

test("malformed personal settings are diagnosed even when project settings are valid", async () => {
    await withSettings(async (root, home) => {
        await writeSettings(home, { planner: { model: "  " } });
        await writeSettings(root, { planner: { model: "pro" } });
        const result = resolveAntigravityRoleSettings(root, "planner");
        assert.equal(result.status, "invalid");
        assert(result.status === "invalid");
        assert(result.diagnostics[0].includes(join(home, ".wld/settings.json")));
        assert(result.diagnostics[0].includes("connect.antigravity.roles.planner.model"));
    });
});

test("unreadable settings are diagnosed instead of treated as absent", async () => {
    await withSettings(async (root) => {
        await mkdir(join(root, ".wld/settings.json"), { recursive: true });
        const result = resolveAntigravityRoleSettings(root, "router");
        assert.equal(result.status, "invalid");
        assert(result.diagnostics[0].includes(join(root, ".wld/settings.json")));
    });
});

test("Antigravity settings survive custom and SettingsManager writes with unrelated keys preserved", async () => {
    await withSettings(async (root) => {
        const connect = {
            antigravity: { roles: { reviewer: { model: "pro" } } },
            codex: { roles: { reviewer: { model: "native-reviewer", thinkingLevel: "high" } } },
        };
        await setCustomSetting("connect", connect, "project", root);
        const manager = getSettingsManager(root);
        manager.setTheme("light");
        await manager.flush();
        assert.deepEqual(getCustomSetting("connect", "project", root), connect);
    });
});

test("linked execution worktrees read project preferences from the primary checkout", async () => {
    await withSettings(async (root) => {
        const linked = `${root}-execution`;
        await git(root, ["worktree", "add", "-b", "agy-role-settings", linked, "HEAD"]);
        try {
            await writeSettings(root, { engineer: { model: "primary-model" } });
            await writeSettings(linked, { engineer: { model: "stale-worktree-model" } });
            assert.deepEqual(resolveAntigravityRoleSettings(linked, "engineer"), {
                host: "antigravity",
                role: "engineer",
                status: "ready",
                model: "primary-model",
            });
        } finally {
            await git(root, ["worktree", "remove", "--force", linked]);
        }
    });
});

test("fresh processes re-read saved preferences, explicit reset, and removal for the same action", async () => {
    await withSettings(async (root, home) => {
        const evidence = { ...EVIDENCE, host: "antigravity", hostVersion: "v1.0.0" };
        const triage = pendingTriage(await runOperation("activate", root, { ...activateInput(), evidence }));
        await writeSettings(home, { router: { model: "personal-model" } });
        for (const [roles, model] of [
            [{ router: { model: "project-model" } }, "project-model"],
            [{ router: { model: "inherit" } }, "inherit"],
            [{}, "personal-model"],
        ] as const) {
            await writeSettings(root, roles);
            const restored = await spawnAttachedCli("get_instructions", root, { ...triage, evidence });
            assert.equal(restored.code, 0, restored.stderr);
            assert(restored.result.ok && "instructions" in restored.result);
            assert.deepEqual(restored.result.instructions.dispatch, {
                host: "antigravity",
                role: "router",
                status: "ready",
                model,
            });
            assert.equal(restored.result.actionId, triage.actionId);
        }
    });
});
