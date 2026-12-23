import process from "node:process";
import {
    mkdir as fsMkdir,
    readFile as fsReadFile,
    rename,
    stat as fsStat,
    writeFile as fsWriteFile,
} from "node:fs/promises";
import { test } from "node:test";
import { ok as assert } from "node:assert/strict";
import { assertEquals, assertRejects, assertStringIncludes } from "../../../../test-support/assertions.ts";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import { join } from "node:path";
import { createRuntimeCommandLinkedWorktree, withRuntimeCommandFixture } from "../testing/runtime-command-fixture.ts";
import { projects } from "@runwield/projects";
import { __resetSettingsForTests } from "@runwield/pi-ai/settings";
import { createInteractiveSessionRuntime as createSessionRuntime } from "@runwield/session-runtime/services";
import { RuntimeEventTypes } from "@runwield/session-runtime/events";
import { getProjectInitState } from "./init-state.ts";
import { runInitCommand } from "./index.ts";
import type { InteractiveSessionPort } from "../../../tui/interactive-session-port.ts";

interface InitUi {
    messages: Array<{ message: string; error?: boolean }>;
    uiAPI: Pick<import("../../../tui/api.ts").UiAPI, "appendSystemMessage">;
}

const UNEXPECTED_SESSION_PORT: InteractiveSessionPort = {
    startInteractiveSession: () => Promise.reject(new Error("Unexpected interactive session in init command test")),
};

function createUi(): InitUi {
    const messages: Array<{ message: string; error?: boolean }> = [];
    return {
        messages,
        uiAPI: {
            appendSystemMessage: (message, error) => messages.push({ message, error }),
        },
    };
}

test("init exercises real project state, assets, settings, and Agent runtime in an isolated home", async (test) => {
    await withRuntimeCommandFixture(
        "init-command-",
        async ({ alternateRoot, homeDir, projectRoot, settingsPath, setModelMessages }) => {
            const originalSettings = await fsReadFile(settingsPath, "utf8");

            await test.test("an empty fixture project remains uninitialized", async () => {
                process.chdir(alternateRoot);
                const ui = createUi();
                await runInitCommand([], { uiAPI: ui.uiAPI, sessionPort: UNEXPECTED_SESSION_PORT });

                assertStringIncludes(ui.messages[0].message, "This Project is empty. Add files before running /init.");
                assertEquals(projects.identify(alternateRoot).id, undefined);
                await assertRejects(() => fsStat(join(homeDir, ".wld/init-state.json")), Error, "ENOENT");
            });

            await test.test("CLI init extracts real assets before delegating missing-model setup", async () => {
                const setupRoot = join(projectRoot, "model-setup-project");
                await fsMkdir(setupRoot);
                await fsWriteFile(join(setupRoot, "README.md"), "# Model setup fixture\n");
                process.chdir(setupRoot);
                await fsWriteFile(settingsPath, JSON.stringify({ notifications: { enabled: false } }));
                __resetSettingsForTests();
                let request: string | null = null;
                let agentName = "";
                let startupIntent: string | undefined;

                await runInitCommand([], {
                    sessionPort: {
                        startInteractiveSession: (nextRequest, options) => {
                            request = nextRequest;
                            agentName = options.initialAgentName || "";
                            startupIntent = options.startupIntent;
                            return Promise.resolve();
                        },
                    },
                });

                assertEquals(request, "/init");
                assertEquals(agentName, "router");
                assertEquals(startupIntent, "init");
                assert(
                    (
                        await fsStat(
                            join(
                                homeDir,
                                ".wld",
                                "bundled-agent-definitions",
                                "subagent-definitions",
                                "init-agent-prompt.md",
                            ),
                        )
                    ).isFile(),
                );
                assert((await fsStat(join(homeDir, ".wld", "bundled-skills", "write-tests", "SKILL.md"))).isFile());
                assert((await fsStat(join(homeDir, ".wld", "bundled-model-presets", "codex.json"))).isFile());
                assertEquals(projects.identify(setupRoot).id, undefined);
                await assertRejects(() => fsStat(join(homeDir, ".wld/init-state.json")), Error, "ENOENT");

                await fsWriteFile(settingsPath, originalSettings);
                __resetSettingsForTests();
            });

            await test.test("init refuses false success when the Agent writes no artifact", async () => {
                process.chdir(projectRoot);
                await fsWriteFile(join(projectRoot, "mod.ts"), "export const fixture = true;\n");
                setModelMessages([
                    fauxAssistantMessage(
                        fauxToolCall("init_save_verification_command", { command: "bun run ci", setupCommand: "" }),
                    ),
                    fauxAssistantMessage(fauxText("Initialization inspection complete.")),
                ]);
                const ui = createUi();
                const runtime = createSessionRuntime();
                const created = await runtime.createSession({ cwd: projectRoot });
                runtime.setInteractionAdapter(created.sessionId, {
                    supportsInteraction: () => true,
                    requestInteraction: () => ({ outcome: "selected", value: "yes" }),
                });
                try {
                    await runInitCommand([], {
                        uiAPI: ui.uiAPI,
                        sessionRuntime: runtime,
                        sessionId: created.sessionId,
                        sessionPort: UNEXPECTED_SESSION_PORT,
                    });
                    assertEquals((await getProjectInitState(projects.identify(projectRoot).id))?.initDone, false);
                    assertEquals(ui.messages.length, 1);
                    assertStringIncludes(ui.messages.at(-1)?.message || "", "Initialization was not marked complete");
                } finally {
                    runtime.closeSession(created.sessionId);
                }
            });

            await test.test(
                "init from a linked worktree runs the real Agent at the primary root and records completion",
                async () => {
                    await createRuntimeCommandLinkedWorktree(projectRoot, alternateRoot);
                    process.chdir(alternateRoot);
                    setModelMessages([
                        fauxAssistantMessage(
                            fauxToolCall("init_save_verification_command", {
                                command: "bun run ci",
                                setupCommand: "",
                            }),
                        ),
                        fauxAssistantMessage(
                            fauxToolCall("write", {
                                path: "docs/domain-language.md",
                                content: "# Domain Language\n\n## Fixture\n\nCurrent fixture terminology.\n",
                            }),
                        ),
                        fauxAssistantMessage(fauxText("Initialization inspection complete.")),
                    ]);
                    const ui = createUi();
                    const runtime = createSessionRuntime();
                    const created = await runtime.createSession({ cwd: alternateRoot });
                    runtime.setInteractionAdapter(created.sessionId, {
                        supportsInteraction: () => true,
                        requestInteraction: () => ({ outcome: "selected", value: "yes" }),
                    });
                    const assistantText: string[] = [];
                    const unsubscribe = runtime.subscribeSessionEvents(created.sessionId, (event) => {
                        if (event.type === RuntimeEventTypes.ASSISTANT_TEXT_DELTA) assistantText.push(event.delta);
                    });
                    try {
                        await runInitCommand([], {
                            uiAPI: ui.uiAPI,
                            sessionRuntime: runtime,
                            sessionId: created.sessionId,
                            sessionPort: UNEXPECTED_SESSION_PORT,
                        });

                        const state = await getProjectInitState(projects.identify(projectRoot).id);
                        await assertRejects(
                            () => fsStat(join(alternateRoot, "docs/domain-language.md")),
                            Error,
                            "ENOENT",
                        );
                        assertEquals(state?.initOffered, true);
                        assertEquals(state?.initDone, true);
                        assertEquals(typeof state?.offeredAt, "string");
                        assertEquals(typeof state?.doneAt, "string");
                        assertStringIncludes(
                            await fsReadFile(join(projectRoot, "docs", "domain-language.md"), "utf8"),
                            "Current fixture terminology.",
                        );
                        assertStringIncludes(assistantText.join(""), "Initialization inspection complete.");
                        assertEquals(ui.messages, [
                            {
                                message: "✅ Init complete. docs/domain-language.md has been written.",
                                error: undefined,
                            },
                        ]);
                    } finally {
                        unsubscribe();
                        runtime.closeSession(created.sessionId);
                    }
                },
            );

            await test.test("a second init reads the persisted guard and does not run another Agent", async () => {
                process.chdir(alternateRoot);
                const ui = createUi();
                await runInitCommand([], { uiAPI: ui.uiAPI, sessionPort: UNEXPECTED_SESSION_PORT });

                assertEquals(ui.messages.length, 1);
                assertStringIncludes(ui.messages[0].message, "Init has already been run");
                assertStringIncludes(ui.messages[0].message, projectRoot);
                assertEquals((await getProjectInitState(projects.identify(projectRoot).id))?.initDone, true);
            });

            await test.test(
                "init also honors the completion guard when admission restores a Project marker",
                async () => {
                    process.chdir(alternateRoot);
                    const { id } = projects.identify(projectRoot);
                    await rename(join(projectRoot, ".wld/project.json"), join(projectRoot, ".wld/project.json.backup"));
                    assertEquals(projects.identify(alternateRoot).id, undefined);
                    const ui = createUi();
                    await runInitCommand([], {
                        uiAPI: { ...ui.uiAPI, promptSelect: () => Promise.resolve("yes") },
                        sessionPort: UNEXPECTED_SESSION_PORT,
                    });
                    assertEquals(ui.messages.length, 1);
                    assertStringIncludes(ui.messages[0].message, "Init has already been run");
                    assertEquals(projects.identify(alternateRoot).id, id);
                },
            );
        },
    );
});
