import { rm as fsRm, writeFile as fsWriteFile } from "node:fs/promises";
import { test } from "node:test";
import { equal, match, notEqual } from "node:assert/strict";
import { createGitPort } from "@runwield/project-runtime/git-port";
import { defineGitFixture, git } from "../../test-support/git-test-fixture.ts";

// main, plus a side branch carrying work that never reached it.
const repo = defineGitFixture(async (repoPath) => {
    await fsWriteFile(`${repoPath}/file.txt`, "base\n");
    await git(repoPath, ["add", "."]);
    await git(repoPath, ["commit", "-m", "base"]);
    await git(repoPath, ["checkout", "-b", "side"]);
    await fsWriteFile(`${repoPath}/file.txt`, "side\n");
    await git(repoPath, ["commit", "-am", "side work"]);
    await git(repoPath, ["checkout", "main"]);
});

test("GitPort.isAncestor answers Git's reachability question in the right direction", async () => {
    const cwd = await repo.checkout();
    try {
        const port = createGitPort();
        const mainHead = await git(cwd, ["rev-parse", "main"]);
        const sideHead = await git(cwd, ["rev-parse", "side"]);

        // main's commit is reachable from side (side was branched from it).
        equal(await port.isAncestor(cwd, mainHead, "side"), true);
        // side's commit never reached main. Reversing the arguments would flip both of
        // these, which is exactly the mistake a fake cannot catch.
        equal(await port.isAncestor(cwd, sideHead, "main"), false);
    } finally {
        await fsRm(cwd, { recursive: true }).catch(() => {});
    }
});

test("GitPort.branchHead resolves a local branch to its commit", async () => {
    const cwd = await repo.checkout();
    try {
        const port = createGitPort();
        equal(await port.branchHead(cwd, "main"), await git(cwd, ["rev-parse", "main"]));
        equal(await port.branchHead(cwd, "side"), await git(cwd, ["rev-parse", "side"]));
    } finally {
        await fsRm(cwd, { recursive: true }).catch(() => {});
    }
});

test("GitPort.captureTree includes untracked work and diffAgainstTree reports it", async () => {
    const cwd = await repo.checkout();
    try {
        const port = createGitPort();
        const baseline = await port.captureTree(cwd);
        await fsWriteFile(`${cwd}/added.txt`, "new work\n");

        const diff = await port.diffAgainstTree(cwd, baseline);
        match(diff, /added\.txt/);
        match(diff, /^\+new work$/m);

        const after = await port.captureTree(cwd);
        notEqual(after, baseline);
        equal(await port.diffTrees(cwd, baseline, after), diff);
        equal(await port.diffAgainstTree(cwd, after), "");
    } finally {
        await fsRm(cwd, { recursive: true }).catch(() => {});
    }
});
