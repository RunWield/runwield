import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import { test } from "node:test";
import { captureReviewCandidate, diffTrees } from "@runwield/projects";
import {
    inheritedReviewComparison,
    inheritedReviewFixture,
    inheritedReviewPath,
    inheritedReviewRename,
} from "../../test-support/fixtures/inherited-review.ts";
import { git } from "../../test-support/git-test-fixture.ts";
import { parseDiffFiles } from "./review-diff.ts";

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
