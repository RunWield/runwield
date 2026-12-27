import { strictEqual, notStrictEqual, ok, match, doesNotMatch, rejects } from "node:assert";
import { test } from "node:test";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai";
import { InteractiveSessionRuntime } from "@runwield/session-runtime/services";
import { workflowSegmentHandoffs } from "@runwield/workflow/segment-handoff";
import {
    gatedShellResponse,
    turnMarker,
    waitForTurnMarker,
} from "../session-runtime/testing/overlapping-turn-fixture.ts";
import { assertEquals, assertStringIncludes, assertThrows } from "../../assertions.ts";
import { AgentSession, ExtensionRunner, SessionManager } from "@earendil-works/pi-coding-agent";
import { withRuntimeCommandFixture } from "../../../apps/cli/cmd/testing/runtime-command-fixture.ts";
import { makeManagedSessionFixture } from "../session-runtime/testing/managed-session-fixture.ts";
import { startMcpIntegration } from "@runwield/pi-ai/mcp";
import { mcpFixtureHost, mcpFixtureServer } from "../pi-ai/mcp/integration-fixture.ts";
import { HostedSession, SessionHost } from "@runwield/session-runtime/host";

test("SessionHost preserves real manager identity and removes only the requested session", async () => {
    await withRuntimeCommandFixture("session-host-identity-", async ({ projectRoot }) => {
        const host = new SessionHost();
        const firstManager = SessionManager.inMemory(projectRoot);
        const secondManager = SessionManager.inMemory(projectRoot);
        const first = host.createSession({ sessionManager: firstManager });
        const second = new HostedSession({ id: "explicit", sessionManager: secondManager });
        host.adoptSession(second);
        try {
            assertEquals(first.id, firstManager.getSessionId());
            assertEquals(
                host.listSessions().map(({ id, cwd }) => ({ id, cwd })),
                [
                    { id: firstManager.getSessionId(), cwd: projectRoot },
                    { id: "explicit", cwd: projectRoot },
                ],
            );
            assertThrows(() => host.adoptSession(second), Error, "already exists");
            assertEquals(await host.disposeSession(first.id), true);
            assertEquals(first.disposed, true);
            assertEquals(second.disposed, false);
            assertEquals(
                host.listSessions().map(({ id }) => id),
                ["explicit"],
            );
            assertThrows(() => host.requireSession(first.id), Error, "was not found");
            assertEquals(await host.disposeSession(first.id), false);
        } finally {
            await host.dispose();
        }
    });
});

test("two executions on one host overlap and retain separate managers and model history after a rollover", async () => {
    await withRuntimeCommandFixture(
        "session-host-overlap-",
        async ({ homeDir, projectRoot, setModelResponseFactories }) => {
            const fixture = await makeManagedSessionFixture({ home: homeDir, projectRoot });
            const host = new SessionHost();
            const runtime = new InteractiveSessionRuntime({
                sessionHost: host,
                sessionStore: fixture.store,
                ownerProcessKind: "test",
                ownerInstanceId: "same-host",
            });
            const savedId = fixture.session.runwieldSessionId;
            const marker = (label: string, stage: string) => turnMarker(projectRoot, label, stage);
            const running: Promise<{ ok: boolean }>[] = [];
            try {
                const first = await runtime.resumeSession({ cwd: projectRoot, sessionId: savedId });
                const second = await runtime.resumeSession({ cwd: projectRoot, sessionId: savedId });
                notStrictEqual(first.sessionId, second.sessionId);
                notStrictEqual(first.sessionId, savedId);
                notStrictEqual(second.sessionId, savedId);
                const a = host.requireSession(first.sessionId);
                const b = host.requireSession(second.sessionId);
                strictEqual(a.getManagedMetadata()?.runwieldSessionId, savedId);
                strictEqual(b.getManagedMetadata()?.runwieldSessionId, savedId);
                const originalSegment = a.getManagedMetadata()?.currentSegmentId;
                ok(originalSegment);
                let finalRequest = "";
                setModelResponseFactories([
                    () => gatedShellResponse(projectRoot, "A"),
                    () => gatedShellResponse(projectRoot, "B"),
                    () => fauxAssistantMessage(fauxText("B-only reply")),
                    ({ messages }) => {
                        finalRequest = JSON.stringify(messages);
                        return fauxAssistantMessage(fauxText("A-only reply"));
                    },
                ]);
                const aTurn = runtime.promptManagedSession(a.id, {
                    initialRequest: "A-only request",
                    agentName: "engineer",
                });
                running.push(aTurn);
                await waitForTurnMarker(marker("A", "started"));
                const managerA = a.getRootSessionManager();
                ok(managerA);
                const bTurn = runtime.promptManagedSession(b.id, {
                    initialRequest: "B-only request",
                    agentName: "engineer",
                });
                running.push(bTurn);
                await waitForTurnMarker(marker("B", "started"));
                notStrictEqual(managerA, b.getRootSessionManager());
                for (const label of ["A", "B"]) {
                    strictEqual((await readFile(marker(label, "started"), "utf8")).trim(), projectRoot);
                    await rejects(stat(marker(label, "finished")), { code: "ENOENT" });
                }

                await writeFile(marker("B", "release"), "release");
                const bResult = await bTurn;
                ok(bResult.ok, JSON.stringify(bResult));
                strictEqual(await readFile(marker("B", "finished"), "utf8"), "finished");
                match(await readFile(fixture.transcriptPath, "utf8"), /B-only reply/);
                const nextCheckout = join(projectRoot, "implementation");
                await mkdir(nextCheckout);
                const rolled = await runtime.rollManagedSessionSegment(b.id, {
                    kind: "execution",
                    transcriptCwd: nextCheckout,
                    continuation: workflowSegmentHandoffs.prepareExecution({
                        runwieldSessionId: savedId,
                        planId: "example-plan",
                        planName: "example",
                        approvedRevision: "example-revision",
                        approvedStatus: "ready_for_work",
                        approvedMarkdown: "# Example",
                        preparedEvidence: {
                            planId: "example-plan",
                            planName: "example",
                            revision: "example-revision",
                            status: "ready_for_work",
                            worktree: { kind: "none" },
                        },
                        activeWorkflow: { planName: "example", triageMeta: {}, executionAgent: "engineer" },
                        executionOwner: "plan-engineer",
                        collaborationStyle: "autonomous",
                        collaborationRecommendation: "autonomous",
                    }),
                });
                strictEqual(rolled.predecessorSegmentId, originalSegment);
                strictEqual(b.getManagedMetadata()?.currentSegmentId, rolled.successorSegmentId);
                strictEqual(b.getRootSessionManager()?.getCwd?.(), nextCheckout);
                strictEqual(fixture.store.getCurrentSessionSegment(savedId)?.segmentId, rolled.successorSegmentId);
                strictEqual(a.getManagedMetadata()?.currentSegmentId, originalSegment);
                strictEqual(a.getRootSessionManager(), managerA);
                strictEqual(managerA.getCwd?.(), projectRoot);
                strictEqual(runtime.getSessionSnapshot(a.id)?.cwd, projectRoot);
                await rejects(stat(marker("A", "finished")), { code: "ENOENT" });

                await writeFile(marker("A", "release"), "release");
                const aResult = await aTurn;
                ok(aResult.ok, JSON.stringify(aResult));
                match(finalRequest, /A-only request/);
                doesNotMatch(finalRequest, /B-only request|B-only reply/);
                strictEqual(a.getRootSessionManager(), managerA);
                strictEqual(a.getManagedMetadata()?.currentSegmentId, originalSegment);
                strictEqual(fixture.store.getCurrentSessionSegment(savedId)?.segmentId, rolled.successorSegmentId);
                strictEqual(await readFile(marker("A", "finished"), "utf8"), "finished");
                assertEquals(await runtime.closeSession(a.id), { ok: true, closed: true });
                strictEqual(host.requireSession(b.id), b);
            } finally {
                await Promise.allSettled(["A", "B"].map((label) => writeFile(marker(label, "release"), "release")));
                await Promise.allSettled(running);
                await runtime.closeAllSessionsWhenIdle();
                await fixture.cleanup();
            }
        },
    );
});

test("HostedSession keeps replacement MCP integration usable when the prior SDK shutdown fails", async (t) => {
    await withRuntimeCommandFixture("session-host-mcp-", async ({ projectRoot }) => {
        const hosted = new HostedSession({ id: "mcp-replacement", cwd: projectRoot });
        const options = { ...mcpFixtureHost(projectRoot), servers: [mcpFixtureServer()] };
        const { integration: prior } = await startMcpIntegration(options);
        try {
            await hosted.setMcpIntegration(prior);
            const { integration: replacement } = await startMcpIntegration(options);
            const toolNames = prior.getTools().map((tool) => tool.name);
            assertEquals(toolNames.length > 0, true);
            const emit = ExtensionRunner.prototype.emit;
            const shutdown = t.mock.method(
                ExtensionRunner.prototype,
                "emit",
                async function (this: ExtensionRunner, event: Parameters<typeof emit>[0]) {
                    const result = await emit.call(this, event);
                    if (event.type === "session_shutdown") throw new Error("SDK shutdown failed");
                    return result;
                },
            );
            const dispose = t.mock.method(AgentSession.prototype, "dispose");
            await hosted.setMcpIntegration(replacement);
            shutdown.mock.restore();
            strictEqual(hosted.getMcpIntegration(), replacement);
            assertEquals(prior.getTools(), []);
            assertEquals(
                replacement.getTools().map((tool) => tool.name),
                toolNames,
            );
            assertEquals(dispose.mock.calls.length, 1);
            assertStringIncludes(JSON.stringify(await hosted.getMcpIntegration()?.runCommand("")), "connected");
            await hosted.dispose();
            assertEquals(replacement.getTools(), []);
            assertEquals(dispose.mock.calls.length, 2);
        } finally {
            if (!hosted.disposed) await hosted.dispose();
        }
    });
});
