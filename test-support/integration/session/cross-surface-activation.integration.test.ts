import { doesNotMatch, equal, match, notEqual, ok, rejects } from "node:assert/strict";
import { readFile, stat, writeFile } from "node:fs/promises";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { captureForegroundProcess } from "@runwield/resources/process";
import { SessionHost } from "@runwield/session-runtime/host";
import { createInteractiveSessionRuntime, InteractiveSessionRuntime } from "@runwield/session-runtime/services";
import { workflowSegmentHandoffs } from "@runwield/workflow/segment-handoff";
import { withRuntimeCommandFixture } from "../../../apps/cli/cmd/testing/runtime-command-fixture.ts";
import { configureFixtureIdentity, git } from "../../git-test-fixture.ts";
import { makeManagedSessionFixture } from "../session-runtime/testing/managed-session-fixture.ts";
import {
    shellTurnResponses,
    turnMarker,
    waitForTurnMarker,
} from "../session-runtime/testing/overlapping-turn-fixture.ts";

interface TurnProcessIdentity {
    pid: number;
    sessionId: string;
    sessionManagerId: string;
    sessionPath: string;
}

const turnProcessScript = fileURLToPath(
    new URL("../session-runtime/testing/overlapping-turn-process.ts", import.meta.url),
);

async function assertShellWaiting(root: string, label: string, cwd: string) {
    equal((await readFile(turnMarker(root, label, "started"), "utf8")).trim(), cwd);
    await rejects(stat(turnMarker(root, label, "finished")), { code: "ENOENT" });
}

test("Workspace and TUI in different processes run tools from the same saved Session and Stop affects only Workspace", async () => {
    await withRuntimeCommandFixture("cross-surface-turn-", async ({ homeDir, projectRoot }) => {
        const fixture = await makeManagedSessionFixture({ home: homeDir, projectRoot });
        const runtime = createInteractiveSessionRuntime({ sessionStore: fixture.store, ownerProcessKind: "test" });
        const savedId = fixture.session.runwieldSessionId;
        const marker = (label: string, stage: string) => turnMarker(projectRoot, label, stage);
        const start = (label: "workspace" | "tui") => {
            const done = captureForegroundProcess(process.execPath, {
                cwd: projectRoot,
                args: [turnProcessScript, projectRoot, savedId, fixture.dbPath, fixture.sessionBaseDir, label],
                timeoutMs: 25_000,
            }).then(({ code, stderr }) => equal(code, 0, `${label}: ${new TextDecoder().decode(stderr)}`));
            // The process can exit while the test is waiting for a marker.
            void done.catch(() => {});
            return done;
        };
        const waitForStage = async (label: string, stage: string, done: Promise<void>) => {
            await Promise.race([
                waitForTurnMarker(marker(label, stage)),
                done.then(() => {
                    throw new Error(`${label} exited before writing its ${stage} marker`);
                }),
            ]);
        };
        const workspace = start("workspace");
        let tui: Promise<void> | undefined;
        try {
            // Load the same saved history before either turn can append to the transcript.
            await waitForStage("workspace", "identity", workspace);
            tui = start("tui");
            await waitForStage("tui", "identity", tui);
            const readIdentity = async (label: string): Promise<TurnProcessIdentity> =>
                JSON.parse(await readFile(marker(label, "identity"), "utf8"));
            const [first, second] = await Promise.all([readIdentity("workspace"), readIdentity("tui")]);
            notEqual(first.pid, second.pid);
            notEqual(first.pid, process.pid);
            notEqual(second.pid, process.pid);
            notEqual(first.sessionId, second.sessionId);
            for (const identity of [first, second]) {
                notEqual(identity.sessionId, savedId);
                equal(identity.sessionManagerId, fixture.session.piSessionId);
                equal(identity.sessionPath, fixture.transcriptPath);
            }
            await writeFile(marker("workspace", "prompt"), "prompt");
            await waitForStage("workspace", "started", workspace);
            await writeFile(marker("tui", "prompt"), "prompt");
            await waitForStage("tui", "started", tui);
            for (const label of ["workspace", "tui"]) {
                await assertShellWaiting(projectRoot, label, projectRoot);
            }

            await runtime.archiveSavedSession(savedId);
            ok(fixture.store.getSessionById(savedId)?.archivedAt);
            await writeFile(marker("workspace", "stop"), "stop");
            await workspace;
            await assertShellWaiting(projectRoot, "workspace", projectRoot);
            await assertShellWaiting(projectRoot, "tui", projectRoot);
            await rejects(stat(marker("tui", "settled")), { code: "ENOENT" });
            await writeFile(marker("tui", "release"), "release");
            await tui;
            equal(await readFile(marker("tui", "finished"), "utf8"), "finished");

            const readHistory = async (label: string): Promise<string[]> =>
                JSON.parse(await readFile(marker(label, "settled"), "utf8"));
            const workspaceHistory = await readHistory("workspace");
            equal(workspaceHistory.length, 1);
            match(workspaceHistory[0], /Committed hello\./);
            match(workspaceHistory[0], /workspace request/);
            doesNotMatch(workspaceHistory[0], /tui request/);
            const tuiHistory = await readHistory("tui");
            equal(tuiHistory.length, 2);
            for (const request of tuiHistory) {
                match(request, /Committed hello\./);
                match(request, /tui request/);
                doesNotMatch(request, /workspace request/);
            }
            match(tuiHistory[1], /"role":"toolResult"/);
            match(await readFile(fixture.transcriptPath, "utf8"), /tui reply/);
            ok(fixture.store.getSessionById(savedId)?.archivedAt);
        } finally {
            await Promise.allSettled([
                writeFile(marker("workspace", "prompt"), "prompt"),
                writeFile(marker("workspace", "stop"), "stop"),
                writeFile(marker("workspace", "release"), "release"),
                writeFile(marker("tui", "prompt"), "prompt"),
                writeFile(marker("tui", "release"), "release"),
            ]);
            await Promise.allSettled([workspace, tui]);
            await runtime.closeAllSessionsWhenIdle();
            await fixture.cleanup();
        }
    });
});

test("a running turn keeps its old context and cwd while the same host runs tools in a successor checkout", async () => {
    await withRuntimeCommandFixture(
        "same-host-checkout-turn-",
        async ({ homeDir, projectRoot, alternateRoot, setModelResponseFactories }) => {
            await git(projectRoot, ["init", "-b", "main"]);
            await configureFixtureIdentity(projectRoot);
            await git(projectRoot, ["commit", "--allow-empty", "-m", "fixture base"]);
            await git(projectRoot, ["worktree", "add", "--detach", alternateRoot]);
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
            const turns: Promise<{ ok: boolean }>[] = [];
            try {
                const old = await runtime.resumeSession({ cwd: projectRoot, sessionId: savedId });
                const advancing = await runtime.resumeSession({ cwd: projectRoot, sessionId: savedId });
                ok(old && advancing);
                const oldExecution = host.requireSession(old.sessionId);
                const originalManager = oldExecution.getRootSessionManager();
                const originalSegment = fixture.store.getCurrentSessionSegment(savedId);
                ok(originalManager && originalSegment);
                notEqual(originalManager, host.requireSession(advancing.sessionId).getRootSessionManager());

                const oldHistory: string[] = [];
                const nextHistory: string[] = [];
                const [oldTool, oldReply] = shellTurnResponses(projectRoot, "old", oldHistory);
                const [nextTool, nextReply] = shellTurnResponses(projectRoot, "successor", nextHistory);
                setModelResponseFactories([oldTool, nextTool, nextReply, oldReply]);
                const oldTurn = runtime.promptManagedSession(old.sessionId, {
                    initialRequest: "old request",
                    agentName: "engineer",
                });
                turns.push(oldTurn);
                await waitForTurnMarker(marker("old", "started"));

                const rollover = await runtime.rollManagedSessionSegment(advancing.sessionId, {
                    kind: "execution",
                    transcriptCwd: alternateRoot,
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
                equal(rollover.predecessorSegmentId, originalSegment.segmentId);
                const next = await runtime.resumeSession({ cwd: projectRoot, sessionId: savedId });
                ok(next);
                equal(next.cwd, alternateRoot);
                equal(next.sessionPath, rollover.transcriptPath);
                const successorExecution = host.requireSession(next.sessionId);
                equal(successorExecution.getManagedMetadata()?.currentSegmentId, rollover.successorSegmentId);
                notEqual(successorExecution.getRootSessionManager(), originalManager);
                const nextTurn = runtime.promptManagedSession(next.sessionId, {
                    initialRequest: "successor request",
                    agentName: "engineer",
                });
                turns.push(nextTurn);
                await waitForTurnMarker(marker("successor", "started"));
                await assertShellWaiting(projectRoot, "old", projectRoot);
                await assertShellWaiting(projectRoot, "successor", alternateRoot);

                await writeFile(marker("successor", "release"), "release");
                const nextResult = await nextTurn;
                ok(nextResult.ok, JSON.stringify(nextResult));
                await assertShellWaiting(projectRoot, "old", projectRoot);
                await writeFile(marker("old", "release"), "release");
                const oldResult = await oldTurn;
                ok(oldResult.ok, JSON.stringify(oldResult));

                equal(oldHistory.length, 2);
                for (const request of oldHistory) {
                    match(request, /Committed hello\./);
                    match(request, /old request/);
                    doesNotMatch(request, /successor request|successor reply/);
                }
                equal(nextHistory.length, 2);
                match(oldHistory[1], /"role":"toolResult"/);
                match(nextHistory[1], /"role":"toolResult"/);
                for (const request of nextHistory) {
                    match(request, /successor request/);
                    doesNotMatch(request, /old request/);
                }
                equal(oldExecution.getRootSessionManager(), originalManager);
                equal(originalManager.getCwd?.(), projectRoot);
                equal(oldExecution.getActiveExecutionCwd(), projectRoot);
                equal(oldExecution.getManagedMetadata()?.currentSegmentId, originalSegment.segmentId);
                equal(fixture.store.getCurrentSessionSegment(savedId)?.segmentId, rollover.successorSegmentId);
                const oldTranscript = await readFile(fixture.transcriptPath, "utf8");
                match(oldTranscript, /old reply/);
                doesNotMatch(oldTranscript, /successor reply/);
                const nextTranscript = await readFile(rollover.transcriptPath, "utf8");
                match(nextTranscript, /successor reply/);
                doesNotMatch(nextTranscript, /old reply/);
            } finally {
                await Promise.allSettled(
                    ["old", "successor"].map((label) => writeFile(marker(label, "release"), "release")),
                );
                await Promise.allSettled(turns);
                await runtime.closeAllSessionsWhenIdle();
                await fixture.cleanup();
            }
        },
    );
});
