import { workflowMetrics } from "@runwield/workflow/metrics";
import { mkdir as fsMkdir, readFile as fsReadFile, rm as fsRm, writeFile as fsWriteFile } from "node:fs/promises";
import { Editor } from "@earendil-works/pi-tui";
import { getEditorTheme } from "@runwield/terminal-theme";
import { createUiApiFixture } from "./ui-api-test-fixture.ts";
import { test } from "node:test";
import { assertEquals, assertStringIncludes } from "../../test-support/assertions.ts";
import { join } from "node:path";
import { withRuntimeCommandFixture, type RuntimeCommandFixture } from "../cli/cmd/testing/runtime-command-fixture.ts";
import { RuntimeEventTypes } from "@runwield/session-runtime/events";
import {
    createInteractiveSessionRuntime as createSessionRuntime,
    type InteractiveSessionRuntime as SessionRuntime,
} from "@runwield/session-runtime/services";
import { createGenerationGuard } from "./generation-guard.ts";
import { setCustomSetting } from "@runwield/pi-ai/settings";
import { projects } from "@runwield/projects";
import { recordInitDone } from "../cli/cmd/init/init-state.ts";
import { handleSlashCommand, type SlashContext } from "./slash-dispatch.ts";

interface SlashFixture {
    context(userRequest: string): SlashContext;
    messages: string[];
    runtime: SessionRuntime;
    sessionId: string;
    submittedRequests: string[];
}

interface SlashFixtureOptions {
    githubUnavailable?: boolean;
    promptTemplate?: boolean;
    initPromptTemplate?: boolean;
    skill?: boolean;
    skillName?: string;
    selectedAgent?: string;
    unnamed?: "deferred" | "managed";
}

async function writeCatalogFixtures(projectRoot: string, options: SlashFixtureOptions): Promise<void> {
    if (options.promptTemplate) {
        const promptDir = join(projectRoot, ".wld", "prompts");
        await fsMkdir(promptDir, { recursive: true });
        await fsWriteFile(
            join(promptDir, "review-fixture.md"),
            ["---", 'description: "Review fixture"', "---", "Review the fixture carefully."].join("\n"),
        );
    }
    if (options.initPromptTemplate) {
        const promptDir = join(projectRoot, ".wld", "prompts");
        await fsMkdir(promptDir, { recursive: true });
        await fsWriteFile(
            join(promptDir, "init.md"),
            ["---", 'description: "Init fixture"', "---", "Initialize from the fixture."].join("\n"),
        );
    }
    if (options.skill) {
        const skillDir = join(projectRoot, ".wld", "skills", "diagnose-fixture");
        await fsMkdir(skillDir, { recursive: true });
        await fsWriteFile(
            join(skillDir, "SKILL.md"),
            [
                "---",
                `name: "${options.skillName || "diagnose-fixture"}"`,
                'description: "Diagnose the fixture"',
                "---",
                "Inspect the fixture evidence before answering.",
            ].join("\n"),
        );
    }
}

async function withSlashFixture(
    options: SlashFixtureOptions,
    run: (fixture: SlashFixture, projectRoot: string) => Promise<void>,
): Promise<void> {
    async function runInFixture({ projectRoot, setModelResponse }: RuntimeCommandFixture) {
        await writeCatalogFixtures(projectRoot, options);
        setModelResponse("Fixture turn complete.");
        const runtime = createSessionRuntime();
        const created = await runtime.createSession({
            cwd: projectRoot,
            deferPersistenceUntilFirstMessage: options.unnamed === "deferred",
        });
        if (!options.unnamed) await runtime.renameSession(created.sessionId, "Slash fixture");
        const messages: string[] = [];
        const submittedRequests: string[] = [];
        runtime.subscribeSessionEvents(created.sessionId, (event) => {
            if (event.type === RuntimeEventTypes.USER_MESSAGE) submittedRequests.push(event.text);
        });

        const view = createUiApiFixture();
        const uiAPI = view.uiAPI;
        const append = uiAPI.appendSystemMessage.bind(uiAPI);
        uiAPI.appendSystemMessage = (message, ...args) => {
            messages.push(message);
            return append(message, ...args);
        };
        const prompt = uiAPI.promptSelect.bind(uiAPI);
        uiAPI.promptSelect = (title, choices, hooks) => {
            const result = prompt(title, choices, hooks);
            view.terminal.pressEscape();
            return result;
        };
        class SlashEditor extends Editor {
            disableSubmit = false;
        }
        const editor = new SlashEditor(view.tui, getEditorTheme());
        const tui = view.tui;
        const context = (userRequest: string): SlashContext => ({
            userRequest,
            savedImages: [],
            sessionId: created.sessionId,
            sessionRuntime: runtime,
            uiAPI,
            editor,
            tui,
            sessionStartedAt: new Date().toISOString(),
            originalHandleInput: () => {},
            dispatchExpandedUserRequest: async (text, images) => {
                await runtime.promptUserTurn(created.sessionId, {
                    initialRequest: text,
                    initialImages: images,
                });
            },
            generationGuard: createGenerationGuard(),
        });

        try {
            await run({ context, messages, runtime, sessionId: created.sessionId, submittedRequests }, projectRoot);
        } finally {
            view.close();
            await runtime.closeAllSessionsWhenIdle();
        }
    }
    await withRuntimeCommandFixture("runwield-slash-dispatch-", runInFixture, {
        githubUnavailable: options.githubUnavailable,
    });
}

async function recordCompletedInit(projectRoot: string): Promise<void> {
    const { id } = await projects.open(projectRoot);
    await fsMkdir(join(projectRoot, "docs"), { recursive: true });
    await fsWriteFile(join(projectRoot, "docs/domain-language.md"), "# Project glossary\n");
    await setCustomSetting("worktree_setup_command", "", "project", projectRoot);
    await recordInitDone(id);
}

test("R1-2: TUI picker cancellation and unavailable Init persist truthful command lifecycles", async () => {
    await withSlashFixture({}, async ({ context }, projectRoot) => {
        await setCustomSetting("workflowMetrics", true, "project", projectRoot);
        assertEquals(await handleSlashCommand(context("/agent")), true);
        await recordCompletedInit(projectRoot);
        assertEquals(await handleSlashCommand(context("/init")), true);
        await workflowMetrics.recording.drain();
        const rows = (await fsReadFile(workflowMetrics.projects.journalPath(projectRoot), "utf8"))
            .trim()
            .split("\n")
            .map((line) => JSON.parse(line))
            .filter((row) => row.category === "command");
        assertEquals(
            rows.map((row) => [row.command, row.event, row.phase, row.outcome]),
            [
                ["agent", "command_started", "opened", undefined],
                ["agent", "command_finished", "finish", "canceled"],
                ["init", "command_started", "start", undefined],
                ["init", "command_finished", "rejected", "rejected"],
            ],
        );
        assertEquals(rows[0].commandId, rows[1].commandId);
        assertEquals(rows[2].commandId, rows[3].commandId);
    });
});

test("TUI caught export write error settles the built-in as failed", async () => {
    await withSlashFixture({}, async ({ context }, projectRoot) => {
        await setCustomSetting("workflowMetrics", true, "project", projectRoot);
        await fsWriteFile(join(projectRoot, "not-a-directory"), "Preserve this file");
        await handleSlashCommand(context("/export not-a-directory/session.jsonl"));
        await workflowMetrics.recording.drain();
        const rows = (await fsReadFile(workflowMetrics.projects.journalPath(projectRoot), "utf8"))
            .trim()
            .split("\n")
            .map((line) => JSON.parse(line));
        assertEquals(rows.find((row) => row.event === "command_finished")?.outcome, "failed");
    });
});

test("TUI /share records failed when the GitHub CLI is unavailable", async () => {
    await withSlashFixture({ githubUnavailable: true }, async ({ context, messages }, projectRoot) => {
        await setCustomSetting("workflowMetrics", true, "project", projectRoot);
        assertEquals(await handleSlashCommand(context("/share")), true);
        assertEquals(messages, ["Error: GitHub CLI ('gh') is not installed. Please install it first."]);
        await workflowMetrics.recording.drain();
        const rows = (await fsReadFile(workflowMetrics.projects.journalPath(projectRoot), "utf8"))
            .trim()
            .split("\n")
            .map((line) => JSON.parse(line));
        assertEquals(
            rows.find((row) => row.command === "share" && row.event === "command_finished")?.outcome,
            "failed",
        );
    });
});

test("handleSlashCommand distinguishes regular input and unknown commands through the real registry", async () => {
    await withSlashFixture({}, async ({ context, messages }) => {
        assertEquals(await handleSlashCommand(context("hello")), false);
        assertEquals(await handleSlashCommand(context("/not-a-runwield-command")), true);
        assertEquals(messages, ["Unknown command: /not-a-runwield-command"]);
    });
});

test("handleSlashCommand executes built-in help through the real command registry", async () => {
    await withSlashFixture({}, async ({ context, messages }) => {
        assertEquals(await handleSlashCommand(context("/help model")), true);
        assertEquals(messages.length, 1);
        assertStringIncludes(messages[0], "Usage (model):");
    });
});

test("handleSlashCommand keeps /mcp reserved instead of dispatching a same-named prompt template", async () => {
    await withSlashFixture({}, async ({ context, submittedRequests }, projectRoot) => {
        const promptDir = join(projectRoot, ".wld", "prompts");
        await fsMkdir(promptDir, { recursive: true });
        await fsWriteFile(join(promptDir, "mcp.md"), "A same-named project template");
        assertEquals(await handleSlashCommand(context("/mcp")), true);
        assertEquals(submittedRequests, []);
    });
});

test("R1-2: completed Init stays reserved when a prompt template has the same name", async () => {
    await withSlashFixture(
        { initPromptTemplate: true },
        async ({ context, messages, submittedRequests }, projectRoot) => {
            await recordCompletedInit(projectRoot);

            assertEquals(await handleSlashCommand(context("/init use fixture state")), true);
            assertEquals(messages, [
                "The /init command is unavailable because RunWield is already initialized for this project.",
            ]);
            assertEquals(submittedRequests, []);
        },
    );
});

test("handleSlashCommand shows expanded prompt template text from the Core runtime", async () => {
    await withSlashFixture(
        { promptTemplate: true },
        async ({ context, runtime, sessionId, submittedRequests }, projectRoot) => {
            await setCustomSetting("workflowMetrics", true, "project", projectRoot);
            assertEquals(await handleSlashCommand(context("/review-fixture focus on tests")), true);
            assertEquals(runtime.getSessionSnapshot(sessionId)?.name, "Slash fixture");
            assertEquals(submittedRequests, ["Review the fixture carefully.\n\nfocus on tests"]);
            await workflowMetrics.recording.drain();
            const rows = (await fsReadFile(workflowMetrics.projects.journalPath(projectRoot), "utf8"))
                .trim()
                .split("\n")
                .map((line) => JSON.parse(line))
                .filter((row) => row.category === "command" && row.command === "review-fixture");
            assertEquals(
                rows.map((row) => row.event),
                ["command_started", "command_finished"],
            );
            assertEquals(new Set(rows.map((row) => row.commandId)).size, 1);
            assertEquals(rows[0].sourceSurface, "tui");
            assertEquals(JSON.stringify(rows).includes("focus on tests"), false);
        },
    );
});

test("handleSlashCommand does not submit a template removed from the current checkout", async () => {
    await withSlashFixture({ promptTemplate: true }, async ({ context, messages, submittedRequests }, projectRoot) => {
        await fsRm(join(projectRoot, ".wld", "prompts", "review-fixture.md"));
        assertEquals(await handleSlashCommand(context("/review-fixture")), true);
        assertEquals(messages, ["Unknown command: /review-fixture"]);
        assertEquals(submittedRequests, []);
    });
});

test("handleSlashCommand submits skill slash text through the active runtime", async () => {
    await withSlashFixture({ skill: true }, async ({ context, runtime, sessionId, submittedRequests }, projectRoot) => {
        await setCustomSetting("workflowMetrics", true, "project", projectRoot);
        await runtime.switchAgent(sessionId, { agentName: "operator" });

        assertEquals(await handleSlashCommand(context("/skill:diagnose-fixture inspect the failure")), true);
        assertEquals(submittedRequests, ["/skill:diagnose-fixture inspect the failure"]);
        await workflowMetrics.recording.drain();
        const rows = (await fsReadFile(workflowMetrics.projects.journalPath(projectRoot), "utf8"))
            .trim()
            .split("\n")
            .map((line) => JSON.parse(line))
            .filter((row) => row.category === "command" && row.command === "diagnose-fixture");
        assertEquals(
            rows.map((row) => row.event),
            ["command_started", "command_finished"],
        );
        assertEquals(new Set(rows.map((row) => row.commandId)).size, 1);
        assertEquals(JSON.stringify(rows).includes("inspect the failure"), false);
    });
});

test("handleSlashCommand does not submit a skill removed from the current checkout", async () => {
    await withSlashFixture({ skill: true }, async ({ context, messages, submittedRequests }, projectRoot) => {
        await fsRm(join(projectRoot, ".wld", "skills", "diagnose-fixture"), { recursive: true });

        assertEquals(await handleSlashCommand(context("/skill:diagnose-fixture")), true);
        assertEquals(messages, ["Unknown command: /skill:diagnose-fixture"]);
        assertEquals(submittedRequests, []);
    });
});

test("handleSlashCommand accepts a Skill's directory alias when its declared name differs", async () => {
    await withSlashFixture({ skill: true, skillName: "team-diagnose" }, async ({ context, submittedRequests }) => {
        await handleSlashCommand(context("/skill:diagnose-fixture inspect the failure"));
        assertEquals(submittedRequests, ["/skill:diagnose-fixture inspect the failure"]);
    });
});

for (const [command, name, unnamed] of [
    ["/review-fixture focus on tests", "review-fixture", "deferred"],
    ["/review-fixture focus on tests", "review-fixture", "managed"],
    ["/skill:diagnose-fixture inspect the failure", "team-diagnose", "deferred"],
] as const) {
    test(`${command.split(" ")[0]} names an unnamed ${unnamed} Session`, async () => {
        await withSlashFixture(
            { unnamed, promptTemplate: true, skill: true, skillName: "team-diagnose" },
            async ({ context, runtime, sessionId }, projectRoot) => {
                assertEquals(runtime.getSessionSnapshot(sessionId)?.name, null);
                await handleSlashCommand(context(command));
                const snapshot = runtime.getSessionSnapshot(sessionId);
                assertEquals(snapshot?.name, name);
                const savedId = snapshot?.managed?.runwieldSessionId;
                if (!savedId) throw new Error("The invocation did not save the Session.");
                await runtime.closeSession(sessionId);
                const resumed = await runtime.resumeSession({ cwd: projectRoot, sessionId: savedId });
                assertEquals(runtime.getSessionSnapshot(resumed.sessionId)?.name, name);
            },
        );
    });
}
