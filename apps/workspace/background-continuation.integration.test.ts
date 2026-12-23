import { assertEquals } from "../../test-support/assertions.ts";
import { configureFixtureIdentity, git } from "../../test-support/git-test-fixture.ts";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { platform } from "node:process";
import { writeRuntimeExecutableFixture } from "../../test-support/runtime-executable-fixture.ts";
import { test } from "node:test";
import { ok as assert } from "node:assert/strict";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import { withRuntimeCommandFixture } from "../cli/cmd/testing/runtime-command-fixture.ts";
import { makeManagedSessionFixture } from "../../test-support/integration/session-runtime/testing/managed-session-fixture.ts";
import { WorkspaceSessionContinuationService } from "./server/session-continuation.ts";
import type { SessionRuntimeEvent } from "@runwield/session-runtime/events";

test("Workspace retains the background task owner while an independent continuation runs", async () => {
    await withRuntimeCommandFixture(
        "workspace-retained-owner-",
        async ({ homeDir, projectRoot, setModelResponseFactories }) => {
            const fixture = await makeManagedSessionFixture({ home: homeDir, projectRoot });
            const service = new WorkspaceSessionContinuationService({ store: fixture.openStore() });
            const releasePath = join(projectRoot, "release-background-task");
            try {
                const source = join(projectRoot, "background-gate.mjs");
                await writeFile(
                    source,
                    `
import { existsSync } from "node:fs";
const releasePath = ${JSON.stringify(releasePath)};
const deadline = Date.now() + 30000;
while (!existsSync(releasePath)) {
    if (Date.now() > deadline) throw new Error("Background task was never released");
    await new Promise(resolve => setTimeout(resolve, 20));
}
console.log("workspace task done");
`,
                );
                const executable = await writeRuntimeExecutableFixture(join(projectRoot, "background-gate"), source);
                const command = platform === "win32" ? `"${executable}"` : `'${executable.replaceAll("'", "'\"'\"'")}'`;
                let taskId = "";
                setModelResponseFactories([
                    () =>
                        fauxAssistantMessage(
                            fauxToolCall("background_task", {
                                action: "start",
                                command,
                            }),
                        ),
                    () => fauxAssistantMessage(fauxText("First answer.")),
                ]);
                const first = await service.startContinuation({
                    projectId: fixture.project.projectId,
                    runwieldSessionId: fixture.session.runwieldSessionId,
                    requestId: "first-retained-turn",
                    text: "First question.",
                });
                let firstResult = service.getOperation(first.operationId);
                for (let index = 0; index < 400 && firstResult.status === "running"; index++) {
                    await new Promise((resolve) => setTimeout(resolve, 10));
                    firstResult = service.getOperation(first.operationId);
                }
                assertEquals(firstResult.status, "completed", JSON.stringify(firstResult));
                const firstHistory = await service.timeline(fixture.session.runwieldSessionId);
                const task = JSON.stringify(firstHistory.events).match(/"task_id"\s*:\s*"([0-9a-f-]+)"/);
                assert(task);
                taskId = task[1];
                const ownerId = service.runtime
                    .listSessions()
                    .find((entry) => entry.managed?.runwieldSessionId === fixture.session.runwieldSessionId)?.id;
                assert(ownerId);
                const seenSecond = Promise.withResolvers<string>();
                const releaseSecond = Promise.withResolvers<void>();
                setModelResponseFactories([
                    async ({ messages }) => {
                        seenSecond.resolve(JSON.stringify(messages));
                        await releaseSecond.promise;
                        return fauxAssistantMessage(fauxText("Second answer."));
                    },
                    (context) => {
                        assert(JSON.stringify(context.messages).includes("workspace task done"));
                        assert(!JSON.stringify(context.messages).includes("Second question."));
                        return fauxAssistantMessage(fauxText("Background result received."));
                    },
                    () => fauxAssistantMessage(fauxText("Continued after automatic cleanup.")),
                ]);
                const second = await service.startContinuation({
                    projectId: fixture.project.projectId,
                    runwieldSessionId: fixture.session.runwieldSessionId,
                    requestId: "second-retained-turn",
                    text: "Second question.",
                });
                try {
                    const secondHistory = await Promise.race([
                        seenSecond.promise,
                        Bun.sleep(3000).then(() => {
                            throw new Error("The independent model turn did not start.");
                        }),
                    ]);
                    assert(secondHistory.includes("First answer."));
                    const selected = service.getOperation(second.operationId).selection;
                    assert(selected && selected.runtimeSessionId !== ownerId);
                    assertEquals(service.runtime.getSessionBackgroundTaskState(ownerId)?.active, 1);
                } finally {
                    releaseSecond.resolve();
                }
                let secondResult = service.getOperation(second.operationId);
                for (let index = 0; index < 400 && secondResult.status === "running"; index++) {
                    await Bun.sleep(10);
                    secondResult = service.getOperation(second.operationId);
                }
                assertEquals(secondResult.status, "completed", JSON.stringify(secondResult));
                // Only now may the task settle and trigger its automatic result turn.
                // A fixed sleep races the second request on slower native runners.
                await writeFile(releasePath, "release\n");
                const generatedId = `background:${ownerId}:${taskId}`;
                let automatic = service.getOperation(generatedId);
                for (let index = 0; index < 600 && automatic.status !== "completed"; index++) {
                    await new Promise((resolve) => setTimeout(resolve, 10));
                    automatic = service.getOperation(generatedId);
                }
                assertEquals(automatic.status, "completed", JSON.stringify(automatic));
                assert(
                    JSON.stringify((await service.timeline(fixture.session.runwieldSessionId)).events).includes(
                        "Background result received.",
                    ),
                );
                const third = await service.startContinuation({
                    projectId: fixture.project.projectId,
                    runwieldSessionId: fixture.session.runwieldSessionId,
                    requestId: "third-after-automatic-turn",
                    text: "Continue after the automatic result.",
                });
                let thirdResult = service.getOperation(third.operationId);
                for (let index = 0; index < 400 && thirdResult.status === "running"; index++) {
                    await new Promise((resolve) => setTimeout(resolve, 10));
                    thirdResult = service.getOperation(third.operationId);
                }
                assertEquals(thirdResult.status, "completed", JSON.stringify(thirdResult));
                for (
                    let index = 0;
                    index < 400 &&
                    service.runtime
                        .listSessions()
                        .some((entry) => entry.managed?.runwieldSessionId === fixture.session.runwieldSessionId);
                    index++
                ) {
                    await new Promise((resolve) => setTimeout(resolve, 10));
                }
                assertEquals(
                    service.runtime
                        .listSessions()
                        .some((entry) => entry.managed?.runwieldSessionId === fixture.session.runwieldSessionId),
                    false,
                );
            } finally {
                // Unblock the real child even if an earlier assertion failed.
                await writeFile(releasePath, "release\n").catch(() => {});
                await service.close();
                service.store.close();
                await fixture.cleanup();
            }
        },
    );
});

test("Workspace's next Planner operation reads from the saved planning checkout", async () => {
    await withRuntimeCommandFixture(
        "workspace-planning-source-",
        async ({ homeDir, projectRoot, setModelResponseFactories }) => {
            await git(projectRoot, ["init", "-b", "main"]);
            await configureFixtureIdentity(projectRoot);
            const source = join(projectRoot, "login.txt");
            await writeFile(source, "main workspace source\n");
            await git(projectRoot, ["add", "login.txt"]);
            await git(projectRoot, ["commit", "-m", "Add main source"]);
            await git(projectRoot, ["switch", "-c", "feature/login"]);
            await writeFile(source, "feature workspace source\n");
            await git(projectRoot, ["commit", "-am", "Add feature source"]);
            const fixture = await makeManagedSessionFixture({ home: homeDir, projectRoot });
            const service = new WorkspaceSessionContinuationService({ store: fixture.openStore() });
            try {
                let draftSaved = false;
                const send = async (
                    requestId: string,
                    expected: string,
                    afterRead: () => ReturnType<typeof fauxAssistantMessage>,
                ) => {
                    let read = false;
                    const providerStarted = Promise.withResolvers<void>();
                    const releaseProvider = Promise.withResolvers<void>();
                    setModelResponseFactories([
                        async () => {
                            providerStarted.resolve();
                            await releaseProvider.promise;
                            return fauxAssistantMessage(fauxToolCall("read", { path: "login.txt" }));
                        },
                        ({ messages }) => {
                            const result = messages.at(-1);
                            read =
                                result?.role === "toolResult" &&
                                !result.isError &&
                                JSON.stringify(result.content).includes(expected);
                            return afterRead();
                        },
                        ({ messages }) => {
                            if (requestId === "second") {
                                const result = messages.at(-1);
                                const text =
                                    result?.role === "toolResult" && !result.isError
                                        ? JSON.stringify(result.content)
                                        : "";
                                draftSaved =
                                    text.includes("Saved login-draft") && !text.includes("checkout link failed");
                            }
                            return fauxAssistantMessage(fauxText("Planner turn complete."));
                        },
                    ]);
                    const started = await service.startContinuation({
                        projectId: fixture.project.projectId,
                        runwieldSessionId: fixture.session.runwieldSessionId,
                        requestId,
                        text: `Read the login file: ${requestId}`,
                        ...(requestId === "first" && { agentName: "planner" }),
                    });
                    const opened = await Promise.race([
                        providerStarted.promise.then(() => service.getOperation(started.operationId).selection),
                        Bun.sleep(5000).then(() => {
                            throw new Error(JSON.stringify(service.getOperation(started.operationId)));
                        }),
                    ]).finally(() => releaseProvider.resolve());
                    assert(opened, JSON.stringify(service.getOperation(started.operationId)));
                    for (let index = 0; index < 600; index++) {
                        if (
                            service.getOperation(started.operationId).status !== "running" &&
                            !service.runtime.getSessionSnapshot(opened.runtimeSessionId)
                        )
                            break;
                        await Bun.sleep(10);
                    }
                    assertEquals(service.getOperation(started.operationId).status, "completed");
                    assertEquals(read, true);
                    assert(!service.runtime.getSessionSnapshot(opened.runtimeSessionId));
                    return opened.runtimeSessionId;
                };
                const first = await send("first", "feature workspace source", () =>
                    fauxAssistantMessage(
                        fauxToolCall("write", {
                            path: "login.txt",
                            content: "workspace planning edit\n",
                        }),
                    ),
                );
                await git(projectRoot, ["switch", "main"]);
                await writeFile(source, "primary workspace edit\n");
                const second = await send("second", "workspace planning edit", () =>
                    fauxAssistantMessage(fauxToolCall("write_plan", { name: "login-draft", body: "Improve login." })),
                );
                assert(draftSaved);
                const third = await send("third", "workspace planning edit", () =>
                    fauxAssistantMessage(fauxText("I kept planning after saving the draft.")),
                );
                assert(first !== second && second !== third);
            } finally {
                await service.close();
                service.store.close();
                await fixture.cleanup();
            }
        },
    );
});

test("two idle wakes from one timer keep separate Workspace operation histories after the tab disconnects", async (t) => {
    await withRuntimeCommandFixture(
        "workspace-recurring-owner-",
        async ({ homeDir, projectRoot, setModelResponseFactories }) => {
            const fixture = await makeManagedSessionFixture({ home: homeDir, projectRoot });
            const service = new WorkspaceSessionContinuationService({ store: fixture.openStore() });
            t.mock.timers.enable({ apis: ["setInterval"] });
            try {
                let taskId = "";
                setModelResponseFactories([
                    () =>
                        fauxAssistantMessage(
                            fauxToolCall("background_task", { action: "timer", seconds: 1, repeat: true }),
                        ),
                    () => fauxAssistantMessage(fauxText("Timer set.")),
                    () => fauxAssistantMessage(fauxText("First timer check.")),
                    () => fauxAssistantMessage(fauxToolCall("background_task", { action: "cancel", task_id: taskId })),
                    () => fauxAssistantMessage(fauxText("Second timer check. Timer stopped.")),
                ]);
                const initial = await service.startContinuation({
                    projectId: fixture.project.projectId,
                    runwieldSessionId: fixture.session.runwieldSessionId,
                    requestId: "recurring-owner",
                    text: "Run two periodic checks.",
                });
                const tab = service.subscribeOperation(initial.operationId, () => {});
                const completed = async (operationId: string) => {
                    for (let attempt = 0; attempt < 400; attempt++) {
                        const snapshot = service.getOperation(operationId);
                        if (snapshot.status === "completed") return snapshot;
                        await Bun.sleep(10);
                    }
                    throw new Error(`Workspace operation ${operationId} did not complete`);
                };
                await completed(initial.operationId);
                tab();
                const owner = service.runtime
                    .listSessions()
                    .find((entry) => entry.managed?.runwieldSessionId === fixture.session.runwieldSessionId);
                assert(owner);
                const history = await service.timeline(fixture.session.runwieldSessionId);
                const task = JSON.stringify(history.events).match(/"task_id"\s*:\s*"([0-9a-f-]+)"/);
                assert(task);
                taskId = task[1];
                const wakes: Array<{
                    operationId: string;
                    receiptId: string;
                    history: SessionRuntimeEvent[];
                    unsubscribe(): void;
                }> = [];
                const { id: ownerId } = owner;
                const unsubscribe = service.runtime.subscribeSessionEvents(ownerId, (event) => {
                    if (
                        event.type !== "user_message" ||
                        event.origin !== "background_task_result" ||
                        event.taskId !== taskId ||
                        !event.receiptId
                    )
                        return;
                    const { receiptId } = event;
                    const operationId = `background:${ownerId}:${receiptId}`;
                    let lastLiveHistory: SessionRuntimeEvent[] = [];
                    const stop = service.subscribeOperation(operationId, (snapshot) => {
                        if (snapshot.status === "running") lastLiveHistory = [...snapshot.events];
                    });
                    wakes.push({
                        operationId,
                        receiptId,
                        get history() {
                            return lastLiveHistory;
                        },
                        unsubscribe: stop,
                    });
                });
                const nextWake = async (index: number) => {
                    t.mock.timers.tick(1000);
                    for (let attempt = 0; attempt < 300 && !wakes[index]; attempt++) await Bun.sleep(10);
                    const wake = wakes[index];
                    assert(wake, "Workspace received no timer wake");
                    await completed(wake.operationId);
                    return wake;
                };
                try {
                    const first = await nextWake(0);
                    assert(JSON.stringify(first.history).includes("First timer check."));
                    const second = await nextWake(1);
                    assert(JSON.stringify(second.history).includes("Second timer check. Timer stopped."));
                    assert(!JSON.stringify(second.history).includes("First timer check."));
                    assert(first.operationId !== second.operationId);
                    assertEquals(service.getOperation(first.operationId).status, "completed");
                    // Finished operations release their live payloads; the saved timeline must keep both wakes and replies.
                    const saved = JSON.stringify((await service.timeline(fixture.session.runwieldSessionId)).events);
                    for (const evidence of [
                        first.receiptId,
                        second.receiptId,
                        "First timer check.",
                        "Second timer check. Timer stopped.",
                    ]) {
                        assert(saved.includes(evidence), `Workspace history lost ${evidence}`);
                    }
                } finally {
                    unsubscribe();
                    for (const wake of wakes) wake.unsubscribe();
                }
            } finally {
                await service.close();
                service.store.close();
                await fixture.cleanup();
                t.mock.timers.reset();
            }
        },
    );
});
