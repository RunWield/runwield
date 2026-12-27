import { test } from "node:test";
import { copyFile, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { captureScriptProcess } from "./script-process.ts";
import { assertEquals, assertStringIncludes } from "../test-support/assertions.ts";

async function runFixture(file: string, reports: string, extra: string[] = []) {
    const result = await captureScriptProcess(process.execPath, {
        args: ["scripts/run-tests.ts", "--report-dir", reports, "--isolated", file, ...extra],
        env: { WLD_TEST_CONCURRENCY: "1" },
        stdout: "piped",
        stderr: "piped",
    });
    return {
        code: result.code,
        output: new TextDecoder().decode(result.stdout) + new TextDecoder().decode(result.stderr),
        summary: JSON.parse(await readFile(join(reports, "run.json"), "utf8")),
        reports: (await readdir(reports)).filter((name) => name.endsWith(".xml")),
    };
}

const passingTest =
    'import {test} from "node:test"; import assert from "node:assert/strict"; test("actual assertion", () => assert.equal(2 + 2, 4));\n';

test("focused runs keep separate reports and timing histories without replacing full-suite evidence", async () => {
    const root = await mkdtemp(join(tmpdir(), "runner-reports-"));
    const run = (command: string, ...args: string[]) =>
        captureScriptProcess(command, {
            args,
            cwd: root,
            env: { WLD_TEST_SANDBOX_HOME: "", WLD_TEST_SHARD: "" },
            signal: AbortSignal.timeout(15_000),
        });
    const decoder = new TextDecoder();
    try {
        await mkdir(join(root, "scripts"));
        await mkdir(join(root, "test-support"));
        await Promise.all(
            [
                ".bun-version",
                "scripts/bun-test-sandbox.ts",
                "scripts/check-bun-runtime.ts",
                "scripts/ci-files.ts",
                "scripts/compile-command-test-name.ts",
                "scripts/retain-test-evidence.ts",
                "scripts/run-tests.ts",
                "scripts/run-with-snip.ts",
                "scripts/script-process.ts",
                "scripts/test-timings.ts",
                "test-support/temp-file.ts",
            ].map((file) => copyFile(new URL(`../${file}`, import.meta.url), join(root, file))),
        );
        await writeFile(join(root, ".gitignore"), "/.ci-cache/\n");
        await writeFile(join(root, "fixture.test.js"), passingTest);
        const git = await run("git", "init", "--quiet");
        assertEquals(git.code, 0, decoder.decode(git.stderr));
        const full = await run(process.execPath, "scripts/run-tests.ts");
        assertEquals(full.code, 0, decoder.decode(full.stdout) + decoder.decode(full.stderr));
        const cache = join(root, ".ci-cache");
        const fullPaths = [
            join(cache, "tests-report", "fixture.test.js.xml"),
            join(cache, "tests-report", "run.json"),
            join(cache, "tests-timings.json"),
        ];
        const original = await Promise.all(fullPaths.map((path) => readFile(path, "utf8")));

        const results = await Promise.all([
            run(process.execPath, "scripts/run-tests.ts", "fixture.test.js"),
            run(process.execPath, "scripts/run-tests.ts", "--filter", "actual assertion"),
        ]);
        for (const result of results) {
            assertEquals(result.code, 0, decoder.decode(result.stdout) + decoder.decode(result.stderr));
        }
        assertEquals(await Promise.all(fullPaths.map((path) => readFile(path, "utf8"))), original);
        const focusedRoot = join(cache, "focused-tests");
        const dirs = await readdir(focusedRoot);
        assertEquals(dirs.length, 2);
        for (const dir of dirs) {
            const reports = join(focusedRoot, dir);
            assertStringIncludes(
                await readFile(join(reports, "fixture.test.js.xml"), "utf8"),
                'name="actual assertion"',
            );
            assertStringIncludes(await readFile(join(reports, "timings.json"), "utf8"), '"fixture.test.js"');
        }
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

test("zero-test files and successful early exits fail without fresh JUnit evidence", async () => {
    const root = await mkdtemp(join(tmpdir(), "runwield-test-evidence-"));
    try {
        const file = join(root, "fixture.test.js");
        for (const [name, source] of [
            ["empty", "// no tests remain\n"],
            ["early-exit", "process.exit(0);\n"],
            ["inside-test-exit", 'import {test} from "node:test"; test("interrupted", () => process.exit(0));\n'],
        ]) {
            await writeFile(file, source);
            const result = await runFixture(file, join(root, name));
            assertEquals(result.code, 1, result.output);
            assertEquals(result.summary.failed, 1);
            assertEquals(result.summary.passed, 0);
            assertEquals(result.reports, []);
            assertStringIncludes(result.output, "Missing or invalid fresh JUnit test evidence");
        }
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

test("a failing test retains its JUnit report without counting as passing", async () => {
    const root = await mkdtemp(join(tmpdir(), "runwield-test-evidence-failure-"));
    try {
        const file = join(root, "fixture.test.js");
        const reports = join(root, "reports");
        await writeFile(
            file,
            'import {test} from "node:test"; test("failed assertion", () => { throw new Error("fixture failure"); });\n',
        );
        const result = await runFixture(file, reports);
        assertEquals(result.code, 1, result.output);
        assertEquals(result.summary.failed, 1);
        assertEquals(result.summary.passed, 0);
        assertEquals(result.reports.length, 1);
        assertStringIncludes(await readFile(join(reports, result.reports[0]), "utf8"), 'message="fixture failure"');
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

test("reusing a report directory cannot retain passing XML after an early exit", async () => {
    const root = await mkdtemp(join(tmpdir(), "runwield-test-evidence-reuse-"));
    try {
        const file = join(root, "fixture.test.js");
        const reports = join(root, "reports");
        await writeFile(file, passingTest);
        const first = await runFixture(file, reports);
        assertEquals(first.code, 0, first.output);
        assertEquals(first.summary.passed, 1);
        assertEquals(first.reports.length, 1);
        assertStringIncludes(await readFile(join(reports, first.reports[0]), "utf8"), 'name="actual assertion"');
        await writeFile(join(reports, "unrelated.txt"), "keep");

        await writeFile(file, "process.exit(0);\n");
        const second = await runFixture(file, reports);
        assertEquals(second.code, 1, second.output);
        assertEquals(second.reports, []);
        assertEquals(second.summary.failed, 1);
        assertEquals(second.summary.passed, 0);
        assertEquals(await readFile(join(reports, "unrelated.txt"), "utf8"), "keep");
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

test("fail-fast removes old reports for files that were never scheduled", async () => {
    const root = await mkdtemp(join(tmpdir(), "runwield-test-evidence-fast-"));
    try {
        const reports = join(root, "reports");
        const first = join(root, "a.test.js");
        await writeFile(first, passingTest);
        await writeFile(join(root, "b.test.js"), passingTest);
        const passed = await runFixture(root, reports);
        assertEquals(passed.code, 0, passed.output);
        assertEquals(passed.reports.length, 2);
        await writeFile(first, "process.exit(0);\n");
        // Reuse the reports, but use file order so the failing file always runs first.
        const failed = await runFixture(root, reports, [
            "--fail-fast",
            "--timings-file",
            join(root, "fresh-timings.json"),
        ]);
        assertEquals(failed.code, 1, failed.output);
        assertEquals(failed.summary.failed, 1);
        assertEquals(failed.summary.skipped, 1);
        assertEquals(failed.reports, []);
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

test("failed tests retain fresh JUnit details", async () => {
    const root = await mkdtemp(join(tmpdir(), "runwield-test-evidence-failure-"));
    try {
        const file = join(root, "fixture.test.js");
        const reports = join(root, "reports");
        await writeFile(
            file,
            'import {test} from "node:test"; test("failed assertion", () => { throw new Error("fixture failure"); });\n',
        );
        const result = await runFixture(file, reports);
        assertEquals(result.code, 1, result.output);
        assertEquals(result.summary.failed, 1);
        assertEquals(result.reports.length, 1);
        const xml = await readFile(join(reports, result.reports[0]), "utf8");
        assertStringIncludes(xml, 'name="failed assertion"');
        assertStringIncludes(xml, "fixture failure");
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

test("registered skipped tests retain their report but do not count as passing files", async () => {
    const root = await mkdtemp(join(tmpdir(), "runwield-test-evidence-skip-"));
    try {
        const file = join(root, "fixture.test.js");
        await writeFile(file, 'import {test} from "node:test"; test.skip("deliberately skipped", () => {});\n');
        const result = await runFixture(file, join(root, "reports"));
        assertEquals(result.code, 0, result.output);
        assertEquals(result.summary.passed, 0);
        assertEquals(result.summary.skipped, 1);
        assertEquals(result.summary.failed, 0);
        assertEquals(result.reports.length, 1);
        assertStringIncludes(result.output, "0 files passed | 0 failed | 1 skipped");
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});
