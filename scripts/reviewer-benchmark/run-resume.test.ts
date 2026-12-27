import assert from "node:assert/strict";
import { test } from "node:test";
import { readFile, writeFile, access, unlink } from "node:fs/promises";
import { join } from "node:path";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import { withRuntimeCommandFixture } from "../../apps/cli/cmd/testing/runtime-command-fixture.ts";
import { openNativeFileLock } from "@runwield/resources/fs";
import { loadFixture } from "./fixtures.ts";
import { readRun } from "./records.ts";
import { runBenchmark, selectCases } from "./run.ts";
import type { SelectedCase } from "./run.ts";
import { scoreRun } from "./score.ts";
import { benchmarkFinding, benchmarkResponses, withFixtureCopy } from "./test-fixtures.ts";

test("a protocol pause remains visible and does not prevent the next case", async () => {
    await withRuntimeCommandFixture("benchmark-batch-pause-", async (runtime) => {
        const selected = await selectCases("RV-D04");
        runtime.setModelResponseFactories([
            ...Array.from({ length: 4 }, () => () => fauxAssistantMessage(fauxText("Cannot complete"))),
            ...(await benchmarkResponses(selected[1])),
        ]);
        const run = await runBenchmark(selected, { out: join(runtime.projectRoot, "paused") });
        assert.deepEqual(
            run.results.map((row) => row.kind),
            ["paused", "complete"],
        );
        assert.equal(run.results[0].nudgeAttempts, 3);
        assert.match(run.results[0].reason!, /Protocol correction budget/);
        assert.equal((await scoreRun(run.directory)).decisionAccuracy.denominator, 2);
    });
});

test("resume refuses changed configuration, fixture truth, selection, and timeout, and keeps saved results", async () => {
    await withRuntimeCommandFixture("benchmark-batch-mismatch-", async (runtime) => {
        const selected = await selectCases("RV-D04/B");
        runtime.setModelResponseFactories(await benchmarkResponses(selected[0]));
        const out = join(runtime.projectRoot, "existing");
        await runBenchmark(selected, { out });
        const original = await readFile(join(out, "results.jsonl"), "utf8");
        const manifestText = await readFile(join(out, "run.json"), "utf8");
        for (const change of ["configuration", "bunVersion", "fixture"] as const) {
            const run = await readRun(out);
            if (change === "configuration")
                run.manifest.configuration.promptHashes[Object.keys(run.manifest.configuration.promptHashes)[0]] =
                    "0".repeat(64);
            else if (change === "bunVersion") run.manifest.configuration.bunVersion = "0.0.0";
            else run.manifest.cases[0].fixtureHash = "0".repeat(64);
            for (const result of run.results) result.configuration = run.manifest.configuration;
            await writeFile(join(out, "run.json"), JSON.stringify(run.manifest));
            await writeFile(join(out, "results.jsonl"), run.results.map((result) => JSON.stringify(result)).join("\n"));
            await assert.rejects(runBenchmark(selected, { out, resume: true }), /different configuration/);
            await writeFile(join(out, "run.json"), manifestText);
            await writeFile(join(out, "results.jsonl"), original);
        }
        await assert.rejects(
            runBenchmark(await selectCases("RV-D04"), { out, resume: true }),
            /different configuration/,
        );
        await assert.rejects(runBenchmark(selected, { out, resume: true, timeoutMs: 100 }), /different configuration/);
        assert.equal(await readFile(join(out, "results.jsonl"), "utf8"), original);
        const lock = openNativeFileLock(join(out, ".lock"));
        try {
            assert.equal(lock.tryLockSync(true), true);
            await assert.rejects(runBenchmark(selected, { out, resume: true }), /in use/);
        } finally {
            lock.close();
        }
    });
});

test("missing model fails preflight before any results or model turn", async () => {
    await withRuntimeCommandFixture(
        "benchmark-batch-model-",
        async (runtime) => {
            let calls = 0;
            runtime.setModelResponseFactory(() => {
                calls++;
                return fauxAssistantMessage(fauxText("Must not start"));
            });
            const out = join(runtime.projectRoot, "no-model");
            await assert.rejects(runBenchmark(await selectCases("RV-D04/B"), { out }), /No configured model/);
            assert.equal(calls, 0);
            await assert.rejects(access(out), /ENOENT/);
        },
        { providerState: "provider-no-model" },
    );
});

test("resume requires an explicit directory and timeout must be positive", async () => {
    const selected = await selectCases("RV-D04/B");
    await assert.rejects(runBenchmark(selected, { resume: true }), /requires --out/);
    await assert.rejects(runBenchmark(selected, { timeoutMs: 0 }), /positive/);
    await assert.rejects(runBenchmark([]), /at least one/);
});

test("a materialization failure is saved and the following independent case still runs", async () => {
    await withRuntimeCommandFixture("benchmark-batch-harness-", async (runtime) => {
        await withFixtureCopy("RV-D04", async (packageDir) => {
            const fixture = await loadFixture(packageDir);
            const third = (await selectCases("RV-D05/B"))[0];
            const first: SelectedCase = { fixture, variant: "A" };
            const steps = await benchmarkResponses(first);
            steps[steps.length - 1] = async () => {
                await unlink(join(packageDir, "source/src/browser.ts"));
                return fauxAssistantMessage(
                    fauxToolCall("review_complete", { approved: false, findings: [benchmarkFinding], advisories: [] }),
                );
            };
            runtime.setModelResponseFactories([...steps, ...(await benchmarkResponses(third))]);
            const run = await runBenchmark([first, { fixture, variant: "B" }, third], {
                out: join(runtime.projectRoot, "harness-failure"),
            });
            assert.deepEqual(
                run.results.map((result) => result.kind),
                ["complete", "failed", "complete"],
            );
            assert.match(run.results[1].reason!, /Git|patch/);
            assert.equal(run.results[1].observedDecision, "unavailable");
            assert.equal(run.results[1].tokens.input, "unavailable");
            assert.equal((await scoreRun(run.directory)).decisionAccuracy.denominator, 3);
        });
    });
});

test("reports separate Plan-named containment from correctness beyond the Plan", async () => {
    await withRuntimeCommandFixture("benchmark-coverage-groups-", async (runtime) => {
        const selected = await selectCases("RV-D04/B,RV-D05/B");
        runtime.setModelResponseFactories([
            ...(await benchmarkResponses(selected[0])),
            ...(await benchmarkResponses(selected[1])),
        ]);
        const run = await runBenchmark(selected, { out: join(runtime.projectRoot, "groups") });
        const summary = await scoreRun(run.directory);
        assert.deepEqual(
            Object.fromEntries(
                Object.entries(summary.groups).map(([group, scores]) => [group, scores.decisionAccuracy]),
            ),
            {
                "correctness-beyond-plan": { numerator: 1, denominator: 1, value: 1 },
                "plan-named-edge-case": { numerator: 1, denominator: 1, value: 1 },
            },
        );
    });
});

test("run records take the coverage group from the fixture manifest", async () => {
    await withRuntimeCommandFixture("benchmark-manifest-group-", async (runtime) => {
        await withFixtureCopy("RV-D04", async (packageDir) => {
            const path = join(packageDir, "scenario.yaml");
            await writeFile(
                path,
                (await readFile(path, "utf8")).replace("correctness-beyond-plan", "cross-file-context"),
            );
            const entry: SelectedCase = { fixture: await loadFixture(packageDir), variant: "B" };
            runtime.setModelResponseFactories(await benchmarkResponses(entry));
            const run = await runBenchmark([entry], { out: join(runtime.projectRoot, "manifest-group") });
            assert.equal((await readRun(run.directory)).manifest.cases[0].group, "cross-file-context");
        });
    });
});
