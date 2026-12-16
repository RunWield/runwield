import { openPlanStore } from "@runwield/plan-store";
import { projects } from "@runwield/projects";
import { test } from "node:test";
import { mkdir as fsMkdir, mkdtemp as fsMkdtemp, rm as fsRm, writeFile as fsWriteFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { ok as assert } from "node:assert/strict";
import { assertEquals, assertStringIncludes } from "../../assertions.ts";
import { join } from "node:path";
import { Type } from "typebox";
import { assembleNativeSystemPrompt } from "@runwield/session-runtime/host/native-system-prompt";
import {
    expandPromptTemplate,
    listPromptTemplates,
    listSkills,
    readGlobalAgentMd,
} from "@runwield/session-runtime/native-commands";

import { agentRegistry } from "@runwield/agents";
import { getCustomSetting, setCustomSetting } from "@runwield/pi-ai/settings";
import { withRuntimeCommandFixture } from "../../../apps/cli/cmd/testing/runtime-command-fixture.ts";

import { withProcessGlobalTestLock } from "../../process-global-lock.ts";

test("two project roots keep local catalogs settings and Plans isolated", async () => {
    const alpha = await fsMkdtemp(join(tmpdir(), "runwield-project-alpha-"));
    const beta = await fsMkdtemp(join(tmpdir(), "runwield-project-beta-"));
    try {
        for (const [root, marker] of [
            [alpha, "alpha"],
            [beta, "beta"],
        ]) {
            await fsMkdir(join(root, ".wld", "prompts"), { recursive: true });
            await fsMkdir(join(root, ".wld", "skills", "local-skill"), { recursive: true });
            await fsMkdir(join(root, ".wld", "agents"), { recursive: true });
            await fsMkdir(join(root, "docs", "plans"), { recursive: true });
            await fsWriteFile(
                join(root, ".wld", "prompts", "local-prompt.md"),
                `---\ndescription: "${marker} prompt"\n---\n${marker} prompt body`,
            );
            await fsWriteFile(
                join(root, ".wld", "skills", "local-skill", "SKILL.md"),
                `---\nname: "local-skill"\ndescription: "${marker} skill"\n---\n${marker} skill body`,
            );
            await fsWriteFile(
                join(root, ".wld", "agents", "local-agent.md"),
                `---\nname: "${marker} Agent"\ndescription: "${marker}"\ntools: []\n---\n${marker} agent body`,
            );
            await fsWriteFile(join(root, ".wld", "settings.json"), JSON.stringify({ marker }));
            const { plans } = openPlanStore(await projects.open(root));
            await plans.write({
                name: "same-plan",
                body: `# ${marker} plan`,
                initialSettings: { summary: `${marker} plan` },
            });
        }

        const [alphaPrompts, betaPrompts, alphaSkills, betaSkills, alphaAgents, betaAgents] = await Promise.all([
            listPromptTemplates({ cwd: alpha }),
            listPromptTemplates({ cwd: beta }),
            listSkills({ cwd: alpha }),
            listSkills({ cwd: beta }),
            agentRegistry.list(alpha),
            agentRegistry.list(beta),
        ]);

        assertEquals(alphaPrompts.find((item) => item.name === "local-prompt")?.description, "alpha prompt");
        assertEquals(betaPrompts.find((item) => item.name === "local-prompt")?.description, "beta prompt");
        assertEquals(alphaSkills.find((item) => item.name === "local-skill")?.description, "alpha skill");
        assertEquals(betaSkills.find((item) => item.name === "local-skill")?.description, "beta skill");
        assertEquals(
            alphaAgents.some((item) => item.name === "local-agent"),
            true,
        );
        assertEquals(
            betaAgents.some((item) => item.name === "local-agent"),
            true,
        );
        assertEquals(agentRegistry.displayName("local-agent", alpha), "alpha Agent");
        assertEquals(agentRegistry.displayName("local-agent", beta), "beta Agent");
        assertEquals(getCustomSetting("marker", "project", alpha), "alpha");
        assertEquals(getCustomSetting("marker", "project", beta), "beta");
        assertEquals(
            (await openPlanStore(await projects.open(alpha)).plans.get("same-plan")).initialSettings.summary,
            "alpha plan",
        );
        assertEquals(
            (await openPlanStore(await projects.open(beta)).plans.get("same-plan")).initialSettings.summary,
            "beta plan",
        );
    } finally {
        await fsRm(alpha, { recursive: true });
        await fsRm(beta, { recursive: true });
    }
});

test("listPromptTemplates gives local templates precedence and parses metadata", async () => {
    const projectRoot = await fsMkdtemp(join(tmpdir(), "runwield-prompts-"));
    const projectPromptsDir = join(projectRoot, ".wld", "prompts");
    await fsMkdir(projectPromptsDir, { recursive: true });
    try {
        await fsWriteFile(
            join(projectPromptsDir, "code-review.md"),
            [
                "---",
                'description: "Local review override"',
                'argument-hint: "<diff>"',
                'model: "test/model"',
                'agent: "operator"',
                'thinkingLevel: "low"',
                "---",
                "Local body",
            ].join("\n"),
        );
        await fsWriteFile(join(projectPromptsDir, "coverage-local.md"), "Describe local prompt from body.");
        await fsWriteFile(
            join(projectPromptsDir, "adversarial-tools.md"),
            [
                "---",
                'description: "Adversarial template"',
                "tools:",
                "  - bash",
                "  - user_interview",
                "  - task_completed",
                "---",
                "Template body.",
            ].join("\n"),
        );

        const templates = await listPromptTemplates({ cwd: projectRoot });
        const names = templates.map((template) => template.name);
        const codeReview = templates.find((template) => template.name === "code-review");
        const local = templates.find((template) => template.name === "coverage-local");
        const adversarial = templates.find((template) => template.name === "adversarial-tools");

        assertEquals(names.filter((name) => name === "code-review").length, 1);
        assertEquals(codeReview?.source, "local");
        assertEquals(codeReview?.description, "Local review override");
        assertEquals(codeReview?.argumentHint, "<diff>");
        assertEquals(codeReview?.model, "test/model");
        assertEquals(codeReview?.agent, "operator");
        assertEquals(codeReview?.thinkingLevel, "low");
        assertEquals(local?.description, "Describe local prompt from body.");
        assertEquals(Object.prototype.hasOwnProperty.call(adversarial || {}, "tools"), false);

        const testSeams = templates.find((template) => template.name === "test-seams");
        assert(testSeams);
        assertEquals(testSeams.source, "bundled");
        assertEquals(testSeams.agent, "engineer");
        const audit = await expandPromptTemplate(testSeams.path, "Focus on the payment tests.");
        assertStringIncludes(audit, "Possible test-seam risks");
        assertStringIncludes(audit, "write-tests");
        assertStringIncludes(audit, "When ownership is ambiguous");
        assertStringIncludes(audit, "Focus on the payment tests.");
    } finally {
        await fsRm(projectRoot, { recursive: true });
    }
});

test("listPromptTemplates includes installed package prompts after RunWield prompts", async () => {
    await withRuntimeCommandFixture("runwield-package-prompts-", async ({ projectRoot, homeDir }) => {
        const packageDir = join(homeDir, "installed-prompts");
        const promptPath = join(packageDir, "prompts", "explain.md");
        await fsMkdir(join(packageDir, "prompts"), { recursive: true });
        await fsWriteFile(
            join(packageDir, "package.json"),
            JSON.stringify({
                name: "installed-prompts",
                version: "1.0.0",
                pi: { prompts: ["prompts/explain.md"] },
            }),
        );
        await fsWriteFile(
            promptPath,
            [
                "---",
                'description: "Explain from package"',
                'argument-hint: "<topic>"',
                'model: "test/package-model"',
                "---",
                "Explain package prompt body.",
            ].join("\n"),
        );
        await setCustomSetting("packages", [packageDir], "global", projectRoot);
        const templates = await listPromptTemplates({ cwd: projectRoot });
        const template = templates.find((item) => item.name === "explain");
        assertEquals(template?.source, "package");
        assertEquals(template?.description, "Explain from package");
        assertEquals(template?.argumentHint, "<topic>");
        assertEquals(template?.model, "test/package-model");
        assertEquals(template?.packageSource, packageDir);
        assertEquals(template?.packageBaseDir, packageDir);
    });
});

test("readGlobalAgentMd falls through configured global instruction paths", async () => {
    const home = await fsMkdtemp(join(tmpdir(), "runwield-global-agent-md-"));
    const wldDir = join(home, ".wld");
    const externalDir = join(home, ".agents");
    await fsMkdir(wldDir, { recursive: true });
    await fsMkdir(externalDir, { recursive: true });
    try {
        await fsWriteFile(join(externalDir, "AGENTS.md"), "External instructions");
        assertEquals(await readGlobalAgentMd(home), "External instructions");

        await fsWriteFile(join(wldDir, "AGENTS.md"), "Legacy RunWield instructions");
        assertEquals(await readGlobalAgentMd(home), "Legacy RunWield instructions");

        await fsWriteFile(join(wldDir, "RUNWIELD.md"), "RunWield instructions");
        assertEquals(await readGlobalAgentMd(home), "RunWield instructions");
        assertEquals(await readGlobalAgentMd(home, { includeExternal: false }), "RunWield instructions");
    } finally {
        await fsRm(home, { recursive: true }).catch(() => {});
    }
});

test("assembleNativeSystemPrompt fills tools, instruction files, skills, and bundled paths", async () => {
    await withProcessGlobalTestLock(async () => {
        const tempHome = await fsMkdtemp(join(tmpdir(), "runwield-assemble-prompt-"));
        const projectRoot = await fsMkdtemp(join(tmpdir(), "runwield-assemble-project-"));
        const projectHarnessPath = join(projectRoot, "RUNWIELD.md");
        const skillName = `coverage-skill-${crypto.randomUUID()}`;
        const skillDir = join(projectRoot, ".wld", "skills", skillName);
        const skillPath = join(skillDir, "SKILL.md");

        try {
            await fsMkdir(join(tempHome, ".wld"), { recursive: true });
            await fsWriteFile(join(tempHome, ".wld", "RUNWIELD.md"), "Global prompt context");
            await fsWriteFile(projectHarnessPath, "Project prompt context");
            await fsMkdir(skillDir, { recursive: true });
            await fsWriteFile(
                skillPath,
                [
                    "---",
                    `name: "${skillName}"`,
                    'description: "Available for prompt assembly"',
                    "---",
                    "Use this skill carefully.",
                ].join("\n"),
            );

            const { prompt } = await assembleNativeSystemPrompt({
                agent: {
                    name: "test",
                    displayName: "Test",
                    description: "",
                    model: "",
                    tools: [],
                    systemPrompt: [
                        "Tools:",
                        "{{AVAILABLE_TOOLS}}",
                        "Global:",
                        "{{GLOBAL_AGENTSMD}}",
                        "Project:",
                        "{{PROJECT_AGENTSMD}}",
                        "Memories:",
                        "{{MEMORIES}}",
                        "Skills:",
                        "{{SKILLS}}",
                        "Bundled:",
                        "{{BUNDLED_AGENT_DEFS_DIR}}",
                    ].join("\n"),
                },
                toolNames: ["read", "custom_tool", "unknown_tool"],
                customTools: [
                    {
                        name: "custom_tool",
                        label: "Custom Tool",
                        parameters: Type.Object({}),
                        description: "custom description",
                        promptSnippet: "custom snippet",
                    },
                ],
                cwd: projectRoot,
                homeDir: tempHome,
            });

            assertStringIncludes(prompt, "- read -");
            assertStringIncludes(prompt, "- custom_tool - custom snippet");
            assertStringIncludes(prompt, "- unknown_tool - Built-in tool");
            assertStringIncludes(prompt, "Global prompt context");
            assertStringIncludes(prompt, "Project prompt context");
            assertStringIncludes(prompt, `${skillName} - Available for prompt assembly (read: ${skillPath})`);
            assertStringIncludes(prompt, "agent-definitions");
        } finally {
            await fsRm(tempHome, { recursive: true }).catch(() => {});
            await fsRm(projectRoot, { recursive: true }).catch(() => {});
        }
    });
});
