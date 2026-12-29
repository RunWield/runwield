import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { claimedScenarios, collectScenarioEvidence } from "./scenario-evidence.ts";

async function checkout(t: TestContext, files: Record<string, string>) {
    const cwd = await mkdtemp(join(tmpdir(), "runwield-scenarios-"));
    t.after(() => rm(cwd, { recursive: true, force: true }));
    const git = (...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
    git("init", "-q");
    for (const [path, content] of Object.entries(files)) {
        await mkdir(dirname(join(cwd, path)), { recursive: true });
        await writeFile(join(cwd, path), content);
    }
    git("add", ".");
    git("-c", "user.name=Validation test", "-c", "user.email=test@example.com", "commit", "-qm", "Checked candidate");
    return { cwd, commit: git("rev-parse", "HEAD"), suitePassed: true };
}

const source = "scenario-plan";
const claims = (...ids: string[]) => ids.map((id) => ({ id, source }));
const runStartedAt = Date.parse("2026-01-01T00:00:01Z");

test("reads claims in order from the Verification Plan's Scenarios subsection only", () => {
    assert.deepEqual(
        claimedScenarios(
            `# Plan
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
`,
            source,
        ),
        claims("CORE-VAL-7", "CORE-VAL-2"),
    );
    assert.deepEqual(claimedScenarios("## Verification Plan\n- **PLAN-1** No Scenarios heading.", source), []);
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
            claimed: claims("CORE-VAL-1", "CORE-VAL-2", "CORE-VAL-3", "CORE-VAL-4", "CORE-VAL-5"),
            resultsPath: "results.xml",
            runStartedAt,
        }),
        {
            resultsSource: "junit",
            duplicateDeclarations: [],
            rows: [
                {
                    id: "CORE-VAL-1",
                    sources: [source],
                    result: "test passed",
                    matches: [
                        { name: "CORE-VAL-1: first", className: "", status: "skipped" },
                        { name: "second", className: "CORE-VAL-1", status: "passed" },
                    ],
                },
                {
                    id: "CORE-VAL-2",
                    sources: [source],
                    result: "test failed",
                    matches: [
                        { name: "CORE-VAL-2: passed", className: "", status: "passed" },
                        { name: "CORE-VAL-2: failed", className: "", status: "failed" },
                    ],
                },
                {
                    id: "CORE-VAL-3",
                    sources: [source],
                    result: "test skipped",
                    matches: [{ name: "CORE-VAL-3: skipped", className: "", status: "skipped" }],
                },
                { id: "CORE-VAL-4", sources: [source], result: "tagged; not in results", matches: ["test.ts"] },
                { id: "CORE-VAL-5", sources: [source], result: "no tagged test", matches: [] },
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
            claimed: claims("CORE-VAL-3", "CORE-VAL-6"),
            resultsPath: "results.xml",
            runStartedAt,
        }),
        {
            resultsSource: "stale",
            duplicateDeclarations: [{ id: "CORE-VAL-3", paths: ["primary.md", "second.markdown"] }],
            rows: [
                { id: "CORE-VAL-3", sources: [source], result: "tagged; suite passed", matches: ["spec.ts"] },
                { id: "CORE-VAL-6", sources: [source], result: "no tagged test", matches: [] },
            ],
        },
    );
});

test("a tracked tag without fresh JUnit results does not prove a failed suite passed", async (t) => {
    const repo = await checkout(t, { "spec.ts": "test('PLAN-1: tagged test');\n" });
    const evidence = await collectScenarioEvidence({ ...repo, claimed: claims("PLAN-1"), suitePassed: false });
    assert.deepEqual(evidence.rows, [
        { id: "PLAN-1", sources: [source], result: "tagged; no test result", matches: ["spec.ts"] },
    ]);
});

test("a longer scenario ID does not match a shorter claim in tests or tracked files", async (t) => {
    const repo = await checkout(t, { "test.ts": "test('CORE-VAL-3-API-1: tagged test');\n" });
    await writeFile(
        join(repo.cwd, "results.xml"),
        '<testsuite><testcase name="CORE-VAL-3-API-1: passed" /></testsuite>',
    );
    const claimed = claims("CORE-VAL-3");
    const junit = await collectScenarioEvidence({ ...repo, claimed, resultsPath: "results.xml", runStartedAt });
    const tracked = await collectScenarioEvidence({ ...repo, claimed });
    const expected = [{ id: "CORE-VAL-3", sources: [source], result: "no tagged test", matches: [] }];
    assert.deepEqual([junit.rows, tracked.rows], [expected, expected]);
});

test("R1-9: finds tracked tags and declarations in files marked -diff", async (t) => {
    const repo = await checkout(t, {
        ".gitattributes": "spec.ts -diff\nsecond.md -diff\n",
        "spec.ts": "test('CORE-VAL-2: example');\n",
        "first.md": "- **CORE-VAL-2** First declaration.\n",
        "second.md": "- **CORE-VAL-2** Second declaration.\n",
    });
    const evidence = await collectScenarioEvidence({ ...repo, claimed: claims("CORE-VAL-2") });
    assert.deepEqual(evidence.rows, [
        { id: "CORE-VAL-2", sources: [source], result: "tagged; suite passed", matches: ["spec.ts"] },
    ]);
    assert.deepEqual(evidence.duplicateDeclarations, [{ id: "CORE-VAL-2", paths: ["first.md", "second.md"] }]);
});

test("R1-10: punctuation after a leading bold ID does not hide the claim or declaration", async (t) => {
    const bullet = "- **CORE-VAL-1**—Given a passing test";
    const claimed = claimedScenarios(`## Verification Plan\n### Scenarios\n${bullet}`, source);
    assert.deepEqual(claimed, claims("CORE-VAL-1"));
    const repo = await checkout(t, {
        "first.md": `${bullet}\n`,
        "second.md": "**CORE-VAL-1**: Second declaration.\n",
    });
    const evidence = await collectScenarioEvidence({ ...repo, claimed });
    assert.deepEqual(evidence.duplicateDeclarations, [{ id: "CORE-VAL-1", paths: ["first.md", "second.md"] }]);
});

test("preserves repository-relative scenario evidence below the checkout root", async (t) => {
    const repo = await checkout(t, {
        "nested/first.md": "- **PLAN-1** First declaration.\n",
        "nested/second[example].md": "- **PLAN-1** Second declaration.\n",
        "nested/spec.ts": "test('PLAN-1: example');\n",
        "outside.md": "- **PLAN-1** Outside the selected directory.\n",
    });
    const evidence = await collectScenarioEvidence({
        ...repo,
        cwd: join(repo.cwd, "nested"),
        claimed: claims("PLAN-1"),
    });
    assert.deepEqual(evidence.duplicateDeclarations, [
        { id: "PLAN-1", paths: ["nested/first.md", "nested/second[example].md"] },
    ]);
    assert.deepEqual(evidence.rows, [
        { id: "PLAN-1", sources: [source], result: "tagged; suite passed", matches: ["nested/spec.ts"] },
    ]);
});

test("fenced examples in tracked Markdown do not declare a scenario", async (t) => {
    const repo = await checkout(t, {
        "primary.md": "- **CORE-VAL-3** A declaration.\n",
        "examples.md": ["~~~~markdown", "~~~", "- **CORE-VAL-3** An example.", "~~~~", ""].join("\n"),
    });
    const evidence = await collectScenarioEvidence({ ...repo, claimed: claims("CORE-VAL-3") });
    assert.deepEqual(evidence.duplicateDeclarations, []);
});

test("fences opened on Markdown list items do not declare scenarios", async (t) => {
    const repo = await checkout(t, {
        "primary.md": "- **CORE-VAL-3** First declaration.\n- **CORE-VAL-4** First declaration.\n",
        "examples.md": [
            "- ```md",
            "  - **CORE-VAL-3** An example.",
            "  ```",
            "",
            "  - **CORE-VAL-4** A real declaration after the fence.",
            "",
        ].join("\n"),
        "inline.md": "- ```inline code```\n\n  - **CORE-VAL-4** A real declaration after inline code.\n",
    });
    const evidence = await collectScenarioEvidence({ ...repo, claimed: claims("CORE-VAL-3", "CORE-VAL-4") });
    assert.deepEqual(evidence.duplicateDeclarations, [
        { id: "CORE-VAL-4", paths: ["examples.md", "inline.md", "primary.md"] },
    ]);
});

test("a tab-indented line keeps a Markdown list-item fence open", async (t) => {
    const repo = await checkout(t, {
        "primary.md": "- **CORE-VAL-3** A declaration.\n",
        "example.md": ["- ```md", "\tCORE-VAL-3", "  - **CORE-VAL-3** An example.", "  ```", ""].join("\n"),
    });
    const evidence = await collectScenarioEvidence({ ...repo, claimed: claims("CORE-VAL-3") });
    assert.deepEqual(evidence.duplicateDeclarations, []);
});

test("a new Markdown list item ends the preceding item's unclosed fence at the checked commit", async (t) => {
    const repo = await checkout(t, {
        "primary.md": "- **CORE-VAL-3** First declaration.\n",
        "second.md": ["- ```md", "- Actual scenarios", "  - **CORE-VAL-3** Second declaration.", ""].join("\n"),
    });
    await writeFile(join(repo.cwd, "second.md"), "Remove the declaration from the working copy.\n");
    const evidence = await collectScenarioEvidence({ ...repo, claimed: claims("CORE-VAL-3") });
    assert.deepEqual(evidence.duplicateDeclarations, [{ id: "CORE-VAL-3", paths: ["primary.md", "second.md"] }]);
});

test("collects declarations across a large set of tracked Markdown paths", async (t) => {
    const { cwd, commit } = await checkout(t, {
        "first.md": "- **PLAN-1** First declaration.\n",
        "reference.md": "See PLAN-1.\n",
        "spec.ts": "test('PLAN-1: tagged test');\n",
        "z-last.md": "- **PLAN-1** Last declaration.\n",
    });
    const git = (args: string[], input?: string) => execFileSync("git", args, { cwd, input, encoding: "utf8" }).trim();
    const entries = git(["ls-tree", commit]);
    const reference = git(["ls-tree", commit, "reference.md"]).split("\t")[0];
    // Reuse one blob to make more than 2 MiB of matching paths without writing thousands of files.
    const references = Array.from({ length: 9_000 }, (_, index) => `${reference}\tm-${index}-${"x".repeat(235)}.md`);
    const tree = git(["mktree"], [entries, ...references, ""].join("\n"));
    const checkedCommit = git([
        "-c",
        "user.name=Validation test",
        "-c",
        "user.email=test@example.com",
        "commit-tree",
        tree,
        "-m",
        "Large candidate",
    ]);
    const evidence = await collectScenarioEvidence({
        cwd,
        commit: checkedCommit,
        suitePassed: true,
        claimed: claims("PLAN-1"),
    });
    assert.deepEqual(evidence.duplicateDeclarations, [{ id: "PLAN-1", paths: ["first.md", "z-last.md"] }]);
    assert.deepEqual(evidence.rows, [
        { id: "PLAN-1", sources: [source], result: "tagged; suite passed", matches: ["spec.ts"] },
    ]);
});

test("collects declarations from a tracked Markdown path longer than a Windows command line can carry", async (t) => {
    const { cwd, commit } = await checkout(t, { "first.md": "- **PLAN-1** A declaration.\n" });
    const git = (args: string[], input?: string) => execFileSync("git", args, { cwd, input, encoding: "utf8" }).trim();
    const first = git(["ls-tree", commit]);
    const leaf = `${"x".repeat(57)}.md`;
    const directory = "z".repeat(254);
    // Write only Git objects: this 32,700-character path need not fit on the checkout filesystem.
    let tree = git(["mktree"], first.replace("first.md", leaf) + "\n");
    for (let depth = 1; depth < 128; depth++) {
        tree = git(["mktree"], `040000 tree ${tree}\t${directory}\n`);
    }
    tree = git(["mktree"], `${first}\n040000 tree ${tree}\t${directory}\n`);
    const checkedCommit = git([
        "-c",
        "user.name=Validation test",
        "-c",
        "user.email=test@example.com",
        "commit-tree",
        tree,
        "-m",
        "Candidate with long Markdown path",
    ]);
    const evidence = await collectScenarioEvidence({
        cwd,
        commit: checkedCommit,
        suitePassed: true,
        claimed: claims("PLAN-1"),
    });
    assert.deepEqual(evidence.duplicateDeclarations, [
        { id: "PLAN-1", paths: ["first.md", `${directory}/`.repeat(128) + leaf] },
    ]);
});

test("rejects report paths outside the execution checkout", async (t) => {
    const repo = await checkout(t, { "spec.ts": "test('PLAN-1: label');\n" });
    const outside = await mkdtemp(join(tmpdir(), "runwield-outside-"));
    t.after(() => rm(outside, { recursive: true, force: true }));
    const external = join(outside, "results.xml");
    await writeFile(external, '<testsuite><testcase name="PLAN-1: wrong checkout" /></testsuite>');
    await symlink(external, join(repo.cwd, "linked.xml"));
    for (const resultsPath of [external, "../results.xml", "linked.xml"]) {
        const result = await collectScenarioEvidence({ ...repo, claimed: claims("PLAN-1"), resultsPath, runStartedAt });
        assert.equal(result.resultsSource, "none");
        assert.equal(result.rows[0]?.result, "tagged; suite passed");
        assert.match(
            result.diagnostics?.join("\n") ?? "",
            /test_results_path must name a relative path inside the checkout/,
        );
    }
});
