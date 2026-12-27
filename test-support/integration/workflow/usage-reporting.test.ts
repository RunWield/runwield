import { legacyMetricKey } from "../../legacy-metric-key.ts";
import { workflowMetrics, type WorkflowMetricV2Input } from "@runwield/workflow/metrics";
import { projects } from "@runwield/projects";
import { setSystemTime } from "bun:test";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { approvalHash } from "@runwield/plan-store";
import { openCheckoutWorkflow } from "@runwield/workflow/checkout";
import { executePlanAction, loadPlanActionEvidence, preparePlanWorktreeReset } from "@runwield/workflow/plan-actions";
import type { ValidationHostResume } from "@runwield/workflow/host-contract";
import { workflowValidationCommand } from "@runwield/workflow/validation-command";
import { runValidationAttempt } from "@runwield/workflow/validation-supervisor";
import { withRuntimeCommandFixture } from "../../../apps/cli/cmd/testing/runtime-command-fixture.ts";
import { makePublicationOutcomeFixture } from "./testing/publication-outcome-fixture.ts";
import { runJourneyPublication } from "./testing/usage-export-journey-workflows.ts";
import { getCwd } from "@runwield/resources/home";
import { bunRunArgs } from "../../runtime-source-args.ts";
import { spawnNativeProcess, captureForegroundProcess } from "@runwield/resources/process";
import {
    mkdir as fsMkdir,
    writeFile as fsWriteFile,
    readFile as fsReadFile,
    rm as fsRm,
    symlink as fsSymlink,
    realpath as fsRealpath,
    rename as fsRename,
} from "node:fs/promises";
import { test } from "node:test";
import process from "node:process";
import { ok as assert } from "node:assert/strict";
import { assertEquals, assertThrows } from "../../assertions.ts";
import { basename, dirname, join } from "node:path";
import { withCollidingMetricProjects, withWorkflowMetricsFixture } from "../tools/testing/tool-metrics-fixture.ts";
import { sessionExecutionRecording } from "@runwield/session-runtime/execution-recording";
import { UsageReporter, usageProjectIdentityForRoot } from "@runwield/workflow/usage-reporting";
import { openNativeFileLock } from "@runwield/resources/fs";
import { setCustomSetting } from "@runwield/pi-ai/settings";
import { defineCommittedGitFixture } from "../../git-test-fixture.ts";

interface FixtureRow {
    v: number;
    event: string;
    ts: string;
    [key: string]: string | number | boolean | null;
}
const period = { start: "2026-11-01", end: "2026-11-05" };
const zone = "America/New_York";
function row(event: string, ts: string, fields: Record<string, string | number | boolean | null> = {}): FixtureRow {
    return { v: 2, event, ts, eventId: `${event}:${crypto.randomUUID()}`, ...fields };
}
function recordedCommand(
    fields: Pick<WorkflowMetricV2Input, "category" | "recorderId" | "seq">,
): WorkflowMetricV2Input {
    return {
        v: 2,
        event: "command_dispatched",
        ts: new Date().toISOString(),
        eventId: `command_dispatched:${crypto.randomUUID()}`,
        ...fields,
    };
}
function usage(ts: string, fields: Record<string, string | number | boolean | null> = {}) {
    return row("model_usage", ts, {
        inputTokens: 10,
        outputTokens: 2,
        cacheReadTokens: 3,
        cacheWriteTokens: 4,
        costAmount: 0.5,
        costCurrency: "USD",
        costSource: "calculated",
        inputCacheBasis: "excludes_cache",
        aggregationBasis: "turn",
        backend: "pi",
        provider: "test",
        model: "model",
        ...fields,
    });
}
async function journal(root: string, rows: FixtureRow[]) {
    const path = workflowMetrics.projects.journalPath(root);
    await fsMkdir(dirname(path), { recursive: true });
    await fsWriteFile(path, rows.map((item) => JSON.stringify(item)).join("\n") + "\n");
    return path;
}
const enabled = row("collection_epoch", "2026-10-31T00:00:00Z", { v: 1, enabled: true });
const watermark = row("collection_epoch", "2026-11-06T00:00:00Z", { v: 1, enabled: true });

test("report returns exact settled totals, backend/model values and durable watermark", async () => {
    await withWorkflowMetricsFixture(async ({ projectRoot }) => {
        await journal(projectRoot, [
            enabled,
            usage("2026-11-01T16:00:00Z"),
            row("response_latency", "2026-11-01T16:00:00Z", { totalLatencyMs: 150 }),
            watermark,
        ]);
        const report = new UsageReporter().query([projectRoot], period, zone);
        assertEquals(report.totals.tokens, { value: 19, exclusions: 0 });
        assertEquals(report.totals.estimatedCostUsd.value, 0.5);
        assertEquals(report.totals.latencyMs.value, 150);
        assertEquals(report.projects[0].backends[0].totals.tokens.value, 19);
        assertEquals(report.projects[0].models[0].key, "test/model");
        assertEquals(report.timeZone, zone);
        assertEquals(report.recordedThrough, watermark.ts);
    });
});

for (const coverage of ["complete", "partial", "unavailable", undefined]) {
    test(`cost coverage is independent of token coverage: ${coverage ?? "legacy"}`, async () => {
        await withWorkflowMetricsFixture(async ({ projectRoot }) => {
            await journal(projectRoot, [
                enabled,
                usage("2026-11-01T16:00:00Z", {
                    measurementAvailability: "partial",
                    ...(coverage ? { costAvailability: coverage } : {}),
                }),
                watermark,
            ]);
            const report = new UsageReporter().query([projectRoot], period, zone);
            assertEquals(report.totals.estimatedCostUsd.value, 0.5);
            assertEquals(report.totals.estimatedCostUsd.exclusions, coverage === "complete" ? 0 : 1);
            assertEquals(report.totals.tokens.exclusions, 1);
        });
    });
}

test("repair start and finish under one round count once", async () => {
    await withWorkflowMetricsFixture(async ({ projectRoot }) => {
        await journal(projectRoot, [
            enabled,
            row("repair_round", "2026-11-01T15:30:00Z", { roundId: "round", attemptId: "attempt" }),
            row("repair_round", "2026-11-01T15:30:01Z", { roundId: "round", attemptId: "attempt" }),
            row("repair_round_finished", "2026-11-01T15:31:00Z", { roundId: "round", attemptId: "attempt" }),
            watermark,
        ]);
        assertEquals(new UsageReporter().query([projectRoot], period, zone).totals.repairRounds, 1);
    });
});

test("incomplete operations stay separate with no settled spend or latency", async () => {
    await withWorkflowMetricsFixture(async ({ projectRoot }) => {
        await journal(projectRoot, [
            enabled,
            row("execution_started", "2026-11-01T15:00:00Z", { executionId: "open" }),
            usage("2026-11-01T16:00:00Z", { executionId: "open" }),
            row("response_latency", "2026-11-01T16:00:00Z", { executionId: "open", totalLatencyMs: 99 }),
            row("execution_finished", "2026-11-01T16:00:00Z", { executionId: "open", outcome: "interrupted" }),
            watermark,
        ]);
        const report = new UsageReporter().query([projectRoot], period, zone);
        assertEquals(report.projects[0].incomplete.length, 1);
        assertEquals(report.totals.tokens.value, 0);
        assertEquals(report.totals.estimatedCostUsd.value, 0);
        assertEquals(report.totals.latencyMs.value, 0);
        assertEquals(report.totals.tokens.exclusions, 1);
        assertEquals(report.totals.latencyMs.exclusions, 1);
        assert(report.daily[0].gaps.includes("incomplete"));
    });
});

test("only human provenance or explicit commands make days active", async () => {
    await withWorkflowMetricsFixture(async ({ projectRoot }) => {
        await journal(projectRoot, [
            enabled,
            row("execution_started", "2026-11-01T16:00:00Z", { dispatchKind: "background_task_result" }),
            row("execution_started", "2026-11-02T16:00:00Z", { dispatchKind: "interactive", userInitiated: true }),
            row("command_started", "2026-11-03T16:00:00Z"),
            row("execution_started", "2026-11-04T16:00:00Z", {
                dispatchKind: "validation_repair",
                userInitiated: false,
            }),
            row("execution_started", "2026-11-04T16:01:00Z", { dispatchKind: "interactive", userInitiated: false }),
            watermark,
        ]);
        const report = new UsageReporter().query([projectRoot], period, zone);
        assertEquals(report.totals.activeDays, 2);
        assertEquals(
            report.daily.map((day) => day.totals.activeDays),
            [0, 1, 1, 0],
        );
    });
});

test("disabled, legacy and covered zero days are distinct; missing cost is excluded", async () => {
    await withWorkflowMetricsFixture(async ({ projectRoot }) => {
        await journal(projectRoot, [
            enabled,
            row("collection_epoch", "2026-11-01T04:00:00Z", { v: 1, enabled: false }),
            row("collection_epoch", "2026-11-02T05:00:00Z", { v: 1, enabled: true }),
            row("tool_call", "2026-11-02T16:00:00Z", { v: 1, planName: "private" }),
            usage("2026-11-04T16:00:00Z", { costAmount: null, costSource: "unavailable" }),
            watermark,
        ]);
        const report = new UsageReporter().query([projectRoot], period, zone);
        assert(report.daily[0].gaps.includes("disabled"));
        assert(report.daily[1].gaps.includes("legacy"));
        assertEquals(report.daily[2].gaps, []);
        assertEquals(
            report.daily.map((day) => day.tokens),
            [null, null, 0, null],
        );
        assertEquals(
            report.projects[0].daily.map((day) => day.tokens),
            [null, null, 0, null],
        );
        assertEquals(report.totals.estimatedCostUsd.exclusions, 1);
        assertEquals(report.projects[0].legacy, [
            {
                timestamp: "2026-11-02T16:00:00Z",
                event: "tool_call",
                availability: "legacy/partial",
            },
        ]);
        assertEquals(JSON.stringify(report).includes("private"), false);
    });
});

test("DST repeated hour and midnight respect local half-open dates", async () => {
    await withWorkflowMetricsFixture(async ({ projectRoot }) => {
        await journal(projectRoot, [
            enabled,
            usage("2026-11-01T05:30:00Z"),
            usage("2026-11-01T06:30:00Z"),
            usage("2026-11-02T04:59:59Z"),
            usage("2026-11-02T05:00:00Z"),
            watermark,
        ]);
        const report = new UsageReporter().query([projectRoot], period, zone);
        assertEquals(
            report.daily.map((day) => day.totals.tokens.value),
            [57, 19, 0, 0],
        );
        const exclusive = new UsageReporter().query([projectRoot], { start: "2026-11-01", end: "2026-11-02" }, zone);
        assertEquals(exclusive.totals.tokens.value, 57);
    });
});

test("publication, validation, repair and observed delivery remain separate", async () => {
    await withWorkflowMetricsFixture(async ({ projectRoot }) => {
        const publication = row("publication_confirmed", "2026-11-01T16:00:00Z", {
            eventId: "publication_confirmed:a",
            operationId: "a",
            attemptId: "a",
            planId: "plan",
            planKind: "PLANNED_CHANGE",
            outcome: "succeeded",
        });
        await journal(projectRoot, [
            enabled,
            row("validation_attempt", "2026-11-01T15:00:00Z", {
                operationId: "v",
                attemptId: "a",
                planId: "plan",
                outcome: "failed",
            }),
            row("repair_round", "2026-11-01T15:30:00Z", { operationId: "r", attemptId: "a", planId: "plan" }),
            publication,
            publication,
            row("publication_confirmed", "2026-11-01T16:00:00Z", {
                attemptId: "epic",
                planId: "container",
                planKind: "PROJECT",
                outcome: "succeeded",
            }),
            row("plan_execution_result", "2026-11-02T16:00:00Z", {
                attemptId: "b",
                planId: "other",
                outcome: "interrupted",
                managedSessionId: "session",
                segmentId: "segment",
            }),
            row("workflow_abandoned", "2026-11-03T16:00:00Z", {
                attemptId: "c",
                planId: "third",
                outcome: "succeeded",
            }),
            watermark,
        ]);
        const report = new UsageReporter().query([projectRoot], period, zone);
        assertEquals(report.totals.publishedChanges, 1);
        assertEquals(report.totals.validationAttempts, 1);
        assertEquals(report.totals.repairRounds, 1);
        assertEquals(report.totals.ongoing, 1);
        assertEquals(report.totals.abandoned, 1);
        assertEquals(report.projects[0].ongoing[0].asOf, "2026-11-02T16:00:00Z");
        assertEquals(report.projects[0].ongoing[0].sessionId, "session");
    });
});

test("alternative CLI representations excluded without discarding independent request usage", async () => {
    await withWorkflowMetricsFixture(async ({ projectRoot }) => {
        await journal(projectRoot, [
            enabled,
            usage("2026-11-01T16:00:00Z", { recorderId: "one", sourceId: "total" }),
            usage("2026-11-01T16:00:00Z", { recorderId: "one", sourceId: "detail", aggregationBasis: "alternative" }),
            usage("2026-11-01T16:00:00Z", { recorderId: "two", sourceId: "total", aggregationBasis: "request" }),
            watermark,
        ]);
        const report = new UsageReporter().query([projectRoot], period, zone);
        assertEquals(report.totals.tokens.value, 38);
        assertEquals(report.projects[0].coverage.overlappingUsage, 1);
    });
});

test("refresh reads only appended suffix and rebuilding changes no source files", async () => {
    await withWorkflowMetricsFixture(async ({ projectRoot }) => {
        const rows = Array.from({ length: 20000 }, (_, seq) =>
            row("tool_exposure", "2026-11-01T16:00:00Z", { seq, toolName: "code_search" }),
        );
        const path = await journal(projectRoot, [enabled, ...rows, watermark]);
        const protectedPath = join(projectRoot, "transcript.jsonl");
        await fsWriteFile(protectedPath, "private transcript");
        const reporter = new UsageReporter();
        reporter.query([projectRoot], period, zone);
        const before = reporter.diagnostics;
        const suffix = JSON.stringify(usage("2026-11-02T16:00:00Z")) + "\n";
        await fsWriteFile(path, suffix, { flag: "a" });
        const report = reporter.query([projectRoot], period, zone);
        assertEquals(reporter.diagnostics.linesParsed - before.linesParsed, 1);
        assertEquals(reporter.diagnostics.bytesRead - before.bytesRead, new TextEncoder().encode(suffix).length);
        assertEquals(report.totals.tokens.value, 19);
        const bytes = await fsReadFile(path);
        assertEquals(new UsageReporter().query([projectRoot], period, zone).totals, report.totals);
        assertEquals(await fsReadFile(path), bytes);
        assertEquals(await fsReadFile(protectedPath, "utf8"), "private transcript");
        reporter.query([projectRoot], period, zone);
        assertEquals(reporter.diagnostics.linesParsed - before.linesParsed, 1);
    });
});

test("torn and corrupt records are gaps; absent history is not covered zero", async () => {
    await withWorkflowMetricsFixture(async ({ projectRoot }) => {
        const reporter = new UsageReporter();
        assertEquals(reporter.query([projectRoot], period, zone).daily[0].tokens, null);
        const path = await journal(projectRoot, [enabled, usage("2026-11-01T16:00:00Z"), watermark]);
        await fsWriteFile(path, 'bad interior\n{"v":2', { flag: "a" });
        const report = reporter.query([projectRoot], period, zone);
        assertEquals(report.totals.tokens.value, 19);
        assertEquals(report.projects[0].coverage.corruptLines, 1);
        assertEquals(report.projects[0].coverage.incompleteTail, true);
        assertEquals(report.daily[0].tokens, null);
    });
});

test("clear keeps other Projects and source artifacts, then accepts fresh observations", async () => {
    await withWorkflowMetricsFixture(async ({ projectRoot }) => {
        const other = join(projectRoot, "other");
        await fsMkdir(other);
        await journal(other, [enabled, usage("2026-11-01T16:00:00Z")]);
        const otherBytes = await fsReadFile(workflowMetrics.projects.journalPath(other));
        const artifact = join(projectRoot, "plan.md");
        await fsWriteFile(artifact, "Plan and Session survive");
        const metric: WorkflowMetricV2Input = {
            v: 2,
            category: "command",
            event: "command_started",
            recorderId: "test",
            seq: 0,
            command: "help",
            eventId: "command_started:old",
        };
        assert((await workflowMetrics.recording.record(metric, projectRoot)).persisted);
        const path = workflowMetrics.projects.journalPath(projectRoot);
        await fsWriteFile(path, JSON.stringify(row("old", "1999-01-01T00:00:00Z", { v: 1 })) + "\n", {
            flag: "a",
        });
        const reporter = new UsageReporter();
        reporter.query([projectRoot], { start: "1998-01-01", end: "2000-01-01" }, zone);
        const result = await reporter.clear([projectRoot]);
        assertEquals(result[0].persisted, true);
        assertEquals(await fsReadFile(workflowMetrics.projects.journalPath(other)), otherBytes);
        assertEquals(await fsReadFile(artifact, "utf8"), "Plan and Session survive");
        const cleared = (await fsReadFile(path, "utf8"))
            .trim()
            .split("\n")
            .map((line) => JSON.parse(line));
        assertEquals(cleared.length, 1);
        assertEquals(cleared[0].event, "history_epoch");
        assertEquals(
            new UsageReporter().query([projectRoot], { start: "1998-01-01", end: "2000-01-01" }, zone).projects[0]
                .legacy,
            [],
        );
        assert(
            (await workflowMetrics.recording.record({ ...metric, eventId: "command_started:new" }, projectRoot))
                .persisted,
        );
        const newRows = (await fsReadFile(path, "utf8"))
            .trim()
            .split("\n")
            .map((line) => JSON.parse(line));
        assertEquals(
            newRows.some((item) => item.eventId === metric.eventId),
            false,
        );
        // Reusing an identity in the NEW epoch is new evidence, not a stale offset lookup.
        assert((await workflowMetrics.recording.record(metric, projectRoot)).persisted);
        assertEquals(
            new UsageReporter().query([projectRoot], { start: "2020-01-01", end: "2030-01-01" }, zone).totals
                .activeDays,
            1,
        );
    });
});

test("a real paused second process cannot settle into cleared history", async () => {
    await withWorkflowMetricsFixture(async ({ homeDir, projectRoot }) => {
        await workflowMetrics.recording.record({ category: "command", event: "first" }, projectRoot);
        const path = workflowMetrics.projects.journalPath(projectRoot);
        const script = join(projectRoot, "paused.ts");
        await fsWriteFile(
            script,
            `import { workflowMetrics } from ${JSON.stringify(import.meta.resolve("@runwield/workflow/metrics"))};
const state = workflowMetrics.journal.resolveEpoch((await import("node:process")).argv.slice(2)[0], true);
const invocation = { enabled:true, epoch:state.collectionEpoch.id, historyEpoch:state.historyEpoch, deadline:Date.now()+30000 };
console.log("ready"); await (await import("node:events")).once((await import("node:process")).stdin, "data");
console.log(JSON.stringify(await workflowMetrics.journal.append((await import("node:process")).argv.slice(2)[0], (await import("node:process")).argv.slice(2)[1], {v:2,event:"model_usage", eventId:"stale"}, invocation)));`,
        );
        const child = spawnNativeProcess(process.execPath, {
            args: bunRunArgs(script, path, projectRoot),
            env: { HOME: homeDir },
            stdin: "piped",
            stdout: "piped",
            stderr: "piped",
            cwd: getCwd(),
        });
        const reader = child.stdout.getReader();
        await reader.read();
        const reporter = new UsageReporter();
        assert((await reporter.clear([projectRoot]))[0].persisted);
        const writer = child.stdin.getWriter();
        await writer.write(new Uint8Array([10]));
        await writer.close();
        writer.releaseLock();
        const result = await reader.read();
        assertEquals(JSON.parse(new TextDecoder().decode(result.value)).reason, "history_boundary");
        await reader.cancel();
        reader.releaseLock();
        await child.stderr.cancel();
        assertEquals((await child.status).code, 0);
        assertEquals((await fsReadFile(path, "utf8")).includes("stale"), false);
    });
});

test("an execution recorder cannot restore late usage after clear", async () => {
    await withWorkflowMetricsFixture(async ({ projectRoot }) => {
        const recorder = sessionExecutionRecording.create({ projectRoot, userInitiated: true });
        await recorder.recordExecutionStart();
        const reporter = new UsageReporter();
        await reporter.clear([projectRoot]);
        await recorder.recordModelUsage({
            inputTokens: 9,
            outputTokens: 1,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
            costUsd: 4,
        });
        await recorder.settleExecution();
        assertEquals(
            (await fsReadFile(workflowMetrics.projects.journalPath(projectRoot), "utf8")).includes("model_usage"),
            false,
        );
    });
});

const gitFixture = defineCommittedGitFixture();
test("worktree aliases report a Project once and no unauthorized root is read", async () => {
    await withWorkflowMetricsFixture(async () => {
        const root = await gitFixture.checkout();
        const worktree = `${root}-linked`;
        try {
            const result = await captureForegroundProcess("git", {
                args: ["-C", root, "worktree", "add", "-b", "linked", worktree],
                cwd: getCwd(),
            });
            assertEquals(result.code, 0);
            await journal(root, [enabled, usage("2026-11-01T16:00:00Z"), watermark]);
            const report = new UsageReporter().query([root, worktree], period, zone);
            assertEquals(report.projects.length, 1);
            assertEquals(report.totals.tokens.value, 19);
            assertEquals(new UsageReporter().query([], period, zone).totals.tokens.value, 0);
        } finally {
            await fsRm(worktree, { recursive: true }).catch(() => {});
            await fsRm(root, { recursive: true });
        }
    });
});

test("invalid calendar ranges and time zones fail explicitly", () => {
    const reporter = new UsageReporter();
    assertThrows(() => reporter.query([], { start: "2026-02-30", end: "2026-03-02" }, zone));
    assertThrows(() => reporter.query([], period, "not-a-timezone"));
    assertThrows(() => reporter.query([], { start: "2026-01-02", end: "2026-01-01" }, zone));
});

test("cache observes another reporter's clear and missing classification is excluded", async () => {
    await withWorkflowMetricsFixture(async ({ projectRoot }) => {
        await journal(projectRoot, [
            enabled,
            usage("2026-11-01T16:00:00Z"),
            row("publication_confirmed", "2026-11-01T16:00:00Z", {
                attemptId: "unknown",
                planId: "plan",
                outcome: "succeeded",
            }),
            watermark,
        ]);
        const cached = new UsageReporter();
        assertEquals(cached.query([projectRoot], period, zone).totals.tokens.value, 19);
        assertEquals(cached.query([projectRoot], period, zone).totals.publishedChangesExclusions, 1);
        assert((await new UsageReporter().clear([projectRoot]))[0].persisted);
        assertEquals(cached.query([projectRoot], period, zone).totals.tokens.value, 0);
        assertEquals(cached.query([projectRoot], period, zone).projects[0].links, []);
    });
});

test("interrupted clear hides old rows and the next writer completes deletion", async () => {
    await withWorkflowMetricsFixture(async ({ projectRoot }) => {
        const first = await workflowMetrics.recording.record(
            {
                v: 2,
                category: "command",
                event: "command_started",
                recorderId: "test",
                seq: 0,
                command: "help",
            },
            projectRoot,
        );
        assert(first.persisted);
        const path = workflowMetrics.projects.journalPath(projectRoot);
        const state = JSON.parse(await fsReadFile(join(dirname(path), "state.json"), "utf8"));
        const marker =
            JSON.stringify({
                v: 1,
                event: "history_epoch",
                historyEpoch: "fresh",
                enabled: true,
                collectionEpoch: state.collectionEpoch.id,
                ts: "2026-11-01T16:00:00Z",
            }) + "\n";
        await fsWriteFile(
            join(dirname(path), "clear.json"),
            JSON.stringify({
                state: {
                    v: 1,
                    historyEpoch: "fresh",
                    collectionEpoch: state.collectionEpoch,
                    journalBytes: new TextEncoder().encode(marker).length,
                    journalLines: 1,
                },
                marker,
            }),
        );
        const fenced = new UsageReporter().query([projectRoot], period, zone);
        assertEquals(fenced.projects[0].coverage.unavailable, true);
        assertEquals(fenced.projects[0].coverage.historyClearPending, true);
        assertEquals(fenced.projects[0].links, []);
        assert(
            (
                await workflowMetrics.recording.record(
                    {
                        v: 2,
                        category: "command",
                        event: "command_started",
                        recorderId: "test",
                        seq: 1,
                        command: "help",
                    },
                    projectRoot,
                )
            ).persisted,
        );
        const saved = await fsReadFile(path, "utf8");
        assertEquals(saved.includes(first.eventId!), false);
        assert(saved.includes('"historyEpoch":"fresh"'));
        assertEquals(new UsageReporter().query([projectRoot], period, zone).projects[0].coverage.unavailable, false);
    });
});

test("disk failure stays fail-open with explicit unavailable report and failed clear", async () => {
    await withWorkflowMetricsFixture(async ({ homeDir, projectRoot }) => {
        const metricsDirectory = join(homeDir, ".wld", "workflow-metrics");
        await fsMkdir(join(homeDir, ".wld"), { recursive: true });
        await fsWriteFile(metricsDirectory, "blocks storage");
        assertEquals(
            (await workflowMetrics.recording.record({ category: "command", event: "help" }, projectRoot)).persisted,
            false,
        );
        const reporter = new UsageReporter();
        assertEquals(reporter.query([projectRoot], period, zone).coverage.unavailableProjects, 1);
        assertEquals((await reporter.clear([projectRoot]))[0].persisted, false);
    });
});

test("reported zero, included-cache tokens and unknown subtotals keep their meaning", async () => {
    await withWorkflowMetricsFixture(async ({ projectRoot }) => {
        await journal(projectRoot, [
            enabled,
            usage("2026-11-01T16:00:00Z", { inputCacheBasis: "includes_cache", costSource: "reported", costAmount: 0 }),
            usage("2026-11-02T16:00:00Z", {
                inputCacheBasis: "unknown",
                cacheReadTokens: null,
                costAmount: null,
                costSource: "unavailable",
            }),
            watermark,
        ]);
        const report = new UsageReporter().query([projectRoot], period, zone);
        assertEquals(report.totals.tokens, { value: 24, exclusions: 1 });
        assertEquals(report.totals.reportedCostUsd, { value: 0, exclusions: 1 });
        assertEquals(report.totals.cacheReadTokens, { value: 3, exclusions: 1 });
        assertEquals(report.daily[0].tokens, 12);
        assertEquals(report.daily[1].tokens, null);
    });
});

test("ongoing is evaluated as of the requested period, not a later publication", async () => {
    await withWorkflowMetricsFixture(async ({ projectRoot }) => {
        await journal(projectRoot, [
            enabled,
            row("validation_attempt", "2026-11-01T16:00:00Z", {
                attemptId: "attempt",
                planId: "plan",
                operationId: "validation",
            }),
            row("publication_confirmed", "2026-11-04T16:00:00Z", {
                attemptId: "attempt",
                planId: "plan",
                planKind: "PLANNED_CHANGE",
                outcome: "succeeded",
            }),
            watermark,
        ]);
        const report = new UsageReporter().query([projectRoot], { start: "2026-11-01", end: "2026-11-03" }, zone);
        assertEquals(report.totals.ongoing, 1);
        assertEquals(report.totals.publishedChanges, 0);
    });
});

test("concurrent processes report every persisted identity once across refreshes", async () => {
    await withWorkflowMetricsFixture(async ({ homeDir, projectRoot }) => {
        const script = join(projectRoot, "concurrent.ts");
        await fsWriteFile(
            script,
            `import { workflowMetrics } from ${JSON.stringify(import.meta.resolve("@runwield/workflow/metrics"))};
for (let seq=0;seq<6;seq++) console.log(JSON.stringify(await workflowMetrics.recording.record({v:2,category:"command",event:"command_started",recorderId:(await import("node:process")).argv.slice(2)[1],seq,command:"help"},(await import("node:process")).argv.slice(2)[0])));`,
        );
        const outputs = await Promise.all(
            ["a", "b"].map((id) =>
                captureForegroundProcess(process.execPath, {
                    args: bunRunArgs(script, projectRoot, id),
                    env: { HOME: homeDir },
                    cwd: getCwd(),
                }),
            ),
        );
        const saved = outputs.flatMap((output) => {
            assertEquals(output.code, 0, new TextDecoder().decode(output.stderr));
            return new TextDecoder()
                .decode(output.stdout)
                .trim()
                .split("\n")
                .map((line) => JSON.parse(line))
                .filter((item) => item.persisted)
                .map((item) => item.eventId);
        });
        assert(saved.length > 0);
        const reporter = new UsageReporter();
        const widePeriod = { start: "2020-01-01", end: "2030-01-01" };
        const ids = reporter.query([projectRoot], widePeriod, zone).projects[0].links.map((item) => item.eventId);
        assertEquals(ids.sort(), saved.sort());
        assertEquals(reporter.query([projectRoot], widePeriod, zone).projects[0].links.length, saved.length);
    });
});

test("incomplete operations crossing the period cannot contribute totals", async () => {
    await withWorkflowMetricsFixture(async ({ projectRoot }) => {
        await journal(projectRoot, [
            enabled,
            row("execution_started", "2026-10-31T16:00:00Z", { executionId: "crossing" }),
            usage("2026-11-01T16:00:00Z", { executionId: "crossing" }),
            row("response_latency", "2026-11-01T16:00:00Z", { executionId: "crossing", totalLatencyMs: 99 }),
            row("execution_finished", "2026-11-06T16:00:00Z", { executionId: "crossing", outcome: "interrupted" }),
            watermark,
        ]);
        const report = new UsageReporter().query([projectRoot], period, zone);
        assertEquals(report.totals.tokens.value, 0);
        assertEquals(report.totals.latencyMs.value, 0);
        assertEquals(report.projects[0].incomplete.length, 1);
    });
});

test("unavailable completion coverage is a gap even without a usage row", async () => {
    await withWorkflowMetricsFixture(async ({ projectRoot }) => {
        const path = await journal(projectRoot, [enabled, watermark]);
        await fsWriteFile(
            path,
            JSON.stringify({
                ...row("execution_finished", "2026-11-01T16:00:00Z", { outcome: "succeeded", executionId: "missing" }),
                coverage: { usage: "unavailable" },
            }) + "\n",
            { flag: "a" },
        );
        const report = new UsageReporter().query([projectRoot], period, zone);
        assertEquals(report.totals.tokens.exclusions, 1);
        assertEquals(report.daily[0].tokens, null);
        assert(report.daily[0].gaps.includes("unavailable"));
    });
});

test("completion timestamp, not persistence delay, assigns latency to a local day", async () => {
    await withWorkflowMetricsFixture(async ({ projectRoot }) => {
        await journal(projectRoot, [
            enabled,
            row("response_latency", "2026-11-02T05:01:00Z", {
                completedAt: Date.parse("2026-11-02T04:59:00Z"),
                totalLatencyMs: 500,
            }),
            watermark,
        ]);
        const report = new UsageReporter().query([projectRoot], period, zone);
        assertEquals(
            report.daily.map((day) => day.totals.latencyMs.value),
            [500, 0, 0, 0],
        );
    });
});

test("a later generic transition never reopens a terminal delivery attempt", async () => {
    await withWorkflowMetricsFixture(async ({ projectRoot }) => {
        await journal(projectRoot, [
            enabled,
            row("publication_confirmed", "2026-11-01T16:00:00Z", {
                attemptId: "published",
                planId: "plan",
                planKind: "PLANNED_CHANGE",
                outcome: "succeeded",
            }),
            row("workflow_abandoned", "2026-11-01T16:00:00Z", {
                attemptId: "abandoned",
                planId: "other",
                outcome: "succeeded",
            }),
            row("workflow_transition_committed", "2026-11-02T16:00:00Z", { attemptId: "published", planId: "plan" }),
            row("workflow_transition_committed", "2026-11-02T16:00:00Z", { attemptId: "abandoned", planId: "other" }),
            watermark,
        ]);
        const report = new UsageReporter().query([projectRoot], period, zone);
        assertEquals(report.totals.ongoing, 0);
        assertEquals(report.totals.abandoned, 1);
    });
});

test("oversized corrupt tails are bounded and cannot swallow later complete records", async () => {
    await withWorkflowMetricsFixture(async ({ projectRoot }) => {
        const path = await journal(projectRoot, [enabled]);
        await fsWriteFile(path, "x".repeat(2 * 1024 * 1024), { flag: "a" });
        const reporter = new UsageReporter();
        assertEquals(reporter.query([projectRoot], period, zone).projects[0].coverage.incompleteTail, true);
        await fsWriteFile(path, "\n" + JSON.stringify(usage("2026-11-01T16:00:00Z")) + "\n", { flag: "a" });
        const report = reporter.query([projectRoot], period, zone);
        assertEquals(report.totals.tokens.value, 19);
        assertEquals(report.projects[0].coverage.corruptLines, 1);
    });
});

test("a covered zero day begins at DST-correct local midnight", async () => {
    await withWorkflowMetricsFixture(async ({ projectRoot }) => {
        await journal(projectRoot, [
            row("collection_epoch", "2026-11-02T05:00:00Z", { v: 1, enabled: true }),
            watermark,
        ]);
        const report = new UsageReporter().query([projectRoot], { start: "2026-11-02", end: "2026-11-03" }, zone);
        assertEquals(report.daily[0].gaps, []);
        assertEquals(report.daily[0].tokens, 0);
    });
});

test("old measurements remain readable after recording is off and targets are removed", async () => {
    await withWorkflowMetricsFixture(async ({ projectRoot }) => {
        const target = join(projectRoot, "session.jsonl");
        await fsWriteFile(target, "private Session history\n");
        await journal(projectRoot, [usage("1999-01-01T12:00:00Z", { managedSessionId: "removed-session" })]);
        const reporter = new UsageReporter();
        const oldPeriod = { start: "1999-01-01", end: "1999-01-02" };
        assertEquals(reporter.query([projectRoot], oldPeriod, "UTC").totals.tokens.value, 19);
        await setCustomSetting("workflowMetrics", false, "project", projectRoot);
        await fsRm(target);
        assertEquals(new UsageReporter().query([projectRoot], oldPeriod, "UTC").totals.tokens.value, 19);
    });
});

test("older interactive starts disclose active-day exclusions at every aggregation level", async () => {
    await withWorkflowMetricsFixture(async ({ projectRoot }) => {
        await journal(projectRoot, [
            enabled,
            row("execution_started", "2026-11-01T16:00:00Z", {
                dispatchKind: "interactive",
            }),
            watermark,
        ]);
        const report = new UsageReporter().query([projectRoot], period, zone);
        for (const total of [
            report.projects[0].daily[0].totals,
            report.projects[0].totals,
            report.daily[0].totals,
            report.totals,
        ]) {
            assertEquals(total.activeDays, 0);
            assertEquals(total.activeDaysExclusions, 1);
        }
    });
});

test("partial numeric token observations retain subtotals with exclusions", async () => {
    await withWorkflowMetricsFixture(async ({ projectRoot }) => {
        await journal(projectRoot, [
            enabled,
            usage("2026-11-01T16:00:00Z", {
                measurementAvailability: "partial",
            }),
            watermark,
        ]);
        const report = new UsageReporter().query([projectRoot], period, zone);
        for (const total of [
            report.totals,
            report.projects[0].totals,
            report.daily[0].totals,
            report.backends[0].totals,
            report.models[0].totals,
        ]) {
            assertEquals(total.inputTokens, { value: 10, exclusions: 1 });
            assertEquals(total.outputTokens, { value: 2, exclusions: 1 });
            assertEquals(total.cacheReadTokens, { value: 3, exclusions: 1 });
            assertEquals(total.cacheWriteTokens, { value: 4, exclusions: 1 });
            assertEquals(total.tokens, { value: 19, exclusions: 1 });
        }
        assertEquals(report.daily[0].tokens, null);
    });
});

test("backend and model subtotals disclose incomplete usage and latency exclusions", async () => {
    await withWorkflowMetricsFixture(async ({ projectRoot }) => {
        await journal(projectRoot, [
            enabled,
            usage("2026-11-01T16:00:00Z"),
            row("response_latency", "2026-11-01T16:00:00Z", {
                backend: "pi",
                provider: "test",
                model: "model",
                totalLatencyMs: 50,
            }),
            row("execution_started", "2026-11-01T16:01:00Z", { executionId: "open" }),
            usage("2026-11-01T16:02:00Z", { executionId: "open" }),
            row("response_latency", "2026-11-01T16:02:00Z", {
                executionId: "open",
                backend: "pi",
                provider: "test",
                model: "model",
                totalLatencyMs: 99,
            }),
            watermark,
        ]);
        const report = new UsageReporter().query([projectRoot], period, zone);
        for (const total of [
            report.totals,
            report.projects[0].backends[0].totals,
            report.projects[0].models[0].totals,
            report.backends[0].totals,
            report.models[0].totals,
        ]) {
            assertEquals(total.tokens, { value: 19, exclusions: 1 });
            assertEquals(total.inputTokens, { value: 10, exclusions: 1 });
            assertEquals(total.outputTokens, { value: 2, exclusions: 1 });
            assertEquals(total.cacheReadTokens, { value: 3, exclusions: 1 });
            assertEquals(total.cacheWriteTokens, { value: 4, exclusions: 1 });
            assertEquals(total.estimatedCostUsd, { value: 0.5, exclusions: 1 });
            assertEquals(total.reportedCostUsd, { value: 0, exclusions: 1 });
            assertEquals(total.latencyMs, { value: 50, exclusions: 1 });
        }
    });
});

test("new cache-exclusive CLI rows count known cache tokens while old unknown rows stay excluded", async () => {
    await withWorkflowMetricsFixture(async ({ projectRoot }) => {
        await journal(projectRoot, [
            enabled,
            usage("2026-11-01T16:00:00Z", {
                backend: "claude-cli",
                provider: "claude-cli",
                model: "sonnet",
                inputTokens: 4,
                outputTokens: 507,
                cacheReadTokens: 5326,
                cacheWriteTokens: 6034,
                reasoningTokens: null,
                costSource: "reported",
                costAmount: 0.0594932,
                measurementAvailability: "complete",
            }),
            usage("2026-11-01T16:01:00Z", {
                backend: "agy-cli",
                provider: "agy-cli",
                model: "gemini-3.8-flash",
                inputTokens: 19529,
                outputTokens: 155,
                cacheReadTokens: 16511,
                cacheWriteTokens: null,
                reasoningTokens: 0,
                measurementAvailability: "partial",
                costSource: "calculated",
                costAmount: 0.016466325,
            }),
            usage("2026-11-01T16:02:00Z", {
                backend: "claude-cli",
                provider: "claude-cli",
                model: "sonnet",
                inputCacheBasis: "unknown",
                inputTokens: 2,
                outputTokens: 8,
                cacheReadTokens: 1448,
                cacheWriteTokens: 2430,
            }),
            usage("2026-11-01T16:03:00Z", {
                backend: "agy-cli",
                provider: "agy-cli",
                model: "gemini-3.8-flash",
                inputTokens: 31817,
                outputTokens: 320,
                cacheReadTokens: 0,
                cacheWriteTokens: null,
                reasoningTokens: 256,
                measurementAvailability: "partial",
                costSource: "calculated",
                costAmount: 0.02506275,
            }),
            watermark,
        ]);
        const report = new UsageReporter().query([projectRoot], period, zone);
        const backends = report.projects[0].backends;
        assertEquals(backends.find((item) => item.key === "claude-cli")?.totals.tokens, {
            value: 11871 + 10,
            exclusions: 1,
        });
        assertEquals(backends.find((item) => item.key === "agy-cli")?.totals.tokens, {
            value: 36195 + 32137,
            exclusions: 2,
        });
        assertEquals(report.totals.tokens, { value: 80213, exclusions: 3 });
        assertEquals(report.totals.outputTokens.value, 507 + 155 + 8 + 320);
    });
});

test("R2-1: lossy-name Projects keep separate reports and clear histories", async () => {
    await withWorkflowMetricsFixture(async () => {
        await withCollidingMetricProjects(async (roots) => {
            assertEquals(legacyMetricKey(roots[0]), legacyMetricKey(roots[1]));
            for (const root of roots) {
                await fsMkdir(root, { recursive: true });
                await setCustomSetting("workflowMetrics", true, "project", root);
                assert(
                    (
                        await workflowMetrics.recording.record(
                            {
                                v: 2,
                                category: "model_usage",
                                event: "model_usage",
                                recorderId: crypto.randomUUID(),
                                seq: 0,
                                inputTokens: root === roots[0] ? 7 : 11,
                                outputTokens: 0,
                            },
                            root,
                        )
                    ).persisted,
                );
            }
            const paths = roots.map(workflowMetrics.projects.journalPath);
            assert(paths[0] !== paths[1], "different roots must not share a journal");
            const reporter = new UsageReporter();
            const wide = { start: "2020-01-01", end: "2030-01-01" };
            const before = reporter.query([roots[1]], wide, zone);
            const bytes = await fsReadFile(paths[1]);
            assertEquals(before.totals.tokens.value, 11);
            assertEquals(reporter.query(roots, wide, zone).projects.length, 2);
            assert((await reporter.clear([roots[0]]))[0].persisted);
            assertEquals(await fsReadFile(paths[1]), bytes);
            assertEquals(reporter.query([roots[1]], wide, zone), before);
        });
    });
});

test("R2-1: legacy adoption preserves journal and checkpoint bytes and report rows", async () => {
    await withWorkflowMetricsFixture(async ({ homeDir, projectRoot }) => {
        await projects.open(projectRoot);
        const legacy = join(homeDir, ".wld", "workflow-metrics", legacyMetricKey(projectRoot));
        await fsMkdir(legacy, { recursive: true });
        const historyEpoch = "legacy-history";
        const bytes =
            [
                enabled,
                usage("2026-11-01T16:00:00Z", {
                    cwdHash: await workflowMetrics.projects.hashRoot(projectRoot),
                    historyEpoch,
                }),
                watermark,
            ]
                .map((item) => JSON.stringify(item))
                .join("\n") + "\n";
        const state =
            JSON.stringify({
                v: 1,
                historyEpoch,
                collectionEpoch: { id: "legacy-collection", enabled: true },
                journalBytes: new TextEncoder().encode(bytes).length,
                journalLines: 3,
            }) + "\n";
        await fsWriteFile(join(legacy, "metrics.jsonl"), bytes);
        await fsWriteFile(join(legacy, "state.json"), state);
        const path = workflowMetrics.projects.journalPath(projectRoot);
        assert(dirname(path) !== legacy, "legacy directory must be adopted, not retained");
        assertEquals(await fsReadFile(path, "utf8"), bytes);
        assertEquals(await fsReadFile(join(dirname(path), "state.json"), "utf8"), state);
        assertEquals(new UsageReporter().query([projectRoot], period, zone).totals.tokens.value, 19);
        assertEquals(workflowMetrics.projects.journalPath(projectRoot), path);
    });
});

test("a moved Project adopts its v10 root-hashed journal under the canonical Project ID", async () => {
    await withWorkflowMetricsFixture(async ({ homeDir }) => {
        const root = await gitFixture.checkout();
        const canonical = await fsRealpath(root);
        const moved = `${canonical}-moved`;
        try {
            const original = await projects.open(canonical);
            const hash = await workflowMetrics.projects.hashRoot(canonical);
            const label = basename(canonical)
                .replace(/[^a-zA-Z0-9_-]/g, "_")
                .slice(0, 40);
            const legacy = join(homeDir, ".wld", "workflow-metrics", `${label}-${hash}`);
            await fsMkdir(legacy, { recursive: true });
            const bytes =
                [enabled, usage("2026-11-01T16:00:00Z", { cwdHash: hash }), watermark]
                    .map((item) => JSON.stringify(item))
                    .join("\n") + "\n";
            await fsWriteFile(join(legacy, "metrics.jsonl"), bytes);
            await fsRename(canonical, moved);

            // The checkout itself proves ownership before normal entry updates the registry's last root.
            const report = new UsageReporter().query([moved], period, zone);
            assertEquals(
                report.projects.map((item) => item.projectId),
                [original.id],
            );
            assertEquals(report.totals.tokens.value, 19);
            assertEquals(await fsReadFile(workflowMetrics.projects.journalPath(moved), "utf8"), bytes);
        } finally {
            await fsRm(moved, { recursive: true, force: true });
            await fsRm(canonical, { recursive: true, force: true });
        }
    });
});

test("passive reporting and recorder startup leave an unadmitted Project untouched", async () => {
    await withWorkflowMetricsFixture(async ({ projectRoot }) => {
        assertEquals(projects.inspect(projectRoot), undefined);
        sessionExecutionRecording.create({ projectRoot });
        assertEquals(new UsageReporter().query([projectRoot], period, zone).projects, []);
        await setCustomSetting("workflowMetrics", false, "project", projectRoot);
        assertEquals(
            (await workflowMetrics.recording.record({ category: "command", event: "help" }, projectRoot)).reason,
            "disabled",
        );
        assertEquals(projects.inspect(projectRoot), undefined);
    });
});

test("R2-1: collided legacy history reports only attributable rows and keeps the source", async () => {
    await withWorkflowMetricsFixture(async ({ homeDir }) => {
        await withCollidingMetricProjects(async (roots) => {
            assertEquals(legacyMetricKey(roots[0]), legacyMetricKey(roots[1]));
            for (const root of roots) {
                await fsMkdir(root, { recursive: true });
                await projects.open(root);
            }
            const legacy = join(homeDir, ".wld", "workflow-metrics", legacyMetricKey(roots[0]), "metrics.jsonl");
            await fsMkdir(dirname(legacy), { recursive: true });
            const data = await Promise.all(
                roots.map(async (root, index) =>
                    usage("2026-11-01T16:00:00Z", {
                        cwdHash: await workflowMetrics.projects.hashRoot(root),
                        historyEpoch: "shared",
                        inputTokens: index ? 30 : 10,
                    }),
                ),
            );
            const bytes = data.map((item) => JSON.stringify(item)).join("\n") + "\n";
            await fsWriteFile(legacy, bytes);
            const reports = roots.map((root) => new UsageReporter().query([root], period, zone));
            assertEquals(
                reports.map((report) => report.totals.inputTokens.value),
                [10, 30],
            );
            assert(reports[0].projects[0].projectId !== reports[1].projects[0].projectId);
            for (const root of roots) {
                const saved = await fsReadFile(workflowMetrics.projects.journalPath(root), "utf8");
                assert(saved.includes('"reason":"legacy_shared_journal"'));
                assert(!saved.includes('"historyEpoch":"shared"'));
            }
            assertEquals(await fsReadFile(legacy, "utf8"), bytes);
        });
    });
});

test("R2-1: real-root and symlink spellings share the canonical Project ID and journal", async () => {
    await withWorkflowMetricsFixture(async ({ projectRoot }) => {
        const alias = `${projectRoot}-alias`;
        await fsSymlink(projectRoot, alias, process.platform === "win32" ? "junction" : "dir");
        try {
            const canonical = await fsRealpath(projectRoot);
            const key = await workflowMetrics.projects.hashRoot(canonical);
            const path = workflowMetrics.projects.journalPath(alias);
            assertEquals(path, workflowMetrics.projects.journalPath(projectRoot));
            const project = projects.inspect(projectRoot);
            if (!project) throw new Error("Expected admitted Project");
            assertEquals(basename(dirname(path)), project.id);
            assertEquals(usageProjectIdentityForRoot(alias), project.id);
            assert((await workflowMetrics.recording.record({ category: "command", event: "alias" }, alias)).persisted);
            const rows = (await fsReadFile(path, "utf8"))
                .trim()
                .split("\n")
                .map((line) => JSON.parse(line));
            assertEquals(rows.find((item) => item.event === "alias").cwdHash, key);
        } finally {
            await fsRm(alias);
        }
    });
});

test("R2-1: busy legacy adoption withholds history and retries without changing the source", async () => {
    await withWorkflowMetricsFixture(async ({ homeDir, projectRoot }) => {
        await projects.open(projectRoot);
        await projects.open(projectRoot);
        const legacy = join(homeDir, ".wld", "workflow-metrics", legacyMetricKey(projectRoot));
        await fsMkdir(legacy, { recursive: true });
        const bytes =
            JSON.stringify(
                usage("2026-11-01T16:00:00Z", { cwdHash: await workflowMetrics.projects.hashRoot(projectRoot) }),
            ) + "\n";
        await fsWriteFile(join(legacy, "metrics.jsonl"), bytes);
        const guard = openNativeFileLock(join(legacy, ".journal.guard"));
        assert(guard.tryLockSync(true));
        const reporter = new UsageReporter();
        try {
            const report = reporter.query([projectRoot], period, zone);
            assertEquals(report.coverage.unavailableProjects, 1);
            assertEquals(report.totals.tokens.value, 0);
            assertEquals(
                (await workflowMetrics.recording.record({ category: "command", event: "busy" }, projectRoot)).persisted,
                false,
            );
            assertEquals(await fsReadFile(join(legacy, "metrics.jsonl"), "utf8"), bytes);
        } finally {
            guard.close();
        }
        assertEquals(reporter.query([projectRoot], period, zone).totals.tokens.value, 19);
        assertEquals(await fsReadFile(workflowMetrics.projects.journalPath(projectRoot), "utf8"), bytes);
    });
});

test("completion timestamps put historical agy usage in the correct day and half-open period", async () => {
    await withWorkflowMetricsFixture(async ({ projectRoot }) => {
        await journal(projectRoot, [
            enabled,
            usage("2026-11-03T05:01:00Z", { backend: "agy-cli", endedAt: "2026-11-03T04:59:00Z" }),
            usage("2026-11-02T20:00:00Z", {
                backend: "agy-cli",
                endedAt: "2026-11-03T05:00:00Z",
                inputTokens: 20,
            }),
            usage("2026-11-03T05:01:00Z", {
                backend: "agy-cli",
                endedAt: "2026-11-03T05:01:00Z",
                completedAt: Date.parse("2026-11-03T04:58:00Z"),
            }),
            usage("2026-11-01T16:00:00Z", { endedAt: "invalid" }),
            watermark,
        ]);
        const reporter = new UsageReporter();
        const before = reporter.query([projectRoot], { start: "2026-11-01", end: "2026-11-03" }, zone);
        assertEquals(
            before.daily.map((day) => day.totals.tokens.value),
            [19, 38],
        );
        assertEquals(before.totals.tokens.value, 57);
        const after = reporter.query([projectRoot], { start: "2026-11-03", end: "2026-11-04" }, zone);
        assertEquals(after.totals.tokens.value, 29);
    });
});

for (const priorRecordingCycle of [false, true]) {
    test(`new Project history does not inherit earlier host coverage (prior cycle: ${priorRecordingCycle})`, async () => {
        await withWorkflowMetricsFixture(async ({ projectRoot }) => {
            await fsRm(join(projectRoot, ".wld", "settings.json"));
            try {
                setSystemTime(new Date("2026-11-01T00:00:00Z"));
                await workflowMetrics.journal.setRecording(true);
                if (priorRecordingCycle) {
                    setSystemTime(new Date("2026-11-02T00:00:00Z"));
                    await workflowMetrics.journal.setRecording(false);
                    setSystemTime(new Date("2026-11-03T00:00:00Z"));
                    await workflowMetrics.journal.setRecording(true);
                }
                setSystemTime(new Date("2026-11-04T00:00:00Z"));
                assert(
                    (
                        await workflowMetrics.recording.record(
                            recordedCommand({
                                category: "command",
                                recorderId: "new-history",
                                seq: 0,
                            }),
                            projectRoot,
                        )
                    ).persisted,
                );
                setSystemTime(new Date("2026-11-05T00:00:00Z"));
                assert(
                    (
                        await workflowMetrics.recording.record(
                            recordedCommand({
                                category: "command",
                                recorderId: "new-history-watermark",
                                seq: 0,
                            }),
                            projectRoot,
                        )
                    ).persisted,
                );
                const reporter = new UsageReporter();
                const range = { start: "2026-11-01", end: "2026-11-05" };
                const report = reporter.query([projectRoot], range, "UTC");
                assertEquals(
                    report.daily.map((day) => day.gaps),
                    [["not_yet_collected"], ["not_yet_collected"], ["not_yet_collected"], []],
                );
                assertEquals(
                    report.daily.map((day) => day.tokens),
                    [null, null, null, 0],
                );
                // Recovery and later writes must retain the same collection start.
                await fsRm(join(dirname(workflowMetrics.projects.journalPath(projectRoot)), "state.json"));
                setSystemTime(new Date("2026-11-05T00:00:00Z"));
                assert(
                    (
                        await workflowMetrics.recording.record(
                            recordedCommand({
                                category: "command",
                                recorderId: "new-history",
                                seq: 1,
                            }),
                            projectRoot,
                        )
                    ).persisted,
                );
                assertEquals(reporter.query([projectRoot], range, "UTC").daily, report.daily);
            } finally {
                setSystemTime();
            }
        });
    });
}

for (const rebuildCheckpoint of [false, true]) {
    test(`recording off/on without appends preserves report gaps (rebuild: ${rebuildCheckpoint})`, async () => {
        await withWorkflowMetricsFixture(async ({ projectRoot }) => {
            await fsRm(join(projectRoot, ".wld", "settings.json"));
            try {
                setSystemTime(new Date("2026-11-01T00:00:00Z"));
                await workflowMetrics.journal.setRecording(true);
                assert(
                    (
                        await workflowMetrics.recording.record(
                            recordedCommand({
                                category: "command",
                                recorderId: "recording-gaps",
                                seq: 0,
                            }),
                            projectRoot,
                        )
                    ).persisted,
                );
                const reporter = new UsageReporter();
                const range = { start: "2026-11-01", end: "2026-11-06" };
                reporter.query([projectRoot], range, "UTC");
                setSystemTime(new Date("2026-11-02T00:00:00Z"));
                await workflowMetrics.journal.setRecording(false);
                setSystemTime(new Date("2026-11-03T00:00:00Z"));
                await workflowMetrics.journal.setRecording(true);
                setSystemTime(new Date("2026-11-04T12:00:00Z"));
                await workflowMetrics.journal.setRecording(false);
                setSystemTime(new Date("2026-11-04T13:00:00Z"));
                await workflowMetrics.journal.setRecording(true);
                setSystemTime(new Date("2026-11-06T00:00:00Z"));
                const path = workflowMetrics.projects.journalPath(projectRoot);
                if (rebuildCheckpoint) await fsRm(join(dirname(path), "state.json"));
                assert(
                    (
                        await workflowMetrics.recording.record(
                            recordedCommand({
                                category: "command",
                                recorderId: "recording-gaps",
                                seq: 1,
                            }),
                            projectRoot,
                        )
                    ).persisted,
                );
                const report = reporter.query([projectRoot], range, "UTC");
                assertEquals(
                    report.daily.map((day) => day.gaps),
                    [[], ["disabled"], [], ["disabled"], []],
                );
                assertEquals(
                    report.daily.map((day) => day.tokens),
                    [0, null, 0, null, 0],
                );
                // Repeated appends must not replay the same boundaries again.
                assert(
                    (
                        await workflowMetrics.recording.record(
                            recordedCommand({
                                category: "command",
                                recorderId: "recording-gaps",
                                seq: 2,
                            }),
                            projectRoot,
                        )
                    ).persisted,
                );
                assertEquals(reporter.query([projectRoot], range, "UTC").daily, report.daily);
            } finally {
                setSystemTime();
            }
        });
    });
}

for (const rebuildCheckpoint of [false, true]) {
    test(`existing global recording history retains its first off/on gap (rebuild: ${rebuildCheckpoint})`, async () => {
        await withWorkflowMetricsFixture(async ({ projectRoot }) => {
            await fsRm(join(projectRoot, ".wld", "settings.json"));
            await setCustomSetting("workflowMetrics", true, "global");
            try {
                setSystemTime(new Date("2026-11-01T00:00:00Z"));
                assert(
                    (
                        await workflowMetrics.recording.record(
                            recordedCommand({
                                category: "command",
                                recorderId: "existing-history",
                                seq: 0,
                            }),
                            projectRoot,
                        )
                    ).persisted,
                );
                const reporter = new UsageReporter();
                const range = { start: "2026-11-01", end: "2026-11-04" };
                reporter.query([projectRoot], range, "UTC");
                setSystemTime(new Date("2026-11-02T00:00:00Z"));
                await workflowMetrics.journal.setRecording(false);
                setSystemTime(new Date("2026-11-03T00:00:00Z"));
                await workflowMetrics.journal.setRecording(true);
                setSystemTime(new Date("2026-11-04T00:00:00Z"));
                const path = workflowMetrics.projects.journalPath(projectRoot);
                if (rebuildCheckpoint) await fsRm(join(dirname(path), "state.json"));
                assert(
                    (
                        await workflowMetrics.recording.record(
                            recordedCommand({
                                category: "command",
                                recorderId: "existing-history",
                                seq: 1,
                            }),
                            projectRoot,
                        )
                    ).persisted,
                );
                const report = reporter.query([projectRoot], range, "UTC");
                assertEquals(
                    report.daily.map((day) => day.gaps),
                    [[], ["disabled"], []],
                );
                assertEquals(
                    report.daily.map((day) => day.tokens),
                    [0, null, 0],
                );
                // Neither a repeated append nor checkpoint recovery may replay the interval twice.
                if (rebuildCheckpoint) await fsRm(join(dirname(path), "state.json"));
                assert(
                    (
                        await workflowMetrics.recording.record(
                            recordedCommand({
                                category: "command",
                                recorderId: "existing-history",
                                seq: 2,
                            }),
                            projectRoot,
                        )
                    ).persisted,
                );
                assertEquals(reporter.query([projectRoot], range, "UTC").daily, report.daily);
            } finally {
                setSystemTime();
            }
        });
    });
}

for (const clearWhileDisabled of [false, true]) {
    test(`recording gap respects a history clear (disabled at clear: ${clearWhileDisabled})`, async () => {
        await withWorkflowMetricsFixture(async ({ projectRoot }) => {
            await fsRm(join(projectRoot, ".wld", "settings.json"));
            try {
                setSystemTime(new Date("2026-11-01T00:00:00Z"));
                await workflowMetrics.journal.setRecording(true);
                assert(
                    (await workflowMetrics.recording.record({ category: "command", event: "before" }, projectRoot))
                        .persisted,
                );
                setSystemTime(new Date("2026-11-02T00:00:00Z"));
                await workflowMetrics.journal.setRecording(false);
                if (!clearWhileDisabled) {
                    setSystemTime(new Date("2026-11-03T00:00:00Z"));
                    await workflowMetrics.journal.setRecording(true);
                }
                setSystemTime(new Date("2026-11-04T00:00:00Z"));
                const reporter = new UsageReporter();
                assert((await reporter.clear([projectRoot]))[0].persisted);
                setSystemTime(new Date("2026-11-05T00:00:00Z"));
                if (clearWhileDisabled) await workflowMetrics.journal.setRecording(true);
                setSystemTime(new Date("2026-11-06T00:00:00Z"));
                assert(
                    (await workflowMetrics.recording.record({ category: "command", event: "after" }, projectRoot))
                        .persisted,
                );
                const report = reporter.query([projectRoot], { start: "2026-11-04", end: "2026-11-06" }, "UTC");
                assertEquals(
                    report.daily.map((day) => day.gaps),
                    clearWhileDisabled ? [["disabled"], []] : [[], []],
                );
                assertEquals(
                    report.daily.map((day) => day.tokens),
                    clearWhileDisabled ? [null, 0] : [0, 0],
                );
            } finally {
                setSystemTime();
            }
        });
    });
}

test("CORE-USAGE-9: validation metrics aggregate once and outlive Plan reset and deletion", async () => {
    await withRuntimeCommandFixture("validation-usage-", async ({ projectRoot: root, setModelMessages }) => {
        setSystemTime(new Date("2026-11-01T16:00:00Z"));
        const native = await makePublicationOutcomeFixture(root);
        const { project, plans } = native;
        try {
            await workflowMetrics.journal.setRecording(true);
            await runJourneyPublication(root, native, (...messages) => {
                // Send an invalid approval after the diff read, then submit the valid verdict.
                messages.splice(
                    3,
                    0,
                    fauxAssistantMessage(
                        fauxToolCall("review_complete", {
                            approved: true,
                            findings: [{ title: "PRIVATE-REJECTED-FINDING" }],
                        }),
                    ),
                );
                setModelMessages(messages);
            });
            const nativeCounts = (await plans.get(native.planId)).validationCounts;
            assertEquals([nativeCounts?.ciRuns, nativeCounts?.ciRepairs, nativeCounts?.fullReviews], [2, 1, 1]);
            const draft = await plans.write({ name: "host", body: "# Host Plan\n\nPRIVATE-PLAN-BODY" });
            await plans.approve(draft.id, approvalHash(draft.body));
            const workflow = await openCheckoutWorkflow({ cwd: root, planName: draft.name, planId: draft.id });
            const attempt = await workflow.startOrResume();
            const cwd = attempt.state.executionCwd;
            assert(cwd);
            const path = join(cwd, "feature.txt");
            await fsWriteFile(path, "PRIVATE-PATCH-CONTENT\n");
            await attempt.acceptCompletion({ executionReport: "First implementation." });
            await attempt.release();
            const writer = await plans.lock(draft.id, "test host");
            await workflowValidationCommand.save(cwd, "printf PRIVATE-VERIFICATION-LOG", "exact-project");
            const advance = async (hostResume?: ValidationHostResume) =>
                (
                    await runValidationAttempt({
                        projectRoot: root,
                        planName: draft.name,
                        writer,
                        runtime: { kind: "host" },
                        hostResume,
                    })
                ).hostRequest;
            let review = await advance();
            const refuse = (id: string) => ({
                id,
                title: "PRIVATE-FINDING",
                status: "fix_rejected" as const,
                rejectionReason: "Did not pass.",
            });
            const outcomes = [
                [{ title: "PRIVATE-FINDING" }, { title: "Second issue" }],
                [refuse("R1-1"), { id: "R1-2", title: "Second issue", status: "fix_confirmed" as const }],
                [refuse("R1-1"), refuse("R1-2")],
            ];
            for (const [index, findings] of outcomes.entries()) {
                assert(review?.kind === "reviewer");
                const scope = review.requiredScope;
                assertEquals(scope, index === 2 ? "repair" : "full");
                const reply = {
                    kind: "reviewer" as const,
                    identity: review.identity,
                    outcome: { approved: false, findings },
                    coverage: [
                        {
                            scope,
                            path: "feature.txt",
                            start: 0,
                            end: Buffer.byteLength(scope === "full" ? review.fullDiff : review.repairDiff),
                        },
                    ],
                };
                assertEquals(await advance({ ...reply, coverage: [] }), undefined);
                const repair = await advance(reply);
                assert(repair?.kind === "repair");
                assertEquals(await advance(reply), repair);
                await fsWriteFile(path, `PRIVATE-PATCH-CONTENT revision ${index + 1}\n`);
                if (index === 2) {
                    setSystemTime(new Date("2026-11-02T16:00:00Z"));
                    await workflowMetrics.journal.setRecording(false);
                }
                review = await advance({
                    kind: "task_completed",
                    identity: repair.identity,
                    report: "PRIVATE-REPAIR-REPORT",
                });
            }
            const counts = (await plans.get(draft.id)).validationCounts;
            assertEquals([counts?.ciRuns, counts?.fullReviews, counts?.shortReviews, counts?.aiRepairs], [4, 2, 1, 3]);
            assert(review?.kind === "decision" && review.identity.key === "semantic_limit");
            setSystemTime(new Date("2026-11-03T16:00:00Z"));
            await workflowMetrics.journal.setRecording(true);
            const human = await advance({
                kind: "decision",
                identity: review.identity,
                answer: { outcome: "selected", value: "code_review" },
            });
            assert(human?.kind === "decision");
            const humanRepair = await advance({
                kind: "decision",
                identity: human.identity,
                answer: { outcome: "selected", message: "PRIVATE-REVIEW-FEEDBACK" },
            });
            assert(humanRepair?.kind === "repair");
            assertEquals((await plans.get(draft.id)).validationCounts, counts);
            const reporter = new UsageReporter();
            const query = () => reporter.query([root], period, zone);
            const report = query();
            assertEquals(report.totals.validationWork, {
                ciRuns: 5,
                ciRepairs: 1,
                fullReviews: 3,
                shortReviews: 1,
                aiRepairs: 3,
                newIssues: 2,
                stillFailing: 2,
                reopened: 1,
                findings: 5,
                recurring: 3,
            });
            assertEquals(report.totals.repairRounds, 5); // Includes the Code Review revision.
            const byPlan = report.projects[0].validationByPlan;
            assertEquals(byPlan.length, 2);
            assertEquals(byPlan.find(({ planId }) => planId === native.planId)?.totals.fullReviews, 1);
            const host = byPlan.find(({ planId }) => planId === draft.id);
            assertEquals(host?.totals.ciRuns, 3); // No observation for the check while recording was off.
            assertEquals(
                host?.reviewRounds.map(({ findings, recurring }) => [findings, recurring]),
                [
                    [2, 0],
                    [1, 1],
                    [2, 2],
                ],
            );
            assert(report.coverage.gapDays.disabled > 0);
            const rows = await fsReadFile(workflowMetrics.projects.journalPath(root), "utf8");
            assert(rows.includes("review_call_rejected"));
            assert(!rows.includes("PRIVATE-"));
            assert(!rows.includes("validation-logs"));

            const before = await plans.get(draft.id);
            await plans.unlock(writer);
            const observed = await loadPlanActionEvidence(root, draft.id);
            assert(observed.kind === "success");
            const reset = await executePlanAction(root, {
                planId: draft.id,
                action: "reset_worktree",
                expectedStatus: observed.evidence.status,
                expectedRevision: observed.evidence.revision,
                expectedWorktree: observed.evidence.worktree,
                confirmedWorktreeRevision: (await preparePlanWorktreeReset(project, before)).revision,
            });
            assert(reset.kind === "success", reset.message);
            assertEquals((await plans.get(draft.id)).validationCounts, undefined);
            assertEquals(query().totals.validationWork, report.totals.validationWork);
            await plans.delete(draft.id, { discardUnpublished: true });
            assertEquals(query().projects[0].validationByPlan, byPlan);
        } finally {
            setSystemTime();
            await native.dispose();
        }
    });
});
