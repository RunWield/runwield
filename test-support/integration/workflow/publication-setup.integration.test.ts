import assert from "node:assert/strict";
import { lstat, mkdir, mkdtemp, readFile, rm, stat, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { getExactProjectCustomSetting, setExactProjectCustomSetting } from "@runwield/pi-ai/settings";
import {
    PublicationConflict,
    PublicationHookRejected,
    PublicationSetupRejected,
    PublicationSetupMovedHistory,
    publishExecutionWorktreeIsolated,
    removeCleanPublicationStage,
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
    await git(root, ["config", "core.hooksPath", join(root, ".git", "hooks")]);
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

for (const hookName of ["pre-commit", "pre-merge-commit"]) {
    for (const policy of ["diverged", "merge.ff=false"]) {
        test(`CORE-PUB-10: a staging merge hook uses dependencies installed in its own checkout (${hookName}, ${policy})`, async (t) => {
            const { root, cwd, stage, source, publish } = await publicationFixture(t);
            if (policy === "diverged") await diverge(root);
            else {
                await git(root, ["config", "merge.ff", "false"]);
                await git(root, ["config", "--add", "merge.ff", "invalid"]);
            }
            const target = await git(root, ["rev-parse", "main"]);
            setExactProjectCustomSetting("worktree_setup_command", installDependency, root);
            await writeFile(join(root, ".git", "hooks", hookName), dependencyHook, { mode: 0o700 });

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
    await writeFile(join(root, ".git", "hooks", "pre-commit"), "#!/bin/sh\nexit 1\n", { mode: 0o700 });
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
        join(root, ".git", "hooks", "pre-commit"),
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

for (const mode of [
    "fold after one hook run",
    "use a real unmerged index",
    "survive a rejected hook",
    "survive interruption after Git commits",
]) {
    const conflict = mode === "use a real unmerged index";
    test(`CORE-PUB-27: overlapping staging setup edits ${mode}`, async (t) => {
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
            join(root, ".git", "hooks", "pre-commit"),
            mode === "survive a rejected hook"
                ? "#!/bin/sh\nmkdir -p .wld; test -f .wld/hook-runs && exit 0; echo ran > .wld/hook-runs; exit 1\n"
                : "#!/bin/sh\nmkdir -p .wld; echo ran >> .wld/hook-runs\n",
            { mode: 0o700 },
        );
        const interrupted = mode === "survive interruption after Git commits";
        const extraEdit = interrupted ? "; printf 'extra setup\\n' > extra.txt" : "";
        setExactProjectCustomSetting(
            "worktree_setup_command",
            `printf '%s' '${shared.replace(conflict ? "one" : "six", "setup")}' > shared.txt${extraEdit}`,
            root,
        );
        const adjustments: string[] = [];
        const hooks = join(root, ".git", "hooks");
        if (interrupted)
            await writeFile(join(hooks, "post-commit"), '#!/bin/sh\nkill -TERM "$PPID"\n', { mode: 0o700 });
        const publishOptions: Partial<StagedPublicationInput> = {
            sourceCommit,
            onStagingMerge(merge) {
                if (merge.commit) adjustments.push(...(merge.setupAdjustment?.files ?? []));
                return Promise.resolve();
            },
        };
        const outcome = interrupted
            ? (async () => {
                  await assert.rejects(publish(publishOptions));
                  assert.equal(await git(stage, ["show", "-s", "--format=%P", "HEAD"]), `${target} ${sourceCommit}`);
                  assert.equal(
                      await git(stage, ["show", "HEAD:shared.txt"]),
                      shared.replace("one", "reviewed").replace("six", "setup").trim(),
                  );
                  assert.equal(await git(root, ["rev-parse", "main"]), target);
                  assert.deepEqual(adjustments, []);
                  await unlink(join(hooks, "post-commit"));
                  return await publish(publishOptions);
              })()
            : publish(publishOptions);
        if (mode === "survive a rejected hook") {
            const repair = await outcome.then(
                () => assert.fail("Expected a rejected merge hook"),
                (error: Error) => {
                    if (!(error instanceof PublicationHookRejected)) throw error;
                    return error;
                },
            );
            const input = {
                project,
                planId,
                sourceCommit,
                landingBranch: "main",
                assertCurrent: async () => {},
            };
            const sealed = await sealPublicationRepair(input, repair.evidence);
            assert.ok("commit" in sealed && sealed.commit);
            await publish({
                sourceCommit,
                repair: { evidence: repair.evidence, commit: sealed.commit },
            });
            assert.equal(
                await git(root, ["show", "main:shared.txt"]),
                shared.replace("one", "reviewed").replace("six", "setup").trim(),
            );
            assert.deepEqual(sealed.setupAdjustment?.files, ["shared.txt"]);
            return;
        }
        if (!conflict) {
            await outcome;
            assert.equal(
                await git(root, ["show", "main:shared.txt"]),
                shared.replace("one", "reviewed").replace("six", "setup").trim(),
            );
            assert.equal(await readFile(hookRuns, "utf8"), "ran\n");
            if (interrupted) assert.equal(await git(root, ["show", "main:extra.txt"]), "extra setup");
            assert.deepEqual(adjustments, interrupted ? ["extra.txt", "shared.txt"] : ["shared.txt"]);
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
        assert.ok("commit" in sealed && sealed.commit);
        await publish({ sourceCommit, repair: { evidence: repair.evidence, commit: sealed.commit } });
        assert.equal(await git(root, ["show", "main:shared.txt"]), "resolved both");
    });
}

test("CORE-PUB-27: non-overlapping staging setup edits survive interruption after Git commits", async (t) => {
    const { root, stage, source, publish } = await publicationFixture(t);
    await diverge(root);
    const target = await git(root, ["rev-parse", "HEAD"]);
    setExactProjectCustomSetting("worktree_setup_command", "printf 'setup\\n' > setup.txt", root);
    const hook = join(root, ".git", "hooks", "post-commit");
    await writeFile(hook, '#!/bin/sh\nkill -TERM "$PPID"\n', { mode: 0o700 });
    await assert.rejects(publish());
    assert.equal(await git(stage, ["show", "-s", "--format=%P", "HEAD"]), `${target} ${source}`);
    assert.equal(await git(stage, ["show", "HEAD:setup.txt"]), "setup");
    assert.equal(await readFile(join(stage, "setup.txt"), "utf8"), "setup\n");
    await unlink(hook);

    const adjustments: string[] = [];
    const preserved: string[] = [];
    await publish({
        onStagingMerge(merge) {
            if (merge.commit) adjustments.push(...(merge.setupAdjustment?.files ?? []));
            return Promise.resolve();
        },
        onPreservedFiles(path) {
            preserved.push(path);
        },
    });
    assert.equal(await git(root, ["ls-tree", "--name-only", "main", "setup.txt"]), "setup.txt");
    assert.equal(await git(root, ["show", "main:setup.txt"]), "setup");
    assert.deepEqual(adjustments, ["setup.txt"]);
    assert.deepEqual(preserved, []);
});

for (const state of ["unchanged", "with a stray", "with missing setup edits"]) {
    const stray = state === "with a stray";
    test(`CORE-PUB-27: staging resumes a ready setup receipt ${state}`, async (t) => {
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
        if (state === "with missing setup edits") await unlink(join(stage, "setup.txt"));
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

test("CORE-PUB-27: staging rejects an unapproved repository setup command even after rebuilding", async (t) => {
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
    await writeFile(join(root, ".git/hooks/pre-commit"), "#!/bin/sh\ntrue\n", { mode: 0o700 });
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

for (const advance of ["unchanged", "advanced without a checkpoint", "advanced with a checkpoint"]) {
    test(`CORE-PUB-27: pre-merge setup repair resumes on ${advance} landing`, async (t) => {
        const { root, stage, source, project, planId, publish } = await publicationFixture(t);
        await diverge(root);
        const original = "test -f next-target && printf 'new target\\n' > lockfile || exit 7";
        await writeFile(join(root, "setup.sh"), `${original}\n`);
        await git(root, ["add", "setup.sh"]);
        await git(root, ["commit", "-m", "Track setup script"]);
        setExactProjectCustomSetting("worktree_setup_command", "sh setup.sh", root);
        const repair = await publish().then(
            () => assert.fail("Expected setup to fail before the merge"),
            (error: Error) => {
                if (!(error instanceof PublicationSetupRejected)) throw error;
                return error;
            },
        );
        await writeFile(join(stage, "setup.sh"), "printf 'repaired\\n' > lockfile; git add lockfile\n");
        const sealed = await sealPublicationRepair(
            {
                project,
                planId,
                sourceCommit: source,
                landingBranch: "main",
                assertCurrent: async () => {},
                repairSetup: { setupPreMerge: true, setupOutput: repair.output, retrySetupAfterRepair: true },
            },
            repair.evidence,
        );
        assert.ok("setupReady" in sealed && sealed.setupReady);
        if (advance === "advanced without a checkpoint") await git(stage, ["add", "setup.sh"]);
        if (advance !== "unchanged") {
            await writeFile(join(root, "next-target"), "advance\n");
            await git(root, ["add", "next-target"]);
            await git(root, ["commit", "-m", "Advance during setup repair"]);
        }
        const target = await git(root, ["rev-parse", "HEAD"]);
        const preserved: string[] = [];
        const commit = await publish({
            stagingMerge:
                advance === "advanced without a checkpoint"
                    ? undefined
                    : {
                          targetHead: repair.evidence.targetHead,
                          sourceCommit: source,
                          setupAdjustment: sealed.setupAdjustment,
                      },
            onPreservedFiles(path) {
                preserved.push(path);
            },
        });
        if (advance === "unchanged") {
            assert.equal(preserved.length, 0);
            assert.match(await git(root, ["show", `${commit}:setup.sh`]), /git add lockfile/);
            assert.equal(await git(root, ["show", `${commit}:lockfile`]), "repaired");
        } else {
            assert.equal(preserved.length, 1);
            assert.match(await readFile(join(preserved[0]!, "setup.sh"), "utf8"), /git add lockfile/);
            assert.equal(await readFile(join(preserved[0]!, "lockfile"), "utf8"), "repaired\n");
            assert.equal(await git(root, ["show", `${commit}:lockfile`]), "new target");
            assert.equal(await git(root, ["show", `${commit}:setup.sh`]), original);
        }
        assert.equal(await git(root, ["show", "-s", "--format=%P", commit]), `${target} ${source}`);
    });
}

for (const localWork of ["none", "edit", "commit"]) {
    test(`CORE-PUB-14: cleans up initialized staging submodules without losing local work (${localWork})`, async (t) => {
        const { root, stage, publish, project, planId } = await publicationFixture(t);
        const remote = await mkdtemp(join(tmpdir(), "publication-submodule-"));
        t.after(() => rm(remote, { recursive: true, force: true }));
        await git(remote, ["init", "-b", "main"]);
        await writeFile(join(remote, "file.txt"), "before\n");
        await git(remote, ["add", "file.txt"]);
        await git(remote, [
            "-c",
            "user.name=Fixture",
            "-c",
            "user.email=fixture@example.test",
            "commit",
            "-m",
            "Before",
        ]);
        const oldPin = await git(remote, ["rev-parse", "HEAD"]);
        await git(remote, [
            "-c",
            "user.name=Fixture",
            "-c",
            "user.email=fixture@example.test",
            "commit",
            "--allow-empty",
            "-m",
            "After",
        ]);
        await git(root, ["-c", "protocol.file.allow=always", "submodule", "add", remote, "dependency"]);
        await git(root, ["commit", "-m", "Add a dependency"]);
        setExactProjectCustomSetting(
            "worktree_setup_command",
            "git -c protocol.file.allow=always submodule update --init --recursive",
            root,
        );
        const commit = await publish();
        const submodule = join(stage, "dependency");
        await git(submodule, ["checkout", "--detach", oldPin]);
        if (localWork === "edit") await writeFile(join(submodule, "file.txt"), "local edit\n");
        if (localWork === "commit") {
            await git(submodule, [
                "-c",
                "user.name=Fixture",
                "-c",
                "user.email=fixture@example.test",
                "commit",
                "--allow-empty",
                "-m",
                "Local only",
            ]);
            await git(submodule, ["checkout", "--detach", oldPin]);
        }

        await removeCleanPublicationStage(project, planId, commit);
        if (localWork === "none") {
            await assert.rejects(lstat(stage), { code: "ENOENT" });
            assert.ok(!(await git(root, ["worktree", "list", "--porcelain"])).includes(stage));
        } else if (localWork === "edit") {
            assert.equal(await readFile(join(submodule, "file.txt"), "utf8"), "local edit\n");
        } else {
            assert.match(await git(submodule, ["reflog"]), /Local only/);
        }
    });
}
