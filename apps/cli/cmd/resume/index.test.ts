import {
    mkdir as fsMkdir,
    readFile as fsReadFile,
    rename as fsRename,
    rm as fsRm,
    symlink as fsSymlink,
    writeFile as fsWriteFile,
} from "node:fs/promises";
import { test } from "node:test";
import { setCustomSetting, __resetSettingsForTests } from "@runwield/pi-ai/settings";
import { getCwd } from "@runwield/resources/home";
import process from "node:process";
import { join } from "node:path";
import { projects, projectGit } from "@runwield/projects";
import { openPlanStore } from "@runwield/plan-store";
import { defineCommittedGitFixture, git } from "../../../../test-support/git-test-fixture.ts";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { ok as assert, rejects } from "node:assert/strict";
import { assertEquals, assertStringIncludes } from "../../../../test-support/assertions.ts";
import { agentRegistry } from "@runwield/agents";
import { openOwnerCoordinationStore } from "@runwield/owner-coordination";
import {
    createInteractiveSessionRuntime as createSessionRuntime,
    resolveSessionContinuation,
} from "@runwield/session-runtime/services";
import { RuntimeEventTypes } from "@runwield/session-runtime/events";
import { getRunWieldSessionDir } from "@runwield/session-runtime/persistence/host";
import { createRuntimeCommandLinkedWorktree, withRuntimeCommandFixture } from "../testing/runtime-command-fixture.ts";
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

for (const nested of [false, true]) {
    test(`CORE-SESSION-13: a broken ${nested ? "parent" : "unrelated"} repository does not block inspection or resume`, async () => {
        await withRuntimeCommandFixture(
            "resume-unrelated-project-",
            async ({ homeDir, projectRoot: primaryRoot, alternateRoot, setModelResponseFactories }) => {
                const projectRoot = nested ? join(alternateRoot, "nested") : primaryRoot;
                if (nested) await fsMkdir(projectRoot);
                for (const root of [projectRoot, alternateRoot]) await git(root, ["init", "-b", "main"]);
                const store = openOwnerCoordinationStore({
                    dbPath: `${homeDir}/owner.sqlite3`,
                });
                const runtime = createSessionRuntime({ sessionStore: store });
                try {
                    store.ensureRuntimeProject({ root: projectRoot });
                    store.ensureRuntimeProject({ root: alternateRoot });
                    const seeded = seedPersistedSession(projectRoot);
                    const first = await runtime.resumeSession({
                        cwd: projectRoot,
                        sessionId: seeded.id,
                        sessionPath: seeded.path,
                    });
                    assert(first);
                    const saved = runtime.getSessionSnapshot(first.sessionId)?.managed;
                    assert(saved);
                    await runtime.closeSession(first.sessionId);
                    const current = await runtime.createSession({ cwd: projectRoot });
                    await fsRename(join(alternateRoot, ".git"), join(alternateRoot, "old-git"));
                    await fsWriteFile(join(alternateRoot, ".git"), "gitdir: missing/worktrees/old\n");
                    await fsWriteFile(join(projectRoot, "resume.txt"), "Project A's file");
                    const ui = makeUi([seeded.path]);
                    const history: string[] = [];
                    let replacementId = "";
                    await runResumeCommand([], {
                        uiAPI: ui.uiAPI,
                        editor: ui.editor,
                        sessionId: current.sessionId,
                        sessionRuntime: runtime,
                        replaceRuntimeSession: (sessionId) => {
                            replacementId = sessionId;
                            runtime.subscribeSessionEvents(sessionId, (event) => {
                                if (event.type === RuntimeEventTypes.USER_MESSAGE) history.push(event.text);
                            });
                        },
                    });
                    assertEquals(ui.messages, ["Conversation restored."]);
                    assert(history.includes("continue the fixture work"));
                    assertEquals(runtime.getSessionSnapshot(replacementId)?.sessionManagerId, seeded.id);
                    const byId = await runtime.resumeSession({
                        cwd: projectRoot,
                        sessionId: saved.runwieldSessionId,
                    });
                    assert(byId);
                    assertEquals(runtime.getSessionSnapshot(byId.sessionId)?.sessionManagerId, seeded.id);
                    await runtime.switchAgent(byId.sessionId, {
                        agentName: "engineer",
                        releaseActiveWorkflow: true,
                    });
                    setModelResponseFactories([
                        () => fauxAssistantMessage(fauxToolCall("read", { path: "resume.txt" })),
                        ({ messages }) => {
                            assertStringIncludes(JSON.stringify(messages.at(-1)), "Project A's file");
                            return fauxAssistantMessage(fauxText("Read Project A's file."));
                        },
                    ]);
                    await runtime.promptUserTurn(byId.sessionId, {
                        initialRequest: "Read the fixture file.",
                    });
                    assertEquals(await runtime.getLastAssistantText(byId.sessionId), "Read Project A's file.");
                } finally {
                    await runtime.closeAllSessionsWhenIdle();
                    store.close();
                }
            },
        );
    });
}

test("CORE-SESSION-14: resume names a missing linked checkout and keeps the current Session", async () => {
    await withRuntimeCommandFixture(
        "resume-missing-linked-",
        async ({ projectRoot, alternateRoot, setModelResponseFactories, setModelResponse }) => {
            const linked = join(alternateRoot, "launch");
            await createRuntimeCommandLinkedWorktree(projectRoot, linked);
            await fsWriteFile(join(projectRoot, "README.md"), "Primary checkout still usable\n");
            const runtime = createSessionRuntime();
            try {
                const old = await runtime.createSession({ cwd: linked, agentName: "engineer" });
                setModelResponse("Old Session in a linked checkout.");
                await runtime.promptUserTurn(old.sessionId, { initialRequest: "Remember the linked checkout." });
                const saved = runtime.getSessionSnapshot(old.sessionId)?.managed;
                assert(saved);
                const [listed] = await runtime.listResumableSessions(projectRoot);
                assert(listed);
                await runtime.closeSession(old.sessionId);
                const current = await runtime.createSession({ cwd: projectRoot, agentName: "engineer" });
                await fsRename(linked, join(alternateRoot, "withdrawn"));
                const ui = makeUi([listed.path]);
                let modelCalls = 0;
                setModelResponseFactories([
                    () => {
                        modelCalls++;
                        return fauxAssistantMessage(
                            fauxToolCall("write", { path: "README.md", content: "Wrong checkout" }),
                        );
                    },
                ]);
                await runResumeCommand([], {
                    uiAPI: ui.uiAPI,
                    editor: ui.editor,
                    sessionId: current.sessionId,
                    sessionRuntime: runtime,
                    replaceRuntimeSession: () => {
                        throw new Error("Replaced the active conversation");
                    },
                });
                assertEquals(ui.clears, 0);
                assertEquals(ui.editor.disableSubmit, false);
                assertEquals(ui.messages.length, 1);
                assertStringIncludes(ui.messages[0], saved.runwieldSessionId);
                assertStringIncludes(ui.messages[0], linked);
                assertEquals(modelCalls, 0);
                assertEquals(
                    await fsReadFile(join(projectRoot, "README.md"), "utf8"),
                    "Primary checkout still usable\n",
                );
                setModelResponse("Current Session still works.");
                await runtime.promptUserTurn(current.sessionId, { initialRequest: "Continue the current Session." });
                assertEquals(await runtime.getLastAssistantText(current.sessionId), "Current Session still works.");
            } finally {
                await runtime.closeAllSessionsWhenIdle();
            }
        },
    );
});

for (const scenario of ["imported", "replacement symlink"] as const) {
    test(`resume refuses a missing linked launch checkout (${scenario})`, async () => {
        await withRuntimeCommandFixture("resume-linked-evidence-", async ({ projectRoot, alternateRoot }) => {
            const linked = join(alternateRoot, "launch");
            await createRuntimeCommandLinkedWorktree(projectRoot, linked);
            const runtime = createSessionRuntime();
            try {
                const seeded = seedPersistedSession(linked);
                const loaded = await runtime.resumeSession({
                    cwd: projectRoot,
                    sessionId: seeded.id,
                    sessionPath: seeded.path,
                });
                assert(loaded);
                const managed = runtime.getSessionSnapshot(loaded.sessionId)?.managed;
                assert(managed);
                await runtime.switchAgent(loaded.sessionId, {
                    agentName: "engineer",
                    releaseActiveWorkflow: true,
                });
                await runtime.closeSession(loaded.sessionId);
                await fsRename(linked, join(alternateRoot, "withdrawn"));
                if (scenario === "replacement symlink") await fsSymlink(projectRoot, linked, "junction");

                const inspection = await runtime.inspectResumableSession({
                    cwd: projectRoot,
                    sessionId: managed.runwieldSessionId,
                    sessionPath: seeded.path,
                });
                assert(inspection.cwd === null);
                assertStringIncludes(inspection.message, linked);
                await rejects(
                    runtime.resumeSession({
                        cwd: projectRoot,
                        sessionId: managed.runwieldSessionId,
                    }),
                    (error: Error) => error.message.includes(linked),
                );
            } finally {
                await runtime.closeAllSessionsWhenIdle();
            }
        });
    });
}

for (const scenario of ["missing launch", "substituted attempt"] as const) {
    test(`legacy Quick Fix inspection and resume verify the recorded attempt (${scenario})`, async () => {
        await withRuntimeCommandFixture("resume-legacy-quick-fix-", async ({ projectRoot, alternateRoot }) => {
            const launch = join(alternateRoot, "launch");
            const attempt = join(alternateRoot, "attempt");
            await createRuntimeCommandLinkedWorktree(projectRoot, launch);
            await git(projectRoot, ["worktree", "add", "-b", "attempt", attempt]);
            const project = await projects.open(projectRoot);
            const store = openOwnerCoordinationStore({ dbPath: join(alternateRoot, "owner.sqlite3") });
            const runtime = createSessionRuntime({ sessionStore: store });
            try {
                const seeded = seedPersistedSession(launch);
                const manager = SessionManager.open(seeded.path);
                manager.appendCustomEntry("runwield.execution_workflow", {
                    version: 1,
                    workflow: {
                        planName: "quick-fix",
                        triageMeta: { classification: "QUICK_FIX" },
                        executionAgent: "engineer",
                        executionStarted: true,
                        projectRoot: attempt,
                        executionCwd: attempt,
                    },
                });
                assertEquals(store.findSessionByLocator({ transcriptPath: seeded.path }), null);
                const moved = scenario === "missing launch" ? launch : attempt;
                await fsRename(moved, join(alternateRoot, "withdrawn"));
                if (scenario === "substituted attempt") await fsSymlink(project.root, attempt, "junction");

                const options = { cwd: projectRoot, sessionId: seeded.id, sessionPath: seeded.path };
                const inspection = await runtime.inspectResumableSession(options);
                const continuation = await resolveSessionContinuation(projectRoot);
                assertEquals(store.findSessionByLocator({ transcriptPath: seeded.path }), null);
                if (scenario === "missing launch") {
                    assertEquals(inspection.cwd, attempt);
                    assert(continuation?.kind === "available");
                    assertEquals(continuation.resumeCwd, attempt);
                    assertEquals((await runtime.resumeSession(options))?.cwd, attempt);
                } else {
                    assert(inspection.cwd === null);
                    assertStringIncludes(inspection.message, seeded.id);
                    assertStringIncludes(inspection.message, attempt);
                    assert(continuation?.kind === "checkout_unavailable");
                    await rejects(runtime.resumeSession(options), (error: Error) => error.message.includes(attempt));
                }
            } finally {
                await runtime.closeAllSessionsWhenIdle();
                store.close();
            }
        });
    });
}

for (const missing of ["launch", "draft"] as const) {
    const scenario = missing === "draft" ? "CORE-SESSION-14" : "R2-12";
    test(`${scenario}: uncataloged Planner resume and inspection verify the claimed draft (missing ${missing})`, async () => {
        await withRuntimeCommandFixture("resume-uncataloged-planner-", async ({ projectRoot, alternateRoot }) => {
            const launch = join(alternateRoot, "launch");
            await createRuntimeCommandLinkedWorktree(projectRoot, launch);
            const project = await projects.open(projectRoot);
            const { plans } = openPlanStore(project);
            const plan = await plans.write({ name: "resume-draft", body: "Draft." });
            const draft = await projectGit.createPlanningCheckout(project, {
                sessionId: crypto.randomUUID(),
                planId: plan.id,
                startCommit: await git(projectRoot, ["rev-parse", "HEAD"]),
                targetBranch: "main",
            });
            const store = openOwnerCoordinationStore({ dbPath: join(alternateRoot, "owner.sqlite3") });
            const runtime = createSessionRuntime({ sessionStore: store });
            try {
                const seeded = seedPersistedSession(launch);
                const manager = SessionManager.open(seeded.path);
                manager.appendCustomEntry("runwield.active_agent", { agentName: "planner" });
                manager.appendCustomEntry("runwield.planning_checkout", { checkoutId: draft.checkout.id });
                await fsRename(missing === "launch" ? launch : draft.path, join(alternateRoot, "withdrawn"));

                const options = { cwd: projectRoot, sessionId: seeded.id, sessionPath: seeded.path };
                const inspection = await runtime.inspectResumableSession(options);
                const continuation = await resolveSessionContinuation(projectRoot);
                assertEquals(store.findSessionByLocator({ transcriptPath: seeded.path }), null);
                if (missing === "launch") {
                    assertEquals(inspection.cwd, draft.path);
                    assert(continuation?.kind === "available");
                    assertEquals(continuation.resumeCwd, draft.path);
                    assertEquals((await runtime.resumeSession(options))?.cwd, draft.path);
                } else {
                    assert(inspection.cwd === null);
                    assertStringIncludes(inspection.message, seeded.id);
                    assertStringIncludes(inspection.message, draft.path);
                    assert(continuation?.kind === "checkout_unavailable");
                    assertStringIncludes(continuation.message, seeded.id);
                    assertStringIncludes(continuation.message, draft.path);
                    await rejects(
                        runtime.resumeSession(options),
                        (error: Error) => error.message.includes(seeded.id) && error.message.includes(draft.path),
                    );
                }
            } finally {
                await runtime.closeAllSessionsWhenIdle();
                store.close();
            }
        });
    });
}

test("runResumeCommand replays saved conversation despite a later failed request", async () => {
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

test("resume opens the replacement clone after a verified Project relink", async () => {
    await withRuntimeCommandFixture(
        "resume-selected-clone-",
        async ({ homeDir, projectRoot, alternateRoot }) => {
            const source = await resumeCloneSource.checkout();
            const store = openOwnerCoordinationStore({ dbPath: `${homeDir}/owner.sqlite3` });
            const runtime = createSessionRuntime({ sessionStore: store });
            try {
                await git(source, ["clone", source, projectRoot]);
                await git(source, ["clone", source, alternateRoot]);
                for (const root of [projectRoot, alternateRoot])
                    await git(root, ["remote", "set-url", "origin", "https://example.org/team/resume.git"]);
                const launcher = await projects.open(projectRoot);
                const linked = await projects.open(alternateRoot);
                assertEquals(linked.id, launcher.id);
                store.ensureRuntimeProject({ root: alternateRoot });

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
                projects.relinkSync(linked.id, projectRoot);
                const continuation = await resolveSessionContinuation(projectRoot);
                assert(continuation?.kind === "available");
                assertEquals(continuation.resumeCwd, (await projects.open(projectRoot)).root);
                const ui = makeUi([seeded.path, "resume"]);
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
                assert(replacement);
                assertEquals(runtime.getSessionSnapshot(replacement)?.cwd, launcher.root);
                assertEquals(runtime.getSessionSnapshot(replacement)?.sessionManagerId, seeded.id);
                assertEquals(ui.messages, ["Conversation restored."]);
                await runtime.closeSession(replacement);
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
