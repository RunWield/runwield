import { workflowMetrics } from "./metrics.ts";
import { assertEquals } from "../../test-support/assertions.ts";
import { mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { openNativeFileLock } from "@runwield/resources/fs";
import { test } from "node:test";
import { ok as assert } from "node:assert/strict";
import { withWorkflowMetricsFixture } from "../../test-support/workflow-metrics-fixture.ts";

test("host-reported start and finish observations preserve timing and identity", async () => {
    await withWorkflowMetricsFixture(async ({ projectRoot, readMetrics }) => {
        const invocationId = "inv-direct-1";

        // Record start
        await workflowMetrics.commands.record({
            invocationId,
            command: "plan-review",
            kind: "builtin",
            surface: "workspace",
            projectRoot,
            sessionId: "session-abc",
            phase: "start",
        });

        // Record finish
        await workflowMetrics.commands.record({
            invocationId,
            command: "plan-review",
            kind: "builtin",
            surface: "workspace",
            projectRoot,
            sessionId: "session-abc",
            phase: "finish",
            outcome: "succeeded",
            durationMs: 42,
        });

        const records = await readMetrics();
        assertEquals(records.length, 2);

        const start = records[0];
        assertEquals(start.v, 2);
        assertEquals(start.category, "command");
        assertEquals(start.event, "command_started");
        assertEquals(start.commandId, invocationId);
        assertEquals(start.command, "plan-review");
        assertEquals(start.kind, "builtin");
        assertEquals(start.sourceSurface, "workspace");
        assertEquals(start.sessionId, "session-abc");

        const finish = records[1];
        assertEquals(finish.v, 2);
        assertEquals(finish.category, "command");
        assertEquals(finish.event, "command_finished");
        assertEquals(finish.commandId, invocationId);
        assertEquals(finish.command, "plan-review");
        assertEquals(finish.outcome, "succeeded");
        assertEquals(finish.durationMs, 42);
    });
});

test("tracked commands measure duration and link start and finish", async () => {
    await withWorkflowMetricsFixture(async ({ projectRoot, readMetrics }) => {
        const tracker = workflowMetrics.commands.track({
            command: "tdd",
            alias: "test-driven-dev",
            kind: "skill",
            surface: "tui",
            projectRoot,
            sessionId: "session-xyz",
            requestId: "req-99",
        });

        await tracker.recordStart();

        // Simulate work
        await new Promise((resolve) => setTimeout(resolve, 15));

        await tracker.recordFinish({
            outcome: "succeeded",
            executionId: "exec-child-42",
        });

        const records = await readMetrics();
        assertEquals(records.length, 2);

        const start = records[0];
        assertEquals(start.event, "command_started");
        assertEquals(start.command, "tdd");
        assertEquals(start.alias, "test-driven-dev");
        assertEquals(start.kind, "skill");
        assertEquals(start.sourceSurface, "tui");
        assertEquals(start.commandId, tracker.invocationId);

        const finish = records[1];
        assertEquals(finish.event, "command_finished");
        assertEquals(finish.commandId, tracker.invocationId);
        assertEquals(finish.outcome, "succeeded");
        assertEquals(finish.executionId, "exec-child-42");
        assert(typeof finish.durationMs === "number" && (finish.durationMs as number) >= 10);
    });
});

test("tracked command failures retain their reason codes", async () => {
    await withWorkflowMetricsFixture(async ({ projectRoot, readMetrics }) => {
        const tracker = workflowMetrics.commands.track({
            command: "unknown-cmd",
            kind: "builtin",
            surface: "acp",
            projectRoot,
        });

        await tracker.recordStart();
        await tracker.recordFinish({
            outcome: "failed",
            errorReason: "unknown_command",
        });

        const records = await readMetrics();
        assertEquals(records.length, 2);
        const finish = records[1];
        assertEquals(finish.event, "command_finished");
        assertEquals(finish.outcome, "failed");
        assertEquals(finish.errorReason, "unknown_command");
    });
});

for (const api of ["tracker", "direct"] as const) {
    test(`${api} command finish stays bounded under journal contention without replay`, async () => {
        await withWorkflowMetricsFixture(async ({ projectRoot, readMetrics }) => {
            const file = workflowMetrics.projects.journalPath(projectRoot);
            await mkdir(dirname(file), { recursive: true });
            const lock = openNativeFileLock(join(dirname(file), ".journal.guard"));
            lock.lockSync(true);
            const invocationId = `bounded-${api}`;
            const tracker = workflowMetrics.commands.track({
                invocationId,
                projectRoot,
                command: "share",
                kind: "builtin",
                surface: "tui",
            });
            try {
                const started = performance.now();
                await (api === "tracker"
                    ? tracker.recordFinish({ outcome: "failed" })
                    : workflowMetrics.commands.record({
                          projectRoot,
                          invocationId,
                          command: "share",
                          kind: "builtin",
                          surface: "tui",
                          phase: "finish",
                          outcome: "failed",
                      }));
                assert(performance.now() - started < 3000, "A held journal lock must not block command completion");
                assertEquals(await readMetrics(), [], "A blocked observation must not claim persistence");
            } finally {
                lock.close();
            }
            await workflowMetrics.recording.drain();
            assertEquals(await readMetrics(), [], "Releasing the lock must not replay the failed observation");
            if (api === "tracker") {
                await tracker.recordFinish({ outcome: "succeeded" });
                assertEquals(await readMetrics(), [], "A repeated finish must not retry the failed observation");
            }
            await workflowMetrics.commands.record({
                projectRoot,
                invocationId: "after-contention",
                command: "share",
                kind: "builtin",
                surface: "tui",
                phase: "finish",
                outcome: "succeeded",
            });
            assertEquals(
                (await readMetrics()).map((row) => ({
                    event: row.event,
                    commandId: row.commandId,
                    outcome: row.outcome,
                })),
                [{ event: "command_finished", commandId: "after-contention", outcome: "succeeded" }],
            );
        });
    });
}

test("picker cancellation has one opened command and no dispatch", async () => {
    await withWorkflowMetricsFixture(async ({ projectRoot, readMetrics }) => {
        const tracker = workflowMetrics.commands.track({
            command: "agent",
            kind: "builtin",
            surface: "tui",
            projectRoot,
        });
        await tracker.recordStart("opened");
        await tracker.recordFinish({ outcome: "canceled" });
        await tracker.recordDispatched();
        await tracker.recordFinish({ outcome: "succeeded" });
        const rows = await readMetrics();
        assertEquals(
            rows.map((row) => [row.event, row.phase, row.outcome]),
            [
                ["command_started", "opened", undefined],
                ["command_finished", "finish", "canceled"],
            ],
        );
        assertEquals(new Set(rows.map((row) => row.commandId)).size, 1);
    });
});

test("one selected picker command tracks dispatch and failed settlement", async () => {
    await withWorkflowMetricsFixture(async ({ projectRoot, readMetrics }) => {
        const invocationId = "picker-model-selection";
        const tracker = workflowMetrics.commands.track({
            invocationId,
            command: "model",
            kind: "builtin",
            surface: "acp",
            projectRoot,
        });
        assertEquals(tracker.invocationId, invocationId);
        await tracker.recordStart("opened");
        await tracker.recordDispatched();
        await tracker.recordDispatched();
        await tracker.recordFinish({ outcome: "failed", errorReason: "failed" });
        const rows = await readMetrics();
        assertEquals(
            rows.map((row) => [row.event, row.phase, row.outcome, row.seq]),
            [
                ["command_started", "opened", undefined, 0],
                ["command_dispatched", "dispatched", undefined, 1],
                ["command_finished", "finish", "failed", 2],
            ],
        );
        assertEquals([...new Set(rows.flatMap((row) => [row.commandId, row.recorderId]))], [invocationId]);
    });
});
