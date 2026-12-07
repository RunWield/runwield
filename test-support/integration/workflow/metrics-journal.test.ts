import {
    workflowMetrics,
    type JournalEpochState,
    type JournalInvocation,
    type JournalObservation,
    type JournalResult,
    type WorkflowMetricV2Input,
} from "@runwield/workflow/metrics";
import { getCwd } from "../../../src/constants.ts";
import { runtimeSourceArgs } from "../../../src/testing/runtime-source-args.ts";
import { spawnNativeProcess, captureForegroundProcess } from "@runwield/resources/process";
import { readFileSync } from "node:fs";
import {
    readFile as fsReadFile,
    rm as fsRm,
    mkdir as fsMkdir,
    writeFile as fsWriteFile,
    stat as fsStat,
    utimes as fsUtimes,
} from "node:fs/promises";
import { test } from "node:test";
import process from "node:process";
import { ok as assert } from "node:assert/strict";
import { assertEquals } from "../../assertions.ts";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import lockfile from "proper-lockfile";
import { openNativeFileLock } from "../../../src/shared/native-file-lock.ts";
import { setCustomSetting } from "@runwield/pi-ai/settings";
import { withWorkflowMetricsFixture } from "../../../src/testing/workflow-metrics-fixture.ts";

interface ObservedJournalRow {
    v: number;
    event: string;
    eventId?: string;
    collectionEpoch?: string;
    enabled?: boolean;
    reason?: string;
    corruptLines?: number[];
}
interface CheckpointedJournalState extends Omit<JournalEpochState, "journalLines"> {
    journalLines: number;
}
interface ReportedMetricResult extends JournalResult {
    recorderId: string;
    seq: number;
}

const metric: WorkflowMetricV2Input = {
    v: 2,
    category: "command",
    event: "command_started",
    recorderId: "test",
    seq: 0,
    command: "help",
};

async function readJournal(path: string): Promise<ObservedJournalRow[]> {
    return (await fsReadFile(path, "utf8"))
        .trim()
        .split("\n")
        .map((line): ObservedJournalRow => JSON.parse(line));
}

function invocation(path: string, enabled = true): JournalInvocation {
    return {
        enabled,
        epoch: workflowMetrics.journal.resolveEpoch(path, enabled).collectionEpoch.id,
        deadline: Date.now() + 1000,
    };
}

test("journal preserves opt-in and project-over-global precedence", async () => {
    await withWorkflowMetricsFixture(async ({ projectRoot, readMetrics }) => {
        await fsRm(join(projectRoot, ".wld", "settings.json"));
        assertEquals((await workflowMetrics.recording.record(metric, projectRoot)).persisted, false);
        await setCustomSetting("workflowMetrics", false, "global", projectRoot);
        assertEquals((await workflowMetrics.recording.record(metric, projectRoot)).persisted, false);
        await setCustomSetting("workflowMetrics", { enabled: true }, "project", projectRoot);
        assertEquals((await workflowMetrics.recording.record(metric, projectRoot)).persisted, true);
        await setCustomSetting("workflowMetrics", true, "global", projectRoot);
        await setCustomSetting("workflowMetrics", false, "project", projectRoot);
        assertEquals((await workflowMetrics.recording.record(metric, projectRoot)).persisted, false);
        assertEquals((await readMetrics()).length, 1);
    });
});

test("journal rejects non-observations from dynamically decoded callers", async () => {
    await withWorkflowMetricsFixture(async ({ projectRoot, readMetrics }) => {
        await setCustomSetting("workflowMetrics", true, "project", projectRoot);
        const path = workflowMetrics.projects.journalPath(projectRoot);
        for (const json of ['"abc"', "null", "[]", '{"v":3,"event":"command_started"}', '{"v":2}']) {
            const record: JournalObservation = JSON.parse(json);
            const result = await workflowMetrics.journal.append(path, projectRoot, record, invocation(path));
            assertEquals(result.persisted, false);
            assertEquals(result.reason, "invalid_record");
        }
        const saved = await workflowMetrics.journal.append(path, projectRoot, metric, invocation(path));
        assertEquals(saved.persisted, true);
        assertEquals((await readMetrics()).length, 1);
    });
});

test("journal excludes invocations across disable and re-enable without replay", async () => {
    await withWorkflowMetricsFixture(async ({ projectRoot, readMetrics }) => {
        const path = workflowMetrics.projects.journalPath(projectRoot);
        await workflowMetrics.recording.record(metric, projectRoot);
        const startedEnabled = invocation(path);
        await setCustomSetting("workflowMetrics", false, "project", projectRoot);
        const rejected = await workflowMetrics.journal.append(
            path,
            projectRoot,
            { ...metric, eventId: "old" },
            startedEnabled,
        );
        assertEquals(rejected.persisted, false);
        assertEquals(rejected.reason, "disabled");
        const startedDisabled = invocation(path, false);
        await workflowMetrics.recording.record(metric, projectRoot);
        await setCustomSetting("workflowMetrics", true, "project", projectRoot);
        assertEquals(
            (await workflowMetrics.journal.append(path, projectRoot, metric, startedDisabled)).persisted,
            false,
        );
        const stale = await workflowMetrics.journal.append(path, projectRoot, metric, startedEnabled);
        assertEquals(stale.reason, "collection_boundary");
        await workflowMetrics.recording.record({ ...metric, seq: 1 }, projectRoot);
        assertEquals((await readMetrics()).length, 2);
        assertEquals(
            (await readJournal(path)).filter((row) => row.event === "collection_epoch").map((row) => row.enabled),
            [true, false, true],
        );
    });
});

test("upgrade keeps v1 bytes and unknown history without transcript replay", async () => {
    await withWorkflowMetricsFixture(async ({ projectRoot }) => {
        const path = workflowMetrics.projects.journalPath(projectRoot);
        await fsMkdir(dirname(path), { recursive: true });
        const old = '{"v":1,"event":"old","details":{"safe":true}}\n';
        await fsWriteFile(path, old);
        await setCustomSetting("workflowMetrics", false, "project", projectRoot);
        await fsWriteFile(join(projectRoot, "transcript.jsonl"), '{"text":"private activity"}\n');
        await workflowMetrics.recording.record(metric, projectRoot);
        assertEquals(await fsReadFile(path, "utf8"), old);
        await setCustomSetting("workflowMetrics", true, "project", projectRoot);
        await workflowMetrics.recording.record(metric, projectRoot);
        assert((await fsReadFile(path, "utf8")).startsWith(old));
        const rows = await readJournal(path);
        assertEquals(rows.length, 3);
        assertEquals(rows[1].event, "collection_epoch");
        assertEquals(JSON.stringify(rows).includes("private activity"), false);
        await fsWriteFile(
            join(dirname(path), "state.json"),
            JSON.stringify({
                v: 1,
                collectionEpoch: { id: "stale", enabled: true },
                historyEpoch: "stale",
            }),
        );
        await workflowMetrics.recording.record({ ...metric, seq: 1 }, projectRoot);
        const state: JournalEpochState = JSON.parse(await fsReadFile(join(dirname(path), "state.json"), "utf8"));
        assertEquals(state.collectionEpoch.id, rows[1].collectionEpoch);
    });
});

test("contended journal skips within its budget and retry keeps observation identity", async () => {
    await withWorkflowMetricsFixture(async ({ projectRoot }) => {
        const path = workflowMetrics.projects.journalPath(projectRoot);
        await workflowMetrics.recording.record(metric, projectRoot);
        const script = join(projectRoot, "lock-holder.js");
        await fsWriteFile(
            script,
            `import lockfile from ${JSON.stringify(import.meta.resolve("proper-lockfile"))};
const release = lockfile.lockSync((await import("node:process")).argv.slice(2)[0], {realpath:false});
console.log("ready"); await (await import("node:events")).once((await import("node:process")).stdin, "data"); release();`,
        );
        const holder = spawnNativeProcess(process.execPath, {
            args: runtimeSourceArgs([
                "run",
                "-A",
                "--config",
                new URL("../../../deno.json", import.meta.url).pathname,
                script,
                join(dirname(path), ".journal.lock"),
            ]),
            stdin: "piped",
            stdout: "piped",
            cwd: getCwd(),
            stderr: "piped",
        });
        const reader = holder.stdout.getReader();
        await reader.read();
        let failed;
        const start = Date.now();
        try {
            failed = await workflowMetrics.recording.record({ ...metric, seq: 1 }, projectRoot);
            assertEquals(failed.persisted, false);
            assertEquals(failed.reason, "lock_timeout");
            assert(Date.now() - start < 1400);
        } finally {
            const writer = holder.stdin.getWriter();
            await writer.write(new Uint8Array([10]));
            await writer.close();
            writer.releaseLock();
            assertEquals((await holder.status).code, 0);
            await reader.cancel();
            reader.releaseLock();
        }
        assert(failed.v === 2 && !failed.persisted);
        assertEquals(failed.collectionEnabledAtCall, true);
        const saved = await workflowMetrics.recording.record(failed, projectRoot);
        assertEquals(saved.persisted, true);
        assertEquals(saved.eventId, failed.eventId);
        assertEquals((await readJournal(path)).filter((row) => row.eventId === saved.eventId).length, 1);
    });
});

test("two processes preserve complete unique saved observations and report budget skips", async () => {
    await withWorkflowMetricsFixture(async ({ homeDir, projectRoot }) => {
        const script = join(projectRoot, "writer.js");
        const module = import.meta.resolve("@runwield/workflow/metrics");
        await fsWriteFile(
            script,
            `import { workflowMetrics } from ${JSON.stringify(module)};
const results = [];
for (let seq = 0; seq < 12; seq++) {
results.push(await workflowMetrics.recording.record({ v:2, category:"command", event:"command_started", recorderId:(await import("node:process")).argv.slice(2)[1], seq, command:"help" }, (await import("node:process")).argv.slice(2)[0]));
}
console.log(JSON.stringify(results));`,
        );
        const results = await Promise.all(
            ["one", "two"].map((id) =>
                captureForegroundProcess(process.execPath, {
                    args: runtimeSourceArgs([
                        "run",
                        "-A",
                        "--config",
                        new URL("../../../deno.json", import.meta.url).pathname,
                        script,
                        projectRoot,
                        id,
                    ]),
                    env: { HOME: homeDir },
                    cwd: getCwd(),
                }),
            ),
        );
        const outcomes = results.flatMap((result, index) => {
            assertEquals(result.code, 0, new TextDecoder().decode(result.stderr));
            const reported: ReportedMetricResult[] = JSON.parse(new TextDecoder().decode(result.stdout));
            assertEquals(reported.length, 12);
            for (const [seq, outcome] of reported.entries()) {
                assertEquals(outcome.recorderId, index === 0 ? "one" : "two");
                assertEquals(outcome.seq, seq);
                assertEquals(typeof outcome.persisted, "boolean");
                assertEquals(typeof outcome.eventId, "string");
                if (!outcome.persisted) assertEquals(outcome.reason, "lock_timeout");
            }
            return reported;
        });
        assertEquals(new Set(outcomes.map((outcome) => outcome.eventId)).size, 24);
        const saved = outcomes
            .filter((outcome) => outcome.persisted)
            .map(({ persisted: _persisted, ...record }) => record);
        assert(saved.length > 0);
        const observations = (await readJournal(workflowMetrics.projects.journalPath(projectRoot))).filter(
            (row) => row.v === 2,
        );
        assertEquals(observations.length, saved.length);
        for (const record of saved)
            assertEquals(
                observations.find((row) => row.eventId === record.eventId),
                record,
            );
    });
});

test("kill and restart repairs incomplete final evidence without losing earlier records", async () => {
    await withWorkflowMetricsFixture(async ({ projectRoot }) => {
        const path = workflowMetrics.projects.journalPath(projectRoot);
        const first = await workflowMetrics.recording.record(metric, projectRoot);
        const script = join(projectRoot, "torn.js");
        await fsWriteFile(
            script,
            `const {openSync, writeSync, fsyncSync} = await import("node:fs");
const file = openSync((await import("node:process")).argv.slice(2)[0], "a");
writeSync(file, new TextEncoder().encode('{"v":2,"eventId":"incomplete'));
fsyncSync(file); console.log("ready"); await new Promise(() => {});`,
        );
        const child = spawnNativeProcess(process.execPath, {
            args: runtimeSourceArgs(["run", "-A", script, path]),
            stdout: "piped",
            cwd: getCwd(),
            stdin: "null",
            stderr: "piped",
        });
        const reader = child.stdout.getReader();
        await reader.read();
        child.kill("SIGKILL");
        await child.status;
        await reader.cancel();
        reader.releaseLock();
        const next = await workflowMetrics.recording.record({ ...metric, seq: 1 }, projectRoot);
        assertEquals(next.persisted, true);
        const rows = await readJournal(path);
        assertEquals(rows.filter((row) => row.eventId === first.eventId).length, 1);
        assertEquals(rows.filter((row) => row.event === "measurement_gap")[0].reason, "incomplete_append");
        assertEquals(rows.filter((row) => row.v === 2).length, 2);
    });
});

test("interior corruption stays isolated with an explicit coverage gap", async () => {
    await withWorkflowMetricsFixture(async ({ projectRoot }) => {
        const path = workflowMetrics.projects.journalPath(projectRoot);
        await workflowMetrics.recording.record(metric, projectRoot);
        await fsWriteFile(path, 'broken-interior\n{"v":1,"event":"legacy"}\n', { flag: "a" });
        const result = await workflowMetrics.recording.record({ ...metric, seq: 1 }, projectRoot);
        assertEquals(result.persisted, true);
        assert(result.coverageGap);
        assertEquals(result.coverageGap.corruptLines, [3]);
        const text = await fsReadFile(path, "utf8");
        assert(text.includes('broken-interior\n{"v":1,"event":"legacy"}\n'));
        assert(text.includes('"reason":"interior_corruption"'));
    });
});

test("disk failure returns not-persisted evidence and never throws", async () => {
    await withWorkflowMetricsFixture(async ({ projectRoot }) => {
        const path = workflowMetrics.projects.journalPath(projectRoot);
        await fsMkdir(dirname(path), { recursive: true });
        await fsMkdir(path);
        const result = await workflowMetrics.journal.append(path, projectRoot, metric, {
            enabled: true,
            epoch: "initial",
            deadline: Date.now() + 1000,
        });
        assertEquals(result.persisted, false);
        assertEquals(result.reason, "storage_failure");
    });
});

test("pending recorder rechecks settings after acquiring the journal lock", async () => {
    await withWorkflowMetricsFixture(async ({ projectRoot, readMetrics }) => {
        const path = workflowMetrics.projects.journalPath(projectRoot);
        await workflowMetrics.recording.record(metric, projectRoot);
        const release = lockfile.lockSync(join(dirname(path), ".journal.lock"), { realpath: false });
        const pending = workflowMetrics.recording.record({ ...metric, seq: 1 }, projectRoot);
        try {
            await new Promise((resolve) => setTimeout(resolve, 40));
            await setCustomSetting("workflowMetrics", false, "project", projectRoot);
        } finally {
            release();
        }
        assertEquals((await pending).persisted, false);
        const secondRelease = lockfile.lockSync(join(dirname(path), ".journal.lock"), { realpath: false });
        const disabled = workflowMetrics.recording.record({ ...metric, seq: 2 }, projectRoot);
        try {
            await new Promise((resolve) => setTimeout(resolve, 40));
            await setCustomSetting("workflowMetrics", true, "project", projectRoot);
        } finally {
            secondRelease();
        }
        assertEquals((await disabled).persisted, false);
        assertEquals((await readMetrics()).length, 1);
    });
});

test("first enabled invocation that settles disabled creates a rejecting boundary", async () => {
    await withWorkflowMetricsFixture(async ({ projectRoot }) => {
        const path = workflowMetrics.projects.journalPath(projectRoot);
        const started = invocation(path);
        await setCustomSetting("workflowMetrics", false, "project", projectRoot);
        const failed = await workflowMetrics.journal.append(
            path,
            projectRoot,
            { ...metric, eventId: "first" },
            started,
        );
        assertEquals(failed.persisted, false);
        await setCustomSetting("workflowMetrics", true, "project", projectRoot);
        const retried = await workflowMetrics.recording.record(failed, projectRoot);
        assertEquals(retried.persisted, false);
        assertEquals(retried.eventId, "first");
        assertEquals(
            (await readJournal(path)).map((row) => row.enabled),
            [false, true],
        );
    });
});

test("first post-enable batch persists without accepting earlier epoch retries", async () => {
    await withWorkflowMetricsFixture(async ({ projectRoot, readMetrics }) => {
        const path = workflowMetrics.projects.journalPath(projectRoot);
        const old = await workflowMetrics.recording.record(metric, projectRoot);
        assert(typeof old.collectionEpoch === "string");
        await setCustomSetting("workflowMetrics", false, "project", projectRoot);
        await workflowMetrics.recording.record(metric, projectRoot);
        await setCustomSetting("workflowMetrics", true, "project", projectRoot);
        const batch = await Promise.all(
            [1, 2, 3].map((seq) => workflowMetrics.recording.record({ ...metric, seq }, projectRoot)),
        );
        assertEquals(
            batch.map((row) => row.persisted),
            [true, true, true],
        );
        assertEquals(new Set(batch.map((row) => row.collectionEpoch)).size, 1);
        const stale = await workflowMetrics.journal.append(path, projectRoot, metric, {
            enabled: true,
            epoch: old.collectionEpoch,
            deadline: Date.now() + 1000,
        });
        assertEquals(stale.reason, "collection_boundary");
        assertEquals((await readMetrics()).length, 4);
    });
});

test("large checkpointed history does not delay enabled or disabled observations", async () => {
    await withWorkflowMetricsFixture(async ({ projectRoot }) => {
        const path = workflowMetrics.projects.journalPath(projectRoot);
        await workflowMetrics.recording.record(metric, projectRoot);
        const statePath = join(dirname(path), "state.json");
        const state: CheckpointedJournalState = JSON.parse(await fsReadFile(statePath, "utf8"));
        const retained = ('{"v":1,"event":"legacy","padding":"' + "x".repeat(1024) + '"}\n').repeat(32768);
        await fsWriteFile(path, retained, { flag: "a" });
        state.journalBytes = (await fsStat(path)).size;
        state.journalLines += 32768;
        await fsWriteFile(statePath, JSON.stringify(state));
        const start = Date.now();
        assertEquals((await workflowMetrics.recording.record(metric, projectRoot)).persisted, true);
        await setCustomSetting("workflowMetrics", false, "project", projectRoot);
        assertEquals((await workflowMetrics.recording.record(metric, projectRoot)).reason, "disabled");
        assert(Date.now() - start < 1400);
        const disabledEpoch = workflowMetrics.journal.resolveEpoch(path).collectionEpoch.id;
        // Each bounded recovery call advances the checkpoint without replaying activity.
        await fsRm(statePath);
        let recovered;
        for (let attempt = 0; attempt < 200; attempt++) {
            const recoveryStart = Date.now();
            recovered = await workflowMetrics.recording.record(metric, projectRoot);
            assert(Date.now() - recoveryStart < 1400);
            if (recovered.reason !== "recovery_pending") break;
        }
        assert(recovered);
        assertEquals(recovered.reason, "disabled");
        await setCustomSetting("workflowMetrics", true, "project", projectRoot);
        const saved = await workflowMetrics.recording.record(metric, projectRoot);
        assertEquals(saved.persisted, true);
        assertEquals(saved.historyEpoch, state.historyEpoch);
        assertEquals(saved.collectionEpoch, `enabled:${disabledEpoch}`);
    });
});

test("large legacy journal builds a checkpoint and resumes enabled recording", async () => {
    await withWorkflowMetricsFixture(async ({ projectRoot, readMetrics }) => {
        const path = workflowMetrics.projects.journalPath(projectRoot);
        await fsMkdir(dirname(path), { recursive: true });
        // One row also spans a recovery chunk, including a multibyte character.
        const retained = JSON.stringify({ v: 1, event: "legacy", padding: "é".repeat(300000) }) + "\n";
        await fsWriteFile(path, retained);
        const results = [];
        for (let attempt = 0; attempt < 5; attempt++) {
            const start = Date.now();
            const result = await workflowMetrics.recording.record(metric, projectRoot);
            assert(Date.now() - start < 1400);
            results.push(result);
            if (result.persisted) break;
            assertEquals(result.reason, "recovery_pending");
        }
        const saved = results.at(-1);
        assert(saved);
        assertEquals(saved.persisted, true);
        assert((await fsReadFile(path, "utf8")).startsWith(retained));
        assertEquals((await readMetrics()).filter((row) => row.v === 2).length, 1);
        assertEquals((await readJournal(path)).filter((row) => row.event === "measurement_gap").length, 0);
    });
});

test("behind checkpoint recovers distant boundaries and gaps without accepting old retries", async () => {
    await withWorkflowMetricsFixture(async ({ projectRoot }) => {
        const path = workflowMetrics.projects.journalPath(projectRoot);
        const old = await workflowMetrics.recording.record(metric, projectRoot);
        const statePath = join(dirname(path), "state.json");
        const behind = await fsReadFile(statePath, "utf8");
        const retained = ('{"v":1,"event":"legacy","padding":"' + "x".repeat(1024) + '"}\n').repeat(600);
        await fsWriteFile(path, "broken-interior\n", { flag: "a" });
        await fsWriteFile(path, retained, { flag: "a" });
        await fsWriteFile(
            path,
            JSON.stringify({
                v: 1,
                event: "collection_epoch",
                collectionEpoch: "distant-disabled",
                enabled: false,
                historyEpoch: old.historyEpoch,
            }) + "\n",
            { flag: "a" },
        );
        // A stale checkpoint has not seen the large suffix or its disabled boundary.
        await fsWriteFile(statePath, behind);
        const results = [];
        for (let attempt = 0; attempt < 5; attempt++) {
            const result = await workflowMetrics.recording.record(metric, projectRoot);
            results.push(result);
            if (result.persisted) break;
            assertEquals(result.reason, "recovery_pending");
        }
        const saved = results.at(-1);
        assert(saved);
        assertEquals(saved.persisted, true);
        assertEquals(saved.collectionEpoch, "enabled:distant-disabled");
        assertEquals(saved.historyEpoch, old.historyEpoch);
        const journalLines = (await fsReadFile(path, "utf8")).trim().split("\n");
        assertEquals(journalLines.filter((line) => line === "broken-interior").length, 1);
        const gaps = journalLines
            .filter((line) => line !== "broken-interior")
            .map((line): ObservedJournalRow => JSON.parse(line))
            .filter((row) => row.event === "measurement_gap");
        assertEquals(gaps.length, 1);
        assertEquals(gaps[0].corruptLines, [3]);
        assert(old.v === 2);
        const captured = { ...old, persisted: false, collectionEnabledAtCall: true };
        const replayed = await workflowMetrics.recording.record(captured, projectRoot);
        assertEquals(replayed.reason, "collection_boundary");
        assert((await fsReadFile(path, "utf8")).includes(retained));
    });
});

test("paused OS-lock owner cannot be displaced by an expired lease", async () => {
    if ((process.platform === "win32" ? "windows" : process.platform) === "windows") return;
    await withWorkflowMetricsFixture(async ({ projectRoot }) => {
        const path = workflowMetrics.projects.journalPath(projectRoot);
        await workflowMetrics.recording.record(metric, projectRoot);
        const lockPath = join(dirname(path), ".journal.lock");
        const script = join(projectRoot, "paused-lock.js");
        await fsWriteFile(
            script,
            `import lockfile from ${JSON.stringify(import.meta.resolve("proper-lockfile"))};
const {openNativeFileLock} = await import(${JSON.stringify(new URL("../../../src/shared/native-file-lock.ts", import.meta.url).href)});
const guard = openNativeFileLock((await import("node:process")).argv.slice(2)[0]);
guard.lockSync(true);
const release = lockfile.lockSync((await import("node:process")).argv.slice(2)[1], {realpath:false});
console.log("ready"); await (await import("node:events")).once((await import("node:process")).stdin, "data");
release(); guard.close();`,
        );
        const child = spawnNativeProcess(process.execPath, {
            args: runtimeSourceArgs([
                "run",
                "-A",
                "--config",
                new URL("../../../deno.json", import.meta.url).pathname,
                script,
                join(dirname(path), ".journal.guard"),
                lockPath,
            ]),
            stdin: "piped",
            stdout: "piped",
            cwd: getCwd(),
            stderr: "piped",
        });
        const reader = child.stdout.getReader();
        await reader.read();
        process.kill(child.pid, "SIGSTOP");
        try {
            const expired = new Date(Date.now() - 60000);
            await fsUtimes(`${lockPath}.lock`, expired, expired);
            const result = await workflowMetrics.recording.record(metric, projectRoot);
            assertEquals(result.reason, "lock_timeout");
            assertEquals(result.persisted, false);
            assertEquals((await fsStat(`${lockPath}.lock`)).isDirectory(), true);
        } finally {
            process.kill(child.pid, "SIGCONT");
            const writer = child.stdin.getWriter();
            await writer.write(new Uint8Array([10]));
            await writer.close();
            writer.releaseLock();
            assertEquals((await child.status).code, 0);
            await reader.cancel();
            reader.releaseLock();
        }
        assertEquals((await workflowMetrics.recording.record(metric, projectRoot)).persisted, true);
    });
});

test("interrupted tail repair retains its gap and earlier observations", async () => {
    await withWorkflowMetricsFixture(async ({ projectRoot }) => {
        const path = workflowMetrics.projects.journalPath(projectRoot);
        const first = await workflowMetrics.recording.record(metric, projectRoot);
        const end = (await fsStat(path)).size;
        const gap =
            JSON.stringify({
                v: 1,
                event: "measurement_gap",
                reason: "incomplete_append",
                tornBytes: 12,
                historyEpoch: workflowMetrics.journal.resolveEpoch(path).historyEpoch,
            }) + "\n";
        await fsWriteFile(join(dirname(path), "repair.json"), JSON.stringify({ end, gap }));
        // The original writer stopped after removing the torn bytes, before appending the gap.
        const next = await workflowMetrics.recording.record({ ...metric, seq: 1 }, projectRoot);
        assertEquals(next.persisted, true);
        const rows = await readJournal(path);
        assertEquals(rows.filter((row) => row.eventId === first.eventId).length, 1);
        assertEquals(rows.filter((row) => row.event === "measurement_gap").length, 1);
        assertEquals(rows.filter((row) => row.v === 2).length, 2);
    });
});

test("first-ever pending append with an earlier timestamp is rejected after empty-history clear", async () => {
    await withWorkflowMetricsFixture(async ({ projectRoot }) => {
        const path = workflowMetrics.projects.journalPath(projectRoot);
        const state = workflowMetrics.journal.resolveEpoch(path, true);
        assertEquals(state.historyEpoch, "initial");
        const pending = { ...metric, ts: "2020-01-01T00:00:00Z", eventId: "command_started:first" };
        const cleared = await workflowMetrics.journal.clear(path, projectRoot);
        assertEquals(cleared.persisted, true);
        const result = await workflowMetrics.journal.append(path, projectRoot, pending, {
            enabled: true,
            epoch: state.collectionEpoch.id,
            historyEpoch: state.historyEpoch,
            deadline: Date.now() + 1000,
        });
        assertEquals(result.persisted, false);
        assertEquals(result.reason, "history_boundary");
        assertEquals((await readJournal(path)).filter((row) => row.eventId === pending.eventId).length, 0);
    });
});

test("recording control rejects an old capture across unobserved off and on generations", async () => {
    await withWorkflowMetricsFixture(async ({ projectRoot }) => {
        await fsRm(join(projectRoot, ".wld", "settings.json"));
        await workflowMetrics.journal.setRecording(true);
        const path = workflowMetrics.projects.journalPath(projectRoot);
        assertEquals((await workflowMetrics.recording.record(metric, projectRoot)).persisted, true);
        const old = invocation(path);
        await workflowMetrics.journal.setRecording(false);
        await workflowMetrics.journal.setRecording(true);
        assertEquals(
            (await workflowMetrics.journal.append(path, projectRoot, metric, old)).reason,
            "collection_boundary",
        );
        const fresh = invocation(path);
        assertEquals(fresh.epoch === old.epoch, false);
        assertEquals((await workflowMetrics.journal.append(path, projectRoot, metric, fresh)).persisted, true);
        assertEquals((await readJournal(path)).filter((row) => row.event === "collection_epoch").length, 3);
    });
});

test("global recording changes leave an explicit Project collection epoch current", async () => {
    await withWorkflowMetricsFixture(async ({ projectRoot }) => {
        const first = await workflowMetrics.recording.record(metric, projectRoot);
        await workflowMetrics.journal.setRecording(false);
        await workflowMetrics.journal.setRecording(true);
        const result = await workflowMetrics.recording.record({ ...metric, seq: 1 }, projectRoot);
        assertEquals(result.persisted, true);
        assertEquals(result.collectionEpoch, first.collectionEpoch);
    });
});

test("opt-out recording generations create no Project journal", async () => {
    await withWorkflowMetricsFixture(async ({ projectRoot }) => {
        await fsRm(join(projectRoot, ".wld", "settings.json"));
        await workflowMetrics.journal.setRecording(false);
        const path = workflowMetrics.projects.journalPath(projectRoot);
        assertEquals((await workflowMetrics.recording.record(metric, projectRoot)).reason, "disabled");
        assertEquals(
            await fsStat(dirname(path)).then(
                () => true,
                () => false,
            ),
            false,
        );
    });
});

test("recording control is bounded while a shared recording guard protects an append", async () => {
    await withWorkflowMetricsFixture(async ({ homeDir }) => {
        await workflowMetrics.journal.setRecording(true);
        const guard = openNativeFileLock(join(homeDir, ".wld", "workflow-metrics", "recording.guard"));
        guard.lockSync(false);
        const started = Date.now();
        try {
            let reason;
            try {
                await workflowMetrics.journal.setRecording(false);
            } catch (error) {
                reason = error instanceof Error ? error.message : "unexpected_error";
            }
            assertEquals(reason, "lock_timeout");
            assert(Date.now() - started < 1400);
        } finally {
            guard.close();
        }
        await workflowMetrics.journal.setRecording(false);
    });
});

test("append is bounded behind an exclusive recording guard and shared readers can append", async () => {
    await withWorkflowMetricsFixture(async ({ homeDir, projectRoot }) => {
        await workflowMetrics.recording.record(metric, projectRoot);
        const guard = openNativeFileLock(join(homeDir, ".wld", "workflow-metrics", "recording.guard"));
        guard.lockSync(true);
        const started = Date.now();
        try {
            assertEquals(
                (await workflowMetrics.recording.record({ ...metric, seq: 1 }, projectRoot)).reason,
                "lock_timeout",
            );
            assert(Date.now() - started < 1400);
        } finally {
            guard.close();
        }
        const reader = openNativeFileLock(join(homeDir, ".wld", "workflow-metrics", "recording.guard"));
        reader.lockSync(false);
        try {
            assertEquals((await workflowMetrics.recording.record({ ...metric, seq: 2 }, projectRoot)).persisted, true);
        } finally {
            reader.close();
        }
    });
});

test("drain waits for a queued append that holds the Project journal lease", async () => {
    await withWorkflowMetricsFixture(async ({ homeDir, projectRoot }) => {
        assertEquals((await workflowMetrics.recording.record(metric, projectRoot)).persisted, true);
        const path = workflowMetrics.projects.journalPath(projectRoot);
        const guard = openNativeFileLock(join(homeDir, ".wld", "workflow-metrics", "recording.guard"));
        guard.lockSync(true);
        const pending = workflowMetrics.recording.record({ ...metric, seq: 1 }, projectRoot);
        let drained = false;
        let drain: Promise<void> | undefined;
        const deadlineTimer = new AbortController();
        try {
            try {
                const lease = join(dirname(path), ".journal.lock.lock");
                const deadline = performance.now() + 700;
                while (
                    !(await fsStat(lease).then(
                        () => true,
                        () => false,
                    ))
                ) {
                    assert(performance.now() < deadline, "The queued append must acquire the journal lease");
                    await delay(5);
                }
                drain = workflowMetrics.recording.drain(5000).then(() => {
                    drained = true;
                });
                await delay(0);
                assertEquals(drained, false);
            } finally {
                guard.close();
            }
            await Promise.race([
                drain,
                delay(2000, undefined, { signal: deadlineTimer.signal }).then(() => {
                    throw new Error("Drain did not finish promptly after releasing the recording guard");
                }),
            ]);
            const rows = readFileSync(path, "utf8")
                .trim()
                .split("\n")
                .map((line): ObservedJournalRow => JSON.parse(line));
            assertEquals(rows.filter((row) => row.event === metric.event).length, 2);
            assertEquals((await pending).persisted, true);
        } finally {
            deadlineTimer.abort();
            await Promise.allSettled([drain, pending]);
        }
    });
});

for (const materialization of ["append", "authorization", "repair"]) {
    test(`two initial captures survive ${materialization} materialization and checkpoint rebuild`, async () => {
        await withWorkflowMetricsFixture(async ({ projectRoot }) => {
            const path = workflowMetrics.projects.journalPath(projectRoot);
            const state = workflowMetrics.journal.resolveEpoch(path, true);
            const captured = { enabled: true, epoch: state.collectionEpoch.id, historyEpoch: state.historyEpoch };
            if (materialization === "authorization") await workflowMetrics.journal.withLock(path, () => undefined);
            if (materialization === "repair") {
                await fsMkdir(dirname(path), { recursive: true });
                await fsWriteFile(path, '{"torn":');
            }
            const first = await workflowMetrics.journal.append(
                path,
                projectRoot,
                { ...metric, seq: 1 },
                { ...captured, deadline: Date.now() + 1000 },
            );
            assertEquals(first.persisted, true);
            await fsRm(join(dirname(path), "state.json"));
            const second = await workflowMetrics.journal.append(
                path,
                projectRoot,
                { ...metric, seq: 2 },
                { ...captured, deadline: Date.now() + 1000 },
            );
            assertEquals(second.persisted, true);
            assertEquals(second.historyEpoch, first.historyEpoch);
            const cleared = await workflowMetrics.journal.clear(path, projectRoot);
            assertEquals(cleared.persisted, true);
            await fsRm(join(dirname(path), "state.json"));
            const stale = await workflowMetrics.journal.append(
                path,
                projectRoot,
                { ...metric, seq: 3 },
                { ...captured, deadline: Date.now() + 1000 },
            );
            assertEquals(stale.reason, "history_boundary");
        });
    });
}

test("another process cannot settle an initial history capture after a populated-history clear", async () => {
    await withWorkflowMetricsFixture(async ({ homeDir, projectRoot }) => {
        const path = workflowMetrics.projects.journalPath(projectRoot);
        const script = join(projectRoot, "initial-writer.js");
        await fsWriteFile(
            script,
            `
const { workflowMetrics } = await import(${JSON.stringify(import.meta.resolve("@runwield/workflow/metrics"))});
// Finish cold module loading before the stale-write attempt starts its deadline.
await import(${JSON.stringify(new URL("../../../src/shared/settings.ts", import.meta.url).href)});
const state = workflowMetrics.journal.resolveEpoch(${JSON.stringify(path)}, true);
console.log(state.historyEpoch);
await (await import("node:events")).once(process.stdin, "data");
console.log(JSON.stringify(await workflowMetrics.journal.append(${JSON.stringify(path)}, ${JSON.stringify(projectRoot)}, ${JSON.stringify(metric)}, {
    enabled: true, epoch: state.collectionEpoch.id, historyEpoch: state.historyEpoch, deadline: Date.now() + 1000
})));`,
        );
        const child = spawnNativeProcess(process.execPath, {
            args: runtimeSourceArgs(["run", "-A", script]),
            env: { HOME: homeDir },
            stdin: "piped",
            stdout: "piped",
            stderr: "piped",
            cwd: getCwd(),
        });
        const reader = child.stdout.getReader();
        try {
            assertEquals(new TextDecoder().decode((await reader.read()).value).trim(), "initial");
            assertEquals((await workflowMetrics.recording.record(metric, projectRoot)).persisted, true);
            assertEquals((await workflowMetrics.journal.clear(path, projectRoot)).persisted, true);
            const writer = child.stdin.getWriter();
            await writer.write(new Uint8Array([10]));
            await writer.close();
            writer.releaseLock();
            let text = "";
            for (;;) {
                const part = await reader.read();
                if (part.done) break;
                text += new TextDecoder().decode(part.value);
            }
            assertEquals((await child.status).code, 0);
            const result: JournalResult = JSON.parse(text.trim());
            assertEquals(result.persisted, false);
            assertEquals(result.reason, "history_boundary");
            assertEquals((await readJournal(path)).filter((row) => row.v === 2).length, 0);
        } finally {
            child.kill("SIGKILL");
            await child.status;
            await reader.cancel();
            reader.releaseLock();
        }
    });
});
