import {
    cp as fsCp,
    readFile as fsReadFile,
    rename as fsRename,
    rm as fsRm,
    writeFile as fsWriteFile,
} from "node:fs/promises";
import { test } from "node:test";
import { setCustomSetting, __resetSettingsForTests } from "@runwield/pi-ai/settings";
import { getCwd } from "../../../../src/constants.ts";
import process from "node:process";
import { join } from "node:path";
import { projects } from "@runwield/projects";
import { defineCommittedGitFixture, git } from "../../../../src/shared/git-test-fixture.ts";
import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { ok as assert } from "node:assert/strict";
import { assertEquals, assertRejects, assertStringIncludes } from "../../../../src/testing/assertions.ts";
import { agentRegistry } from "@runwield/agents";
import { openOwnerCoordinationStore } from "../../../../src/shared/owner-coordination/index.ts";
import {
    createInteractiveSessionRuntime as createSessionRuntime,
    resolveSessionContinuation,
    SESSION_CHECKOUT_UNAVAILABLE,
} from "@runwield/session-runtime/services";
import { startInteractiveSession } from "../../../tui/chat-session.ts";
import { NO_OPEN_BROWSER_PORT } from "../../../../src/shared/browser-port.ts";
import { RuntimeEventTypes } from "@runwield/session-runtime/events";
import { getRunWieldSessionDir } from "@runwield/session-runtime/persistence/host";
import { withRuntimeCommandFixture } from "../testing/runtime-command-fixture.ts";
import { getResumeModelSelection, runResumeCommand } from "./index.ts";

const FIXTURE_PROVIDER = "runtime-command-fixture";
const FIXTURE_MODEL = "fixture-model";

interface ResumeSelectItem {
    value: string;
    label: string;
    description?: string;
}

interface ResumeSelectHooks {
    layout?: {
        maxPrimaryColumnWidth?: number;
        truncatePrimary?(context: { text: string; maxWidth: number }): string;
    };
}

interface SeededSession {
    id: string;
    path: string;
}

interface ResumeSelectOffer {
    title: string;
    options: ResumeSelectItem[];
    hooks?: ResumeSelectHooks;
}

interface ResumeUiFixture {
    clears: number;
    editor: {
        disableSubmit: boolean;
        setText(text: string): void;
    };
    messages: string[];
    prompts: string[];
    selectOffers: ResumeSelectOffer[];
    uiAPI: {
        appendSystemMessage(message: string): void;
        clearMessages(): void;
        promptSelect(title: string, options: ResumeSelectItem[], hooks?: ResumeSelectHooks): Promise<string | null>;
    };
}

function makeUi(selections: string[]): ResumeUiFixture {
    const fixture: ResumeUiFixture = {
        clears: 0,
        messages: [],
        prompts: [],
        selectOffers: [],
        editor: {
            disableSubmit: true,
            setText: () => {},
        },
        uiAPI: {
            appendSystemMessage: (message) => fixture.messages.push(message),
            clearMessages: () => (fixture.clears += 1),
            promptSelect: (title, options, hooks) => {
                fixture.prompts.push(title);
                fixture.selectOffers.push({ title, options, hooks });
                const selection = selections.shift() ?? null;
                if (selection && !options.some((option) => option.value === selection)) {
                    throw new Error(`Fixture selection was not offered: ${selection}`);
                }
                return Promise.resolve(selection);
            },
        },
    };
    return fixture;
}

function userMessage(text: string) {
    return {
        role: "user" as const,
        timestamp: Date.now(),
        content: [{ type: "text" as const, text }],
    };
}

function seedPersistedSession(
    projectRoot: string,
    content = "continue the fixture work",
    includeHistoricalModel = true,
): SeededSession {
    const id = crypto.randomUUID();
    const manager = SessionManager.create(projectRoot, getRunWieldSessionDir(projectRoot), { id });
    if (includeHistoricalModel) manager.appendModelChange(FIXTURE_PROVIDER, FIXTURE_MODEL);
    manager.appendCustomEntry("runwield.active_agent", { agentName: "Router" });
    const chunks = content.match(/[\s\S]{1,12000}/g) || [content];
    for (const chunk of chunks) {
        manager.appendMessage(userMessage(chunk));
        manager.appendMessage(fauxAssistantMessage(fauxText("fixture response")));
    }
    const path = manager.getSessionFile();
    if (!path) throw new Error("Fixture session was not persisted");
    return { id, path };
}

async function writeResumeThreshold(settingsPath: string, threshold: number): Promise<void> {
    const settings = JSON.parse(await fsReadFile(settingsPath, "utf8"));
    settings.compactOnResumeThresholdPercent = threshold;
    await fsWriteFile(settingsPath, JSON.stringify(settings));
    __resetSettingsForTests();
}

test("getResumeModelSelection opens historical Antigravity transcripts without a live model override", () => {
    assertEquals(getResumeModelSelection({ provider: "agy-cli", modelId: "gemini-3.8-flash" }), {
        modelOverride: undefined,
        contextWindow: 128000,
    });
});

test("runResumeCommand loads, replaces, and replays a real persisted session", async () => {
    await withRuntimeCommandFixture("runwield-resume-command-", async ({ homeDir, projectRoot }) => {
        const seeded = seedPersistedSession(projectRoot);
        const store = openOwnerCoordinationStore({ dbPath: `${homeDir}/owner.sqlite3` });
        const runtime = createSessionRuntime({ sessionStore: store });
        const current = await runtime.createSession({ cwd: projectRoot });
        const ui = makeUi([seeded.path]);
        let replacementId = "";
        try {
            await runResumeCommand([], {
                uiAPI: ui.uiAPI,
                editor: ui.editor,
                sessionId: current.sessionId,
                sessionRuntime: runtime,
                replaceRuntimeSession: (sessionId) => (replacementId = sessionId),
            });

            assertEquals(runtime.getSessionSnapshot(replacementId)?.sessionManagerId, seeded.id);
            assertEquals(runtime.getSessionSnapshot(replacementId)?.activeAgent, agentRegistry.ids.primary.ROUTER);
            assertEquals(ui.clears, 1);
            assertEquals(ui.messages, ["Conversation restored."]);
        } finally {
            runtime.closeAllSessions();
            store.close();
        }
    });
});

test("runResumeCommand falls back to read-only when another terminal claims a listed conversation", async () => {
    await withRuntimeCommandFixture("runwield-resume-command-", async ({ homeDir, projectRoot }) => {
        const seeded = seedPersistedSession(projectRoot);
        const store = openOwnerCoordinationStore({ dbPath: `${homeDir}/owner.sqlite3` });
        const runtime = createSessionRuntime({
            sessionStore: store,
            ownerInstanceId: "resuming-tui",
            ownerProcessKind: "tui",
        });
        let replacementId = "";
        try {
            const cataloged = await runtime.resumeSession({
                cwd: projectRoot,
                sessionId: seeded.id,
                sessionPath: seeded.path,
            });
            const managed = runtime.getSessionSnapshot(cataloged.sessionId)?.managed;
            if (!managed) throw new Error("Fixture Session was not cataloged");
            await runtime.closeSession(cataloged.sessionId);

            const current = await runtime.createSession({ cwd: projectRoot });
            const ui = makeUi([seeded.path]);
            const selectListedSession = ui.uiAPI.promptSelect;
            let claimed = false;
            ui.uiAPI.promptSelect = (title, options, hooks) => {
                if (!claimed) {
                    claimed = true;
                    const state = store.inspectSessionActivation(managed.runwieldSessionId);
                    store.acquireSessionActivation({
                        runwieldSessionId: managed.runwieldSessionId,
                        projectId: managed.projectId,
                        ownerInstanceId: "older-tui",
                        ownerProcessKind: "tui",
                        expectedGeneration: state.generation?.generation ?? null,
                        expectedCurrentSegmentId: managed.currentSegmentId,
                        phase: "turning",
                    });
                }
                return selectListedSession(title, options, hooks);
            };
            await runResumeCommand([], {
                uiAPI: ui.uiAPI,
                editor: ui.editor,
                sessionId: current.sessionId,
                sessionRuntime: runtime,
                replaceRuntimeSession: (sessionId) => (replacementId = sessionId),
            });

            assertEquals(runtime.getSessionSnapshot(replacementId)?.managed?.syncState?.status, "active_elsewhere");
            assertEquals(ui.messages, [
                "Conversation restored in read-only mode because it is still running in another terminal. Continue there, or wait for its current turn to finish; this screen will become available automatically.",
            ]);
            assertEquals(
                runtime.getUserTurnSubmissionBlockMessage(replacementId),
                "This conversation is still running in another terminal. Continue there, or wait for its current turn to finish before sending here.",
            );
        } finally {
            runtime.closeAllSessions();
            store.close();
        }
    });
});

test("runResumeCommand recovers an interrupted checkpoint and replays the committed conversation", async () => {
    await withRuntimeCommandFixture("runwield-resume-command-", async ({ homeDir, projectRoot }) => {
        const seeded = seedPersistedSession(projectRoot, "conversation restored after interruption");
        const store = openOwnerCoordinationStore({ dbPath: `${homeDir}/owner.sqlite3` });
        const runtime = createSessionRuntime({ sessionStore: store });
        let unsubscribe = () => {};
        try {
            const firstLoad = await runtime.resumeSession({
                cwd: projectRoot,
                sessionId: seeded.id,
                sessionPath: seeded.path,
            });
            const managed = runtime.getSessionSnapshot(firstLoad.sessionId)?.managed;
            if (!managed) throw new Error("Fixture Session was not cataloged");
            await runtime.closeSession(firstLoad.sessionId);

            const state = store.inspectSessionActivation(managed.runwieldSessionId);
            const proof = store.acquireSessionActivation({
                runwieldSessionId: managed.runwieldSessionId,
                projectId: managed.projectId,
                ownerInstanceId: "interrupted-resume-fixture",
                ownerProcessKind: "test",
                expectedGeneration: state.generation?.generation ?? null,
                expectedCurrentSegmentId: managed.currentSegmentId,
            });
            await fsWriteFile(
                seeded.path,
                `${JSON.stringify({
                    type: "custom",
                    id: crypto.randomUUID(),
                    customType: "runwield.request_attempt",
                    data: { status: "failed" },
                })}\n`,
                { flag: "a" },
            );
            store.markSessionUncertain(proof, { reason: "interrupted after a failed request" });

            const current = await runtime.createSession({ cwd: projectRoot });
            const ui = makeUi([seeded.path]);
            const replayed: string[] = [];
            await runResumeCommand([], {
                uiAPI: ui.uiAPI,
                editor: ui.editor,
                sessionId: current.sessionId,
                sessionRuntime: runtime,
                replaceRuntimeSession: (sessionId) => {
                    unsubscribe = runtime.subscribeSessionEvents(sessionId, (event) => {
                        if (event.type === RuntimeEventTypes.USER_MESSAGE) replayed.push(event.text);
                        if (event.type === RuntimeEventTypes.ASSISTANT_TEXT_DELTA) replayed.push(event.delta);
                    });
                },
            });

            assert(replayed.some((text) => text.includes("conversation restored after interruption")));
            assert(replayed.some((text) => text.includes("fixture response")));
            const recovered = store.inspectSessionActivation(managed.runwieldSessionId);
            assertEquals(recovered.activation?.state, "idle");
            assertEquals(recovered.generation?.generation, (state.generation?.generation ?? 0) + 1);
        } finally {
            unsubscribe();
            runtime.closeAllSessions();
            store.close();
        }
    });
});

test("runResumeCommand offers full session names with date-only descriptions", async () => {
    await withRuntimeCommandFixture("runwield-resume-command-", async ({ homeDir, projectRoot }) => {
        const longMessage = "inspect the workspace sidebar rendering path ".repeat(4).trim();
        const seeded = seedPersistedSession(projectRoot, longMessage);
        const store = openOwnerCoordinationStore({ dbPath: `${homeDir}/owner.sqlite3` });
        const runtime = createSessionRuntime({ sessionStore: store });
        const current = await runtime.createSession({ cwd: projectRoot });
        const ui = makeUi([]);
        try {
            await runResumeCommand([], {
                uiAPI: ui.uiAPI,
                editor: ui.editor,
                sessionId: current.sessionId,
                sessionRuntime: runtime,
                replaceRuntimeSession: () => {},
            });

            const offer = ui.selectOffers[0];
            const item = offer?.options.find((option) => option.value === seeded.path);
            assertEquals(item?.label, longMessage);
            assert(!item?.description?.includes("Modified:"));
            assertStringIncludes(item?.description ?? "", "| Messages: 2");

            const layout = offer?.hooks?.layout;
            assertEquals(typeof layout?.maxPrimaryColumnWidth, "number");
            assert(layout?.truncatePrimary);
            assertEquals(layout.truncatePrimary({ text: "abcdefghij", maxWidth: 5 }), "abcd…");
        } finally {
            runtime.closeAllSessions();
            store.close();
        }
    });
});

test("runResumeCommand offers compaction from real transcript size and fixture settings", async () => {
    await withRuntimeCommandFixture("runwield-resume-command-", async ({ homeDir, projectRoot, settingsPath }) => {
        await writeResumeThreshold(settingsPath, 1);
        const seeded = seedPersistedSession(projectRoot, "large fixture context ".repeat(2000));
        const store = openOwnerCoordinationStore({ dbPath: `${homeDir}/owner.sqlite3` });
        const runtime = createSessionRuntime({ sessionStore: store });
        const current = await runtime.createSession({ cwd: projectRoot });
        const ui = makeUi([seeded.path, "cancel"]);
        let replacementId = "";
        try {
            await runResumeCommand([], {
                uiAPI: ui.uiAPI,
                editor: ui.editor,
                sessionId: current.sessionId,
                sessionRuntime: runtime,
                replaceRuntimeSession: (sessionId) => (replacementId = sessionId),
            });

            assertEquals(ui.prompts.length, 2);
            assertEquals(replacementId, "");
            assertEquals(ui.clears, 0);
            assertEquals(ui.editor.disableSubmit, false);
            assert(runtime.getSessionSnapshot(current.sessionId));
        } finally {
            runtime.closeAllSessions();
            store.close();
        }
    });
});

test("resume without a historical model uses the selected Project model window and threshold", async () => {
    await withRuntimeCommandFixture(
        "resume-project-default-",
        async ({ homeDir, projectRoot, alternateRoot }) => {
            assertEquals(getCwd(), alternateRoot);
            await setCustomSetting("defaultModel", "smaller-window", "project", projectRoot);
            await setCustomSetting("compactOnResumeThresholdPercent", 10, "project", projectRoot);
            await setCustomSetting("compactOnResumeThresholdPercent", 100, "project", alternateRoot);
            const seeded = seedPersistedSession(projectRoot, "large fixture context ".repeat(2000), false);
            const store = openOwnerCoordinationStore({ dbPath: `${homeDir}/owner.sqlite3` });
            const runtime = createSessionRuntime({ sessionStore: store });
            const current = await runtime.createSession({ cwd: projectRoot });
            const ui = makeUi([seeded.path, "cancel"]);
            try {
                assertEquals(
                    (
                        await runtime.inspectResumableSession({
                            cwd: projectRoot,
                            sessionId: seeded.id,
                            sessionPath: seeded.path,
                        })
                    ).model,
                    null,
                );
                assertEquals(
                    getResumeModelSelection({ provider: "unavailable", modelId: "old" }, projectRoot).contextWindow,
                    40_000,
                );
                await runResumeCommand([], {
                    uiAPI: ui.uiAPI,
                    editor: ui.editor,
                    sessionId: current.sessionId,
                    sessionRuntime: runtime,
                    replaceRuntimeSession: () => {
                        throw new Error("Canceled resume replaced the Session");
                    },
                });
                const compact = ui.selectOffers[1]?.options.find((option) => option.value === "compact");
                assertStringIncludes(compact?.label ?? "", `of ${(40_000).toLocaleString()} tokens`);
                assertEquals(ui.editor.disableSubmit, false);
            } finally {
                runtime.closeAllSessions();
                store.close();
            }
        },
        { additionalModels: [{ id: "smaller-window", name: "Smaller Window", contextWindow: 40_000 }] },
    );
});

const resumeCloneSource = defineCommittedGitFixture();

test("resume prepares and opens the selected saved checkout across admitted clones", async () => {
    await withRuntimeCommandFixture(
        "resume-selected-clone-",
        async ({ homeDir, projectRoot, alternateRoot }) => {
            const source = await resumeCloneSource.checkout();
            const store = openOwnerCoordinationStore({ dbPath: `${homeDir}/owner.sqlite3` });
            const runtime = createSessionRuntime({ sessionStore: store });
            try {
                await git(source, ["clone", source, projectRoot]);
                await git(source, ["clone", source, alternateRoot]);
                const launcher = await projects.checkout.admit(projectRoot);
                assert(launcher.kind === "existing");
                const target = await projects.checkout.admit(alternateRoot);
                assert(target.kind === "pending");
                const linked = await projects.checkout.admit(alternateRoot, {
                    choice: { kind: "link", projectId: launcher.identity.projectId, candidates: target.candidates },
                });
                assert(linked.kind === "existing");

                await setCustomSetting("compactOnResumeThresholdPercent", 100, "project", projectRoot);
                await setCustomSetting("compactOnResumeThresholdPercent", 10, "project", alternateRoot);
                await setCustomSetting("defaultModel", "selected-clone", "project", alternateRoot);
                const seeded = seedPersistedSession(alternateRoot, "large fixture context ".repeat(2000), false);
                const current = await runtime.createSession({
                    cwd: projectRoot,
                    deferPersistenceUntilFirstMessage: true,
                });

                assertEquals(store.findSessionByLocator({ transcriptPath: seeded.path }), null);
                process.chdir(projectRoot);
                const withdrawnRoot = join(homeDir, "withdrawn-checkout");
                await fsRename(alternateRoot, withdrawnRoot);
                for (const selection of [[], [seeded.path]]) {
                    const ui = makeUi([...selection]);
                    await runResumeCommand([], {
                        uiAPI: ui.uiAPI,
                        editor: ui.editor,
                        sessionId: current.sessionId,
                        sessionRuntime: runtime,
                        replaceRuntimeSession: () => {
                            throw new Error("An unavailable checkout was resumed");
                        },
                    });
                    assertEquals(ui.selectOffers.length, 1);
                    assertEquals(ui.messages, selection.length === 0 ? [] : [SESSION_CHECKOUT_UNAVAILABLE]);
                    assertEquals(ui.editor.disableSubmit, false);
                    assertEquals(store.findSessionByLocator({ transcriptPath: seeded.path }), null);
                }
                assertEquals(await resolveSessionContinuation(projectRoot), { kind: "checkout_unavailable" });
                await assertRejects(
                    () =>
                        startInteractiveSession(null, { browser: NO_OPEN_BROWSER_PORT, sessionStartMode: "continue" }),
                    Error,
                    SESSION_CHECKOUT_UNAVAILABLE,
                );
                await fsRename(withdrawnRoot, alternateRoot);

                let opened = false;
                for (const decision of ["cancel", "resume", "cancel"]) {
                    const ui = makeUi([seeded.path, decision]);
                    let replacement = "";
                    await runResumeCommand([], {
                        uiAPI: ui.uiAPI,
                        editor: ui.editor,
                        sessionId: current.sessionId,
                        sessionRuntime: runtime,
                        replaceRuntimeSession: (id) => {
                            replacement = id;
                        },
                    });
                    const compact = ui.selectOffers[1]?.options.find((option) => option.value === "compact");
                    assertStringIncludes(compact?.label ?? "", `of ${(40_000).toLocaleString()} tokens`);
                    if (decision === "resume") {
                        assert(replacement);
                        assertEquals(runtime.getSessionSnapshot(replacement)?.cwd, alternateRoot);
                        await runtime.closeSession(replacement);
                        opened = true;
                    } else {
                        assertEquals(replacement, "");
                        assertEquals(ui.editor.disableSubmit, false);
                        if (!opened) assertEquals(store.findSessionByLocator({ transcriptPath: seeded.path }), null);
                    }
                }

                // Move the real checkout and then restore its old path from a copy with the same IDs.
                const movedRoot = join(homeDir, "moved-checkout");
                process.chdir(projectRoot);
                await fsRename(alternateRoot, movedRoot);
                assert((await projects.checkout.admit(movedRoot)).kind === "existing");
                await fsCp(movedRoot, alternateRoot, { recursive: true });
                const restored = projects.checkout.inspect(alternateRoot);
                assert(restored.kind === "existing");
                assertEquals(restored.identity.checkoutId, linked.identity.checkoutId);
                await setCustomSetting("defaultModel", FIXTURE_MODEL, "project", alternateRoot);
                await setCustomSetting("compactOnResumeThresholdPercent", 100, "project", alternateRoot);

                const ui = makeUi([seeded.path, "resume"]);
                let movedSessionId = "";
                await runResumeCommand([], {
                    uiAPI: ui.uiAPI,
                    editor: ui.editor,
                    sessionId: current.sessionId,
                    sessionRuntime: runtime,
                    replaceRuntimeSession: (id) => {
                        movedSessionId = id;
                    },
                });
                const compact = ui.selectOffers[1]?.options.find((option) => option.value === "compact");
                assertStringIncludes(compact?.label ?? "", `of ${(40_000).toLocaleString()} tokens`);
                assertEquals(runtime.getSessionSnapshot(movedSessionId)?.cwd, movedRoot);
                await runtime.closeSession(movedSessionId);

                // A backup with the same IDs does not re-admit the currently missing checkout.
                const recoveredRoot = join(homeDir, "recovered-checkout");
                await fsRename(movedRoot, recoveredRoot);
                const missing = makeUi([seeded.path]);
                await runResumeCommand([], {
                    uiAPI: missing.uiAPI,
                    editor: missing.editor,
                    sessionId: current.sessionId,
                    sessionRuntime: runtime,
                    replaceRuntimeSession: () => {
                        throw new Error("The restored backup was resumed");
                    },
                });
                assertEquals(missing.selectOffers.length, 1);
                assertEquals(missing.messages, [SESSION_CHECKOUT_UNAVAILABLE]);
                await assertRejects(() => runResumeCommand([seeded.id]), Error, SESSION_CHECKOUT_UNAVAILABLE);
                await assertRejects(
                    () => runtime.resumeSession({ cwd: projectRoot, sessionId: seeded.id, sessionPath: seeded.path }),
                    Error,
                    SESSION_CHECKOUT_UNAVAILABLE,
                );

                assert((await projects.checkout.admit(recoveredRoot)).kind === "existing");
                const continuation = await resolveSessionContinuation(projectRoot, seeded.id);
                assert(continuation?.kind === "available");
                assertEquals(continuation.resumeCwd, recoveredRoot);
            } finally {
                runtime.closeAllSessions();
                store.close();
                await fsRm(source, { recursive: true, force: true });
            }
        },
        { additionalModels: [{ id: "selected-clone", name: "Selected Checkout Model", contextWindow: 40_000 }] },
    );
});

test("runResumeCommand compacts a real loaded session through the faux model boundary", async () => {
    await withRuntimeCommandFixture(
        "runwield-resume-command-",
        async ({ homeDir, projectRoot, setModelResponse, settingsPath }) => {
            await writeResumeThreshold(settingsPath, 1);
            setModelResponse("Summary of the fixture session.");
            const seeded = seedPersistedSession(projectRoot, "compaction fixture context ".repeat(24000));
            const store = openOwnerCoordinationStore({ dbPath: `${homeDir}/owner.sqlite3` });
            const runtime = createSessionRuntime({ sessionStore: store });
            const current = await runtime.createSession({ cwd: projectRoot });
            const ui = makeUi([seeded.path, "compact"]);
            let replacementId = "";
            const replayedStatuses: string[] = [];
            let unsubscribe = () => {};
            try {
                await runResumeCommand([], {
                    uiAPI: ui.uiAPI,
                    editor: ui.editor,
                    sessionId: current.sessionId,
                    sessionRuntime: runtime,
                    replaceRuntimeSession: (sessionId) => {
                        replacementId = sessionId;
                        unsubscribe = runtime.subscribeSessionEvents(sessionId, (event) => {
                            if (event.type === RuntimeEventTypes.SYSTEM_STATUS) replayedStatuses.push(event.message);
                        });
                    },
                });

                assertEquals(runtime.getSessionSnapshot(replacementId)?.sessionManagerId, seeded.id);
                assertStringIncludes(ui.messages.at(-1) || "", "Conversation compacted and restored.");
                assert(replayedStatuses.some((message) => message.includes("Summary of the fixture session.")));
            } finally {
                unsubscribe();
                runtime.closeAllSessions();
                store.close();
            }
        },
    );
});
