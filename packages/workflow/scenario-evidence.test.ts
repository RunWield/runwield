import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { claimedScenarios, collectScenarioEvidence } from "./scenario-evidence.ts";

async function checkout(t: TestContext, files: Record<string, string>) {
    const cwd = await mkdtemp(join(tmpdir(), "runwield-scenarios-"));
    t.after(() => rm(cwd, { recursive: true, force: true }));
    const git = (...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
    git("init", "-q");
    for (const [path, content] of Object.entries(files)) await writeFile(join(cwd, path), content);
    git("add", ".");
    git("-c", "user.name=Validation test", "-c", "user.email=test@example.com", "commit", "-qm", "Checked candidate");
    return { cwd, commit: git("rev-parse", "HEAD") };
}

const runStartedAt = Date.parse("2026-01-01T00:00:01Z");

test("reads claims in order from the Verification Plan's Scenarios subsection only", () => {
    assert.deepEqual(
        claimedScenarios(`# Plan
### Scenarios
- **PLAN-90** Ignore outside verification.
## Verification Plan
\`\`\`md
### Scenarios
- **PLAN-91** Ignore example text.
\`\`\`
### Checks
- **PLAN-92** Ignore other subsections.
### Scenarios
- **CORE-VAL-7** Given a case with another ID **CORE-VAL-99** in its text.
* **CORE-VAL-2** Given a later claim.
### Unrelated subsection
- **PLAN-93** Ignore this too.
`),
        ["CORE-VAL-7", "CORE-VAL-2"],
    );
    assert.deepEqual(claimedScenarios("## Verification Plan\n- **PLAN-1** No Scenarios heading."), []);
});

test("uses fresh testcase results before tracked tags and tests both name fields", async (t) => {
    const repo = await checkout(t, {
        "test.ts": "// CORE-VAL-1, CORE-VAL-4\n",
        "docs.md": "- **CORE-VAL-5** Markdown only.\n",
    });
    await writeFile(
        join(repo.cwd, "results.xml"),
        `<testsuite>
        <testcase name="CORE-VAL-1: first"><skipped /></testcase>
        <testcase name="second" classname="CORE-VAL-1" />
        <testcase name="CORE-VAL-2: passed" />
        <testcase name="CORE-VAL-2: failed"><failure /></testcase>
        <testcase name="CORE-VAL-3: skipped"><skipped /></testcase>
        <testcase name="CORE-VAL-30: not a match for 3" />
        <testcase name="XCORE-VAL-3: also not a match" />
        <testcase name="CORE-VAL-3-1: a different ID" />
    </testsuite>`,
    );
    assert.deepEqual(
        await collectScenarioEvidence({
            ...repo,
            claimed: ["CORE-VAL-1", "CORE-VAL-2", "CORE-VAL-3", "CORE-VAL-4", "CORE-VAL-5"],
            resultsPath: "results.xml",
            runStartedAt,
        }),
        {
            resultsSource: "junit",
            duplicateDeclarations: [],
            rows: [
                { id: "CORE-VAL-1", result: "test passed", matches: ["CORE-VAL-1: first", "CORE-VAL-1: second"] },
                { id: "CORE-VAL-2", result: "test failed", matches: ["CORE-VAL-2: passed", "CORE-VAL-2: failed"] },
                { id: "CORE-VAL-3", result: "test skipped", matches: ["CORE-VAL-3: skipped"] },
                { id: "CORE-VAL-4", result: "tagged; not in results", matches: ["test.ts"] },
                { id: "CORE-VAL-5", result: "no tagged test", matches: [] },
            ],
        },
    );
});

test("ignores stale reports and searches tracked files at the checked commit with exact ID boundaries", async (t) => {
    const repo = await checkout(t, {
        "spec.ts": "test('CORE-VAL-3: passed');\n",
        "partial.ts": "CORE-VAL-30 XCORE-VAL-3 CORE-VAL-3-1 -CORE-VAL-3 CORE-VAL-3A\n",
        "primary.md": "- **CORE-VAL-3** First declaration.\n- **CORE-VAL-3** Same file.\n",
        "second.markdown": "**CORE-VAL-3**: Second declaration.\n- **CORE-VAL-6** Markdown only.\n",
    });
    await writeFile(join(repo.cwd, "spec.ts"), "Remove the tag from the working copy.");
    await writeFile(join(repo.cwd, "untracked.ts"), "CORE-VAL-6");
    const resultPath = join(repo.cwd, "results.xml");
    await writeFile(resultPath, '<testsuite><testcase name="CORE-VAL-3: previous run" /></testsuite>');
    await utimes(resultPath, runStartedAt / 1000 - 1, runStartedAt / 1000 - 1);
    assert.deepEqual(
        await collectScenarioEvidence({
            ...repo,
            claimed: ["CORE-VAL-3", "CORE-VAL-6"],
            resultsPath: "results.xml",
            runStartedAt,
        }),
        {
            resultsSource: "stale",
            duplicateDeclarations: [{ id: "CORE-VAL-3", paths: ["primary.md", "second.markdown"] }],
            rows: [
                { id: "CORE-VAL-3", result: "tagged; suite passed", matches: ["spec.ts"] },
                { id: "CORE-VAL-6", result: "no tagged test", matches: [] },
            ],
        },
    );
});

test("rejects report paths outside the execution checkout", async (t) => {
    const repo = await checkout(t, { "spec.ts": "test('PLAN-1: label');\n" });
    const outside = await mkdtemp(join(tmpdir(), "runwield-outside-"));
    t.after(() => rm(outside, { recursive: true, force: true }));
    const external = join(outside, "results.xml");
    await writeFile(external, '<testsuite><testcase name="PLAN-1: wrong checkout" /></testsuite>');
    await symlink(external, join(repo.cwd, "linked.xml"));
    for (const resultsPath of [external, "../results.xml", "linked.xml"]) {
        const result = await collectScenarioEvidence({ ...repo, claimed: ["PLAN-1"], resultsPath, runStartedAt });
        assert.equal(result.resultsSource, "none");
        assert.equal(result.rows[0]?.result, "tagged; suite passed");
        assert.match(
            result.diagnostics?.join("\n") ?? "",
            /test_results_path must name a relative path inside the checkout/,
        );
    }
});
