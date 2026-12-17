import assert from "node:assert/strict";
import { test } from "node:test";
import { readFile, writeFile, access, cp, mkdir, symlink } from "node:fs/promises";
import { load, JSON_SCHEMA } from "js-yaml";
import { join, resolve } from "node:path";
import { fauxAssistantMessage, fauxText, type FauxResponseFactory } from "@earendil-works/pi-ai";
import { withRuntimeCommandFixture } from "../../apps/cli/cmd/testing/runtime-command-fixture.ts";
import { captureForegroundProcess } from "@runwield/resources/process";
import type { FixtureOracle } from "./fixtures.ts";
import { checkoutRoot } from "./configuration.ts";
import { loadFixture } from "./fixtures.ts";
import { latestResults, readRun } from "./records.ts";
import { runBenchmark, selectCases } from "./run.ts";
import { scoreRun } from "./score.ts";
import { benchmarkAdvisory, benchmarkFinding, benchmarkResponses, withFixtureCopy } from "./test-fixtures.ts";

test("selection expands the nine smoke cases and accepts explicit subsets", async () => {
    assert.deepEqual(
        (await selectCases()).map((entry) => `${entry.fixture.manifest.scenarioId}/${entry.variant}`),
        ["RV-D04/A", "RV-D04/B", "RV-D05/A", "RV-D05/B", "RV-D12/A", "RV-D12/B", "RV-D13/A", "RV-D13/B", "RV-M01/A"],
    );
    assert.deepEqual(
        (await selectCases("RV-D05/B,RV-M01")).map((entry) => entry.variant),
        ["B", "A"],
    );
});

test("directory discovery admits an extra package for all and explicit selection but keeps smoke fixed", async () => {
    await withFixtureCopy("RV-D04", async (packageDir) => {
        const root = resolve(packageDir, "../..");
        const corpus = join(root, "evals/reviewer");
        await cp(join(packageDir, ".."), corpus, { recursive: true });
        await cp(packageDir, join(corpus, "RV-D97"), { recursive: true });
        for (const file of ["scenario.yaml", "evaluation/oracle.yaml"]) {
            const path = join(corpus, "RV-D97", file);
            await writeFile(path, (await readFile(path, "utf8")).replace("scenarioId: RV-D04", "scenarioId: RV-D97"));
        }
        // The discovery order must not depend on the variant keys' order in YAML.
        const oraclePath = join(corpus, "RV-D97/evaluation/oracle.yaml");
        const oracle = load(await readFile(oraclePath, "utf8"), { schema: JSON_SCHEMA }) as FixtureOracle;
        oracle.variants = { B: oracle.variants.B, A: oracle.variants.A };
        await writeFile(oraclePath, JSON.stringify(oracle));
        await mkdir(join(corpus, "RV-D98"));
        await cp(join(checkoutRoot, "scripts/reviewer-benchmark"), join(root, "scripts/reviewer-benchmark"), {
            recursive: true,
        });
        for (const path of ["scripts/check-bun-runtime.ts", ".bun-version", "package.json"])
            await cp(join(checkoutRoot, path), join(root, path));
        await symlink(join(checkoutRoot, "node_modules"), join(root, "node_modules"), "dir");
        const result = await captureForegroundProcess("bun", {
            cwd: root,
            args: [
                "-e",
                `import { selectCases } from "./scripts/reviewer-benchmark/run.ts";
                const selections = {};
                for (const name of ["all", "smoke", "RV-D97/B", "RV-D97"])
                    selections[name] = (await selectCases(name)).map(({ fixture, variant }) => fixture.manifest.scenarioId + "/" + variant);
                console.log(JSON.stringify(selections));`,
            ],
            timeoutMs: 30000,
        });
        assert.equal(result.code, 0, new TextDecoder().decode(result.stderr));
        const selections = JSON.parse(new TextDecoder().decode(result.stdout)) as Record<string, string[]>;
        const smoke = [
            "RV-D04/A",
            "RV-D04/B",
            "RV-D05/A",
            "RV-D05/B",
            "RV-D12/A",
            "RV-D12/B",
            "RV-D13/A",
            "RV-D13/B",
            "RV-M01/A",
        ];
        const existing = (await selectCases("all")).map(
            ({ fixture, variant }) => `${fixture.manifest.scenarioId}/${variant}`,
        );
        assert.deepEqual(selections.all, [...existing, "RV-D97/A", "RV-D97/B"].sort());
        assert.deepEqual(selections.smoke, smoke);
        assert.deepEqual(selections["RV-D97/B"], ["RV-D97/B"]);
        assert.deepEqual(selections["RV-D97"], ["RV-D97/A", "RV-D97/B"]);
    });
});

for (const selection of ["RV-D99", "RV-D99/A", "RV-M01/B", "RV-D04/C", "RV-D04/A/extra", "RV-D04,RV-D04/A", ""]) {
    test(`reject invalid selection ${JSON.stringify(selection)} before spending`, async () => {
        await assert.rejects(selectCases(selection), /Unknown|missing variant|Duplicate/);
    });
}

test("a batch saves exact production findings and actual configuration, then refuses an accidental overwrite", async () => {
    await withRuntimeCommandFixture("benchmark-batch-", async (runtime) => {
        const selected = await selectCases("RV-D04");
        runtime.setModelResponseFactories([
            ...(await benchmarkResponses(selected[0])),
            ...(await benchmarkResponses(selected[1])),
        ]);
        const out = join(runtime.projectRoot, "results");
        const run = await runBenchmark(selected, { out });
        const saved = await readRun(run.directory);
        assert.equal(saved.results.length, 2);
        assert.equal(saved.manifest.cases[0].patch, selected[0].fixture.oracle.variants.A!.patch);
        assert.equal(saved.manifest.cases[1].patch, selected[1].fixture.oracle.variants.B!.patch);
        assert.deepEqual(saved.results[0].outcome!.findings, [benchmarkFinding]);
        assert.deepEqual(saved.results[0].outcome!.advisories, [benchmarkAdvisory]);
        assert.deepEqual(
            saved.results.map((row) => [row.caseId, row.kind, row.observedDecision]),
            [
                ["RV-D04/A", "complete", "reject"],
                ["RV-D04/B", "complete", "approve"],
            ],
        );
        assert.match(saved.manifest.configuration.revision, /^[a-f0-9]{40,64}$/);
        assert.equal(typeof saved.manifest.configuration.dirty, "boolean");
        assert.equal(saved.manifest.configuration.model, "fixture-model");
        assert.equal(saved.manifest.configuration.provider, "runtime-command-fixture");
        assert.equal(Object.keys(saved.manifest.configuration.promptHashes).length, 3);
        for (const hash of Object.values(saved.manifest.configuration.promptHashes))
            assert.match(hash, /^[a-f0-9]{64}$/);
        for (const row of saved.results) {
            assert.deepEqual(row.configuration, saved.manifest.configuration);
            assert.equal(row.model, "fixture-model");
            assert.equal(row.provider, "runtime-command-fixture");
            assert.equal(row.trial, 1);
            assert.equal(row.attempt, 1);
            assert.equal(typeof row.tokens.input, "number");
            assert.equal(typeof row.toolCallCount, "number");
        }
        const original = await readFile(join(out, "results.jsonl"), "utf8");
        await assert.rejects(runBenchmark(selected, { out }), /EEXIST/);
        assert.equal(await readFile(join(out, "results.jsonl"), "utf8"), original);
        runtime.setModelResponseFactory(() => {
            throw new Error("Completed cases must not call a model again");
        });
        assert.equal((await runBenchmark(selected, { out, resume: true })).results.length, 2);
    });
});

test("a timed-out case settles before a fresh case and resume retries only the unfinished case", async () => {
    await withRuntimeCommandFixture("benchmark-batch-resume-", async (runtime) => {
        const selected = await selectCases("RV-D04");
        // The stalled provider determines timeout behavior. Healthy reviews still run the real inspection tools.
        const timeoutMs = 10000;
        let settled = false;
        const stall: FauxResponseFactory = async (_context, options) => {
            await new Promise<void>((resolve) => {
                if (options?.signal?.aborted) resolve();
                else options?.signal?.addEventListener("abort", () => resolve(), { once: true });
            });
            settled = true;
            return fauxAssistantMessage(fauxText("Canceled"));
        };
        const clean = await benchmarkResponses(selected[1]);
        runtime.setModelResponseFactories([
            stall,
            ...clean.map<FauxResponseFactory>((factory) => (context, ...rest) => {
                assert.equal(settled, true);
                return factory(context, ...rest);
            }),
        ]);
        const out = join(runtime.projectRoot, "resume-results");
        const first = await runBenchmark(selected, { out, timeoutMs });
        assert.deepEqual(
            first.results.map((row) => row.kind),
            ["timeout", "complete"],
        );
        assert.equal(first.results[0].observedDecision, "unavailable");
        const before = await scoreRun(out);
        assert.deepEqual(before.decisionAccuracy, { numerator: 1, denominator: 2, value: 0.5 });
        assert.match(before.cases[0].cause!, /exceeded/);
        runtime.setModelResponseFactories(await benchmarkResponses(selected[0]));
        const resumed = await runBenchmark(selected, { out, resume: true, timeoutMs });
        assert.deepEqual(
            resumed.results.map((row) => [row.caseId, row.attempt, row.kind]),
            [
                ["RV-D04/A", 1, "timeout"],
                ["RV-D04/B", 1, "complete"],
                ["RV-D04/A", 2, "complete"],
            ],
        );
        const latest = latestResults(await readRun(out));
        assert.equal(latest.get("RV-D04/A")!.attempt, 2);
        assert.equal(latest.get("RV-D04/B")!.attempt, 1);
        assert.equal((await scoreRun(out)).decisionAccuracy.numerator, 2);
    });
});

test("failed fixture admission stops the whole batch before any model turn", async () => {
    await withRuntimeCommandFixture("benchmark-batch-admission-", async (runtime) => {
        await withFixtureCopy("RV-D04", async (packageDir) => {
            await writeFile(join(packageDir, "evaluation/proofs.ts"), 'console.log("no assertion");\n');
            const fixture = await loadFixture(packageDir);
            let calls = 0;
            runtime.setModelResponseFactory(() => {
                calls++;
                return fauxAssistantMessage(fauxText("Must not start"));
            });
            const out = join(runtime.projectRoot, "rejected");
            const earlier = (await selectCases("RV-D05/B"))[0];
            await assert.rejects(
                runBenchmark([earlier, { fixture, variant: "A" }], { out }),
                /expected AssertionError/,
            );
            assert.equal(calls, 0);
            await assert.rejects(access(join(out, "run.json")), /ENOENT/);
        });
    });
});
