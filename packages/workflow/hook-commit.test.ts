import assert from "node:assert/strict";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { defineCommittedGitFixture, git } from "../../test-support/git-test-fixture.ts";
import {
    commitThroughHooks,
    HookRejected,
    mergeTree,
    resumeHookCommitFold,
    type HookCommitFold,
} from "./hook-commit.ts";

const repository = defineCommittedGitFixture({ "source.txt": "original\n", ".gitignore": "ignored-*\n" });

async function fixture(t: TestContext) {
    const cwd = await repository.checkout();
    t.after(() => rm(cwd, { recursive: true, force: true }));
    const hooks = join(cwd, ".git", "fixture-hooks");
    await mkdir(hooks);
    await git(cwd, ["config", "core.hooksPath", hooks]);
    const hook = (name: string, body: string) =>
        writeFile(join(hooks, name), `#!/bin/sh\nset -eu\n${body}\n`, { mode: 0o755 });
    return { cwd, hook };
}

test("a re-staging hook records each adjusted path in sorted order", async (t) => {
    const { cwd, hook } = await fixture(t);
    await writeFile(join(cwd, "source.txt"), "staged\n");
    await git(cwd, ["add", "source.txt"]);
    const expectedTree = await git(cwd, ["write-tree"]);
    await hook(
        "pre-commit",
        `printf 'formatted\\n' > source.txt
        printf 'new\\n' > 'a path.txt'
        git add source.txt 'a path.txt'`,
    );
    const { commit, adjustment } = await commitThroughHooks(cwd, "repair_seal", expectedTree, [
        "commit",
        "-m",
        "Change",
    ]);
    assert.equal(await git(cwd, ["show", `${commit}:source.txt`]), "formatted");
    assert.deepEqual(adjustment, {
        site: "repair_seal",
        files: ["a path.txt", "source.txt"],
        expectedTree,
        committedTree: await git(cwd, ["rev-parse", "HEAD^{tree}"]),
    });
});

test("a fold includes unstaged hook edits and keeps both merge parents and the hook's message", async (t) => {
    const { cwd, hook } = await fixture(t);
    await git(cwd, ["switch", "-c", "source"]);
    await writeFile(join(cwd, "source.txt"), "implementation\n");
    await git(cwd, ["commit", "-am", "Implementation"]);
    const source = await git(cwd, ["rev-parse", "HEAD"]);
    await git(cwd, ["switch", "main"]);
    await git(cwd, ["commit", "--allow-empty", "-m", "Advance landing"]);
    const target = await git(cwd, ["rev-parse", "HEAD"]);
    await git(cwd, ["merge", "--no-commit", "source"]);
    const expectedTree = await git(cwd, ["write-tree"]);
    await hook(
        "pre-commit",
        `printf '1\\n' >> ignored-counter
        printf 'ignored\\n' > ignored-output
        printf 'formatted\\n' > source.txt
        printf 'added\\n' > new.txt`,
    );
    await hook("commit-msg", `printf 'Hook subject\\n\\nHook body.\\n' > "$1"`);
    const { commit, adjustment } = await commitThroughHooks(cwd, "repair_seal", expectedTree, ["commit", "--no-edit"]);
    assert.equal(await git(cwd, ["rev-parse", "HEAD"]), commit);
    assert.equal(await git(cwd, ["show", "-s", "--format=%P", commit]), `${target} ${source}`);
    assert.equal(await git(cwd, ["show", "-s", "--format=%B", commit]), "Hook subject\n\nHook body.");
    assert.equal(await git(cwd, ["show", `${commit}:source.txt`]), "formatted");
    assert.equal(await git(cwd, ["show", `${commit}:new.txt`]), "added");
    assert.equal(await git(cwd, ["ls-tree", "--name-only", commit, "ignored-counter", "ignored-output"]), "");
    assert.equal(await readFile(join(cwd, "ignored-counter"), "utf8"), "1\n");
    assert.equal(await git(cwd, ["status", "--porcelain", "--untracked-files=all"]), "");
    assert.deepEqual(adjustment?.files, ["new.txt", "source.txt"]);
});

test("a rejecting hook returns its output while an ordinary Git failure keeps its own error", async (t) => {
    const { cwd, hook } = await fixture(t);
    const expectedTree = await git(cwd, ["write-tree"]);
    const head = await git(cwd, ["rev-parse", "HEAD"]);
    const commit = (...args: string[]) => commitThroughHooks(cwd, "repair_seal", expectedTree, ["commit", ...args]);
    await hook("pre-commit", `printf 'hook stdout\\n'; printf 'hook stderr\\n' >&2; exit 7`);
    await assert.rejects(commit("--allow-empty", "-m", "Rejected"), (error: Error) => {
        assert.ok(error instanceof HookRejected);
        assert.equal(error.output, "hook stdout\nhook stderr");
        return true;
    });
    await assert.rejects(commit("--not-a-git-option"), (error: Error) => {
        assert.ok(!(error instanceof HookRejected));
        assert.match(error.message, /not-a-git-option/);
        return true;
    });
    assert.equal(await git(cwd, ["rev-parse", "HEAD"]), head);
});

test("an unchanged hook commit returns no adjustment", async (t) => {
    const { cwd, hook } = await fixture(t);
    await hook("pre-commit", "touch ignored-proof");
    const expectedTree = await git(cwd, ["write-tree"]);
    const result = await commitThroughHooks(cwd, "repair_seal", expectedTree, [
        "commit",
        "--allow-empty",
        "-m",
        "Seal",
    ]);
    assert.deepEqual(result, { commit: await git(cwd, ["rev-parse", "HEAD"]) });
    assert.equal(await readFile(join(cwd, "ignored-proof"), "utf8"), "");
});

for (const site of [
    "implementation_checkpoint",
    "repair_seal",
    "repair_reintegration",
    "source_seal",
    "staging_merge",
] as const) {
    test(`CORE-PUB-24: the ${site} fold refuses to replace a moved HEAD and resumes without running the hook`, async (t) => {
        const { cwd, hook } = await fixture(t);
        const original = await git(cwd, ["rev-parse", "HEAD"]);
        const expectedTree = await git(cwd, ["write-tree"]);
        await hook("pre-commit", `printf '1\\n' >> ignored-counter; printf 'hook edit\\n' > source.txt`);
        const saved: { fold?: HookCommitFold } = {};
        await assert.rejects(
            commitThroughHooks(cwd, site, expectedTree, ["commit", "--allow-empty", "-m", "Seal"], {
                async beforeFold(fold) {
                    saved.fold = fold;
                    await git(cwd, ["update-ref", "HEAD", original, fold.commit]);
                },
            }),
            /cannot lock ref 'HEAD'/,
        );
        assert.equal(await git(cwd, ["rev-parse", "HEAD"]), original);
        assert.equal(await git(cwd, ["show", ":source.txt"]), "hook edit");
        assert.ok(saved.fold);
        await git(cwd, ["update-ref", "HEAD", saved.fold.commit, original]);
        const resumed = await resumeHookCommitFold(cwd, saved.fold, saved.fold.commit);
        assert.equal(resumed.adjustment?.site, site);
        assert.equal(await git(cwd, ["show", `${resumed.commit}:source.txt`]), "hook edit");
        assert.deepEqual(await resumeHookCommitFold(cwd, saved.fold, resumed.commit), resumed);
        assert.equal(await readFile(join(cwd, "ignored-counter"), "utf8"), "1\n");
    });
}

test("mergeTree returns the clean merge tree, handles fast-forwards, and distinguishes conflicts", async (t) => {
    const { cwd } = await fixture(t);
    const base = await git(cwd, ["rev-parse", "HEAD"]);
    await git(cwd, ["switch", "-c", "source"]);
    await writeFile(join(cwd, "source.txt"), "source change\n");
    await git(cwd, ["commit", "-am", "Source"]);
    const source = await git(cwd, ["rev-parse", "HEAD"]);
    assert.equal(await mergeTree(cwd, base, source), await git(cwd, ["rev-parse", `${source}^{tree}`]));
    await git(cwd, ["switch", "main"]);
    await writeFile(join(cwd, "landing.txt"), "landing change\n");
    await git(cwd, ["add", "landing.txt"]);
    await git(cwd, ["commit", "-m", "Landing"]);
    const landing = await git(cwd, ["rev-parse", "HEAD"]);
    const baseline = await mergeTree(cwd, landing, source);
    await git(cwd, ["merge", "--no-commit", "source"]);
    assert.equal(baseline, await git(cwd, ["write-tree"]));
    await git(cwd, ["merge", "--abort"]);
    await writeFile(join(cwd, "source.txt"), "conflicting landing change\n");
    await git(cwd, ["commit", "-am", "Conflict"]);
    assert.equal(await mergeTree(cwd, "HEAD", source), undefined);
    await assert.rejects(mergeTree(cwd, "HEAD", "nonexistent"), /nonexistent/);
});
