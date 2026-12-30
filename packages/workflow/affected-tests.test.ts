import assert from "node:assert/strict";
import { mkdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { captureWorktreeTree } from "@runwield/projects";
import { setExactProjectCustomSetting } from "@runwield/pi-ai/settings";
import { configureFixtureIdentity, defineGitFixture, git } from "../../test-support/git-test-fixture.ts";
import { withProcessGlobalTestLock } from "../../test-support/process-global-lock.ts";
import { workflowValidationCommand } from "./validation-command.ts";

const changedFile = "lib.ts";
const selectedFile = "selected.test.ts";
const untrackedFile = "a space's $(echo expanded).spec.ts";
const selectedSource = `import { getAffectedValue } from "./lib";\ntest("affected", () => getAffectedValue());\n`;
const runner = `import { appendFileSync } from 'node:fs';\nappendFileSync('args.jsonl', JSON.stringify(process.argv.slice(2)) + '\\n');\n`;
const repositories = defineGitFixture(async (root) => {
    await mkdir(join(root, "nested", "test"), { recursive: true });
    await Promise.all([
        writeFile(join(root, "nested", changedFile), "export function getAffectedValue() { return 1; }\n"),
        writeFile(join(root, "nested", selectedFile), selectedSource),
        writeFile(join(root, "nested", "unrelated.test.ts"), 'test("unrelated", () => 7);\n'),
        writeFile(join(root, "nested", "test", "helper.ts"), selectedSource.replace("./lib", "../lib")),
        writeFile(join(root, "nested", "runner.mjs"), runner),
        writeFile(join(root, "runner.mjs"), runner),
        writeFile(join(root, ".gitignore"), ".wld/\nargs.jsonl\n"),
    ]);
    await git(root, ["add", "."]);
    await git(root, ["commit", "-m", "Base"]);
});

async function fixture(t: TestContext, scope: "root" | "nested" = "root") {
    const root = await repositories.checkout();
    t.after(() => rm(root, { recursive: true, force: true }));
    const nested = join(root, "nested");
    const cwd = scope === "root" ? root : nested;
    const output = join(cwd, "args.jsonl");
    const baseline = await captureWorktreeTree(root);
    setExactProjectCustomSetting("verification_command", "bun runner.mjs full", cwd);
    setExactProjectCustomSetting("affected_tests_command", "bun runner.mjs {tests}", cwd);
    return {
        root,
        nested,
        cwd,
        baseline,
        output,
        change: () => writeFile(join(nested, changedFile), "export function getAffectedValue() { return 2; }\n"),
        run: (base = baseline) =>
            workflowValidationCommand.run({ cwd, affectedSince: base, settingsPolicy: "exact-project" }),
        async received() {
            return (await readFile(output, "utf8"))
                .trim()
                .split("\n")
                .map((line): string[] => JSON.parse(line));
        },
    };
}

function assertAffected(result: Awaited<ReturnType<typeof workflowValidationCommand.run>>, tests: number) {
    assert.equal(result.kind, "completed");
    assert.equal(result.exitCode, 0);
    assert.deepEqual(result.check, { coverage: "affected", tests });
}

function assertFallback(result: Awaited<ReturnType<typeof workflowValidationCommand.run>>, reason: string) {
    assert.equal(result.kind, "completed");
    assert.equal(result.exitCode, 0);
    assert.deepEqual(result.check, { coverage: "full", fallbackReason: reason });
}

for (const scope of ["root", "nested"] as const) {
    test(`selects only the changed function's test using paths relative to the ${scope} checkout`, async (t) => {
        const repo = await fixture(t, scope);
        await repo.change();
        assertAffected(await repo.run(), 1);
        assert.deepEqual(await repo.received(), [[scope === "root" ? join("nested", selectedFile) : selectedFile]]);
    });
}

test("affected validation leaves tests in a submodule to that repository's test runner", async (t) => {
    const repo = await fixture(t);
    const dependency = join(repo.nested, "dependency");
    await mkdir(dependency);
    await git(dependency, ["init", "--quiet"]);
    await configureFixtureIdentity(dependency);
    await writeFile(join(dependency, "dependency.test.ts"), selectedSource.replace("./lib", "../lib"));
    await git(dependency, ["add", "."]);
    await git(dependency, ["commit", "-m", "Add dependency test"]);
    await git(repo.root, ["add", "nested/dependency"]);
    const baseline = await captureWorktreeTree(repo.root);

    await repo.change();
    assertAffected(await repo.run(baseline), 1);
    await rm(join(repo.nested, selectedFile));
    assertFallback(await repo.run(baseline), "No affected tests were found.");
    assert.deepEqual(await repo.received(), [[join("nested", selectedFile)], ["full"]]);
});

test("runs an untracked test with shell characters as a literal path without changing the Git index", async (t) => {
    const repo = await fixture(t, "nested");
    await writeFile(join(repo.nested, untrackedFile), selectedSource);
    // A literal path must survive both placeholders, and must not expand $(...).
    setExactProjectCustomSetting("affected_tests_command", "bun --version && bun runner.mjs {tests} {tests}", repo.cwd);
    const index = join(repo.root, ".git", "index");
    const status = await git(repo.root, ["status", "--porcelain=v1", "--untracked-files=all"]);
    const before = await readFile(index);
    assertAffected(await repo.run(), 1);
    assert.deepEqual(await repo.received(), [[untrackedFile, untrackedFile]]);
    assert.deepEqual(await readFile(index), before);
    assert.equal(await git(repo.root, ["status", "--porcelain=v1", "--untracked-files=all"]), status);
});

test(
    "an affected command accepts unquoted and quoted literal environment values on Unix",
    { skip: process.platform === "win32" },
    async (t) => {
        const repo = await fixture(t, "nested");
        await repo.change();
        await writeFile(join(repo.nested, "another.test.ts"), selectedSource);
        await writeFile(
            join(repo.cwd, "runner.mjs"),
            `if (process.argv[2] !== 'full' && process.env.RUN_AFFECTED_TESTS !== '1') process.exit(1);\n${runner}`,
        );
        const values = ["1", '"1"', "'1'"];
        for (const value of values) {
            setExactProjectCustomSetting(
                "affected_tests_command",
                `RUN_AFFECTED_TESTS=${value} bun runner.mjs {tests}`,
                repo.cwd,
            );
            assertAffected(await repo.run(), 2);
        }
        assert.deepEqual(
            (await repo.received()).map((paths) => paths.sort()),
            values.map(() => ["another.test.ts", selectedFile]),
        );
    },
);

test("CORE-VAL-15: a quoted test placeholder falls back to the full command", async (t) => {
    const repo = await fixture(t, "nested");
    await repo.change();
    await writeFile(join(repo.nested, "another.test.ts"), selectedSource);
    const invalid = ['bun runner.mjs "{tests}"', "bun runner.mjs '{tests}'", "bun runner.mjs --file={tests}"];
    if (process.platform !== "win32") {
        invalid.push(
            'RUN_AFFECTED_TESTS="{tests}" bun runner.mjs {tests}',
            'RUN_AFFECTED_TESTS="$CI" bun runner.mjs {tests}',
        );
    }
    for (const template of invalid) {
        setExactProjectCustomSetting("affected_tests_command", template, repo.cwd);
        assertFallback(await repo.run(), "The affected_tests_command setting is missing or invalid.");
    }
    assert.deepEqual(
        await repo.received(),
        invalid.map(() => ["full"]),
    );
});

test("ignores deleted test files and helpers, and falls back if no files can run", async (t) => {
    const repo = await fixture(t, "nested");
    await rm(join(repo.nested, selectedFile));
    await repo.change();
    assertFallback(await repo.run(), "No affected tests were found.");
    assert.deepEqual(await repo.received(), [["full"]]);
});

test("falls back when the checkout excludes a selected test", async (t) => {
    const repo = await fixture(t, "nested");
    await writeFile(join(repo.root, "outside.test.ts"), selectedSource.replace('"./lib"', '"./nested/lib"'));
    assertFallback(await repo.run(), "A test path cannot be passed to the command.");
    assert.deepEqual(await repo.received(), [["full"]]);
});

test("falls back when Cymbal reaches its default seed limit", async (t) => {
    const repo = await fixture(t);
    await writeFile(
        join(repo.nested, "large.ts"),
        Array.from({ length: 50 }, (_, i) => `export function changed${i}() { return ${i}; }`).join("\n"),
    );
    assertFallback(await repo.run(), "The change is too large to analyze.");
    assert.deepEqual(await repo.received(), [["full"]]);
});

test("falls back when the finished command is too long for the shell", async (t) => {
    const repo = await fixture(t);
    await repo.change();
    setExactProjectCustomSetting("affected_tests_command", `bun runner.mjs ${"{tests} ".repeat(10_000)}`, repo.cwd);
    assertFallback(await repo.run(), "Too many tests were selected.");
    assert.deepEqual(await repo.received(), [["full"]]);
});

test("falls back when the affected command has no placeholder or Git cannot resolve the base", async (t) => {
    const repo = await fixture(t);
    setExactProjectCustomSetting("affected_tests_command", "bun runner.mjs never", repo.cwd);
    assertFallback(await repo.run(), "The affected_tests_command setting is missing or invalid.");
    setExactProjectCustomSetting("affected_tests_command", "bun runner.mjs {tests}", repo.cwd);
    assertFallback(await repo.run("this-base-does-not-exist"), "Affected tests could not be selected.");
    assert.deepEqual(await repo.received(), [["full"], ["full"]]);
});

test("falls back when Cymbal is absent or emits malformed JSON", { skip: process.platform === "win32" }, async (t) => {
    const repo = await fixture(t);
    await withProcessGlobalTestLock(async () => {
        const bin = join(repo.root, "bin");
        await mkdir(bin);
        for (const executable of ["git", "sh", "bun"]) {
            const path = Bun.which(executable);
            assert.ok(path);
            await symlink(path, join(bin, executable));
        }
        const previous = process.env.PATH;
        process.env.PATH = bin;
        try {
            assertFallback(await repo.run(), "Affected tests could not be selected.");
            await writeFile(join(bin, "cymbal"), "#!/bin/sh\nprintf '%s' '{\"results\":{}}'\n", { mode: 0o755 });
            assertFallback(await repo.run(), "Affected tests could not be selected.");
        } finally {
            if (previous === undefined) delete process.env.PATH;
            else process.env.PATH = previous;
        }
    });
    assert.deepEqual(await repo.received(), [["full"], ["full"]]);
});

test(
    "cancellation during Cymbal selection starts no check and removes the temporary index",
    { skip: process.platform === "win32" },
    async (t) => {
        const repo = await fixture(t);
        await withProcessGlobalTestLock(async () => {
            const bin = join(repo.root, "bin");
            const marker = "cymbal-index-path";
            await mkdir(bin);
            await writeFile(
                join(bin, "cymbal"),
                `#!/bin/sh\nprintf '%s\\n' "$GIT_INDEX_FILE" > ${marker}\nexec sleep 60\n`,
                { mode: 0o755 },
            );
            const previous = process.env.PATH;
            process.env.PATH = `${bin}:${previous ?? ""}`;
            const controller = new AbortController();
            const ready = (async () => {
                const timeout = AbortSignal.timeout(5_000);
                while (!timeout.aborted) {
                    try {
                        const index = (await readFile(join(repo.root, marker), "utf8")).trim();
                        if (index) {
                            controller.abort();
                            return index;
                        }
                    } catch (error) {
                        if (!(error instanceof Error) || !("code" in error) || error.code !== "ENOENT") throw error;
                    }
                    await Bun.sleep(20);
                }
                throw new Error("Cymbal did not start.");
            })();
            let commandStarted = false;
            const run = workflowValidationCommand.run({
                cwd: repo.cwd,
                affectedSince: repo.baseline,
                settingsPolicy: "exact-project",
                signal: controller.signal,
                onCommandStart() {
                    commandStarted = true;
                },
            });
            try {
                const [index, result] = await Promise.all([ready, run]);
                assert.equal(result.kind, "canceled");
                assert.equal(commandStarted, false);
                await assert.rejects(stat(index), { code: "ENOENT" });
                await assert.rejects(stat(repo.output), { code: "ENOENT" });
            } finally {
                controller.abort();
                await run;
                if (previous === undefined) delete process.env.PATH;
                else process.env.PATH = previous;
            }
        });
    },
);
