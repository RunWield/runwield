import { nativePiSessionEvents } from "@runwield/session-runtime/host/native-session-events";
import { projects } from "@runwield/projects";
import { ok as assert } from "node:assert/strict";
import { getCwd } from "@runwield/resources/home";
import process from "node:process";
import { Type } from "typebox";
import {
    chmod as fsChmod,
    mkdir as fsMkdir,
    mkdtemp as fsMkdtemp,
    readFile as fsReadFile,
    rm as fsRm,
    writeFile as fsWriteFile,
} from "node:fs/promises";
import { test } from "node:test";
import { tmpdir } from "node:os";
import { assertEquals, assertRejects, assertStringIncludes } from "../../assertions.ts";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import {
    AgentSession,
    SessionManager,
    type ProviderModelConfig,
    type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { join } from "node:path";
import { agentRegistry } from "@runwield/agents";
import { withRuntimeCommandFixture } from "../../../apps/cli/cmd/testing/runtime-command-fixture.ts";
import {
    buildAgentSession,
    ensureRootAgentSession,
    runNonInteractiveAgentPrompt,
    runRootTurn,
} from "@runwield/session-runtime/host/native-session";
import { runIsolatedAgentSession, runPrompt } from "@runwield/session-runtime/host/native-agent-turns";
import { assembleNativeSystemPrompt } from "@runwield/session-runtime/host/native-system-prompt";
import { readGlobalAgentMd } from "@runwield/session-runtime/native-commands";
import { HostedSession } from "@runwield/session-runtime/host";
import { readRequestAttemptEntries } from "@runwield/session-runtime/request-attempts";
import { RuntimeEventTypes, type ImageAttachment } from "@runwield/session-runtime/events";
import { getRunWieldSessionDir } from "@runwield/session-runtime/persistence/host";
import { RunawayLoopGuardStoppedError } from "@runwield/session-runtime/host/native-request-guards";
import { estimateContextTextTokens } from "@runwield/session-runtime/transcript";
import { openNativeMemory } from "@runwield/session-runtime/host/memory";
import { defineCommittedGitFixture, git } from "../../git-test-fixture.ts";

import { withProcessGlobalTestLock } from "../../process-global-lock.ts";

const { primary: primaryAgentIds } = agentRegistry.ids;

type PromptTest = () => void | Promise<void>;

type FixtureModel = Pick<ProviderModelConfig, "input">;

interface FixtureProvider {
    models: FixtureModel[];
}

interface FixtureModelConfig {
    providers: Record<string, FixtureProvider>;
}

function sessionPromptTest(name: string, fn: PromptTest) {
    test(name, () => withProcessGlobalTestLock(async () => await fn()));
}

const promptGitFixture = defineCommittedGitFixture();

sessionPromptTest("assembleNativeSystemPrompt includes project-state context only when provided", async () => {
    const agentDef = {
        name: "test",
        displayName: "Test",
        description: "Test agent",
        model: "",
        tools: [],
        systemPrompt:
            "## Project Context\n\n{{PROJECT_STATE_CONTEXT}}\n{{PROJECT_AGENTSMD}}\n\n{{AVAILABLE_TOOLS}}\n{{GLOBAL_AGENTSMD}}\n{{MEMORIES}}\n{{SKILLS}}\n{{IMAGE_ATTACHMENTS_SECTION}}\n{{BUNDLED_AGENT_DEFS_DIR}}",
    };

    const { prompt: withoutContext } = await assembleNativeSystemPrompt({
        agent: agentDef,
        toolNames: [],
        customTools: [],
        cwd: getCwd(),
    });
    const { prompt: withContext } = await assembleNativeSystemPrompt({
        agent: agentDef,
        toolNames: [],
        customTools: [],
        cwd: getCwd(),
        projectStateContext: "Greenfield note.",
    });

    assertEquals(withoutContext.includes("### Project State"), false);
    assertStringIncludes(withContext, "### Project State\n\nGreenfield note.");
});

sessionPromptTest("assembleNativeSystemPrompt includes the Session naming reminder only while unnamed", async () => {
    const projectRoot = await fsMkdtemp(join(tmpdir(), "runwield-prompt-session-name-"));
    try {
        const reminder = "If this Session is unnamed, call `set_session_name` early with a short descriptive name.";
        const agentDef = await agentRegistry.get(primaryAgentIds.GUIDE, projectRoot);
        const sessionManager = SessionManager.inMemory(projectRoot);

        const { prompt: unnamed } = await assembleNativeSystemPrompt({
            agent: agentDef,
            toolNames: agentDef.tools,
            customTools: [],
            cwd: projectRoot,
            sessionManager,
        });

        sessionManager.appendSessionInfo("router supplied name");
        const { prompt: named } = await assembleNativeSystemPrompt({
            agent: agentDef,
            toolNames: agentDef.tools,
            customTools: [],
            cwd: projectRoot,
            sessionManager,
        });

        assertStringIncludes(unnamed, reminder);
        assertStringIncludes(unnamed, "set_session_name");
        assertEquals(named.includes(reminder), false);
        assertEquals(named.includes("{{SESSION_NAME_REMINDER}}"), false);
    } finally {
        await fsRm(projectRoot, { recursive: true }).catch(() => {});
    }
});

sessionPromptTest("assembleNativeSystemPrompt suppresses the Session naming reminder for sanitized names", async () => {
    const projectRoot = await fsMkdtemp(join(tmpdir(), "runwield-prompt-sanitized-session-name-"));
    try {
        const reminder = "If this Session is unnamed, call `set_session_name` early with a short descriptive name.";
        const agentDef = await agentRegistry.get(primaryAgentIds.GUIDE, projectRoot);
        const sessionManager = SessionManager.inMemory(projectRoot);
        sessionManager.appendSessionInfo("  router\n\tsupplied name  ");

        const { prompt } = await assembleNativeSystemPrompt({
            agent: agentDef,
            toolNames: agentDef.tools,
            customTools: [],
            cwd: projectRoot,
            sessionManager,
        });

        assertEquals(prompt.includes(reminder), false);
        assertEquals(prompt.includes("{{SESSION_NAME_REMINDER}}"), false);
    } finally {
        await fsRm(projectRoot, { recursive: true }).catch(() => {});
    }
});

sessionPromptTest("assembleNativeSystemPrompt includes the Git branch for a clean Project", async () => {
    const projectRoot = await promptGitFixture.checkout({ prefix: "runwield-prompt-git-clean-" });
    try {
        const { prompt } = await assembleNativeSystemPrompt({
            agent: {
                name: "test",
                displayName: "Test",
                description: "Test agent",
                model: "",
                tools: [],
                systemPrompt: "{{PROJECT_STATE_CONTEXT}}",
            },
            toolNames: [],
            customTools: [],
            cwd: projectRoot,
        });

        assertStringIncludes(prompt, "### Git\n\n## main");
    } finally {
        await fsRm(projectRoot, { recursive: true }).catch(() => {});
    }
});

sessionPromptTest("assembleNativeSystemPrompt includes the active branch after a Git checkout", async () => {
    const projectRoot = await promptGitFixture.checkout({ prefix: "runwield-prompt-git-dirty-" });
    try {
        await fsWriteFile(join(projectRoot, "dirty.txt"), "changed\n");
        await git(projectRoot, ["checkout", "-b", "feature/git-prompt-state"]);

        const { prompt } = await assembleNativeSystemPrompt({
            agent: {
                name: "test",
                displayName: "Test",
                description: "Test agent",
                model: "",
                tools: [],
                systemPrompt: "{{PROJECT_STATE_CONTEXT}}",
            },
            toolNames: [],
            customTools: [],
            cwd: projectRoot,
        });

        assertStringIncludes(prompt, "### Git\n\n## feature/git-prompt-state");
    } finally {
        await fsRm(projectRoot, { recursive: true }).catch(() => {});
    }
});

sessionPromptTest("assembleNativeSystemPrompt omits Git state outside Git projects", async () => {
    const projectRoot = await fsMkdtemp(join(tmpdir(), "runwield-prompt-non-git-"));
    try {
        const { prompt } = await assembleNativeSystemPrompt({
            agent: {
                name: "test",
                displayName: "Test",
                description: "Test agent",
                model: "",
                tools: [],
                systemPrompt: "{{PROJECT_STATE_CONTEXT}}",
            },
            toolNames: [],
            customTools: [],
            cwd: projectRoot,
        });

        assertEquals(prompt.includes("### Git State"), false);
    } finally {
        await fsRm(projectRoot, { recursive: true }).catch(() => {});
    }
});

sessionPromptTest("assembleNativeSystemPrompt attributes resident context", async () => {
    const tempHome = await fsMkdtemp(join(tmpdir(), "runwield-context-home-"));
    const projectRoot = await fsMkdtemp(join(tmpdir(), "runwield-context-project-"));
    const localSkillDir = join(projectRoot, ".wld", "skills", "visible-skill");
    const hiddenSkillDir = join(projectRoot, ".wld", "skills", "hidden-skill");
    try {
        await fsMkdir(join(tempHome, ".wld"), { recursive: true });
        await fsWriteFile(join(tempHome, ".wld", "RUNWIELD.md"), "Global context instructions");
        await fsWriteFile(join(projectRoot, "RUNWIELD.md"), "Project context instructions");
        await fsMkdir(localSkillDir, { recursive: true });
        await fsWriteFile(
            join(localSkillDir, "SKILL.md"),
            ["---", "name: visible-skill", "description: Visible skill", "---", "Full skill body"].join("\n"),
        );
        await fsMkdir(hiddenSkillDir, { recursive: true });
        await fsWriteFile(
            join(hiddenSkillDir, "SKILL.md"),
            [
                "---",
                "name: hidden-skill",
                "description: Hidden skill",
                "disable-model-invocation: true",
                "---",
                "Hidden body",
            ].join("\n"),
        );

        const { prompt, projection } = await assembleNativeSystemPrompt({
            agent: {
                name: "test",
                displayName: "Test",
                description: "Test agent",
                model: "",
                tools: [],
                systemPrompt:
                    "Agent instructions {{AVAILABLE_TOOLS}} {{GLOBAL_AGENTSMD}} {{PROJECT_AGENTSMD}} {{MEMORIES}} {{SKILLS}} {{PROJECT_STATE_CONTEXT}} {{IMAGE_ATTACHMENTS_SECTION}} {{BUNDLED_AGENT_DEFS_DIR}}",
            },
            toolNames: ["read", "custom_tool"],
            customTools: [
                {
                    name: "custom_tool",
                    label: "Custom Tool",
                    description: "Custom tool with schema",
                    promptSnippet: "custom_tool(value): use schema-backed custom tool",
                    parameters: Type.Object({
                        value: Type.String({ description: "Important schema-only value details" }),
                    }),
                },
            ],
            cwd: projectRoot,
            projectStateContext: "Runtime project state",
            homeDir: tempHome,
        });

        assertStringIncludes(prompt, "Global context instructions");
        assertStringIncludes(prompt, "Project context instructions");
        assertStringIncludes(prompt, "Runtime project state");
        assertStringIncludes(prompt, "visible-skill");
        assertEquals(prompt.includes("hidden-skill"), false);
        assertEquals(
            projection.instructionFiles.map((file) => file.source),
            ["home", "local"],
        );
        assertEquals(
            projection.skills.some((skill) => skill.name === "visible-skill"),
            true,
        );
        assertEquals(
            projection.skills.some((skill) => skill.name === "hidden-skill"),
            false,
        );
        const customToolItem = projection.categories
            .find((category) => category.id === "tools")
            ?.items?.find((item) => item.name === "custom_tool");
        assertEquals(typeof customToolItem?.tokens, "number");
        assertEquals(
            (customToolItem?.tokens || 0) >
                Math.ceil("- custom_tool - custom_tool(value): use schema-backed custom tool".length / 4),
            true,
        );
        assertEquals(
            projection.categories.some((category) => category.id === "project_state" && category.tokens > 0),
            true,
        );
        assertEquals(
            projection.categories.some((category) => category.id === "tools" && category.tokens > 0),
            true,
        );
    } finally {
        await fsRm(tempHome, { recursive: true }).catch(() => {});
        await fsRm(projectRoot, { recursive: true }).catch(() => {});
    }
});

sessionPromptTest("native prompt preserves effective tool order, schemas, and private attribution", async () => {
    const schema = Type.Object({ value: Type.String({ description: "private schema" }) });
    const shared = { description: "private shared sibling schema" };
    const parameters = Object.assign(schema, {
        first: shared,
        second: shared,
        cycle: schema,
        method: () => "private function",
    });
    const customRead = {
        name: "read",
        label: "Project Reader",
        description: "Read from the project",
        promptSnippet: "Use the project reader",
        promptGuidelines: ["Keep relative paths", "Read only what you need"],
        parameters,
        execute: () => {
            throw new Error("Prompt projection must not execute a tool");
        },
    };
    const customMemory = {
        name: "memory",
        label: "Project Memory",
        description: "Use the project collection",
        promptSnippet: "Use project Memory metadata",
        promptGuidelines: ["Prefer Project keywords"],
        parameters: Type.Object({ keyword: Type.String() }),
    };
    const { prompt, projection, effectiveToolDefinitions } = await assembleNativeSystemPrompt({
        agent: {
            name: "test",
            displayName: "Test",
            description: "",
            model: "",
            tools: [],
            systemPrompt: "Tools:\n{{AVAILABLE_TOOLS}}",
        },
        toolNames: ["missing", "read", "memory"],
        customTools: [customRead, customMemory],
        cwd: getCwd(),
    });

    const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    assertEquals(
        prompt,
        [
            "Tools:",
            "- missing - Built-in tool",
            "- read - Use the project reader",
            "- memory - Use project Memory metadata",
            `Timezone: ${timezone}`,
        ].join("\n"),
    );
    assertEquals(
        effectiveToolDefinitions.map((tool) => tool.name),
        ["read", "memory"],
    );
    assert(effectiveToolDefinitions[0].parameters === parameters);
    assertEquals(effectiveToolDefinitions[1], customMemory);
    assert(effectiveToolDefinitions[1].parameters === customMemory.parameters);
    assertEquals("execute" in effectiveToolDefinitions[0], false);

    const toolCategory = projection.categories.find((category) => category.id === "tools");
    const schemaText =
        '{"type":"object","properties":{"value":{"description":"private schema","type":"string"}},"required":["value"],' +
        '"first":{"description":"private shared sibling schema"},"second":"[Circular]","cycle":"[Circular]"}';
    const readTokens = estimateContextTextTokens(
        [
            "Tool: read",
            "Label: Project Reader",
            "Description: Read from the project",
            "Prompt snippet: Use the project reader",
            "Prompt guidelines: Keep relative paths\n- Read only what you need",
            `Parameters schema: ${schemaText}`,
        ].join("\n"),
    );
    assertEquals(
        toolCategory?.items?.map((item) => item.name),
        ["missing", "read", "memory"],
    );
    assertEquals(toolCategory?.items?.[1], { label: "read", name: "read", tokens: readTokens });
    const memoryTokens = estimateContextTextTokens(
        [
            "Tool: memory",
            "Label: Project Memory",
            "Description: Use the project collection",
            "Prompt snippet: Use project Memory metadata",
            "Prompt guidelines: Prefer Project keywords",
            `Parameters schema: ${JSON.stringify(customMemory.parameters)}`,
        ].join("\n"),
    );
    assertEquals(toolCategory?.items?.[2], { label: "memory", name: "memory", tokens: memoryTokens });
    assertEquals(JSON.stringify(projection).includes("private schema"), false);
    assertEquals(JSON.stringify(projection).includes("Use the project reader"), false);
});

sessionPromptTest("core memories stored from the checkout are injected into its worktree prompt", async () => {
    const projectRoot = await promptGitFixture.checkout();
    const worktreeParent = await fsMkdtemp(join(tmpdir(), "runwield-memory-worktree-"));
    const worktree = join(worktreeParent, "feature");
    const fakeBin = join(projectRoot, "fake-bin");
    const commandLog = join(projectRoot, "mnemoteca-command.log");
    const memoryFile = join(projectRoot, "fixture-memory.txt");
    const previousPath = process.env["PATH"];
    const pathSeparator = process.platform === "win32" ? ";" : ":";
    try {
        await git(projectRoot, ["worktree", "add", "-b", "memory-feature", worktree]);
        const { id: projectId } = await projects.open(projectRoot);
        const linked = await projects.open(worktree);
        assertEquals(linked.id, projectId);
        await fsMkdir(fakeBin);
        const executable = join(fakeBin, "mnemoteca");
        await fsWriteFile(
            executable,
            `#!/usr/bin/env bash
set -euo pipefail
printf 'args=%s\n' "$*" >> '${commandLog}'
[[ "$2" == '--name' && "$3" == '${projectId}' ]] || exit 64
case "$1" in
  init) ;;
  add) printf '%s\n' "\${@: -1}" > '${memoryFile}' ;;
  list) [[ "$*" == 'list --name ${projectId} -t core -f plain' ]] || exit 64
        cat '${memoryFile}' ;;
  *) exit 64 ;;
esac
`,
        );
        await fsChmod(executable, 0o755);
        process.env["PATH"] = previousPath ? `${fakeBin}${pathSeparator}${previousPath}` : fakeBin;
        const memoryTool = openNativeMemory({ cwd: projectRoot });
        await memoryTool.execute(
            { action: "store", content: "Core memory from Mnemoteca\nSecond core memory", core: true },
            new AbortController().signal,
        );

        const { prompt, projection } = await assembleNativeSystemPrompt({
            agent: {
                name: "test",
                displayName: "Test",
                description: "Test agent",
                model: "",
                tools: [],
                systemPrompt: "Agent instructions {{MEMORIES}}",
            },
            toolNames: [],
            customTools: [],
            cwd: worktree,
        });

        assertStringIncludes(prompt, "Core memory from Mnemoteca");
        assertStringIncludes(prompt, "Second core memory");
        assertStringIncludes(await fsReadFile(commandLog, "utf8"), `args=list --name ${projectId} -t core -f plain\n`);
        const coreMemoryItem = projection.categories.find((category) => category.id === "core_memories")?.items?.[0];
        assertEquals(coreMemoryItem?.source, "mnemoteca");
        assertEquals(coreMemoryItem?.label, "Core Memories");

        const calls = await fsReadFile(commandLog, "utf8");
        const base = {
            name: "test",
            displayName: "Test",
            description: "",
            model: "",
            tools: [],
        };
        const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
        const omitted = await assembleNativeSystemPrompt({
            agent: { ...base, systemPrompt: "Agent instructions" },
            toolNames: [],
            customTools: [],
            cwd: worktree,
        });
        const bounded = await assembleNativeSystemPrompt({
            agent: { ...base, systemPrompt: "Agent instructions {{MEMORIES}}:{{MEMORIES}}" },
            toolNames: [],
            customTools: [],
            cwd: worktree,
            mode: "bounded-remote",
        });
        assertEquals(omitted.prompt, `Agent instructions\nTimezone: ${timezone}`);
        assertEquals(bounded.prompt, `Agent instructions :\nTimezone: ${timezone}`);
        assertEquals(await fsReadFile(commandLog, "utf8"), calls);
        assertEquals(
            bounded.projection.categories.some((category) => category.id === "core_memories"),
            false,
        );
    } finally {
        if (previousPath === undefined) delete process.env["PATH"];
        else process.env["PATH"] = previousPath;
        await fsRm(worktreeParent, { recursive: true }).catch(() => {});
        await fsRm(projectRoot, { recursive: true }).catch(() => {});
    }
});

sessionPromptTest("assembleNativeSystemPrompt excludes omitted placeholder context", async () => {
    const originalHome = process.env["HOME"];
    const tempHome = await fsMkdtemp(join(tmpdir(), "runwield-context-home-"));
    const projectRoot = await fsMkdtemp(join(tmpdir(), "runwield-context-project-"));
    const localSkillDir = join(projectRoot, ".wld", "skills", "visible-skill");
    try {
        process.env["HOME"] = tempHome;
        await fsMkdir(join(tempHome, ".wld"), { recursive: true });
        await fsWriteFile(join(tempHome, ".wld", "RUNWIELD.md"), "Global context instructions");
        await fsWriteFile(join(projectRoot, "RUNWIELD.md"), "Project context instructions");
        await fsMkdir(localSkillDir, { recursive: true });
        await fsWriteFile(
            join(localSkillDir, "SKILL.md"),
            ["---", "name: visible-skill", "description: Visible skill", "---", "Full skill body"].join("\n"),
        );

        const { prompt, projection } = await assembleNativeSystemPrompt({
            agent: {
                name: "test",
                displayName: "Test",
                description: "Test agent",
                model: "",
                tools: [],
                systemPrompt: "Bare agent instructions.",
            },
            toolNames: ["see_image"],
            customTools: [],
            cwd: projectRoot,
            projectStateContext: "Runtime project state",
        });

        assertEquals(prompt.includes("Global context instructions"), false);
        assertEquals(prompt.includes("Project context instructions"), false);
        assertEquals(prompt.includes("Runtime project state"), false);
        assertEquals(prompt.includes("visible-skill"), false);
        assertEquals(prompt.includes("Image Attachments"), false);
        assertEquals(projection.instructionFiles, []);
        assertEquals(projection.skills, []);
        assertEquals(
            projection.categories.some((category) => category.id === "project_state"),
            false,
        );
        assertEquals(
            projection.categories.some((category) => category.id === "skill_catalog"),
            false,
        );
        const agentItem = projection.categories.find((category) => category.id === "agent_instructions")?.items?.[0];
        const timezoneLine = `Timezone: ${Intl.DateTimeFormat().resolvedOptions().timeZone}`;
        assertEquals(
            agentItem?.tokens,
            estimateContextTextTokens(["Bare agent instructions.", timezoneLine].join("\n")),
        );
    } finally {
        if (originalHome === undefined) delete process.env["HOME"];
        else process.env["HOME"] = originalHome;
        await fsRm(tempHome, { recursive: true }).catch(() => {});
        await fsRm(projectRoot, { recursive: true }).catch(() => {});
    }
});

sessionPromptTest("readGlobalAgentMd falls back from ~/.wld/RUNWIELD.md to ~/.wld/AGENTS.md", async () => {
    const tempHome = await fsMkdtemp(join(tmpdir(), "runwield-agents-md-"));

    try {
        await fsMkdir(join(tempHome, ".wld"), { recursive: true });
        await fsWriteFile(join(tempHome, ".wld", "AGENTS.md"), "Global AGENTS fallback");

        const prompt = await readGlobalAgentMd(tempHome);

        assertEquals(prompt, "Global AGENTS fallback");
    } finally {
        await fsRm(tempHome, { recursive: true });
    }
});

sessionPromptTest("readGlobalAgentMd falls back to ~/.agents/AGENTS.md by default", async () => {
    const tempHome = await fsMkdtemp(join(tmpdir(), "runwield-agents-md-"));

    try {
        await fsMkdir(join(tempHome, ".agents"), { recursive: true });
        await fsWriteFile(join(tempHome, ".agents", "AGENTS.md"), "External AGENTS fallback");

        const prompt = await readGlobalAgentMd(tempHome);

        assertEquals(prompt, "External AGENTS fallback");
    } finally {
        await fsRm(tempHome, { recursive: true });
    }
});

sessionPromptTest("readGlobalAgentMd can disable ~/.agents/AGENTS.md fallback", async () => {
    const tempHome = await fsMkdtemp(join(tmpdir(), "runwield-agents-md-"));

    try {
        await fsMkdir(join(tempHome, ".agents"), { recursive: true });
        await fsWriteFile(join(tempHome, ".agents", "AGENTS.md"), "External AGENTS fallback");

        const prompt = await readGlobalAgentMd(tempHome, { includeExternal: false });

        assertEquals(prompt, "");
    } finally {
        await fsRm(tempHome, { recursive: true });
    }
});

test("runPrompt compacts Engineer before Pi's configured threshold", async () => {
    await withRuntimeCommandFixture(
        "runprompt-engineer-threshold-",
        async (fixture) => {
            const observations: string[] = [];
            await fsMkdir(join(fixture.projectRoot, ".wld"), { recursive: true });
            await fsWriteFile(
                join(fixture.projectRoot, ".wld/settings.json"),
                JSON.stringify({ compaction: { enabled: true, reserveTokens: 10, keepRecentTokens: 10 } }),
            );
            fixture.setModelResponseFactories([
                (context) => {
                    const isRequest = JSON.stringify(context.messages).includes("next task");
                    if (isRequest) observations.push("prompt");
                    return fauxAssistantMessage(
                        fauxText(isRequest ? "The request completed." : "The conversation was compacted."),
                    );
                },
                (context) => {
                    const isRequest = JSON.stringify(context.messages).includes("next task");
                    if (isRequest) observations.push("prompt");
                    return fauxAssistantMessage(
                        fauxText(isRequest ? "The request completed." : "The conversation was compacted."),
                    );
                },
                (context) => {
                    const isRequest = JSON.stringify(context.messages).includes("next task");
                    if (isRequest) observations.push("prompt");
                    return fauxAssistantMessage(
                        fauxText(isRequest ? "The request completed." : "The conversation was compacted."),
                    );
                },
            ]);
            const manager = SessionManager.create(fixture.projectRoot, join(fixture.homeDir, "sessions"));
            manager.appendMessage({
                role: "user",
                content: `Earlier task ${"context ".repeat(40)}`,
                timestamp: Date.now(),
            });
            manager.appendMessage(fauxAssistantMessage(fauxText("Earlier work completed.")));
            manager.appendMessage({
                role: "user",
                content: `Recent task ${"details ".repeat(40)}`,
                timestamp: Date.now(),
            });
            manager.appendMessage(fauxAssistantMessage(fauxText("Recent work completed.")));
            const built = await buildAgentSession({
                agentName: "engineer",
                cwd: fixture.projectRoot,
                toolNames: [],
                sessionManager: manager,
            });
            assertEquals(built.session.model?.contextWindow, 100);
            const subscriber = nativePiSessionEvents.attach({ session: built.session, agent: built.agentDef });
            let tokens = 60;
            const unsubscribeCompactionEvents = built.session.subscribe((event) => {
                if (event.type === "compaction_start") observations.push(`compact:${event.reason}`);
                if (event.type === "compaction_end") tokens = 0;
            });
            built.session.getContextUsage = () => ({ tokens, contextWindow: 100, percent: tokens });

            try {
                await runPrompt({
                    ...built,
                    agentName: "engineer",
                    userRequest: "next task",
                    finalSystemPrompt: "system",
                    nativeEvents: subscriber,
                });

                const thresholdCompactionIndex = observations.indexOf("compact:threshold");
                const promptIndex = observations.indexOf("prompt");
                assertEquals(thresholdCompactionIndex >= 0, true);
                assertEquals(promptIndex > thresholdCompactionIndex, true);
                assertEquals(
                    manager
                        .getBranch()
                        .some((entry) => entry.type === "custom" && entry.customType === "runwield.loop_guard_turn"),
                    true,
                );
            } finally {
                unsubscribeCompactionEvents();
                subscriber.unsubscribe();
                await built.session.dispose();
            }
        },
        { contextWindow: 100 },
    );
});

test("runPrompt sends fallback image markers and see_image instructions to a text-only model in Codemode only mode", async () => {
    await withRuntimeCommandFixture(
        "runprompt-text-image-fallback-",
        async (fixture) => {
            const modelsPath = join(fixture.homeDir, ".wld/models.json");
            const modelsConfig: FixtureModelConfig = JSON.parse(await fsReadFile(modelsPath, "utf8"));
            modelsConfig.providers["runtime-command-fixture"].models[0].input = ["text"];
            await fsWriteFile(modelsPath, JSON.stringify(modelsConfig));
            await fsMkdir(join(fixture.projectRoot, ".wld"), { recursive: true });
            await fsWriteFile(
                join(fixture.projectRoot, ".wld/settings.json"),
                JSON.stringify({
                    visionFallback: { model: "runtime-command-fixture/vision" },
                    codemode: { mode: "only" },
                }),
            );
            let modelRequest = "";
            fixture.setModelResponseFactory((context) => {
                modelRequest = JSON.stringify(context.messages);
                return fauxAssistantMessage(fauxText("The image was described."));
            });
            const manager = SessionManager.create(fixture.projectRoot, join(fixture.homeDir, "sessions"));
            const built = await buildAgentSession({
                agentName: "engineer",
                cwd: fixture.projectRoot,
                toolNames: ["codemode"],
                sessionManager: manager,
            });
            assertEquals(built.session.model?.input, ["text"]);
            assertEquals(
                built.effectiveToolDefinitions.some(({ name }) => name === "see_image"),
                false,
            );
            assertEquals(built.session.getCallableToolNames().includes("see_image"), true);
            const subscriber = nativePiSessionEvents.attach({ session: built.session, agent: built.agentDef });

            const images: ImageAttachment[] = [{ base64: "abc", mimeType: "image/png", ref: "attachment:123" }];

            try {
                await runPrompt({
                    ...built,
                    agentName: "engineer",
                    userRequest: "please inspect",
                    finalSystemPrompt: built.promptState.text,
                    images,
                    nativeEvents: subscriber,
                });

                assertStringIncludes(modelRequest, "## Image Attachments");
                assertStringIncludes(modelRequest, "await tools.see_image(");
                assertStringIncludes(modelRequest, "please inspect\\n\\n[Image attached: attachment:123 image/png]");
                assertEquals(modelRequest.includes("abc"), false);
                assertEquals(
                    manager
                        .getBranch()
                        .some((entry) => entry.type === "custom" && entry.customType === "runwield.loop_guard_turn"),
                    true,
                );
            } finally {
                subscriber.unsubscribe();
                await built.session.dispose();
            }
        },
        { additionalModels: [{ id: "vision", name: "Vision fallback" }] },
    );
});

function makeHostedRuntimeSession(projectRoot: string, id: string) {
    const manager = SessionManager.create(projectRoot, getRunWieldSessionDir(projectRoot), { id: `${id}-manager` });
    return new HostedSession({ id, cwd: projectRoot, sessionManager: manager });
}

test("ensureRootAgentSession scopes real roots and transcripts to each HostedSession", async () => {
    await withRuntimeCommandFixture("session-root-scope-", async ({ projectRoot, setModelResponse }) => {
        const hostedA = makeHostedRuntimeSession(projectRoot, "root-a");
        const hostedB = makeHostedRuntimeSession(projectRoot, "root-b");
        hostedA.setProjectStateContext("context-a");
        hostedB.setProjectStateContext("context-b");

        const rootA = await ensureRootAgentSession({ hostedSession: hostedA, agentName: "guide" });
        const rootB = await ensureRootAgentSession({ hostedSession: hostedB, agentName: "operator" });

        assertEquals(hostedA.getRootAgentSession(), rootA);
        assertEquals(hostedB.getRootAgentSession(), rootB);
        assertEquals(hostedA.getRootAgentName(), "guide");
        assertEquals(hostedB.getRootAgentName(), "operator");
        assertEquals(hostedA.rootAgentState.readRebuildOptions().projectStateContext, "context-a");
        assertEquals(hostedB.rootAgentState.readRebuildOptions().projectStateContext, "context-b");
        assertEquals(hostedA.getAgentInfoStack()[0].displayName, "Guide");
        assertEquals(hostedB.getAgentInfoStack()[0].displayName, "Operator");
        assertEquals(rootA === rootB, false);
        const manager = hostedA.getRootSessionManager();
        assert(manager instanceof SessionManager);
        const staticTokens = hostedA.rootAgentState.readStaticContextTokens();
        assert(staticTokens && staticTokens > 0);
        const initialMessageTokens = hostedA.rootAgentState.readContextProjection()?.activeMessageTokens ?? 0;
        manager.appendMessage(fauxAssistantMessage(fauxText("New context after the root was installed.")));
        assertEquals(hostedA.rootAgentState.readStaticContextTokens(), staticTokens);
        assert((hostedA.rootAgentState.readContextProjection()?.activeMessageTokens ?? 0) > initialMessageTokens);

        let oldRootDisposed = false;
        const disposeOldRoot = rootA.dispose.bind(rootA);
        rootA.dispose = () => {
            oldRootDisposed = true;
            return disposeOldRoot();
        };
        const replacement = await ensureRootAgentSession({ hostedSession: hostedA, agentName: "operator" });
        assertEquals(hostedA.getActiveSteeringTargetSession(), replacement);
        assertEquals(hostedA.rootAgentState.readSelection()?.agentName, "operator");
        assertEquals(hostedA.rootAgentState.readContextProjection()?.agentDisplayName, "Operator");
        assertEquals(oldRootDisposed, false);
        await assertRejects(
            () => runRootTurn({ hostedSession: hostedA, agentName: "guide", userRequest: "Use the outgoing root." }),
            Error,
            "The agent activation transaction must rebuild first.",
        );
        assert(rootA instanceof AgentSession);
        const currentSinkEvents: string[] = [];
        hostedA.setEventSink((event) => currentSinkEvents.push(event.type));
        let outgoingText = "";
        const unsubscribe = rootA.subscribe((event) => {
            if (event.type === "message_update" && event.assistantMessageEvent.type === "text_delta") {
                outgoingText += event.assistantMessageEvent.delta;
            }
        });
        setModelResponse("The outgoing root still answered.");
        try {
            await rootA.prompt("Run a turn directly on the outgoing backend.");
        } finally {
            unsubscribe();
        }
        assertEquals(outgoingText, "The outgoing root still answered.");
        assertEquals(currentSinkEvents, []);
        await hostedA.dispose();
        assertEquals(hostedA.rootAgentState.readSelection(), null);
        assertEquals(hostedA.rootAgentState.readRebuildOptions(), {});
        assertEquals(hostedA.rootAgentState.readStaticContextTokens(), null);
        assertEquals(hostedA.rootAgentState.readContextProjection(), null);
        assertEquals(hostedA.getActiveSteeringTargetSession(), null);
        assertEquals(hostedB.getRootAgentSession(), rootB);

        hostedB.rootAgentSession = rootA;
        assertEquals(hostedB.getRootAgentSession(), rootA);
        assertEquals(hostedB.rootAgentState.readSelection(), null);
        assertEquals(hostedB.rootAgentState.readContextProjection(), null);
        assertEquals(hostedB.getActiveSteeringTargetSession(), null);
        hostedB.setRootAgentSession(null);
        assertEquals(hostedB.rootAgentSession, null);
        await rootA.dispose();
        await rootB.dispose();
        await hostedB.dispose();
    });
});

test("ensureRootAgentSession rejects a real replacement for a closed HostedSession", async () => {
    await withRuntimeCommandFixture("session-root-closed-", async ({ projectRoot }) => {
        const hostedSession = makeHostedRuntimeSession(projectRoot, "closed-before-build");
        await hostedSession.dispose();

        await assertRejects(
            () => ensureRootAgentSession({ hostedSession, agentName: "operator" }),
            Error,
            'HostedSession "closed-before-build" is disposed',
        );
    });
});

test("runRootTurn completes through the real root prompt machinery", async () => {
    await withRuntimeCommandFixture("session-root-turn-", async ({ projectRoot, setModelResponse }) => {
        setModelResponse("The real root turn completed.");
        const hostedSession = makeHostedRuntimeSession(projectRoot, "turn-root");
        assertEquals(hostedSession.rootAgentSession, null);
        const root = await ensureRootAgentSession({ hostedSession, agentName: primaryAgentIds.GUIDE });
        assertEquals(hostedSession.rootAgentSession, root);
        const steeringTarget = hostedSession.getActiveSteeringTargetSession();
        assertEquals(steeringTarget, root);
        const rebuildOptions = hostedSession.rootAgentState.readRebuildOptions();
        const context = hostedSession.rootAgentState.readContextProjection();
        assert(context);
        hostedSession.setRootAgentSession(hostedSession.getRootAgentSession());
        hostedSession.rootAgentSession = root;
        assertEquals(hostedSession.rootAgentState.readRebuildOptions(), rebuildOptions);
        assertEquals(hostedSession.rootAgentState.readContextProjection(), context);
        assertEquals(hostedSession.getActiveSteeringTargetSession(), steeringTarget);
        const eventTypes: string[] = [];
        hostedSession.setEventSink((event) => eventTypes.push(event.type));

        const messages = await runRootTurn({
            hostedSession,
            agentName: primaryAgentIds.GUIDE,
            userRequest: "Explain the fixture.",
        });

        assertEquals(JSON.stringify(messages).includes("The real root turn completed."), true);
        assert(eventTypes.includes(RuntimeEventTypes.ASSISTANT_TEXT_DELTA));
        hostedSession.rootAgentSession = null;
        assertEquals(hostedSession.getRootAgentSession(), null);
        assertEquals(hostedSession.getActiveSteeringTargetSession(), null);
        assertEquals(hostedSession.rootAgentState.readContextProjection(), null);
        await root.dispose();
        await hostedSession.dispose();
    });
});

test("a runaway root turn is recorded as failed and a new instruction gets a fresh request", async () => {
    await withRuntimeCommandFixture("session-root-loop-guard-", async ({ projectRoot, setModelResponseFactories }) => {
        let modelCalls = 0;
        let toolCalls = 0;
        const repeatTool: ToolDefinition = {
            name: "repeat_tool",
            label: "Repeat tool",
            description: "Returns a stable synthetic result",
            parameters: { type: "object", properties: {} },
            execute: () => {
                toolCalls += 1;
                return Promise.resolve({
                    content: [{ type: "text", text: "stable result" }],
                    details: null,
                });
            },
        };
        setModelResponseFactories([
            () => {
                modelCalls += 1;
                return fauxAssistantMessage(fauxToolCall("repeat_tool", {}));
            },
            () => {
                modelCalls += 1;
                return fauxAssistantMessage(fauxToolCall("repeat_tool", {}));
            },
            () => {
                modelCalls += 1;
                return fauxAssistantMessage(fauxToolCall("repeat_tool", {}));
            },
            () => {
                modelCalls += 1;
                return fauxAssistantMessage(fauxText("Fresh instruction completed."));
            },
        ]);
        const hostedSession = makeHostedRuntimeSession(projectRoot, "root-loop-guard");
        const root = await ensureRootAgentSession({
            hostedSession,
            agentName: primaryAgentIds.GUIDE,
            customTools: [repeatTool],
            toolNames: ["repeat_tool"],
        });

        try {
            assert("agent" in root);
            await assertRejects(
                () =>
                    runRootTurn({
                        hostedSession,
                        agentName: primaryAgentIds.GUIDE,
                        userRequest: "Use the synthetic repeat tool",
                    }),
                RunawayLoopGuardStoppedError,
            );
            assertEquals(modelCalls, 3);
            assertEquals(toolCalls, 3);
            const attempts = readRequestAttemptEntries(root.sessionManager);
            assertEquals(attempts.at(-1)?.phase, "failed");

            const messages = await runRootTurn({
                hostedSession,
                agentName: primaryAgentIds.GUIDE,
                userRequest: "Answer with a fresh synthetic instruction",
            });
            assertEquals(modelCalls, 4);
            assertStringIncludes(JSON.stringify(messages.at(-1)), "Fresh instruction completed.");
            const completedAttempts = readRequestAttemptEntries(root.sessionManager);
            assertEquals(completedAttempts.at(-1)?.phase, "completed");
            assertEquals(completedAttempts.at(-1)?.requestId === attempts.at(-1)?.requestId, false);
        } finally {
            await hostedSession.dispose();
        }
    });
});

test("runIsolatedAgentSession keeps real disposable agents scoped to their HostedSessions", async () => {
    await withRuntimeCommandFixture("session-isolated-scope-", async ({ projectRoot, setModelMessages }) => {
        setModelMessages([
            fauxAssistantMessage(fauxText("Guide isolated response.")),
            fauxAssistantMessage(fauxText("Operator isolated response.")),
        ]);
        const hostedA = makeHostedRuntimeSession(projectRoot, "isolated-a");
        const hostedB = makeHostedRuntimeSession(projectRoot, "isolated-b");

        const guideMessages = await runIsolatedAgentSession({
            hostedSession: hostedA,
            agentName: "guide",
            userRequest: "isolated a",
        });
        const operatorMessages = await runIsolatedAgentSession({
            hostedSession: hostedB,
            agentName: "operator",
            userRequest: "isolated b",
        });

        assertEquals(JSON.stringify(guideMessages).includes("Guide isolated response."), true);
        assertEquals(JSON.stringify(operatorMessages).includes("Operator isolated response."), true);
        assertEquals(hostedA.getRootAgentName(), null);
        assertEquals(hostedB.getRootAgentName(), null);
        assertEquals(hostedA.getSubAgentSessions().size, 0);
        assertEquals(hostedB.getSubAgentSessions().size, 0);
        assertEquals(hostedA.getAgentInfoStack(), []);
        assertEquals(hostedB.getAgentInfoStack(), []);
        await hostedA.dispose();
        await hostedB.dispose();
    });
});

test("runIsolatedAgentSession clears its real child after an external model failure", async () => {
    await withRuntimeCommandFixture("session-isolated-error-", async ({ projectRoot, setModelResponseFactory }) => {
        setModelResponseFactory(() => {
            throw new Error("fixture model failed");
        });
        const hostedSession = makeHostedRuntimeSession(projectRoot, "isolated-error");

        const messages = await runIsolatedAgentSession({
            hostedSession,
            agentName: "guide",
            userRequest: "fail",
        });

        assertEquals(JSON.stringify(messages).includes("fixture model failed"), true);
        assertEquals(hostedSession.getActiveSteeringTargetSession(), null);
        assertEquals(hostedSession.getSubAgentSessions().size, 0);
        assertEquals(hostedSession.getAgentInfoStack(), []);
        await hostedSession.dispose();
    });
});

test("runNonInteractiveAgentPrompt completes a real high-thinking disposable turn", async () => {
    await withRuntimeCommandFixture("session-non-interactive-", async ({ projectRoot, setModelResponse }) => {
        setModelResponse("Non-interactive response.");

        const messages = await runNonInteractiveAgentPrompt({
            cwd: projectRoot,
            agentName: "guide",
            userRequest: "inspect",
            thinkingLevelOverride: "high",
        });

        assertEquals(JSON.stringify(messages).includes("Non-interactive response."), true);
    });
});

test("runIsolatedAgentSession does not call the external model when already canceled", async () => {
    await withRuntimeCommandFixture("session-isolated-canceled-", async ({ projectRoot, setModelResponseFactory }) => {
        let modelCalls = 0;
        setModelResponseFactory(() => {
            modelCalls++;
            return fauxAssistantMessage(fauxText("unexpected"));
        });
        const hostedSession = makeHostedRuntimeSession(projectRoot, "isolated-canceled");
        const controller = new AbortController();
        controller.abort(new Error("cancel before start"));

        await assertRejects(
            () =>
                runIsolatedAgentSession({
                    hostedSession,
                    agentName: "guide",
                    userRequest: "do not start",
                    signal: controller.signal,
                }),
            Error,
            "cancel before start",
        );

        assertEquals(modelCalls, 0);
        assertEquals(hostedSession.getSubAgentSessions().size, 0);
        assertEquals(hostedSession.getAgentInfoStack(), []);
        await hostedSession.dispose();
    });
});
