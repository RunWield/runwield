import { captureForegroundProcess } from "@runwield/resources/process";
import { projects } from "@runwield/projects";
import { getHomeDir } from "@runwield/resources/home";
import { test } from "node:test";
import { mkdir as fsMkdir, readFile as fsReadFile, stat as fsStat, writeFile as fsWriteFile } from "node:fs/promises";
import process from "node:process";
import { ok as assert } from "node:assert/strict";
import { assertEquals, assertRejects, assertStringIncludes } from "../../../../test-support/assertions.ts";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import { join } from "node:path";
import { withRuntimeCommandFixture } from "../testing/runtime-command-fixture.ts";
import { createInteractiveSessionRuntime as createSessionRuntime } from "@runwield/session-runtime/services";
import { getProjectInitState, recordInitDone } from "./init-state.ts";
import { runInitCommand } from "./index.ts";
import type { InteractiveSessionPort } from "../../../tui/interactive-session-port.ts";
import type { RuntimeInteractionRequest, RuntimeInteractionResponse } from "@runwield/session-runtime/interactions";

interface InitUi {
    messages: Array<{ message: string; error?: boolean }>;
    uiAPI: Pick<import("../../../tui/api.ts").UiAPI, "appendSystemMessage">;
}

const UNEXPECTED_SESSION_PORT: InteractiveSessionPort = {
    startInteractiveSession: () =>
        Promise.reject(new Error("Unexpected interactive session in init confirmation test")),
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

async function readJsonFile(path: string) {
    return JSON.parse(await fsReadFile(path, "utf8")) as {
        verification_command?: string;
        worktree_setup_command?: string;
        codereview?: string;
    };
}

function choose(value: string): RuntimeInteractionResponse {
    return { outcome: "selected", value, valueLabel: value };
}

function text(value: string): RuntimeInteractionResponse {
    return { outcome: "text", value };
}

test("init confirms verification and setup and saves both through the existing tool", async () => {
    await withRuntimeCommandFixture(
        "init-verification-confirm-",
        async ({ projectRoot, settingsPath, setModelMessages }) => {
            await fsWriteFile(join(projectRoot, "package.json"), JSON.stringify({ scripts: { ci: "bun run test" } }));
            await fsMkdir(join(projectRoot, ".wld"));
            await fsWriteFile(join(projectRoot, ".wld", "settings.json"), '{ "codereview": "ask" }\n');
            const originalGlobalSettings = await fsReadFile(settingsPath, "utf8");
            process.chdir(projectRoot);
            setModelMessages([
                fauxAssistantMessage(
                    fauxToolCall("user_interview", {
                        question: {
                            id: "verification_command",
                            type: "multiple_choice",
                            prompt: "Which command should RunWield use to verify this project?",
                            choices: [
                                { value: "bun run ci", label: "bun run ci" },
                                { value: "bun run test", label: "bun run test" },
                                { value: "no_verification", label: "No verification command" },
                            ],
                            default: "bun run ci",
                        },
                    }),
                ),
                fauxAssistantMessage(
                    fauxToolCall("user_interview", {
                        question: {
                            id: "worktree_setup_command",
                            type: "multiple_choice",
                            prompt: "Which command prepares fresh worktrees and their hooks?",
                            choices: [
                                { value: "bun run install:locked", label: "bun run install:locked" },
                                { value: "none", label: "No setup required" },
                            ],
                        },
                    }),
                ),
                fauxAssistantMessage(
                    fauxToolCall("init_save_verification_command", {
                        command: "bun run ci",
                        setupCommand: "bun run install:locked",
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
            const runtime = createSessionRuntime();
            const created = await runtime.createSession({ cwd: projectRoot });
            const requests: RuntimeInteractionRequest[] = [];
            runtime.setInteractionAdapter(created.sessionId, {
                supportsInteraction: (typeName) => typeName === "select" || typeName === "text",
                requestInteraction: (request) => {
                    if (request.id === "init-project-files") return choose("yes");
                    requests.push(request);
                    return choose(requests.length === 1 ? "bun run ci" : "bun run install:locked");
                },
            });
            const ui = createUi();

            try {
                await runInitCommand([], {
                    uiAPI: ui.uiAPI,
                    sessionRuntime: runtime,
                    sessionId: created.sessionId,
                    sessionPort: UNEXPECTED_SESSION_PORT,
                });

                assertEquals(requests.length, 2);
                assertStringIncludes(requests[1].prompt, "fresh worktrees");
                assertStringIncludes(requests[0].prompt, "verify this project");
                assert(requests[0].options?.some((option) => option.value === "bun run ci"));
                assert(requests[0].options?.some((option) => option.label === "No verification command"));
                assertEquals(await readJsonFile(join(projectRoot, ".wld", "settings.json")), {
                    codereview: "ask",
                    verification_command: "bun run ci",
                    worktree_setup_command: "bun run install:locked",
                });
                assertEquals(await fsReadFile(settingsPath, "utf8"), originalGlobalSettings);
                assertEquals((await getProjectInitState(projects.identify(projectRoot).id))?.initDone, true);
                assertEquals(ui.messages, [
                    {
                        message: "✅ Init complete. docs/domain-language.md has been written.",
                        error: undefined,
                    },
                ]);
            } finally {
                runtime.closeSession(created.sessionId);
            }
        },
    );
});

test("init saves an Other verification command after user free text", async () => {
    await withRuntimeCommandFixture("init-verification-other-", async ({ projectRoot, setModelMessages }) => {
        await fsWriteFile(join(projectRoot, "package.json"), JSON.stringify({ scripts: { test: "vitest" } }));
        process.chdir(projectRoot);
        setModelMessages([
            fauxAssistantMessage(
                fauxToolCall("user_interview", {
                    question: {
                        id: "verification_command",
                        type: "multiple_choice",
                        prompt: "Which command should RunWield use to verify this project?",
                        choices: [
                            { value: "npm test", label: "npm test" },
                            { value: "no_verification", label: "No verification command" },
                        ],
                    },
                }),
            ),
            fauxAssistantMessage(
                fauxToolCall("init_save_verification_command", { command: "pnpm test", setupCommand: "" }),
            ),
            fauxAssistantMessage(
                fauxToolCall("write", {
                    path: "docs/domain-language.md",
                    content: "# Domain Language\n\n## Fixture\n\nOther command terminology.\n",
                }),
            ),
            fauxAssistantMessage(fauxText("Initialization inspection complete.")),
        ]);
        const runtime = createSessionRuntime();
        const created = await runtime.createSession({ cwd: projectRoot });
        const answers = [choose("other"), text("pnpm test")];
        runtime.setInteractionAdapter(created.sessionId, {
            supportsInteraction: (typeName) => typeName === "select" || typeName === "text",
            requestInteraction: (request) =>
                request.id === "init-project-files" ? choose("yes") : answers.shift() || { outcome: "canceled" },
        });

        try {
            await runInitCommand([], {
                uiAPI: createUi().uiAPI,
                sessionRuntime: runtime,
                sessionId: created.sessionId,
                sessionPort: UNEXPECTED_SESSION_PORT,
            });

            assertEquals(
                (await readJsonFile(join(projectRoot, ".wld", "settings.json"))).verification_command,
                "pnpm test",
            );
            assertEquals((await getProjectInitState(projects.identify(projectRoot).id))?.initDone, true);
        } finally {
            runtime.closeSession(created.sessionId);
        }
    });
});

test("init cancellation leaves verification unset and init incomplete", async () => {
    await withRuntimeCommandFixture("init-verification-cancel-", async ({ projectRoot, setModelMessages }) => {
        await fsWriteFile(join(projectRoot, "README.md"), "# fixture\n");
        process.chdir(projectRoot);
        setModelMessages([
            fauxAssistantMessage(
                fauxToolCall("user_interview", {
                    question: {
                        id: "verification_command",
                        type: "multiple_choice",
                        prompt: "Which command should RunWield use to verify this project?",
                        choices: [
                            { value: "bun run ci", label: "bun run ci" },
                            { value: "no_verification", label: "No verification command" },
                        ],
                    },
                }),
            ),
            fauxAssistantMessage(
                fauxToolCall("write", {
                    path: "docs/domain-language.md",
                    content: "# Domain Language\n\n## Fixture\n\nCanceled command terminology.\n",
                }),
            ),
            fauxAssistantMessage(fauxText("Verification command still needs confirmation.")),
        ]);
        const runtime = createSessionRuntime();
        const created = await runtime.createSession({ cwd: projectRoot });
        runtime.setInteractionAdapter(created.sessionId, {
            supportsInteraction: (typeName) => typeName === "select" || typeName === "text",
            requestInteraction: (request) =>
                request.id === "init-project-files" ? choose("yes") : { outcome: "canceled" },
        });
        const ui = createUi();

        try {
            await runInitCommand([], {
                uiAPI: ui.uiAPI,
                sessionRuntime: runtime,
                sessionId: created.sessionId,
                sessionPort: UNEXPECTED_SESSION_PORT,
            });

            await assertRejects(() => fsStat(join(projectRoot, ".wld", "settings.json")), Error, "ENOENT");
            assertEquals((await getProjectInitState(projects.identify(projectRoot).id))?.initDone, false);
            assertStringIncludes(ui.messages[0].message, "without saving a confirmed verification command");
            assertEquals(ui.messages[0].error, true);
        } finally {
            runtime.closeSession(created.sessionId);
        }
    });
});

for (const outcome of ["no", "canceled", "unsupported"] as const) {
    test(`init file consent ${outcome} leaves a fresh project untouched and explains how to retry`, async () => {
        await withRuntimeCommandFixture("init-file-consent-", async ({ projectRoot, setModelResponseFactories }) => {
            const initialized = await captureForegroundProcess("git", {
                cwd: projectRoot,
                args: ["init", "-b", "main"],
            });
            assert(initialized.success);
            await fsWriteFile(join(projectRoot, "README.md"), "Existing project\n");
            process.chdir(projectRoot);
            let modelCalls = 0;
            setModelResponseFactories([
                () => {
                    modelCalls++;
                    return fauxAssistantMessage(fauxText("Unexpected Init"));
                },
            ]);
            const runtime = createSessionRuntime();
            const { sessionId } = await runtime.createSession({
                selectDefaultAgent: true,
                cwd: projectRoot,
                deferPersistenceUntilFirstMessage: true,
            });
            const requests: RuntimeInteractionRequest[] = [];
            runtime.setInteractionAdapter(sessionId, {
                supportsInteraction: () => true,
                requestInteraction: (request) => {
                    requests.push(request);
                    return outcome === "no" ? choose("no") : { outcome };
                },
            });
            const ui = createUi();
            try {
                await runInitCommand([], {
                    projectRoot,
                    sessionRuntime: runtime,
                    sessionId,
                    uiAPI: ui.uiAPI,
                    sessionPort: UNEXPECTED_SESSION_PORT,
                });
                assertEquals(requests.length, 1);
                for (const path of [".wld/settings.json", "docs/domain-language.md", ".gitignore"]) {
                    assertStringIncludes(requests[0].prompt, path);
                    await assertRejects(() => fsStat(join(projectRoot, path)), Error, "ENOENT");
                }
                assertEquals(modelCalls, 0);
                assertEquals(projects.identify(projectRoot).id, undefined);
                await assertRejects(() => fsStat(join(getHomeDir(), ".wld/init-state.json")), Error, "ENOENT");
                assertStringIncludes(ui.messages[0].message, "Init cannot proceed");
                assertStringIncludes(ui.messages[0].message, "Run /init if you change your mind");
                assertEquals(await fsReadFile(join(projectRoot, "README.md"), "utf8"), "Existing project\n");
            } finally {
                await runtime.closeAllSessionsWhenIdle();
            }
        });
    });
}

for (const legacyInit of [false, true]) {
    test(`Init requires setup confirmation and can backfill an older Init: legacy=${legacyInit}`, async () => {
        await withRuntimeCommandFixture("init-setup-required-", async ({ projectRoot, setModelMessages }) => {
            await fsWriteFile(join(projectRoot, "README.md"), "# fixture\n");
            process.chdir(projectRoot);
            await fsMkdir(join(projectRoot, "docs"));
            await fsWriteFile(
                join(projectRoot, "docs/domain-language.md"),
                "# Domain Language\n\nCurrent terminology.\n",
            );
            if (legacyInit) await recordInitDone((await projects.open(projectRoot)).id);
            setModelMessages([
                fauxAssistantMessage(fauxToolCall("init_save_verification_command", { command: "bun run ci" })),
                fauxAssistantMessage(fauxText("Setup still needs confirmation.")),
            ]);
            const runtime = createSessionRuntime();
            const created = await runtime.createSession({ cwd: projectRoot });
            runtime.setInteractionAdapter(created.sessionId, {
                supportsInteraction: () => true,
                requestInteraction: () => choose("yes"),
            });
            const ui = createUi();
            try {
                const options = {
                    uiAPI: ui.uiAPI,
                    sessionRuntime: runtime,
                    sessionId: created.sessionId,
                    sessionPort: UNEXPECTED_SESSION_PORT,
                };
                await runInitCommand([], options);
                assertStringIncludes(
                    ui.messages.at(-1)?.message || "",
                    "without saving a confirmed worktree setup command",
                );
                assertEquals(
                    (await readJsonFile(join(projectRoot, ".wld/settings.json"))).worktree_setup_command,
                    undefined,
                );
                if (!legacyInit)
                    assertEquals((await getProjectInitState(projects.identify(projectRoot).id))?.initDone, false);
                setModelMessages([
                    fauxAssistantMessage(fauxToolCall("init_save_verification_command", { command: "bun run ci" })),
                    fauxAssistantMessage(fauxToolCall("init_save_verification_command", { setupCommand: "" })),
                    fauxAssistantMessage(fauxText("Both choices confirmed.")),
                ]);
                await runInitCommand([], options);
                assertEquals((await readJsonFile(join(projectRoot, ".wld/settings.json"))).worktree_setup_command, "");
                assertEquals((await getProjectInitState(projects.identify(projectRoot).id))?.initDone, true);
                assertStringIncludes(ui.messages.at(-1)?.message || "", "Init complete");
            } finally {
                runtime.closeSession(created.sessionId);
            }
        });
    });
}
