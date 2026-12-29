import assert from "node:assert/strict";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { defineGitFixture, git } from "../git-test-fixture.ts";

export const inheritedReviewPath = "snapshots/big.snap";
export const inheritedReviewRename = { path: "new name.txt", sourcePath: "old name.txt" };
export const requiredReviewPaths = ["shared.ts", "feature.ts", "main-only.ts"];
export const inheritedReviewComparison = {
    baseRef: "refs/heads/feature-base",
    landedRef: "refs/remotes/origin/main",
    head: { kind: "worktree" as const },
};

export const inheritedReviewFixture = defineGitFixture(async (cwd) => {
    const write = (path: string, text: string) => writeFile(join(cwd, path), text);
    await mkdir(join(cwd, "snapshots"));
    await write(inheritedReviewPath, "deterministic snapshot text\n".repeat(80_000));
    await write(inheritedReviewRename.sourcePath, "An unchanged file that main renames.\n");
    await write("shared.ts", "export const shared = 'base';\n");
    await write("feature.ts", "export const feature = 'base';\n");
    await git(cwd, ["add", "."]);
    await git(cwd, ["commit", "-m", "Common base"]);
    await git(cwd, ["branch", "feature"]);

    await rm(join(cwd, inheritedReviewPath));
    await git(cwd, ["mv", inheritedReviewRename.sourcePath, inheritedReviewRename.path]);
    await write("shared.ts", "export const shared = 'main';\n");
    await write("main-only.ts", "export const imported = 'main';\n");
    await git(cwd, ["add", "-A"]);
    await git(cwd, ["commit", "-m", "Default branch changes"]);
    await git(cwd, ["update-ref", inheritedReviewComparison.landedRef, "main"]);

    await git(cwd, ["switch", "feature"]);
    await write("shared.ts", "export const shared = 'feature';\n");
    await git(cwd, ["commit", "-am", "Feature branch changes"]);
    await git(cwd, ["branch", "feature-base"]);
    await assert.rejects(git(cwd, ["merge", "--no-edit", "main"]), /CONFLICT|merge failed/i);
    assert.equal(await git(cwd, ["diff", "--name-only", "--diff-filter=U"]), "shared.ts");
    await write("shared.ts", "export const shared = 'resolved';\n");
    await git(cwd, ["add", "shared.ts"]);
    await git(cwd, ["commit", "-m", "Merge main and resolve the conflict"]);
    await write("feature.ts", "export const feature = 'post-merge commit';\n");
    await git(cwd, ["commit", "-am", "Edit feature after merge"]);
    await write("main-only.ts", "export const imported = 'post-merge worktree edit';\n");
});
