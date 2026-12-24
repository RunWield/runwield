import { execPath, platform } from "node:process";
import { projects } from "@runwield/projects";
import { getHomeDir } from "@runwield/resources/home";
import { captureForegroundProcess } from "@runwield/resources/process";
import { mkdtemp as fsMkdtemp, readFile as fsReadFile, rm as fsRm, writeFile as fsWriteFile } from "node:fs/promises";
import { test } from "node:test";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { deepStrictEqual as assertEquals, match, rejects, throws, ok as assert } from "node:assert/strict";
import { HostedSession, SessionHost } from "@runwield/session-runtime/host";
import { createBackgroundTaskTool } from "./native-tools/background-task.ts";

function timerTool(session: HostedSession) {
    const tool = createBackgroundTaskTool({ hostedSession: session, cwd: session.cwd, allowShellStart: false });
    return (params: Parameters<typeof tool.execute>[1]) =>
        tool.execute("timer", params, new AbortController().signal, () => {}, {} as never);
}

async function fixture() {
    const cwd = await fsMkdtemp(join(tmpdir(), "portable-fixture-"));
    const session = new HostedSession({ id: crypto.randomUUID(), cwd });
    return {
        cwd,
        session,
        command: async (source: string) => {
            const script = join(cwd, `${crypto.randomUUID()}.mjs`);
            await fsWriteFile(script, source);
            return [execPath, ...["--no-env-file", "--no-install"], script]
                .map((value) => (platform === "win32" ? `"${value}"` : `'${value.replaceAll("'", "'\"'\"'")}'`))
                .join(" ");
        },
        tasks: session.backgroundTasks,
        cleanup: async () => {
            await session.backgroundTasks.cancelAllAndSuppress();
            await fsRm(cwd, { recursive: true });
        },
    };
}

test("shell start returns before exit and publishes a final result after its logs close", async () => {
    const f = await fixture();
    try {
        const task = f.tasks.startShell({
            command: await f.command(
                'process.stdout.write("ready\\n"); await new Promise(r => setTimeout(r, 300)); process.stderr.write("done\\n");',
            ),
            cwd: f.cwd,
        });
        assertEquals(task.state, "running");
        const final = await f.tasks.wait(task.task_id);
        assert(final.kind === "shell");
        assertEquals(final.state, "completed");
        assertEquals(final.exit_code, 0);
        assertEquals(final.byte_count, 11);
        assertEquals(final.line_count, 2);
        match(final.output ?? "", /ready/);
        match(final.output ?? "", /done/);
        assertEquals(await fsReadFile(final.log_path, "utf8"), "ready\n");
        assertEquals(await fsReadFile(final.err_log_path, "utf8"), "done\n");
        assertEquals(f.tasks.pendingDeliveries().length, 1);
        f.tasks.acknowledge(f.tasks.pendingDeliveries()[0]);
        assertEquals(f.tasks.pendingDeliveries().length, 0);
    } finally {
        await f.cleanup();
    }
});

test("a saved local Session writes background output under its stable Session ID", async () => {
    const f = await fixture();
    try {
        const project = projects.openSync(f.cwd);
        const runwieldSessionId = crypto.randomUUID();
        f.session.setManagedMetadata({
            projectId: project.id,
            runwieldSessionId,
            piSessionId: crypto.randomUUID(),
            transcriptPath: join(project.path, "sessions", "execution.jsonl"),
            name: null,
            activeAgent: null,
            workflowContext: null,
        });
        const task = f.tasks.startShell({
            command: await f.command('process.stdout.write("result"); process.stderr.write("diagnostic");'),
            cwd: f.cwd,
        });
        const final = await f.tasks.wait(task.task_id);
        assert(final.kind === "shell");
        assertEquals(final.state, "completed");
        const logs = join(getHomeDir(), ".wld", "projects", project.id, "sessions", runwieldSessionId, "logs");
        assertEquals(final.log_path, join(logs, `${task.task_id}.out.log`));
        assertEquals(final.err_log_path, join(logs, `${task.task_id}.err.log`));
        assertEquals(await fsReadFile(final.log_path, "utf8"), "result");
        assertEquals(await fsReadFile(final.err_log_path, "utf8"), "diagnostic");
    } finally {
        await f.cleanup();
    }
});

test("five running tasks hold slots until settlement; other Sessions cannot control them", async () => {
    const a = await fixture();
    const b = await fixture();
    try {
        const sleeper = await a.command("await new Promise(r => setTimeout(r, 20000));");
        const starts = Array.from({ length: 5 }, () => a.tasks.startShell({ command: sleeper, cwd: a.cwd }));
        assertEquals(a.tasks.activeCount, 5);
        throws(() => a.tasks.startShell({ command: "echo extra", cwd: a.cwd }), /maximum is 5/);
        await rejects(() => b.tasks.cancel(starts[0].task_id), /Unknown background task/);
        const cancelled = await a.tasks.cancel(starts[0].task_id);
        assertEquals(cancelled.state, "cancelled");
        assertEquals((await a.tasks.cancel(starts[0].task_id)).state, "cancelled");
        assertEquals(a.tasks.activeCount, 4);
        assertEquals(
            (await b.tasks.wait(b.tasks.startShell({ command: "echo independent", cwd: b.cwd }).task_id)).state,
            "completed",
        );
    } finally {
        await a.cleanup();
        await b.cleanup();
    }
});

test("another host process has its own slots and cannot control this process's task ID", async () => {
    const f = await fixture();
    const script = `${f.cwd}/another-host.ts`;
    try {
        const sleeper = await f.command("await new Promise(r => setTimeout(r, 20000));");
        const childCommand = await f.command('process.stdout.write("child");');
        const parents = Array.from({ length: 5 }, () => f.tasks.startShell({ command: sleeper, cwd: f.cwd }));
        const hostedSessionUrl = import.meta.resolve("@runwield/session-runtime/host");
        await fsWriteFile(
            script,
            `
import { HostedSession, SessionHost } from ${JSON.stringify(hostedSessionUrl)};
import { argv } from "node:process";
const [id, cwd, foreignId] = argv.slice(2);
const session = new HostedSession({ id, cwd });
try {
    let refused = false;
    try { session.backgroundTasks.status(foreignId); } catch { refused = true; }
    const own = session.backgroundTasks.startShell({ command: ${JSON.stringify(childCommand)}, cwd });
    const result = await session.backgroundTasks.wait(own.task_id);
    console.log(JSON.stringify({ refused, output: result.output, state: result.state }));
} finally { await session.dispose(); }
`,
        );
        const output = await captureForegroundProcess(execPath, {
            args: [...["--no-env-file", "--no-install"], script, f.session.id, f.cwd, parents[0].task_id],
            cwd: f.cwd,
        });
        assertEquals(output.code, 0, new TextDecoder().decode(output.stderr));
        assertEquals(JSON.parse(new TextDecoder().decode(output.stdout)), {
            refused: true,
            output: "child",
            state: "completed",
        });
        assertEquals(f.tasks.activeCount, 5);
    } finally {
        await f.cleanup();
    }
});

test("output at exactly 8192 UTF-8 bytes is inline and empty output is explicit", async () => {
    const f = await fixture();
    try {
        const exact = await f.tasks.wait(
            f.tasks.startShell({
                command: await f.command('process.stdout.write("é" + "x".repeat(8190));'),
                cwd: f.cwd,
            }).task_id,
        );
        assert(exact.kind === "shell");
        assertEquals(exact.byte_count, 8192);
        assertEquals(exact.output?.length, 8191);
        assertEquals(exact.output?.startsWith("é"), true);
        const empty = await f.tasks.wait(f.tasks.startShell({ command: await f.command(""), cwd: f.cwd }).task_id);
        assert(empty.kind === "shell");
        assertEquals(empty.output, "(No output.)");
    } finally {
        await f.cleanup();
    }
});

test("presented output removes terminal control bytes without changing its log", async () => {
    const f = await fixture();
    try {
        const final = await f.tasks.wait(
            f.tasks.startShell({
                command: await f.command('process.stdout.write("\\u001b[31mred\\u001b[0m\\n");'),
                cwd: f.cwd,
            }).task_id,
        );
        assert(final.kind === "shell");
        assertEquals(final.output, "red\n");
        assertEquals(await fsReadFile(final.log_path, "utf8"), "\u001b[31mred\u001b[0m\n");
    } finally {
        await f.cleanup();
    }
});

test("large UTF-8 output uses the complete log; a final unterminated line counts", async () => {
    const f = await fixture();
    try {
        const final = await f.tasks.wait(
            f.tasks.startShell({
                command: await f.command('process.stdout.write("é" + "x".repeat(8191));'),
                cwd: f.cwd,
            }).task_id,
        );
        assert(final.kind === "shell");
        assertEquals(final.byte_count, 8193);
        assertEquals(final.line_count, 1);
        assertEquals(final.output, undefined);
        assertEquals((await fsReadFile(final.log_path, "utf8")).length, 8192);
    } finally {
        await f.cleanup();
    }
});

test("timeout and nonzero exit release slots", async () => {
    const f = await fixture();
    try {
        const timed = await f.tasks.wait(
            f.tasks.startShell({
                command: await f.command("await new Promise(r => setTimeout(r, 20000));"),
                cwd: f.cwd,
                timeoutMs: 30,
            }).task_id,
        );
        assertEquals(timed.state, "timed_out");
        const failed = await f.tasks.wait(f.tasks.startShell({ command: "exit 7", cwd: f.cwd }).task_id);
        assert(failed.kind === "shell");
        assertEquals(failed.state, "failed");
        assertEquals(failed.exit_code, 7);
        assertEquals(f.tasks.activeCount, 0);
    } finally {
        await f.cleanup();
    }
});

test("one-shot timers settle once, and cancel or terminal status can withdraw an undelivered wake", async (t) => {
    const f = await fixture();
    t.mock.timers.enable({ apis: ["setTimeout"] });
    try {
        const call = timerTool(f.session);
        const start = async () => {
            const status = (await call({ action: "timer", seconds: 1 })).details;
            assert(status?.kind === "timer");
            assertEquals(status, {
                task_id: status.task_id,
                kind: "timer",
                mode: "one_shot",
                seconds: 1,
                state: "running",
            });
            return status.task_id;
        };
        const cancelledEarly = await start();
        const cancelledLate = await start();
        const inspected = await start();
        assertEquals((await call({ action: "cancel", task_id: cancelledEarly })).details?.state, "cancelled");
        t.mock.timers.tick(999);
        assertEquals(f.tasks.pendingDeliveries(), []);
        t.mock.timers.tick(1);
        t.mock.timers.tick(5000);
        assertEquals(f.tasks.activeCount, 0);
        assertEquals(
            f.tasks.pendingDeliveries().map(({ task_id }) => task_id),
            [cancelledLate, inspected],
        );
        assertEquals((await call({ action: "cancel", task_id: cancelledLate })).details?.state, "completed");
        assertEquals(
            f.tasks.pendingDeliveries().map(({ task_id }) => task_id),
            [inspected],
        );
        assertEquals((await call({ action: "status", task_id: inspected })).details?.state, "completed");
        assertEquals(f.tasks.pendingDeliveries(), []);
    } finally {
        t.mock.timers.reset();
        await f.cleanup();
    }
});

test("a recurring timer keeps one wake pending and an old receipt cannot consume the next wake", async (t) => {
    const f = await fixture();
    t.mock.timers.enable({ apis: ["setInterval"] });
    try {
        const call = timerTool(f.session);
        const status = (await call({ action: "timer", seconds: 1, repeat: true })).details;
        assert(status?.kind === "timer");
        assertEquals(status.mode, "recurring");
        t.mock.timers.tick(999);
        assertEquals(f.tasks.pendingDeliveries(), []);
        t.mock.timers.tick(1);
        const [first] = f.tasks.pendingDeliveries();
        assert(first);
        for (let interval = 0; interval < 4; interval++) t.mock.timers.tick(1000);
        assertEquals((await call({ action: "status", task_id: status.task_id })).details, status);
        assertEquals(f.tasks.pendingDeliveries(), [first]);
        assert(f.tasks.acknowledge(first));
        t.mock.timers.tick(999);
        assertEquals(f.tasks.pendingDeliveries(), []);
        t.mock.timers.tick(1);
        const [second] = f.tasks.pendingDeliveries();
        assert(second && first.receiptId !== second.receiptId);
        assertEquals(f.tasks.acknowledge(first), false);
        assertEquals(f.tasks.pendingDeliveries(), [second]);
        assertEquals(f.tasks.activeCount, 1);
        assertEquals((await call({ action: "cancel", task_id: status.task_id })).details?.state, "cancelled");
        t.mock.timers.tick(1000);
        assertEquals(f.tasks.activeCount, 0);
        assertEquals(f.tasks.pendingDeliveries(), []);
    } finally {
        t.mock.timers.reset();
        await f.cleanup();
    }
});

test("timer starts share shell slots; rejected fields reserve none and cancellation frees a slot", async () => {
    const f = await fixture();
    try {
        const call = timerTool(f.session);
        for (const seconds of [0, -1, 0.5, NaN, Infinity, 2_147_484]) {
            assertEquals((await call({ action: "timer", seconds })).details, null);
        }
        assertEquals((await call({ action: "timer", seconds: 60, command: "echo forbidden" })).details, null);
        assertEquals(f.tasks.activeCount, 0);
        const shell = await f.command("await new Promise(r => setTimeout(r, 20000));");
        f.tasks.startShell({ command: shell, cwd: f.cwd });
        const recurring = (await call({ action: "timer", seconds: 60, repeat: true })).details;
        assert(recurring);
        for (let index = 0; index < 3; index++) {
            assertEquals((await call({ action: "timer", seconds: 60 })).details?.state, "running");
        }
        const refused = await call({ action: "timer", seconds: 60 });
        match(JSON.stringify(refused.content), /maximum is 5/);
        assertEquals(f.tasks.activeCount, 5);
        await call({ action: "cancel", task_id: recurring.task_id });
        assertEquals((await call({ action: "timer", seconds: 60 })).details?.state, "running");
        assertEquals(f.tasks.activeCount, 5);
    } finally {
        await f.cleanup();
    }
});

test("a Session created during host drain can start a one-shot but cannot start a recurring timer", async () => {
    const f = await fixture();
    const host = new SessionHost();
    try {
        host.adoptSession(f.session);
        const started = (await timerTool(f.session)({ action: "timer", seconds: 60, repeat: true })).details;
        assert(started);
        host.stopRecurringTimersForDrain();
        assertEquals(f.tasks.status(started.task_id).state, "cancelled");
        const replacement = host.createSession({ cwd: f.cwd });
        const call = timerTool(replacement);
        const denied = await call({ action: "timer", seconds: 60, repeat: true });
        match(JSON.stringify(denied.content), /disabled while the host drains/);
        assertEquals((await call({ action: "timer", seconds: 60 })).details?.state, "running");
    } finally {
        await host.dispose();
        await f.cleanup();
    }
});
