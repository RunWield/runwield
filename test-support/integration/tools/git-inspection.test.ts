import { deepStrictEqual, equal, match, ok } from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Value } from "typebox/value";
import { toolRegistry } from "@runwield/tools";
import { test } from "node:test";
import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { createGitDiffTool } from "@runwield/session-runtime/host/native-tools/git-diff";
import { createGitStatusTool } from "@runwield/session-runtime/host/native-tools/git-status";

function git(cwd: string, args: string[]): string {
    const proc = Bun.spawnSync(["git", ...args], { cwd });
    if (proc.exitCode !== 0) {
        throw new Error(`git ${args.join(" ")} failed: ${proc.stderr.toString()}`);
    }
    return proc.stdout.toString();
}

function initRepo(cwd: string): void {
    git(cwd, ["init", "-b", "main"]);
    git(cwd, ["config", "user.email", "test@example.com"]);
    git(cwd, ["config", "user.name", "Test User"]);
}

function runStatus(cwd: string, params: Parameters<ReturnType<typeof createGitStatusTool>["execute"]>[1]) {
    return createGitStatusTool({ cwd }).execute("call", params, undefined, undefined, {} as ExtensionToolContext);
}

function runDiff(cwd: string, params: Parameters<ReturnType<typeof createGitDiffTool>["execute"]>[1]) {
    return createGitDiffTool({ cwd }).execute("call", params, undefined, undefined, {} as ExtensionToolContext);
}

test("CORE-GIT-1: git_status reports upstream counts, active merge conflict, grouped changes, path filter, and untracked cap", async () => {
    const root = await mkdtemp(join(tmpdir(), "runwield-git-status-"));
    const remote = join(root, "origin.git");
    const repo = join(root, "repo");
    try {
        git(root, ["init", "--bare", "-b", "main", remote]);
        git(root, ["clone", remote, repo]);
        git(repo, ["config", "user.email", "test@example.com"]);
        git(repo, ["config", "user.name", "Test User"]);
        await writeFile(join(repo, "shared.txt"), "base\n");
        await writeFile(join(repo, "tracked.txt"), "one\n");
        git(repo, ["add", "."]);
        git(repo, ["commit", "-m", "initial"]);
        git(repo, ["push", "-u", "origin", "main"]);

        git(repo, ["checkout", "-b", "feature"]);
        await writeFile(join(repo, "shared.txt"), "feature\n");
        git(repo, ["commit", "-am", "feature change"]);

        git(repo, ["checkout", "main"]);
        await writeFile(join(repo, "shared.txt"), "main\n");
        git(repo, ["commit", "-am", "main change"]);

        const mergeProc = Bun.spawnSync(["git", "merge", "feature"], { cwd: repo });
        equal(mergeProc.exitCode !== 0, true);

        await writeFile(join(repo, "tracked.txt"), "one\ntwo\n");
        await writeFile(join(repo, "staged.txt"), "staged\n");
        git(repo, ["add", "staged.txt"]);
        await writeFile(join(repo, "u1.txt"), "u1");
        await writeFile(join(repo, "u2.txt"), "u2");
        await writeFile(join(repo, "u3.txt"), "u3");

        const result = await runStatus(repo, { maxUntracked: 2 });
        equal(result.isError, undefined);
        const payload = JSON.parse(result.content[0].type === "text" ? result.content[0].text : "");
        ok(Value.Check(toolRegistry.get("git_status").definition.outputSchema, result.structuredContent));
        deepStrictEqual(result.structuredContent, payload);
        equal(payload.branch, "main");
        equal(payload.upstream, "origin/main");
        equal(payload.ahead, 1);
        equal(payload.behind, 0);
        equal(payload.operation, "merge");
        equal(payload.clean, false);
        deepStrictEqual(payload.conflicted, ["shared.txt"]);
        deepStrictEqual(payload.staged, [{ path: "staged.txt", status: "A" }]);
        deepStrictEqual(payload.unstaged, [{ path: "tracked.txt", status: "M" }]);
        equal(payload.untrackedTotal, 3);
        equal(payload.untracked.length, 2);
        equal(payload.untrackedTruncated, true);

        const filtered = await runStatus(repo, { path: "tracked.txt", includeUntracked: false });
        const filteredPayload = JSON.parse(filtered.content[0].type === "text" ? filtered.content[0].text : "");
        deepStrictEqual(filteredPayload.unstaged, [{ path: "tracked.txt", status: "M" }]);
        deepStrictEqual(filteredPayload.staged, []);
        deepStrictEqual(filteredPayload.untracked, []);
        equal(filteredPayload.untrackedTotal, 0);
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

test("CORE-GIT-2: git_diff summary covers unstaged, staged, range, binary, rename, and unborn HEAD", async () => {
    const repo = await mkdtemp(join(tmpdir(), "runwield-git-diff-summary-"));
    try {
        initRepo(repo);
        await writeFile(join(repo, "first.txt"), "alpha\nbeta\n");
        git(repo, ["add", "first.txt"]);

        const unborn = await runDiff(repo, { scope: "all" });
        equal(unborn.isError, undefined);
        const unbornPayload = JSON.parse(unborn.content[0].type === "text" ? unborn.content[0].text : "");
        deepStrictEqual(unbornPayload.files, [
            { path: "first.txt", status: "added", added: 2, deleted: 0, binary: false },
        ]);
        deepStrictEqual(unbornPayload.totals, { files: 1, added: 2, deleted: 0, binaryFiles: 0 });

        git(repo, ["commit", "-m", "base"]);
        const baseSha = git(repo, ["rev-parse", "HEAD"]).trim();

        await writeFile(join(repo, "first.txt"), "alpha\nbeta\ngamma\n");
        const unstaged = await runDiff(repo, { scope: "unstaged" });
        const unstagedPayload = JSON.parse(unstaged.content[0].type === "text" ? unstaged.content[0].text : "");
        ok(Value.Check(toolRegistry.get("git_diff").definition.outputSchema, unstaged.structuredContent));
        deepStrictEqual(unstaged.structuredContent, { mode: "summary", ...unstagedPayload });
        deepStrictEqual(unstagedPayload.totals, { files: 1, added: 1, deleted: 0, binaryFiles: 0 });

        git(repo, ["add", "first.txt"]);
        git(repo, ["mv", "first.txt", "renamed.txt"]);
        await writeFile(join(repo, "img.bin"), new Uint8Array([0, 1, 2, 3, 255, 0, 4]));
        git(repo, ["add", "img.bin"]);

        const staged = await runDiff(repo, { scope: "staged" });
        const stagedPayload = JSON.parse(staged.content[0].type === "text" ? staged.content[0].text : "");
        const renamed = stagedPayload.files.find((f: { path: string }) => f.path === "renamed.txt");
        const binary = stagedPayload.files.find((f: { path: string }) => f.path === "img.bin");
        equal(renamed.status, "renamed");
        equal(renamed.oldPath, "first.txt");
        equal(renamed.added, 1);
        equal(renamed.deleted, 0);
        equal(binary.binary, true);
        equal(binary.added, null);
        equal(binary.deleted, null);
        equal(stagedPayload.totals.binaryFiles, 1);

        git(repo, ["commit", "-m", "rename and binary"]);
        const range = await runDiff(repo, { scope: "range", target: `${baseSha}..HEAD` });
        const rangePayload = JSON.parse(range.content[0].type === "text" ? range.content[0].text : "");
        equal(rangePayload.scope, "range");
        equal(rangePayload.target, `${baseSha}..HEAD`);
        equal(rangePayload.totals.files, 2);
        equal(rangePayload.totals.binaryFiles, 1);
    } finally {
        await rm(repo, { recursive: true, force: true });
    }
});

test("CORE-GIT-3: git_diff patch uses deterministic flags, skips bun.lock by default, supports overrides, and pages by byte offset", async () => {
    const repo = await mkdtemp(join(tmpdir(), "runwield-git-diff-patch-"));
    try {
        initRepo(repo);
        git(repo, ["config", "diff.noprefix", "true"]);
        git(repo, ["config", "color.diff", "always"]);
        git(repo, ["config", "diff.external", "/bin/false"]);

        await writeFile(join(repo, "bun.lock"), "lock v1\n");
        await writeFile(join(repo, "a.txt"), "start\n");
        await writeFile(join(repo, "b.txt"), "start\n");
        git(repo, ["add", "."]);
        git(repo, ["commit", "-m", "base"]);

        await writeFile(join(repo, "bun.lock"), "lock v2\n");
        await writeFile(join(repo, "a.txt"), `start\n${"line-a\n".repeat(40)}`);
        await writeFile(join(repo, "b.txt"), "start\nline-b\n");

        const page1 = await runDiff(repo, { mode: "patch", maxBytes: 256 });
        equal(page1.isError, undefined);
        const text1 = page1.content[0].type === "text" ? page1.content[0].text : "";
        const page = page1.structuredContent;
        ok(Value.Check(toolRegistry.get("git_diff").definition.outputSchema, page));
        ok(page.mode === "patch");
        match(page.patch, /^diff --git a\/a\.txt b\/a\.txt/);
        deepStrictEqual(page.skippedGenerated, ["bun.lock"]);
        equal(page.nextOffsetBytes, page1.details.nextOffsetBytes);
        match(text1, /diff --git a\/a\.txt b\/a\.txt/);
        match(text1, /Skipped 1 generated file\(s\): bun\.lock/);
        equal(text1.includes("\x1b["), false);
        equal(page1.details.truncated, true);
        ok(page1.details.nextOffsetBytes && page1.details.nextOffsetBytes > 0);
        ok(page1.details.omittedFiles?.includes("b.txt"));

        const withLock = await runDiff(repo, { mode: "patch", paths: ["bun.lock"] });
        const lockText = withLock.content[0].type === "text" ? withLock.content[0].text : "";
        match(lockText, /diff --git a\/bun\.lock b\/bun\.lock/);
        match(lockText, /\+lock v2/);

        const withInclude = await runDiff(repo, { mode: "patch", includeGenerated: true, exclude: ["a.txt"] });
        const includeText = withInclude.content[0].type === "text" ? withInclude.content[0].text : "";
        match(includeText, /diff --git a\/bun\.lock b\/bun\.lock/);
        match(includeText, /Excluded 1 file\(s\): a\.txt/);
        equal(includeText.includes("diff --git a/a.txt b/a.txt"), false);
    } finally {
        await rm(repo, { recursive: true, force: true });
    }
});

test("CORE-GIT-4: git_status and git_diff return isError on non-Git dirs, unknown revisions, and option-like inputs", async () => {
    const nonGit = await mkdtemp(join(tmpdir(), "runwield-non-git-"));
    const repo = await mkdtemp(join(tmpdir(), "runwield-git-errors-"));
    try {
        equal((await runStatus(nonGit, {})).isError, true);
        equal((await runDiff(nonGit, {})).isError, true);

        initRepo(repo);
        await writeFile(join(repo, "file.txt"), "hello\n");
        git(repo, ["add", "file.txt"]);
        git(repo, ["commit", "-m", "init"]);

        const badRev = await runDiff(repo, { scope: "range", target: "does-not-exist..HEAD" });
        equal(badRev.isError, true);
        match(badRev.content[0].type === "text" ? badRev.content[0].text : "", /revision|ambiguous|unknown/i);

        const badOpt = await runDiff(repo, { scope: "range", target: "--output=/tmp/should-not-exist" });
        equal(badOpt.isError, true);
        match(badOpt.content[0].type === "text" ? badOpt.content[0].text : "", /must not start with '-'/);

        const badStatusOpt = await runStatus(repo, { path: "--short" });
        equal(badStatusOpt.isError, true);
        equal(badStatusOpt.structuredContent, undefined);
        equal(badOpt.structuredContent, undefined);
        match(badStatusOpt.content[0].type === "text" ? badStatusOpt.content[0].text : "", /must not start with '-'/);
    } finally {
        await rm(nonGit, { recursive: true, force: true });
        await rm(repo, { recursive: true, force: true });
    }
});

test("CORE-GIT-6: git_status and git_diff inspect the Session linked Worktree cwd instead of process.cwd()", async () => {
    const root = await mkdtemp(join(tmpdir(), "runwield-git-worktree-"));
    const mainRepo = join(root, "main");
    const worktree = join(root, "wt");
    try {
        git(root, ["init", "-b", "main", mainRepo]);
        git(mainRepo, ["config", "user.email", "test@example.com"]);
        git(mainRepo, ["config", "user.name", "Test User"]);
        await writeFile(join(mainRepo, "base.txt"), "base\n");
        git(mainRepo, ["add", "base.txt"]);
        git(mainRepo, ["commit", "-m", "base"]);

        git(mainRepo, ["worktree", "add", "-b", "wt-branch", worktree]);
        await writeFile(join(worktree, "wt-only.txt"), "worktree change\n");
        await writeFile(join(worktree, "base.txt"), "base\nwt line\n");

        const status = await runStatus(worktree, {});
        equal(status.isError, undefined);
        const statusPayload = JSON.parse(status.content[0].type === "text" ? status.content[0].text : "");
        equal(statusPayload.branch, "wt-branch");
        deepStrictEqual(statusPayload.untracked, ["wt-only.txt"]);
        deepStrictEqual(statusPayload.unstaged, [{ path: "base.txt", status: "M" }]);

        const diff = await runDiff(worktree, { scope: "unstaged" });
        equal(diff.isError, undefined);
        const diffPayload = JSON.parse(diff.content[0].type === "text" ? diff.content[0].text : "");
        deepStrictEqual(diffPayload.files, [
            { path: "base.txt", status: "modified", added: 1, deleted: 0, binary: false },
        ]);
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});
