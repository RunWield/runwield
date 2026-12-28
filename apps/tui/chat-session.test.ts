import { getTUI } from "./tui.ts";
import type { UiAPI } from "./api.ts";
import { readdirSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { mkdir, unlink, writeFile } from "node:fs/promises";
import { stat as fsStat, writeFile as fsWriteFile } from "node:fs/promises";
import { join } from "node:path";
import { projects } from "@runwield/projects";
import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai";
import { test } from "node:test";
import { ok as assert } from "node:assert/strict";
import { parse as parseJsonc } from "@runwield/parsing/jsonc";
import process from "node:process";
import { assertEquals, assertRejects, assertStringIncludes } from "../../test-support/assertions.ts";
import {
    createInteractiveSessionRuntime as createSessionRuntime,
    SESSION_CHECKOUT_UNAVAILABLE,
} from "@runwield/session-runtime/services";

import { openOwnerCoordinationStore } from "@runwield/owner-coordination";
import { getRunWieldSessionsBaseDir } from "@runwield/session-runtime/persistence/host";
import {
    setCustomSetting,
    getCustomSetting,
    getSettingsManager,
    ONBOARDING_TUTORIAL_OFFER_HANDLED_SETTING_KEY,
} from "@runwield/pi-ai/settings";
import {
    createRuntimeCommandLinkedWorktree,
    withRuntimeCommandFixture,
} from "../cli/cmd/testing/runtime-command-fixture.ts";
import { NO_OPEN_BROWSER_PORT } from "@runwield/resources/browser";

import { createInteractiveTuiComposition } from "./interactive-tui-composition.ts";
import { VirtualTerminal } from "./testing/virtual-terminal.ts";
import { withTerminalStatusEnvironment } from "./testing/terminal-status-environment.ts";
import { getProjectInitState, recordInitDone, recordInitOffered } from "../cli/cmd/init/init-state.ts";
import { ONBOARDING_TUTORIAL_REQUEST, ONBOARDING_WARNING } from "./onboarding-content.ts";
import { setActiveSessionModel as setActiveModel } from "@runwield/session-runtime/model-selection";
import { persistThinkingLevel } from "./chat-session.ts";

async function waitForFolderConsent(terminal: VirtualTerminal): Promise<void> {
    const marker = "System or home folder detected. Continue?";
    const deadline = Date.now() + 10_000;
    let screen = "";
    while (Date.now() < deadline) {
        await terminal.flush();
        screen = terminal.getScreenText();
        if (screen.includes(marker)) return;
        await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assertStringIncludes(screen, marker);
}

test("setActiveModel delegates reconfiguration to SessionRuntime without persisting defaults", async () => {
    await withRuntimeCommandFixture("chat-session-model-persistence-", async ({ projectRoot }) => {
        const runtime = createSessionRuntime();
        try {
            const { sessionId } = await runtime.createSession({ cwd: projectRoot });
            await runtime.switchAgent(sessionId, { agentName: "router" });
            await setActiveModel(runtime, sessionId, "fixture-model", "runtime-command-fixture");
            assertEquals(runtime.getSessionSnapshot(sessionId)?.activeModel, {
                model: "fixture-model",
                provider: "runtime-command-fixture",
            });
            assertEquals(getSettingsManager(projectRoot).getDefaultModel(), "fixture-model");
            assertEquals(getSettingsManager(projectRoot).getDefaultProvider(), "runtime-command-fixture");
        } finally {
            runtime.closeAllSessions();
        }
    });
});

test("setActiveModel without a provider preserves the persisted default provider before Agent activation", async () => {
    await withRuntimeCommandFixture(
        "chat-session-model-provider-",
        async ({ projectRoot, settingsPath }) => {
            const runtime = createSessionRuntime();
            try {
                const { sessionId } = await runtime.createSession({ cwd: projectRoot });
                assert(!runtime.getSessionSnapshot(sessionId)?.activeAgent);
                assertEquals(await setActiveModel(runtime, sessionId, "replacement-model"), { status: "active" });
                const settings = parseJsonc(readFileSync(settingsPath, "utf8"));
                assert(settings && typeof settings === "object" && !Array.isArray(settings));
                assertEquals(
                    { model: settings.defaultModel, provider: settings.defaultProvider },
                    { model: "replacement-model", provider: "runtime-command-fixture" },
                );
                await setActiveModel(runtime, sessionId, "fixture-model", "");
                const explicit = parseJsonc(readFileSync(settingsPath, "utf8"));
                assert(explicit && typeof explicit === "object" && !Array.isArray(explicit));
                assertEquals(
                    { model: explicit.defaultModel, provider: explicit.defaultProvider },
                    {
                        model: "fixture-model",
                        provider: "",
                    },
                );
            } finally {
                runtime.closeAllSessions();
            }
        },
        { additionalModels: [{ id: "replacement-model", name: "Replacement Model" }] },
    );
});

test("setActiveModel rejects a missing real Runtime session", async () => {
    await withRuntimeCommandFixture("chat-session-missing-model-session-", async () => {
        const runtime = createSessionRuntime();
        await assertRejects(
            () => setActiveModel(runtime, "missing-session", "model", "test"),
            Error,
            "missing runtime session",
        );
    });
});

test("interactive chat reports its Session status through the active terminal", async () => {
    await withRuntimeCommandFixture("chat-session-terminal-status-", async ({ projectRoot }) => {
        process.chdir(projectRoot);
        await withTerminalStatusEnvironment(async () => {
            const terminal = new VirtualTerminal({ columns: 100, rows: 30 });
            const composition = await createInteractiveTuiComposition(null, {
                browser: NO_OPEN_BROWSER_PORT,
                terminal,
                skipModelWelcome: true,
            });
            try {
                assertStringIncludes(terminal.writes, "\x1b]7501;state=idle:app=runwield\x1b\\");
            } finally {
                await composition.dispose();
            }
            assertStringIncludes(terminal.writes, "\x1b]7501;state=clear\x1b\\");
        });
    });
});

test("CORE-TUI-NAME-3: the sidebar shows a rename on the next render", async () => {
    await withRuntimeCommandFixture("chat-session-live-rename-", async ({ projectRoot }) => {
        process.chdir(projectRoot);
        const seed = createSessionRuntime();
        const initial = await seed.createSession({ cwd: projectRoot });
        const savedId = seed.getSessionSnapshot(initial.sessionId)?.managed?.runwieldSessionId;
        await seed.closeAllSessions();
        assert(savedId);
        const terminal = new VirtualTerminal({ columns: 156, rows: 30 });
        const composition = await createInteractiveTuiComposition(null, {
            browser: NO_OPEN_BROWSER_PORT,
            terminal,
            skipModelWelcome: true,
            sessionStartMode: "continue",
            resumeSessionId: savedId,
        });
        try {
            const { runtime, sessionId } = composition;
            await composition.waitForIdle();
            assertStringIncludes(terminal.getScreenText(), "Untitled Session");
            assertEquals(terminal.title, "W.");

            const name = "Repair check results";
            assert((await runtime.renameSession(sessionId, name)).ok);
            await composition.waitForIdle();
            assertStringIncludes(terminal.getScreenText(), name);
            assertEquals(terminal.title, `W. ${name}`);
        } finally {
            await composition.dispose();
        }
    });
});

test("TUI resume preserves the Session thinking choice over the global default", async () => {
    await withRuntimeCommandFixture("chat-session-resume-thinking-", async ({ projectRoot }) => {
        process.chdir(projectRoot);
        await persistThinkingLevel("high", projectRoot);
        const runtime = createSessionRuntime();
        let resumeSessionId = "";
        try {
            const created = await runtime.createSession({ cwd: projectRoot });
            await runtime.switchAgent(created.sessionId, { agentName: "guide" });
            await runtime.setSessionThinkingLevel(created.sessionId, "low");
            resumeSessionId = runtime.getSessionSnapshot(created.sessionId)?.managed?.runwieldSessionId || "";
        } finally {
            await runtime.closeAllSessionsWhenIdle();
        }
        const composition = await createInteractiveTuiComposition(null, {
            browser: NO_OPEN_BROWSER_PORT,
            terminal: new VirtualTerminal({ columns: 100, rows: 30 }),
            skipModelWelcome: true,
            sessionStartMode: "continue",
            resumeSessionId,
        });
        try {
            await composition.waitForIdle();
            assertEquals(composition.runtime.getSessionSnapshot(composition.sessionId)?.thinkingLevel, "low");
        } finally {
            await composition.dispose();
        }
    });
});

test("TUI resume asks before restoring saved tutorial guidance", async () => {
    await withRuntimeCommandFixture("chat-session-resume-tutorial-", async ({ projectRoot, setModelResponse }) => {
        process.chdir(projectRoot);
        setModelResponse("Choose a small change.");
        const runtime = createSessionRuntime();
        let resumeSessionId = "";
        try {
            const created = await runtime.createSession({ cwd: projectRoot });
            await runtime.promptUserTurn(created.sessionId, {
                initialRequest: "Start tutorial",
                initialImages: [],
                agentName: "planner",
                initialTutorialContext: {
                    version: 1,
                    guidanceEnabled: true,
                    shownExplanationIds: ["choose-improvement"],
                    recapShown: false,
                    planId: null,
                },
            });
            resumeSessionId = runtime.getSessionSnapshot(created.sessionId)?.managed?.runwieldSessionId || "";
        } finally {
            await runtime.closeAllSessionsWhenIdle();
        }

        const prompts: string[] = [];
        const composition = await createInteractiveTuiComposition(null, {
            browser: NO_OPEN_BROWSER_PORT,
            terminal: new VirtualTerminal({ columns: 100, rows: 30 }),
            skipModelWelcome: true,
            sessionStartMode: "continue",
            resumeSessionId,
            configureUiAPI: (uiAPI) => {
                driveSelect(uiAPI, (title) => {
                    prompts.push(title);
                    return Promise.resolve(title.includes("Resume tutorial guidance") ? "without" : null);
                });
            },
        });
        try {
            await composition.waitForIdle();
            assertEquals(
                prompts.some((title) => title.includes("Resume tutorial guidance")),
                true,
            );
            assertEquals(
                composition.runtime.getSessionSnapshot(composition.sessionId)?.tutorialContext?.guidanceEnabled,
                false,
            );
        } finally {
            await composition.dispose();
        }
    });
});

test("chat session starts a real composed TUI through the public composition interface", async () => {
    await withRuntimeCommandFixture("chat-session-composed-startup-", async () => {
        const terminal = new VirtualTerminal({ columns: 100, rows: 30 });
        const readySessions: string[] = [];
        const composition = await createInteractiveTuiComposition(null, {
            browser: NO_OPEN_BROWSER_PORT,
            terminal,
            skipModelWelcome: true,
            sessionStartMode: "new",
            initialAgentName: "operator",
            onSessionReady: (sessionId) => readySessions.push(sessionId),
        });
        try {
            await composition.waitForIdle();
            assertEquals(readySessions, [composition.sessionId]);
            assertEquals(composition.runtime.getSessionSnapshot(composition.sessionId)?.busy, false);
            assertStringIncludes(terminal.getScreenText(), "RunWield");
        } finally {
            await composition.dispose();
        }
    });
});

test("chat session starts in a Project registered by Workspace", async () => {
    await withRuntimeCommandFixture("chat-session-managed-project-startup-", async ({ projectRoot }) => {
        const store = openOwnerCoordinationStore();
        const terminal = new VirtualTerminal({ columns: 100, rows: 30 });
        const readySessions: string[] = [];
        try {
            store.projects.register({ root: projectRoot });
            process.chdir(projectRoot);
            const composition = await createInteractiveTuiComposition(null, {
                browser: NO_OPEN_BROWSER_PORT,
                terminal,
                skipModelWelcome: true,
                sessionStartMode: "new",
                initialAgentName: "operator",
                onSessionReady: (sessionId) => readySessions.push(sessionId),
            });
            try {
                await composition.waitForIdle();
                assertEquals(readySessions, [composition.sessionId]);
                const snapshot = composition.runtime.getSessionSnapshot(composition.sessionId);
                assertEquals(snapshot?.activeAgent, "operator");
                assertEquals(snapshot?.sessionManagerId, null);
                assertEquals(snapshot?.managed, null);
                const project = store.ensureRuntimeProject({ root: projectRoot });
                assertEquals((await store.listProjectSessions(project.projectId)).sessions, []);
                assertStringIncludes(terminal.getScreenText(), "RunWield");
            } finally {
                await composition.dispose();
            }
        } finally {
            store.close();
        }
    });
});

test("chat session startup does not show busy or thinking output before a turn", async () => {
    await withRuntimeCommandFixture("chat-session-no-phantom-startup-output-", async ({ projectRoot }) => {
        const terminal = new VirtualTerminal({ columns: 100, rows: 30 });
        const transientEvents: string[] = [];
        const busyStates: boolean[] = [];
        let thinkingBlocks = 0;
        let clearMessages = 0;
        process.chdir(projectRoot);
        await setCustomSetting(ONBOARDING_TUTORIAL_OFFER_HANDLED_SETTING_KEY, true, "global", projectRoot);
        const composition = await createInteractiveTuiComposition(null, {
            browser: NO_OPEN_BROWSER_PORT,
            terminal,
            sessionStartMode: "new",
            configureUiAPI: (uiAPI) => {
                const originalSetBusy = uiAPI.setBusy?.bind(uiAPI);
                uiAPI.setBusy = (busy) => {
                    busyStates.push(busy);
                    if (busy) transientEvents.push("busy:true");
                    originalSetBusy?.(busy);
                };
                const originalAppendThinkingStart = uiAPI.appendThinkingStart?.bind(uiAPI);
                uiAPI.appendThinkingStart = () => {
                    thinkingBlocks += 1;
                    transientEvents.push("thinking:start");
                    return originalAppendThinkingStart?.() || { appendDelta: () => {}, end: () => {} };
                };
                const originalClearMessages = uiAPI.clearMessages?.bind(uiAPI);
                uiAPI.clearMessages = () => {
                    clearMessages += 1;
                    transientEvents.push("messages:clear");
                    originalClearMessages?.();
                };
                const originalSetRunningTasks = uiAPI.setRunningTasks?.bind(uiAPI);
                uiAPI.setRunningTasks = (tasks) => {
                    if (tasks.length > 0) transientEvents.push("tasks:set");
                    originalSetRunningTasks?.(tasks);
                };
                const originalStartToolExecution = uiAPI.startToolExecution?.bind(uiAPI);
                uiAPI.startToolExecution = (id, toolName, title, args) => {
                    transientEvents.push(`tool:${toolName}`);
                    return (
                        originalStartToolExecution?.(id, toolName, title, args) || {
                            headerText: title,
                            bodyText: "",
                            startTime: Date.now(),
                            setTitle: () => {},
                            setOutput: () => {},
                            endExecution: () => {},
                        }
                    );
                };
            },
        });
        try {
            await composition.waitForIdle();
            assertEquals(transientEvents, []);
            assertEquals(busyStates.includes(true), false);
            assertEquals(thinkingBlocks, 0);
            assertEquals(clearMessages, 0);
            assertStringIncludes(terminal.getScreenText(), "wld import");
            const snapshot = composition.runtime.getSessionSnapshot(composition.sessionId);
            assertEquals(snapshot?.activeAgent, "router");
            assertEquals(snapshot?.sessionManagerId, null);
            assertEquals(snapshot?.managed, null);
            await assertRejects(() => fsStat(getRunWieldSessionsBaseDir()), Error, "ENOENT");
        } finally {
            await composition.dispose();
        }
    });
});

test("slash resume can list from an unpersisted new-session shell", async () => {
    await withRuntimeCommandFixture("chat-session-lazy-resume-", async ({ projectRoot }) => {
        process.chdir(projectRoot);
        const terminal = new VirtualTerminal({ columns: 100, rows: 30 });
        const composition = await createInteractiveTuiComposition(null, {
            browser: NO_OPEN_BROWSER_PORT,
            terminal,
            skipModelWelcome: true,
            sessionStartMode: "new",
        });
        try {
            terminal.typeText("/resume");
            terminal.pressEnter();
            await composition.waitForIdle();
            await terminal.flush();
            assertStringIncludes(terminal.getScreenText(), "No recent sessions found to resume.");
            const snapshot = composition.runtime.getSessionSnapshot(composition.sessionId);
            assertEquals(snapshot?.sessionManagerId, null);
            assertEquals(snapshot?.managed, null);
        } finally {
            await composition.dispose();
        }
    });
});

test("automatic onboarding Skip persists globally and creates no managed Session", async () => {
    await withRuntimeCommandFixture(
        "chat-session-onboarding-skip-",
        async ({ projectRoot, alternateRoot }) => {
            await fsWriteFile(`${projectRoot}/README.md`, "project\n");
            await fsWriteFile(`${alternateRoot}/README.md`, "alternate\n");
            await recordInitOffered((await projects.open(projectRoot)).id);
            process.chdir(projectRoot);
            const prompts: string[] = [];
            const first = await createInteractiveTuiComposition(null, {
                browser: NO_OPEN_BROWSER_PORT,
                terminal: new VirtualTerminal({ columns: 100, rows: 30 }),
                configureUiAPI: (uiAPI) => {
                    driveSelect(uiAPI, (title) => {
                        prompts.push(title);
                        return Promise.resolve(title.includes(ONBOARDING_WARNING) ? "skip" : "no");
                    });
                },
            });
            try {
                assertEquals(
                    prompts.some((title) => title.includes(ONBOARDING_WARNING)),
                    true,
                );
                assertStringIncludes(prompts.find((title) => title.includes(ONBOARDING_WARNING)) || "", projectRoot);
                assertEquals(first.runtime.getSessionSnapshot(first.sessionId)?.managed, null);
                assertEquals(
                    getCustomSetting(ONBOARDING_TUTORIAL_OFFER_HANDLED_SETTING_KEY, "global", projectRoot),
                    true,
                );
            } finally {
                await first.dispose();
            }

            await recordInitOffered((await projects.open(alternateRoot)).id);
            process.chdir(alternateRoot);
            let offeredAgain = false;
            const second = await createInteractiveTuiComposition(null, {
                browser: NO_OPEN_BROWSER_PORT,
                terminal: new VirtualTerminal({ columns: 100, rows: 30 }),
                configureUiAPI: (uiAPI) => {
                    driveSelect(uiAPI, (title) => {
                        if (title.includes(ONBOARDING_WARNING)) offeredAgain = true;
                        return Promise.resolve("no");
                    });
                },
            });
            try {
                assertEquals(offeredAgain, false);
                assertEquals(second.runtime.getSessionSnapshot(second.sessionId)?.managed, null);
            } finally {
                await second.dispose();
            }
        },
        { offerTutorial: true },
    );
});

test("automatic onboarding Start submits one real Planner turn after consent", async () => {
    await withRuntimeCommandFixture(
        "chat-session-onboarding-start-",
        async ({ projectRoot, setModelResponse }) => {
            await fsWriteFile(`${projectRoot}/README.md`, "project\n");
            await recordInitOffered((await projects.open(projectRoot)).id);
            process.chdir(projectRoot);
            setModelResponse("Choose one of these small changes.");
            const submitted: string[] = [];
            const prompts: string[] = [];
            const composition = await createInteractiveTuiComposition(null, {
                browser: NO_OPEN_BROWSER_PORT,
                terminal: new VirtualTerminal({ columns: 100, rows: 30 }),
                onSessionReady: (sessionId, runtime) => {
                    runtime.subscribeSessionEvents(sessionId, (event) => {
                        if (event.type === "user_message") submitted.push(event.text);
                    });
                },
                configureUiAPI: (uiAPI) => {
                    driveSelect(uiAPI, (title) => {
                        prompts.push(title);
                        return Promise.resolve(title.includes(ONBOARDING_WARNING) ? "start" : "no");
                    });
                },
            });
            try {
                assertEquals(submitted, [ONBOARDING_TUTORIAL_REQUEST]);
                assertEquals(composition.runtime.getSessionSnapshot(composition.sessionId)?.activeAgent, "planner");
                assertEquals(composition.runtime.getSessionSnapshot(composition.sessionId)?.tutorialContext, {
                    version: 1,
                    guidanceEnabled: true,
                    shownExplanationIds: ["choose-improvement"],
                    recapShown: false,
                    planId: null,
                });
                assertStringIncludes(prompts.find((title) => title.includes(ONBOARDING_WARNING)) || "", projectRoot);
            } finally {
                await composition.dispose();
            }
        },
        { offerTutorial: true },
    );
});

test("automatic onboarding Start in an Empty Project Directory submits one real Planner turn", async () => {
    await withRuntimeCommandFixture(
        "chat-session-onboarding-empty-start-",
        async ({ projectRoot, setModelResponse }) => {
            await recordInitOffered((await projects.open(projectRoot)).id);
            process.chdir(projectRoot);
            setModelResponse("Choose one of these small starter projects.");
            const submitted: string[] = [];
            const composition = await createInteractiveTuiComposition(null, {
                browser: NO_OPEN_BROWSER_PORT,
                terminal: new VirtualTerminal({ columns: 100, rows: 30 }),
                onSessionReady: (sessionId, runtime) => {
                    runtime.subscribeSessionEvents(sessionId, (event) => {
                        if (event.type === "user_message") submitted.push(event.text);
                    });
                },
                configureUiAPI: (uiAPI) => {
                    driveSelect(uiAPI, (title) => Promise.resolve(title.includes(ONBOARDING_WARNING) ? "start" : "no"));
                },
            });
            try {
                assertEquals(submitted, [ONBOARDING_TUTORIAL_REQUEST]);
                assertEquals(composition.runtime.getSessionSnapshot(composition.sessionId)?.activeAgent, "planner");
                assertEquals(composition.runtime.getSessionSnapshot(composition.sessionId)?.tutorialContext, {
                    version: 1,
                    guidanceEnabled: true,
                    shownExplanationIds: ["choose-improvement"],
                    recapShown: false,
                    planId: null,
                });
            } finally {
                await composition.dispose();
            }
        },
        { offerTutorial: true },
    );
});

const STARTUP_INIT_OFFER = "Would you like to run /init";
const TUTORIAL_INIT_OFFER = "Run /init before the tutorial";
const INIT_FILE_CONSENT = "Init will create or update these project files";

async function initTerminal(cwd: string, choose: (title: string) => string | null, startupIntent?: "onboard" | "init") {
    process.chdir(cwd); // The Runtime Command fixture holds the process-global lock.
    const terminal = new VirtualTerminal({ columns: 120, rows: 40 });
    const prompts: string[] = [];
    const submitted: string[] = [];
    const composition = await createInteractiveTuiComposition(startupIntent === "init" ? "/init" : null, {
        browser: NO_OPEN_BROWSER_PORT,
        terminal,
        startupIntent,
        onSessionReady: (sessionId, runtime) => {
            runtime.subscribeSessionEvents(sessionId, (event) => {
                if (event.type === "user_message") submitted.push(event.text);
            });
        },
        configureUiAPI: (uiAPI) => {
            driveSelect(uiAPI, (title) => {
                prompts.push(title);
                return Promise.resolve(choose(title));
            });
        },
    });
    return {
        composition,
        terminal,
        prompts,
        submitted,
        async submit(command: string) {
            terminal.typeText(command);
            terminal.pressEnter();
            await composition.waitForIdle();
            await terminal.flush();
        },
    };
}

test("R1-1: truncated Init state does not prevent chat startup in an identified Project", async () => {
    await withRuntimeCommandFixture("chat-session-invalid-init-state-", async ({ homeDir, projectRoot }) => {
        await writeFile(join(projectRoot, "README.md"), "# Fixture\n");
        await projects.open(projectRoot);
        await writeFile(join(homeDir, ".wld/init-state.json"), '{"project:');

        const chat = await initTerminal(projectRoot, () => "no");
        try {
            await chat.submit("/help model");
            assertStringIncludes(chat.terminal.getScreenText(), "Usage (model):");
        } finally {
            await chat.composition.dispose();
        }
    });
});

test("R2-3: explicit onboarding reaches consent and can skip when Init state cannot be read", async () => {
    await withRuntimeCommandFixture("chat-session-unreadable-init-state-", async ({ homeDir, projectRoot }) => {
        await writeFile(join(projectRoot, "README.md"), "# Fixture\n");
        await projects.open(projectRoot);
        const statePath = join(homeDir, ".wld/init-state.json");
        await mkdir(statePath);

        const chat = await initTerminal(projectRoot, () => "skip", "onboard");
        try {
            assertEquals(chat.prompts.length, 1);
            assertStringIncludes(chat.prompts[0], ONBOARDING_WARNING);
            assertEquals(chat.submitted, []);
            await chat.submit("/help model");
            assertStringIncludes(chat.terminal.getScreenText(), "Usage (model):");
            assert((await fsStat(statePath)).isDirectory());
        } finally {
            await chat.composition.dispose();
        }
    });
});

test("CORE-INIT-3: declining Init in a worktree suppresses startup and Tutorial Init for the Project", async () => {
    for (const firstOffer of ["startup", "onboard"] as const) {
        await withRuntimeCommandFixture("chat-session-shared-init-offer-", async (fixture) => {
            const { projectRoot, alternateRoot, setModelResponse } = fixture;
            await createRuntimeCommandLinkedWorktree(projectRoot, alternateRoot);
            const nested = join(alternateRoot, "nested");
            await mkdir(nested);
            setModelResponse("Choose a small change in this Project.");
            const first = await initTerminal(
                nested,
                (title) => (title.includes(ONBOARDING_WARNING) ? "start" : "no"),
                firstOffer === "onboard" ? "onboard" : undefined,
            );
            try {
                await first.composition.waitForIdle();
                if (firstOffer === "startup") {
                    assertEquals(first.prompts.length, 1);
                    assertStringIncludes(first.prompts[0], STARTUP_INIT_OFFER);
                    assertEquals(first.submitted, []);
                } else {
                    assertEquals(first.prompts.length, 2);
                    assertStringIncludes(first.prompts[0], ONBOARDING_WARNING);
                    assertStringIncludes(first.prompts[1], TUTORIAL_INIT_OFFER);
                    assertEquals(first.submitted, [ONBOARDING_TUTORIAL_REQUEST]);
                    assertStringIncludes(first.terminal.getScreenText(), "Choose a small change in this Project.");
                    setModelResponse("Choose a small change in this Project.");
                }
            } finally {
                await first.composition.dispose();
            }

            const fresh = await initTerminal(projectRoot, (title) =>
                title.includes(ONBOARDING_WARNING) ? "start" : "no",
            );
            try {
                assertEquals(fresh.prompts, []);
                assertEquals(fresh.submitted, []);
                await fresh.submit("/onboard");
                assertEquals(fresh.prompts.length, 1);
                assertStringIncludes(fresh.prompts[0], ONBOARDING_WARNING);
                assertEquals(fresh.submitted, [ONBOARDING_TUTORIAL_REQUEST]);
                assertStringIncludes(fresh.terminal.getScreenText(), "Choose a small change in this Project.");
            } finally {
                await fresh.composition.dispose();
            }
        });
    }
});

test("CORE-INIT-5: completed Init is shared and a missing glossary allows manual recovery only", async () => {
    await withRuntimeCommandFixture("chat-session-init-recovery-", async (fixture) => {
        const { projectRoot, alternateRoot, setModelResponseFactory } = fixture;
        await createRuntimeCommandLinkedWorktree(projectRoot, alternateRoot);
        const { id } = await projects.open(projectRoot);
        const glossary = "docs/domain-language.md";
        const settings = join(projectRoot, ".wld/settings.json");
        await mkdir(join(projectRoot, "docs"));
        await writeFile(join(projectRoot, glossary), "# Project glossary\n");
        await setCustomSetting("worktree_setup_command", "", "project", projectRoot);
        await recordInitDone(id);
        const recorded = await getProjectInitState(id);
        const savedSettings = readFileSync(settings, "utf8");
        let modelCalls = 0;
        setModelResponseFactory(() => {
            modelCalls++;
            return fauxAssistantMessage(fauxText("Unexpected Init"));
        });
        await assertRejects(() => fsStat(join(alternateRoot, glossary)), Error, "ENOENT");

        const completed = await initTerminal(alternateRoot, () => "no");
        try {
            await completed.submit("/init");
            assertEquals(completed.prompts, []);
            assertStringIncludes(completed.terminal.getScreenText(), "already initialized");

            await unlink(join(projectRoot, glossary));
            await completed.submit("/init");
            assertEquals(completed.prompts.length, 1);
            assertStringIncludes(completed.prompts[0], INIT_FILE_CONSENT);
        } finally {
            await completed.composition.dispose();
        }

        const recovery = await initTerminal(alternateRoot, () => "no");
        try {
            assertEquals(recovery.prompts, []);
            await recovery.submit("/init");
            assertEquals(recovery.prompts.length, 1);
            assertStringIncludes(recovery.prompts[0], INIT_FILE_CONSENT);
            assertStringIncludes(recovery.terminal.getScreenText(), "Run /init if you");
            assertEquals(modelCalls, 0);
            assertEquals(await getProjectInitState(id), recorded);
            assertEquals(readFileSync(settings, "utf8"), savedSettings);
            for (const root of [projectRoot, alternateRoot]) {
                await assertRejects(() => fsStat(join(root, glossary)), Error, "ENOENT");
                await assertRejects(() => fsStat(join(root, ".gitignore")), Error, "ENOENT");
            }
            await assertRejects(() => fsStat(join(alternateRoot, ".wld/settings.json")), Error, "ENOENT");
        } finally {
            await recovery.composition.dispose();
        }
    });
});

test("CORE-INIT-6: refusing file consent after accepting the offer leaves Init available without another offer", async () => {
    await withRuntimeCommandFixture("chat-session-init-refusal-", async ({ projectRoot, alternateRoot }) => {
        await createRuntimeCommandLinkedWorktree(projectRoot, alternateRoot);
        const { id } = await projects.open(projectRoot);
        const first = await initTerminal(projectRoot, (title) => (title.includes(STARTUP_INIT_OFFER) ? "yes" : "no"));
        try {
            assertEquals(first.prompts.length, 2);
            assertStringIncludes(first.prompts[0], STARTUP_INIT_OFFER);
            assertStringIncludes(first.prompts[1], INIT_FILE_CONSENT);
            const state = await getProjectInitState(id);
            assertEquals(state?.initOffered, true);
            assertEquals(state?.initDone, false);
            assertEquals(first.composition.runtime.getSessionSnapshot(first.composition.sessionId)?.managed, null);
        } finally {
            await first.composition.dispose();
        }

        const fresh = await initTerminal(alternateRoot, () => "no");
        try {
            assertEquals(fresh.prompts, []);
            await fresh.submit("/init");
            assertEquals(fresh.prompts.length, 1);
            assertStringIncludes(fresh.prompts[0], INIT_FILE_CONSENT);
        } finally {
            await fresh.composition.dispose();
        }
    });
});

test("CLI Init's model setup handoff does not admit a Project before file consent", async () => {
    await withRuntimeCommandFixture("chat-session-explicit-init-", async ({ projectRoot }) => {
        await writeFile(join(projectRoot, "README.md"), "# Fixture\n");
        const init = await initTerminal(projectRoot, () => "no", "init");
        try {
            await init.composition.waitForIdle();
            assertEquals(init.prompts.length, 1);
            assertStringIncludes(init.prompts[0], INIT_FILE_CONSENT);
            assertEquals(projects.identify(projectRoot).id, undefined);
            assertEquals(init.composition.runtime.getSessionSnapshot(init.composition.sessionId)?.managed, null);
        } finally {
            await init.composition.dispose();
        }
    });
});

test("cancelled tutorial Init choice returns to input without discovery", async () => {
    await withRuntimeCommandFixture(
        "chat-session-onboarding-init-cancel-",
        async ({ projectRoot, setModelResponse }) => {
            await fsWriteFile(`${projectRoot}/README.md`, "project\n");
            process.chdir(projectRoot);
            setModelResponse("This Planner turn must not run.");
            const submitted: string[] = [];
            const composition = await createInteractiveTuiComposition(null, {
                browser: NO_OPEN_BROWSER_PORT,
                terminal: new VirtualTerminal({ columns: 100, rows: 30 }),
                startupIntent: "onboard",
                onSessionReady: (sessionId, runtime) => {
                    runtime.subscribeSessionEvents(sessionId, (event) => {
                        if (event.type === "user_message") submitted.push(event.text);
                    });
                },
                configureUiAPI: (uiAPI) => {
                    driveSelect(uiAPI, (title) => {
                        if (title.includes(ONBOARDING_WARNING)) return Promise.resolve("start");
                        if (title.includes("Run /init before the tutorial")) return Promise.resolve(null);
                        return Promise.resolve(null);
                    });
                },
            });
            try {
                await composition.waitForIdle();
                assertEquals(submitted, []);
                assertEquals(composition.runtime.getSessionSnapshot(composition.sessionId)?.tutorialContext, null);
            } finally {
                await composition.dispose();
            }
        },
    );
});

test("explicit onboarding shows consent before model setup or Init", async () => {
    await withRuntimeCommandFixture(
        "chat-session-explicit-onboarding-consent-",
        async ({ projectRoot }) => {
            await fsWriteFile(`${projectRoot}/README.md`, "project\n");
            process.chdir(projectRoot);
            const prompts: string[] = [];
            const composition = await createInteractiveTuiComposition(null, {
                browser: NO_OPEN_BROWSER_PORT,
                terminal: new VirtualTerminal({ columns: 100, rows: 30 }),
                startupIntent: "onboard",
                configureUiAPI: (uiAPI) => {
                    driveSelect(uiAPI, (title) => {
                        prompts.push(title);
                        return Promise.resolve("skip");
                    });
                },
            });
            try {
                assertEquals(prompts.length, 1);
                assertStringIncludes(prompts[0], ONBOARDING_WARNING);
                assertStringIncludes(prompts[0], projectRoot);
                const snapshot = composition.runtime.getSessionSnapshot(composition.sessionId);
                assertEquals(snapshot?.managed, null);
                assertEquals(snapshot?.activeAgent, null);
            } finally {
                await composition.dispose();
            }
        },
        { providerState: "none" },
    );
});

// Capture real storage and project artifacts, including transcript bytes and continuation metadata.
function startupFiles(root: string): Record<string, number[]> {
    const files: Record<string, number[]> = {};
    function visit(path: string) {
        for (const entry of readdirSync(path, { withFileTypes: true })) {
            const child = `${path}/${entry.name}`;
            if (entry.isDirectory()) {
                files[`${child}/`] = [];
                visit(child);
            } else if (entry.isFile()) {
                // Earlier Session setup can still update derived search marker timestamps.
                // Keep their paths in the snapshot; compare Session and settings bytes exactly.
                files[child] = path === `${root}/.runwield-workspace-search-refresh` ? [] : [...readFileSync(child)];
            }
        }
    }
    visit(root);
    return files;
}

for (const cancel of ["quit", "escape", "ctrl-c", "end-input"]) {
    test(`home startup ${cancel} stops before Session creation`, async () => {
        await withRuntimeCommandFixture("home-startup-cancel-", async ({ homeDir }) => {
            process.chdir(homeDir); // Runtime fixture holds the process-global lock.
            const terminal = new VirtualTerminal({ columns: 100, rows: 30 });
            if (cancel === "quit") {
                const runtime = createSessionRuntime();
                try {
                    const created = await runtime.createSession({ cwd: homeDir });
                    await runtime.switchAgent(created.sessionId, { agentName: "operator" });
                } finally {
                    await runtime.closeAllSessionsWhenIdle();
                }
            }
            const before = startupFiles(homeDir);
            let sessionReady = false;
            let lifecycleReady = false;
            const pending = createInteractiveTuiComposition("do not submit", {
                browser: NO_OPEN_BROWSER_PORT,
                terminal,
                sessionStartMode: cancel === "quit" ? "continue" : "new",
                onLifecycleReady: () => {
                    lifecycleReady = true;
                },
                onSessionReady: () => {
                    sessionReady = true;
                },
            });
            // Attach the rejection handler before driving the selector.
            const rejected = assertRejects(() => pending, Error, "Project startup canceled");
            await new Promise((resolve) => setTimeout(resolve, 30));
            await terminal.flush();
            assertStringIncludes(terminal.getScreenText(), "System or home folder detected. Continue?");
            assertEquals(sessionReady, false);
            const pendingLifecycleReady = lifecycleReady;
            const pendingFiles = startupFiles(homeDir);
            if (cancel === "escape") terminal.pressEscape();
            else if (cancel === "ctrl-c") terminal.pressCtrlC();
            else if (cancel === "end-input") terminal.input("\x04");
            else terminal.pressEnter();
            await rejected;
            assertEquals(pendingLifecycleReady, false);
            assertEquals(pendingFiles, before);
            assertEquals(lifecycleReady, false);
            assertEquals(startupFiles(homeDir), before);
            assertEquals(sessionReady, false);
            assertEquals(terminal.stopped, true);
        });
    });
}
test("continued home suppresses automatic offers without persisting decisions and asks once", async () => {
    await withRuntimeCommandFixture(
        "home-startup-continue-",
        async ({ homeDir }) => {
            process.chdir(homeDir);
            const before = getCustomSetting(ONBOARDING_TUTORIAL_OFFER_HANDLED_SETTING_KEY, "global", homeDir);
            const projectIdBefore = projects.identify(homeDir).id;
            const initBefore = await getProjectInitState(projectIdBefore);
            const terminal = new VirtualTerminal({ columns: 100, rows: 30 });
            const prompts: string[] = [];
            let ready = false;
            const pending = createInteractiveTuiComposition(null, {
                browser: NO_OPEN_BROWSER_PORT,
                terminal,
                onSessionReady: () => {
                    ready = true;
                },
                configureUiAPI: (uiAPI) => {
                    driveSelect(uiAPI, (title) => {
                        prompts.push(title);
                        return Promise.resolve(null);
                    });
                },
            });
            await new Promise((resolve) => setTimeout(resolve, 30));
            assertEquals(ready, false);
            terminal.input("\x1b[B");
            terminal.pressEnter();
            const composition = await pending;
            try {
                await composition.waitForIdle(10_000);
                assertEquals(prompts, []);
                assertEquals(projects.identify(homeDir).id, projectIdBefore);
                assertEquals(await getProjectInitState(projectIdBefore), initBefore);
                assertEquals(
                    getCustomSetting(ONBOARDING_TUTORIAL_OFFER_HANDLED_SETTING_KEY, "global", homeDir),
                    before,
                );
                assertEquals(terminal.getScreenText().includes("Empty Project Directory"), false);
                const { confirmProjectDirectory } = await import("./directory-warning.ts");
                assertEquals(await confirmProjectDirectory(homeDir), true);
            } finally {
                await composition.dispose();
            }
        },
        { offerTutorial: true },
    );
});

test("home initial request reaches the real runtime only after Continue", async () => {
    await withRuntimeCommandFixture("home-startup-request-", async ({ homeDir, setModelResponse }) => {
        process.chdir(homeDir);
        setModelResponse("Confirmed folder request received.");
        const terminal = new VirtualTerminal({ columns: 100, rows: 30 });
        let ready = false;
        const pending = createInteractiveTuiComposition("Read this request after consent", {
            browser: NO_OPEN_BROWSER_PORT,
            terminal,
            initialAgentName: "operator",
            onSessionReady: () => {
                ready = true;
            },
        });
        await new Promise((resolve) => setTimeout(resolve, 30));
        assertEquals(ready, false);
        terminal.input("\x1b[B");
        terminal.pressEnter();
        const composition = await pending;
        try {
            await composition.waitForIdle(10_000);
            assertStringIncludes(terminal.getScreenText(), "Confirmed folder request received.");
        } finally {
            await composition.dispose();
        }
    });
});

for (const explicit of ["init", "onboard"]) {
    test(`continued home keeps explicit ${explicit} operation consent`, async () => {
        await withRuntimeCommandFixture(
            `home-explicit-${explicit}-`,
            async ({ homeDir }) => {
                process.chdir(homeDir);
                await writeFile(`${homeDir}/README.md`, "Temporary test project.\n");
                const terminal = new VirtualTerminal({ columns: 100, rows: 30 });
                const prompts: string[] = [];
                const pending = createInteractiveTuiComposition(explicit === "init" ? "/init" : null, {
                    browser: NO_OPEN_BROWSER_PORT,
                    terminal,
                    ...(explicit === "onboard" ? { startupIntent: "onboard" as const } : {}),
                    configureUiAPI: (uiAPI) => {
                        driveSelect(uiAPI, (title) => {
                            prompts.push(title);
                            return Promise.resolve(null);
                        });
                    },
                });
                await new Promise((resolve) => setTimeout(resolve, 30));
                terminal.input("\x1b[B");
                terminal.pressEnter();
                const composition = await pending;
                try {
                    await composition.waitForIdle(10_000);
                    assertEquals(prompts.length, 1);
                    if (explicit === "onboard") assertStringIncludes(prompts[0], ONBOARDING_WARNING);
                    else assertStringIncludes(prompts[0], "Init");
                } finally {
                    await composition.dispose();
                }
            },
            { offerTutorial: true },
        );
    });
}

test("resuming a home Session from an ordinary cwd requires consent for the selected root", async () => {
    await withRuntimeCommandFixture("home-resume-selected-root-", async ({ homeDir, projectRoot }) => {
        const runtime = createSessionRuntime();
        let resumeSessionId = "";
        try {
            const created = await runtime.createSession({ cwd: homeDir });
            await runtime.switchAgent(created.sessionId, { agentName: "operator" });
            resumeSessionId = runtime.getSessionSnapshot(created.sessionId)?.managed?.runwieldSessionId || "";
        } finally {
            await runtime.closeAllSessionsWhenIdle();
        }
        assertEquals(Boolean(resumeSessionId), true);
        process.chdir(projectRoot);
        const terminal = new VirtualTerminal({ columns: 100, rows: 30 });
        let ready = false;
        const pending = createInteractiveTuiComposition(null, {
            browser: NO_OPEN_BROWSER_PORT,
            terminal,
            sessionStartMode: "continue",
            resumeSessionId,
            onSessionReady: () => {
                ready = true;
            },
        });
        const rejected = assertRejects(() => pending, Error, "Project startup canceled");
        await waitForFolderConsent(terminal);
        assertEquals(ready, false);
        terminal.pressEnter();
        await rejected;
        assertEquals(terminal.stopped, true);
    });
});

for (const explicit of [true, false]) {
    test(`multisegment ${explicit ? "explicit resume" : "implicit continue"} rejects a foreign execution segment`, async () => {
        await withRuntimeCommandFixture("segment-root-consent-", async ({ homeDir, projectRoot }) => {
            const { openFileSessionStore } = await import("@runwield/session-runtime/persistence/file-store");
            const { getRunWieldSessionDir } = await import("@runwield/session-runtime/persistence/host");
            const runtime = createSessionRuntime();
            let id = "";
            try {
                const created = await runtime.createSession({ cwd: projectRoot });
                await runtime.switchAgent(created.sessionId, { agentName: "operator" });
                id = runtime.getSessionSnapshot(created.sessionId)?.managed?.runwieldSessionId || "";
            } finally {
                await runtime.closeAllSessionsWhenIdle();
            }
            const store = openFileSessionStore();
            try {
                const saved = store.getSessionById(id)!;
                const previous = store.getCurrentSessionSegment(id)!;
                const dir = getRunWieldSessionDir(projectRoot);
                mkdirSync(dir, { recursive: true });
                const timestamp = new Date().toISOString();
                const path = join(dir, `${timestamp.replace(/[:.]/g, "-")}_pi-successor.jsonl`);
                writeText(
                    path,
                    JSON.stringify({ type: "session", version: 3, id: "pi-successor", cwd: homeDir, timestamp }) + "\n",
                );
                await store.appendSessionTranscriptSegment({
                    runwieldSessionId: id,
                    projectId: saved.projectId,
                    piSessionId: "pi-successor",
                    transcriptPath: path,
                    transcriptCwd: homeDir,
                    lineageParentSegmentId: previous.segmentId,
                    lineageParentPiSessionId: previous.piSessionId,
                    kind: "execution",
                });
                assertEquals(store.getSessionById(id)?.transcriptCwd, projectRoot);
                assertEquals(store.getCurrentSessionSegment(id)?.transcriptCwd, homeDir);
            } finally {
                store.close();
            }
            process.chdir(projectRoot);
            const terminal = new VirtualTerminal({ columns: 100, rows: 30 });
            let ready = false;
            const pending = createInteractiveTuiComposition(null, {
                browser: NO_OPEN_BROWSER_PORT,
                terminal,
                sessionStartMode: "continue",
                ...(explicit ? { resumeSessionId: id } : {}),
                onSessionReady: () => {
                    ready = true;
                },
            });
            await assertRejects(() => pending, Error, SESSION_CHECKOUT_UNAVAILABLE);
            assertEquals(ready, false);
            assertEquals(terminal.stopped, true);
        });
    });
}

test("implicit continuation catalogs and resumes an uncataloged transcript in an ordinary folder", async () => {
    await withRuntimeCommandFixture("uncataloged-chat-continue-", async ({ projectRoot }) => {
        process.chdir(projectRoot);
        const { getRunWieldSessionDir } = await import("@runwield/session-runtime/persistence/host");
        const dir = getRunWieldSessionDir(projectRoot);
        mkdirSync(dir, { recursive: true });
        const timestamp = new Date().toISOString();
        const id = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
        const path = `${dir}/${timestamp.replace(/[:.]/g, "-")}_${id}.jsonl`;
        writeText(path, JSON.stringify({ type: "session", version: 3, id, cwd: projectRoot, timestamp }) + "\n");
        const composition = await createInteractiveTuiComposition(null, {
            browser: NO_OPEN_BROWSER_PORT,
            terminal: new VirtualTerminal({ columns: 100, rows: 30 }),
            sessionStartMode: "continue",
        });
        try {
            await composition.waitForIdle(10_000);
            const snapshot = composition.runtime.getSessionSnapshot(composition.sessionId);
            assertEquals(snapshot?.sessionManagerId, id);
            assertEquals(Boolean(snapshot?.managed?.runwieldSessionId), true);
        } finally {
            await composition.dispose();
        }
    });
});

function writeText(path: string, text: string): void {
    writeFileSync(path, text);
}

function driveSelect(uiAPI: UiAPI, choose: (title: string) => Promise<string | null>) {
    const prompt = uiAPI.promptSelect.bind(uiAPI);
    uiAPI.promptSelect = async (title, options, hooks) => {
        const pending = prompt(title, options, hooks);
        const selected = await choose(title);
        const { terminal } = getTUI();
        if (!(terminal instanceof VirtualTerminal)) throw new Error("Expected the composed test terminal");
        if (selected === null) terminal.pressEscape();
        else {
            const index = options.findIndex((option) => option.value === selected);
            if (index < 0) throw new Error(`Choice ${selected} is not available in ${title}`);
            for (let step = 0; step < index; step++) terminal.input("\x1b[B");
            terminal.pressEnter();
        }
        return pending;
    };
}
