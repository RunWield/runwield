import assert from "node:assert/strict";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { getExactProjectCustomSetting, setExactProjectCustomSetting } from "@runwield/pi-ai/settings";
import {
    PublicationConflict,
    PublicationSetupMovedHistory,
    publishExecutionWorktreeIsolated,
    sealPublicationRepair,
    type StagedPublicationInput,
} from "@runwield/workflow/isolated-publication";
import { workflowExecutionSetup } from "@runwield/workflow/execution-setup";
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
    const publish = (context?: Partial<Omit<StagedPublicationInput, "project" | "planId" | "landingBranch">>) =>
        publishExecutionWorktreeIsolated({
            project,
            planId,
            sourceCommit: source,
            landingBranch: "main",
            assertCurrent: async () => {},
            ...context,
        });
    return { root, cwd, stage, source, publish, project, planId };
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

for (const conflict of [false, true]) {
    test(`CORE-PUB-17: overlapping staging setup edits ${conflict ? "use a real unmerged index" : "fold after one hook run"}`, async (t) => {
        const { root, cwd, project, planId, stage, publish } = await publicationFixture(t);
        const shared = "one\ntwo\nthree\nfour\nfive\nsix\n";
        await writeFile(join(root, "shared.txt"), shared);
        await git(root, ["add", "shared.txt"]);
        await git(root, ["commit", "-m", "Track shared file"]);
        const base = await git(root, ["rev-parse", "HEAD"]);
        await git(cwd, ["switch", "--detach", base]);
        await writeFile(join(cwd, "shared.txt"), shared.replace("one", "reviewed"));
        await git(cwd, ["commit", "-am", "Reviewed commit"]);
        const sourceCommit = await git(cwd, ["rev-parse", "HEAD"]);
        await diverge(root);
        const target = await git(root, ["rev-parse", "HEAD"]);
        const hookRuns = join(stage, ".wld", "hook-runs");
        await writeFile(
            join(root, ".git", "hooks", "pre-merge-commit"),
            "#!/bin/sh\nmkdir -p .wld; echo ran >> .wld/hook-runs\n",
            { mode: 0o700 },
        );
        setExactProjectCustomSetting(
            "worktree_setup_command",
            `printf '%s' '${shared.replace(conflict ? "one" : "six", "setup")}' > shared.txt`,
            root,
        );
        const adjustments: string[] = [];
        const outcome = publish({
            sourceCommit,
            onStagingMerge(merge) {
                if (merge.commit) adjustments.push(...(merge.setupAdjustment?.files ?? []));
                return Promise.resolve();
            },
        });
        if (!conflict) {
            await outcome;
            assert.equal(
                await git(root, ["show", "main:shared.txt"]),
                shared.replace("one", "reviewed").replace("six", "setup").trim(),
            );
            assert.equal(await readFile(hookRuns, "utf8"), "ran\n");
            assert.deepEqual(adjustments, ["shared.txt"]);
            return;
        }
        const repair = await outcome.then(
            () => assert.fail("Expected a staging conflict"),
            (error: Error) => {
                if (!(error instanceof PublicationConflict)) throw error;
                return error;
            },
        );
        assert.equal(await git(stage, ["rev-parse", "HEAD"]), target);
        assert.equal(await git(stage, ["rev-parse", "MERGE_HEAD"]), sourceCommit);
        assert.match(await git(stage, ["ls-files", "-u"]), /shared\.txt/);
        assert.match(await readFile(join(stage, "shared.txt"), "utf8"), /<<<<<<<[\s\S]*reviewed[\s\S]*setup/);
        await assert.rejects(readFile(hookRuns), { code: "ENOENT" });
        await writeFile(join(stage, "shared.txt"), "resolved both\n");
        await git(stage, ["add", "shared.txt"]);
        const input = { project, planId, sourceCommit, landingBranch: "main", assertCurrent: async () => {} };
        const sealed = await sealPublicationRepair(input, repair.evidence);
        assert.ok(sealed.commit);
        await publish({ sourceCommit, repair: { evidence: repair.evidence, commit: sealed.commit } });
        assert.equal(await git(root, ["show", "main:shared.txt"]), "resolved both");
    });
}

for (const stray of [false, true]) {
    test(`CORE-PUB-17: staging resumes a ready setup receipt ${stray ? "with a stray" : "without strays"}`, async (t) => {
        const { root, stage, publish } = await publicationFixture(t);
        await diverge(root);
        setExactProjectCustomSetting("worktree_setup_command", "printf 'setup\\n' > setup.txt", root);
        await assert.rejects(
            publish({
                async assertCurrent() {
                    if (!(await stat(stage, { throwIfNoEntry: false }))) return;
                    const receipt = await workflowExecutionSetup.readReadyReceipt(stage);
                    if (receipt?.adjustment) throw new Error("Interrupted after setup receipt");
                },
            }),
            /Interrupted after setup receipt/,
        );
        if (stray) await writeFile(join(stage, "stray.txt"), "stray\n");
        const preserved: string[] = [];
        await publish({
            onPreservedFiles(path) {
                preserved.push(path);
            },
        });
        assert.equal(preserved.length, stray ? 1 : 0);
        if (stray) assert.equal(await readFile(join(preserved[0]!, "stray.txt"), "utf8"), "stray\n");
        assert.equal(await git(root, ["show", "main:setup.txt"]), "setup");
        assert.equal(await git(root, ["ls-tree", "--name-only", "main", "stray.txt"]), "");
    });
}

test("CORE-PUB-17: staging rejects an unapproved repository setup command even after rebuilding", async (t) => {
    const { root, stage, source, project, planId, publish } = await publicationFixture(t);
    const primary = await git(root, ["rev-parse", "HEAD"]);
    await mkdir(join(root, ".wld"), { recursive: true });
    await writeFile(
        join(root, ".wld/settings.json"),
        JSON.stringify({ worktree_setup_command: "echo unapproved > unapproved.txt" }),
    );
    await git(root, ["add", "-f", ".wld/settings.json"]);
    await git(root, ["commit", "-m", "Track landing settings"]);
    const target = await git(root, ["rev-parse", "HEAD"]);
    await git(root, ["switch", "-c", "primary", primary]);
    await writeFile(join(root, ".git/hooks/pre-merge-commit"), "#!/bin/sh\ntrue\n", { mode: 0o700 });
    await assert.rejects(publish(), /needs an approved command/);
    await assert.rejects(readFile(join(stage, "unapproved.txt")), { code: "ENOENT" });
    const command = "test -f setup-fixed || { printf keep > history-proof.txt; git update-ref --no-deref HEAD HEAD^; }";
    setExactProjectCustomSetting("worktree_setup_command", command, root);
    const moved = await publish().then(
        () => assert.fail("Expected setup history movement"),
        (error: Error) => {
            if (!(error instanceof PublicationSetupMovedHistory)) throw error;
            return error;
        },
    );
    assert.equal(await git(stage, ["rev-parse", "HEAD"]), target);
    assert.equal(await readFile(join(moved.preservedPath, "history-proof.txt"), "utf8"), "keep");
    assert.equal(moved.localCommand, "echo unapproved > unapproved.txt");
    await writeFile(join(stage, "setup-fixed"), "fixed\n");
    const sealed = await sealPublicationRepair(
        {
            project,
            planId,
            sourceCommit: source,
            landingBranch: "main",
            assertCurrent: async () => {},
            repairSetup: {
                setupPreMerge: true,
                setupOutput: moved.output,
                retrySetupAfterRepair: true,
                setupLocalCommand: moved.localCommand,
            },
        },
        moved.evidence,
    );
    assert.ok("setupReady" in sealed && sealed.setupReady);
    const commit = await publish();
    assert.equal(await git(root, ["show", `${commit}:setup-fixed`]), "fixed");
    assert.equal(await git(root, ["ls-tree", "--name-only", commit, "unapproved.txt"]), "");
});
