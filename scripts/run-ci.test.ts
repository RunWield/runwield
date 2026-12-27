import { assertEquals, assertStringIncludes } from "../test-support/assertions.ts";
import { spawnNativeProcess } from "@runwield/resources/process";
import { existsSync } from "node:fs";
import { setTimeout as wait } from "node:timers/promises";
import { bunRunArgs } from "../test-support/runtime-source-args.ts";
import { captureScriptProcess } from "./script-process.ts";
import { test } from "node:test";
import { mkdtemp as fsMkdtemp, readFile as fsReadFile, rm as fsRm, writeFile as fsWriteFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import process from "node:process";
import { fileURLToPath as fromFileUrl } from "node:url";
import { join } from "node:path";
import { type CiTaskName, type CiTaskResult, PRE_TEST_TASKS, STATIC_CHECK_TASKS, runCi } from "./run-ci.ts";

test("CI collects all failures by default and supports explicit fail-fast", async () => {
    const root = await fsMkdtemp(join(tmpdir(), "ci-command-fixture-"));
    try {
        const executable = `'${process.execPath.replaceAll("'", "'\\''")}'`;
        const tasks = Object.fromEntries(
            ["desktop:setup", ...PRE_TEST_TASKS].map((name) => [name, `${executable} ${"--eval"} 'void 0'`]),
        );
        await fsWriteFile(
            join(root, "check-args.ts"),
            'import { writeFile } from "node:fs/promises"; await writeFile("args.json", JSON.stringify(process.argv.slice(2))); process.exit(7);\n',
        );
        await fsWriteFile(
            join(root, "package.json"),
            JSON.stringify({
                scripts: {
                    ...tasks,
                    "test:all:suite": `${executable} run check-args.ts`,
                    "test:suite": `${executable} run check-args.ts`,
                },
            }),
        );
        for (const flags of [[], ["--fail-fast"], ["--source-only", "--fail-fast"]]) {
            const output = await captureScriptProcess(process.execPath, {
                args: bunRunArgs(fromFileUrl(new URL("./run-ci.ts", import.meta.url)), ...flags),
                cwd: root,
                stdout: "piped",
                stderr: "piped",
            });
            assertEquals(
                output.code,
                7,
                new TextDecoder().decode(output.stderr) + new TextDecoder().decode(output.stdout),
            );
            assertEquals(
                JSON.parse(await fsReadFile(join(root, "args.json"), "utf8")),
                flags.includes("--fail-fast") ? ["--fail-fast"] : [],
            );
        }
    } finally {
        await fsRm(root, { recursive: true });
    }
});

test("CI in the same checkout waits until the previous suite finishes reading the build", async () => {
    const root = await fsMkdtemp(join(tmpdir(), "ci-overlap-"));
    const signal = AbortSignal.timeout(15_000);
    const executable = `'${process.execPath.replaceAll("'", "'\\''")}'`;
    const startCi = (run: string) =>
        spawnNativeProcess(process.execPath, {
            args: bunRunArgs(fromFileUrl(new URL("./run-ci.ts", import.meta.url))),
            cwd: root,
            env: { FIXTURE_CI_RUN: run },
            stdin: "null",
            stdout: "piped",
            stderr: "inherit",
            signal,
        });
    try {
        await fsWriteFile(
            join(root, "package.json"),
            JSON.stringify({
                scripts: {
                    ...Object.fromEntries(
                        ["desktop:setup", ...STATIC_CHECK_TASKS].map((name) => [name, `${executable} -e 'void 0'`]),
                    ),
                    "workspace:build": `${executable} run fixture.ts build`,
                    "test:all:suite": `${executable} run fixture.ts test`,
                },
            }),
        );
        await fsWriteFile(
            join(root, "fixture.ts"),
            `
import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
const run = process.env.FIXTURE_CI_RUN;
if (process.argv[2] === "build") {
    await writeFile("renderer", run);
} else {
    if (run === "first") {
        await writeFile("testing", "");
        const deadline = Date.now() + 12000;
        while (!existsSync("release")) {
            if (Date.now() >= deadline) throw new Error("Fixture did not release the first suite");
            await Bun.sleep(10);
        }
    }
    if (await readFile("renderer", "utf8") !== run) throw new Error("Another CI run replaced the build");
}
`,
        );
        const first = startCi("first");
        try {
            while (!existsSync(join(root, "testing"))) await wait(10, undefined, { signal });
            const second = startCi("second");
            const output = second.stdout.getReader();
            try {
                const { value } = await output.read();
                assertStringIncludes(new TextDecoder().decode(value), "Waiting for another CI run");
            } finally {
                output.releaseLock();
                await fsWriteFile(join(root, "release"), "");
                assertEquals((await second.status).code, 0);
            }
            assertEquals(await fsReadFile(join(root, "renderer"), "utf8"), "second");
        } finally {
            await fsWriteFile(join(root, "release"), "");
            assertEquals((await first.status).code, 0);
        }
    } finally {
        await fsRm(root, { recursive: true });
    }
});

interface DeferredTask {
    promise: Promise<CiTaskResult>;
    resolve: (result: CiTaskResult) => void;
}

function deferredTask(): DeferredTask {
    let resolveTask: (result: CiTaskResult) => void = () => {};
    const promise = new Promise<CiTaskResult>((resolve) => {
        resolveTask = resolve;
    });
    return { promise, resolve: resolveTask };
}

async function flushPromises(): Promise<void> {
    await Promise.resolve();
    await Promise.resolve();
}

test("runCi starts every pre-test task before waiting and keeps test behind the barrier", async () => {
    const starts: CiTaskName[] = [];
    const tasks = new Map<CiTaskName, DeferredTask>();
    const resultPromise = runCi((taskName) => {
        starts.push(taskName);
        const deferred = deferredTask();
        tasks.set(taskName, deferred);
        return deferred.promise;
    });

    await flushPromises();
    assertEquals(starts, ["desktop:setup"]);
    tasks.get("desktop:setup")?.resolve({ name: "desktop:setup", code: 0 });
    await flushPromises();
    await flushPromises();
    assertEquals(starts, ["desktop:setup", ...PRE_TEST_TASKS]);
    assertEquals(starts.includes("desktop:build"), true);
    assertEquals(starts.includes("desktop:check"), true);

    for (const taskName of PRE_TEST_TASKS.slice(0, -1)) {
        tasks.get(taskName)?.resolve({ name: taskName, code: 0 });
    }
    await flushPromises();
    assertEquals(starts, ["desktop:setup", ...PRE_TEST_TASKS]);

    const lastPreTest = PRE_TEST_TASKS.at(-1);
    if (!lastPreTest) throw new Error("PRE_TEST_TASKS must not be empty");
    tasks.get(lastPreTest)?.resolve({ name: lastPreTest, code: 0 });
    await flushPromises();
    assertEquals(starts, ["desktop:setup", ...PRE_TEST_TASKS, "test:all:suite"]);

    tasks.get("test:all:suite")?.resolve({ name: "test:all:suite", code: 0 });
    assertEquals(await resultPromise, { exitCode: 0, failures: [] });
});

test("runCi reports all failed pre-test tasks and skips test", async () => {
    const starts: CiTaskName[] = [];
    const failed = new Map<CiTaskName, number>([
        ["lint", 2],
        ["doc-links:check", 3],
    ]);

    const result = await runCi((taskName) => {
        starts.push(taskName);
        return Promise.resolve({ name: taskName, code: failed.get(taskName) ?? 0 });
    });

    assertEquals(starts, ["desktop:setup", ...PRE_TEST_TASKS]);
    assertEquals(result, {
        exitCode: 1,
        failures: [
            { name: "lint", code: 2 },
            { name: "doc-links:check", code: 3 },
        ],
    });
});

test("runCi converts a process-start error into a failed pre-test result and waits for siblings", async () => {
    const starts: CiTaskName[] = [];
    const tasks = new Map<CiTaskName, DeferredTask>();
    const resultPromise = runCi((taskName) => {
        starts.push(taskName);
        if (taskName === "desktop:setup") return Promise.resolve({ name: taskName, code: 0 });
        if (taskName === "submodules:check") throw new Error("could not start subprocess");
        const deferred = deferredTask();
        tasks.set(taskName, deferred);
        return deferred.promise;
    });

    await flushPromises();
    await flushPromises();
    assertEquals(starts, ["desktop:setup", ...PRE_TEST_TASKS]);

    for (const taskName of PRE_TEST_TASKS) {
        if (taskName === "submodules:check") continue;
        const exitCode = taskName === "doc-links:check" ? 4 : 0;
        tasks.get(taskName)?.resolve({ name: taskName, code: exitCode });
    }

    assertEquals(await resultPromise, {
        exitCode: 1,
        failures: [
            { name: "submodules:check", code: 1 },
            { name: "doc-links:check", code: 4 },
        ],
    });
    assertEquals(starts.includes("test:all:suite"), false);
});

test("runCi preserves a failed test exit code", async () => {
    const result = await runCi((taskName) =>
        Promise.resolve({
            name: taskName,
            code: taskName === "test:all:suite" ? 7 : 0,
        }),
    );

    assertEquals(result, {
        exitCode: 7,
        failures: [{ name: "test:all:suite", code: 7 }],
    });
});

test("source-only CI supports the independently required Golden job", async () => {
    const starts: CiTaskName[] = [];
    const result = await runCi(
        (name) => {
            starts.push(name);
            return Promise.resolve({ name, code: 0 });
        },
        { sourceOnly: true },
    );
    assertEquals(starts, ["desktop:setup", ...PRE_TEST_TASKS, "test:suite"]);
    assertEquals(result, { exitCode: 0, failures: [] });
});

for (const throws of [false, true]) {
    test(`CI stops before parallel tasks when desktop setup ${throws ? "cannot start" : "fails"}`, async () => {
        const starts: CiTaskName[] = [];
        const result = await runCi((name) => {
            starts.push(name);
            if (throws) throw new Error("setup could not start");
            return Promise.resolve({ name, code: 8 });
        });
        assertEquals(starts, ["desktop:setup"]);
        assertEquals(result, { exitCode: 1, failures: [{ name: "desktop:setup", code: throws ? 1 : 8 }] });
    });
}
test("static-only CI runs only static checks and skips workspace build and tests", async () => {
    const starts: CiTaskName[] = [];
    const passed = await runCi(
        (name) => {
            starts.push(name);
            return Promise.resolve({ name, code: 0 });
        },
        { staticOnly: true },
    );
    assertEquals(starts, ["desktop:setup", ...STATIC_CHECK_TASKS]);
    assertEquals(passed, { exitCode: 0, failures: [] });

    const failedStarts: CiTaskName[] = [];
    const failed = await runCi(
        (name) => {
            failedStarts.push(name);
            return Promise.resolve({ name, code: name === "lint" ? 2 : 0 });
        },
        { staticOnly: true },
    );
    assertEquals(failedStarts, ["desktop:setup", ...STATIC_CHECK_TASKS]);
    assertEquals(failed, { exitCode: 1, failures: [{ name: "lint", code: 2 }] });
});
