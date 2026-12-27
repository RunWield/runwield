import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { getExactProjectCustomSetting, setExactProjectCustomSetting } from "@runwield/pi-ai/settings";
import { publishExecutionWorktreeIsolated, type StagedPublicationInput } from "@runwield/workflow/isolated-publication";
import { git } from "../../git-test-fixture.ts";
import { dependencyHook, installDependency, unexpectedSetup } from "./testing/publication-setup-fixture.ts";
import { hostFixture } from "./testing/validation-host-fixture.ts";

async function publicationFixture(t: TestContext, setupCommand?: string) {
    const fixture = await hostFixture({ command: "true", autoMerge: true, setupCommand });
    const { project, planId, root, cwd } = fixture;
    const stage = join(project.path, "staging", planId);
    t.after(async () => {
        await git(root, ["worktree", "remove", "--force", stage]).catch(() => {});
        await fixture.dispose();
    });
    const source = await git(cwd, ["rev-parse", "HEAD"]);
    const publish = (context?: Pick<StagedPublicationInput, "signal" | "setupInteraction">) =>
        publishExecutionWorktreeIsolated({
            project,
            planId,
            sourceCommit: source,
            landingBranch: "main",
            assertCurrent: async () => {},
            ...context,
        });
    return { root, cwd, stage, source, publish };
}

async function diverge(root: string) {
    await writeFile(join(root, "incoming.txt"), "landing change\n");
    await git(root, ["add", "incoming.txt"]);
    await git(root, ["commit", "-m", "Advance landing"]);
}

for (const policy of ["diverged", "merge.ff=false"]) {
    test(`CORE-PUB-10: a staging merge hook uses dependencies installed in its own checkout (${policy})`, async (t) => {
        const { root, cwd, stage, source, publish } = await publicationFixture(t);
        if (policy === "diverged") await diverge(root);
        else {
            await git(root, ["config", "merge.ff", "false"]);
            await git(root, ["config", "--add", "merge.ff", "invalid"]);
        }
        const target = await git(root, ["rev-parse", "main"]);
        setExactProjectCustomSetting("worktree_setup_command", installDependency, root);
        await writeFile(join(root, ".git", "hooks", "pre-merge-commit"), dependencyHook, { mode: 0o700 });

        const commit = await publish();
        assert.equal(await git(root, ["rev-parse", "main"]), commit);
        assert.equal(await git(root, ["show", "-s", "--format=%P", commit]), `${target} ${source}`);
        assert.equal(await git(root, ["show", "main:implementation.ts"]), "export const value = 1; // implemented");
        if (policy === "diverged") assert.equal(await git(root, ["show", "main:incoming.txt"]), "landing change");
        assert.equal(
            (await readFile(join(stage, ".wld", "hook-git-dir"), "utf8")).trim(),
            await git(stage, ["rev-parse", "--absolute-git-dir"]),
        );
        for (const checkout of [root, cwd])
            await assert.rejects(readFile(join(checkout, ".wld", "dependency")), { code: "ENOENT" });
    });
}

test("CORE-PUB-12: fast-forward publication skips staging setup", async (t) => {
    const { root, cwd, stage, source, publish } = await publicationFixture(t, installDependency);
    assert.equal(await readFile(join(cwd, ".wld", "dependency"), "utf8"), "installed\n");
    setExactProjectCustomSetting("worktree_setup_command", unexpectedSetup, root);
    assert.equal(await publish(), source);
    assert.equal(await git(root, ["rev-parse", "main"]), source);
    await assert.rejects(readFile(join(stage, "setup-must-not-run")), { code: "ENOENT" });
    // Confirmation must also work without an approved setup choice, even when a hook is present.
    setExactProjectCustomSetting("worktree_setup_command", undefined, root);
    await writeFile(join(root, ".git", "hooks", "pre-merge-commit"), "#!/bin/sh\nexit 1\n", { mode: 0o700 });
    assert.equal(await publish(), source);
});

test("fast-forward-only policy refuses a divergent publication without setup", async (t) => {
    const { root, stage, publish } = await publicationFixture(t);
    await diverge(root);
    const target = await git(root, ["rev-parse", "main"]);
    await git(root, ["config", "merge.ff", "only"]);
    setExactProjectCustomSetting("worktree_setup_command", unexpectedSetup, root);
    await assert.rejects(publish(), /Could not integrate/);
    assert.equal(await git(root, ["rev-parse", "main"]), target);
    assert.equal(await git(stage, ["rev-parse", "HEAD"]), target);
    await assert.rejects(readFile(join(stage, "setup-must-not-run")), { code: "ENOENT" });
});

test("a staging hook needs an approved setup choice and an empty command skips setup", async (t) => {
    const { root, stage, publish } = await publicationFixture(t);
    await diverge(root);
    const target = await git(root, ["rev-parse", "main"]);
    await writeFile(
        join(root, ".git", "hooks", "pre-merge-commit"),
        "#!/bin/sh\nmkdir -p .wld && echo hook-ran > .wld/hook-proof\n",
        { mode: 0o700 },
    );
    await assert.rejects(publish(), /needs an approved command in Project settings/);
    assert.equal(await git(root, ["rev-parse", "main"]), target);
    await assert.rejects(readFile(join(stage, ".wld", "hook-proof")), { code: "ENOENT" });

    const commit = await publish({
        setupInteraction: {
            requestCommand: ({ prompt }) => {
                assert.ok(prompt.includes(stage));
                return Promise.resolve("");
            },
            emitStatus: () => assert.fail("an empty command needs no install"),
            trackCancellation: () => () => {},
        },
    });
    assert.equal(getExactProjectCustomSetting("worktree_setup_command", root), "");
    assert.equal(await git(root, ["rev-parse", "main"]), commit);
    assert.equal(await readFile(join(stage, ".wld", "hook-proof"), "utf8"), "hook-ran\n");
});

test("canceling staging setup stops publication before the merge", async (t) => {
    const { root, stage, publish } = await publicationFixture(t);
    await diverge(root);
    const target = await git(root, ["rev-parse", "main"]);
    const stop = new AbortController();
    setExactProjectCustomSetting("worktree_setup_command", installDependency, root);
    await assert.rejects(
        publish({
            signal: stop.signal,
            setupInteraction: {
                requestCommand: () => assert.fail("the setup command is already approved"),
                emitStatus: (message) => {
                    if (message === "installed") stop.abort();
                },
                trackCancellation: () => () => {},
            },
        }),
        /Worktree setup canceled/,
    );
    assert.equal(await readFile(join(stage, ".wld", "dependency"), "utf8"), "installed\n");
    assert.equal(await git(root, ["rev-parse", "main"]), target);
    assert.equal(await git(stage, ["rev-parse", "HEAD"]), target);
    await assert.rejects(git(stage, ["rev-parse", "--verify", "MERGE_HEAD"]));
});
