import assert from "node:assert/strict";
import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { captureReviewCandidate, diffTrees, getWorktreeReviewDiff } from "@runwield/projects";
import { captureScriptProcess } from "../../scripts/script-process.ts";
import {
    inheritedReviewComparison,
    inheritedReviewFixture,
    inheritedReviewPath,
    inheritedReviewRename,
} from "../../test-support/fixtures/inherited-review.ts";
import { configureFixtureIdentity, defineGitFixture, git } from "../../test-support/git-test-fixture.ts";
import { parseDiffFiles, readReviewDiff } from "./review-diff.ts";
import { createLedger } from "./state.ts";
import { validateReviewerResponse } from "./validation-semantic.ts";

test("CORE-REV-10: captureReviewCandidate marks only unchanged imports from the default branch as inherited", async (t) => {
    const cwd = await inheritedReviewFixture.checkout();
    t.after(() => rm(cwd, { recursive: true, force: true }));
    const review = await captureReviewCandidate(cwd, inheritedReviewComparison);
    assert.equal(review.ancestor, await git(cwd, ["rev-parse", "feature-base"]));
    const parent = await git(cwd, ["rev-parse", "main"]);
    assert.deepEqual(review.inherited, [
        { ...inheritedReviewRename, parent },
        { path: inheritedReviewPath, sourcePath: inheritedReviewPath, parent },
    ]);
    const snapshot = parseDiffFiles(review.diff).find(({ path }) => path === inheritedReviewPath);
    assert.equal(snapshot?.changeType, "deleted");
    assert.equal(snapshot.hunkLines.removed, 80_000);
    assert.ok(snapshot.byteLength > 2 * 1024 * 1024);
    assert.ok(review.diff === (await diffTrees(cwd, review.ancestor, review.tree)), "The full patch changed");
});

test("R1-1 / CORE-REV-11: a header-like string does not hide required post-merge edits", async (t) => {
    const cwd = await inheritedReviewFixture.checkout();
    t.after(() => rm(cwd, { recursive: true, force: true }));
    const embeddedHeader = `diff --git a/${inheritedReviewPath} b/${inheritedReviewPath}`;
    await writeFile(join(cwd, "feature.ts"), `prefix\r${embeddedHeader}\nmore edits\n`);

    const review = await captureReviewCandidate(cwd, inheritedReviewComparison);
    assert.deepEqual(
        review.inherited.map(({ path }) => path),
        [inheritedReviewRename.path, inheritedReviewPath],
    );
    const show = readReviewDiff(
        { full: review.diff, inherited: review.inherited },
        { command: "show", path: "feature.ts" },
    );
    assert.ok(show.text.includes(`+prefix\r${embeddedHeader}\n+more edits\n`));
});

const submodulePath = "z module";
const submoduleFixture = defineGitFixture(async (cwd) => {
    const moduleDir = join(cwd, submodulePath);
    await git(cwd, ["init", submodulePath]);
    await configureFixtureIdentity(moduleDir);
    await writeFile(join(moduleDir, "tracked.txt"), "Before the merge\n");
    await git(moduleDir, ["add", "tracked.txt"]);
    await git(moduleDir, ["commit", "-m", "First submodule revision"]);
    await git(cwd, ["add", submodulePath]);
    await git(cwd, ["commit", "-m", "Track the submodule"]);
    await git(cwd, ["branch", "feature"]);
    await writeFile(join(cwd, "a.txt"), "Imported from main\n");
    await writeFile(join(cwd, "zz.txt"), "Also imported from main\n");
    await git(cwd, ["add", "a.txt", "zz.txt"]);
    await git(cwd, ["commit", "-m", "Default branch change"]);
    await git(cwd, ["switch", "feature"]);
    await git(cwd, ["branch", "feature-base"]);
    await git(cwd, ["merge", "--no-ff", "--no-edit", "main"]);
    await writeFile(join(moduleDir, "tracked.txt"), "After the merge\n");
    await git(moduleDir, ["commit", "-am", "Update the tracked file"]);
    await git(cwd, ["commit", "-am", "Update the submodule after the merge"]);
});

for (const format of ["log", "diff"]) {
    test(`R3-5 / R2-3 / CORE-REV-11: preserve the submodule ${format} patch and require the post-merge update`, async (t) => {
        const cwd = await submoduleFixture.checkout();
        t.after(() => rm(cwd, { recursive: true, force: true }));
        await git(cwd, ["config", "diff.submodule", format]);
        const gitPatch = async (base: string, head: string) => {
            const { code, stdout, stderr } = await captureScriptProcess("git", {
                cwd,
                args: ["diff", base, head, "--"],
            });
            assert.equal(code, 0, new TextDecoder().decode(stderr));
            return new TextDecoder().decode(stdout);
        };
        const expectedFull = await gitPatch("feature-base", "HEAD");
        const expectedRepair = await gitPatch("HEAD^", "HEAD");
        assert.ok(expectedRepair.startsWith(`Submodule ${submodulePath} `));
        assert.ok(expectedRepair.includes(format === "log" ? "  > Update the tracked file\n" : "+After the merge\n"));

        const review = await captureReviewCandidate(cwd, {
            ...inheritedReviewComparison,
            landedRef: "refs/heads/main",
            head: { kind: "ref", ref: "HEAD" },
        });
        assert.equal(review.diff, expectedFull);
        assert.equal(await getWorktreeReviewDiff(cwd, "feature-base"), expectedFull);
        const repairDiff = await diffTrees(cwd, "HEAD^", review.tree);
        assert.equal(repairDiff, expectedRepair);
        assert.deepEqual(
            review.inherited.map(({ path }) => path),
            ["a.txt", "zz.txt"],
        );
        const rewindPatch = await gitPatch("HEAD", "HEAD^");
        assert.ok(rewindPatch.includes(" (rewind):\n"));
        assert.deepEqual(
            parseDiffFiles(rewindPatch).map(({ path, text }) => [path, text]),
            [[submodulePath, rewindPatch]],
        );

        const identity = {
            attemptId: "attempt",
            generation: "round-1",
            semanticRound: 1,
            reviewMode: "discovery" as const,
            correctionCount: 0,
            diffHash: "candidate",
        };
        const verdict = { kind: "reviewer" as const, identity, outcome: { approved: true } };
        for (const scope of ["full", "repair"] as const) {
            const request = {
                kind: "reviewer" as const,
                identity,
                prompt: "",
                cwd,
                reviewMode: "discovery" as const,
                requiredScope: scope,
                fullDiff: review.diff,
                repairDiff,
                inherited: review.inherited,
            };
            const ledger = createLedger();
            assert.throws(
                () => validateReviewerResponse(request, { ...verdict, coverage: [] }, ledger),
                new RegExp(`z module \\(${scope}\\), unread bytes`),
            );
            const show = readReviewDiff(
                { full: review.diff, repair: repairDiff, inherited: review.inherited },
                { command: "show", scope, path: submodulePath },
            );
            assert.ok(show.text.includes(expectedRepair));
            assert.ok(show.coverage);
            assert.equal(
                validateReviewerResponse(request, { ...verdict, coverage: [show.coverage] }, ledger)?.approved,
                true,
            );
        }
    });
}

test("R4-6 / R3-5 / CORE-REV-10: ignored submodule updates stay out of the patch without making imports required", async (t) => {
    const cwd = await submoduleFixture.checkout();
    t.after(() => rm(cwd, { recursive: true, force: true }));
    await git(cwd, ["config", "diff.ignoreSubmodules", "all"]);
    const repairDiff = await diffTrees(cwd, "HEAD^", "HEAD");
    assert.equal(repairDiff, "");

    const review = await captureReviewCandidate(cwd, {
        ...inheritedReviewComparison,
        landedRef: "refs/heads/main",
        head: { kind: "ref", ref: "HEAD" },
    });
    assert.equal(review.diff, await diffTrees(cwd, "feature-base", "main"));
    assert.deepEqual(
        parseDiffFiles(review.diff).map(({ path }) => path),
        ["a.txt", "zz.txt"],
    );
    const identity = {
        attemptId: "attempt",
        generation: "round-1",
        semanticRound: 1,
        reviewMode: "discovery" as const,
        correctionCount: 0,
        diffHash: "candidate",
    };
    const request = {
        kind: "reviewer" as const,
        identity,
        prompt: "",
        cwd,
        reviewMode: "discovery" as const,
        requiredScope: "full" as const,
        fullDiff: review.diff,
        repairDiff,
        inherited: review.inherited,
    };
    const verdict = { kind: "reviewer" as const, identity, outcome: { approved: true }, coverage: [] };
    assert.equal(validateReviewerResponse(request, verdict, createLedger())?.approved, true);
});

test("CORE-REV-12: captureReviewCandidate leaves merged changes required when the parent is not on the default branch", async (t) => {
    const cwd = await inheritedReviewFixture.checkout();
    t.after(() => rm(cwd, { recursive: true, force: true }));
    const expected = await captureReviewCandidate(cwd, inheritedReviewComparison);
    for (const landedRef of [
        inheritedReviewComparison.baseRef,
        undefined,
        "refs/remotes/origin/missing",
        "feature-base:shared.ts", // A real blob, but Git cannot resolve it to a commit.
    ]) {
        const review = await captureReviewCandidate(cwd, { ...inheritedReviewComparison, landedRef });
        assert.deepEqual(review.inherited, [], `Expected no proof for ${landedRef ?? "an absent ref"}`);
        assert.ok(review.diff === expected.diff, `The full patch changed for ${landedRef}`);
    }
});

test("CORE-REV-12: captureReviewCandidate returns no inherited changes for a non-merge branch", async (t) => {
    const cwd = await inheritedReviewFixture.checkout();
    t.after(() => rm(cwd, { recursive: true, force: true }));
    const review = await captureReviewCandidate(cwd, {
        baseRef: "refs/heads/main",
        landedRef: inheritedReviewComparison.landedRef,
        head: { kind: "ref", ref: "feature-base" },
    });
    assert.deepEqual(review.inherited, []);
    assert.deepEqual(
        parseDiffFiles(review.diff).map(({ path }) => path),
        ["shared.ts"],
    );
    assert.equal(review.diff, await diffTrees(cwd, review.ancestor, review.tree));
});
