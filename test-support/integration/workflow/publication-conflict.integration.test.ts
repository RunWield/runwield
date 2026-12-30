import assert from "node:assert/strict";
import { lstat, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { setExactProjectCustomSetting } from "@runwield/pi-ai/settings";
import { readValidationHostRepairDiff } from "@runwield/workflow/validation-supervisor";
import { git } from "../../git-test-fixture.ts";
import { beforeConflict } from "./testing/publication-conflict-fixture.ts";
import { dependencyHook, installDependency, setupCommand } from "./testing/publication-setup-fixture.ts";
import { complete, hostRequest } from "./testing/validation-host-fixture.ts";

test("a fresh host publishes staged conflict resolutions after accepting the current repair report", async (t) => {
    const fixture = await beforeConflict(t, true, installDependency);
    const { processTurn, repair, root, planId, planName, cwd, source, target, store, bare } = fixture;
    assert.ok(bare);
    const dependency = join(repair.cwd, ".wld", "dependency");
    assert.equal(await readFile(dependency, "utf8"), "installed\n");
    assert.match(
        await readValidationHostRepairDiff({
            projectRoot: root,
            planName,
            identity: repair.identity,
        }),
        /implementation\.ts/,
    );
    const pending = await store.plans.get(planId);
    assert.equal(pending.state.validation.status, "passed");
    assert.equal(pending.state.publication.status, "failed");
    const premature = await processTurn(complete(repair));
    const next = hostRequest(premature, "repair");
    assert.match(next.prompt, /Finish and stage the remaining resolutions/);
    assert.notEqual(next.repairGeneration, repair.repairGeneration);
    assert.equal(next.cwd, repair.cwd);

    await writeFile(join(next.cwd, "implementation.ts"), "export const value = 3; // resolved\n");
    await git(next.cwd, ["add", "implementation.ts"]);
    assert.deepEqual(await processTurn(complete(repair)), premature);
    assert.equal(
        (await processTurn({ kind: "task_completed", identity: repair.identity, report: "A different stale report." }))
            .kind,
        "failed",
    );
    assert.equal(await git(root, ["--git-dir", bare, "rev-parse", "main"]), target);
    assert.equal(await readFile(dependency, "utf8"), "installed\n");
    const recorder = hostRequest(await processTurn(complete(next)), "recorder");
    await assert.rejects(lstat(repair.cwd), { code: "ENOENT" });
    const delivered = await store.plans.get(planId);
    assert.equal(delivered.state.status, "verified");
    assert.equal(delivered.state.publication.status, "published");
    const commit = delivered.state.publication.commit;
    assert.equal(await git(root, ["--git-dir", bare, "rev-parse", "main"]), commit);
    assert.equal(await git(root, ["--git-dir", bare, "show", "-s", "--format=%P", commit]), `${target} ${source}`);
    assert.equal(
        await git(root, ["--git-dir", bare, "show", "main:implementation.ts"]),
        "export const value = 3; // resolved",
    );
    assert.equal(await readFile(join(root, "implementation.ts"), "utf8"), "unsaved primary edits\n");
    assert.equal(await git(cwd, ["rev-parse", "HEAD"]), source);
    assert.equal(
        (
            await processTurn({
                kind: "recorder",
                identity: recorder.identity,
                sections: JSON.stringify({ title: "Resolved delivery", summary: "Merged and confirmed." }),
            })
        ).kind,
        "verified",
    );
});

test("CORE-PUB-11: a saved staged resolution commits after staging setup on retry", async (t) => {
    const { repair, root, cwd, source, target, bare, processTurn, planId, planName, store } = await beforeConflict(
        t,
        true,
    );
    assert.ok(bare);
    const resolved = "export const value = 3; // saved resolution\n";
    const stagedFile = join(repair.cwd, "implementation.ts");
    await writeFile(stagedFile, resolved);
    await git(repair.cwd, ["add", "implementation.ts"]);
    const index = await git(repair.cwd, ["ls-files", "--stage"]);
    const stageGitDir = await git(repair.cwd, ["rev-parse", "--absolute-git-dir"]);
    const hookProof = join(root, ".git", "hook-git-dir");
    await writeFile(
        join(root, ".git", "hooks", "pre-commit"),
        dependencyHook +
            'cp .wld/hook-git-dir .wld/dependency "$(git rev-parse --path-format=absolute --git-common-dir)"\n',
        { mode: 0o700 },
    );
    setExactProjectCustomSetting(
        "worktree_setup_command",
        setupCommand(`
            import { mkdirSync, writeFileSync } from 'node:fs';
            mkdirSync('.wld', { recursive: true });
            writeFileSync('.wld/setup-attempt', '');
            console.error('fixture install failed');
            process.exit(7);
        `),
        root,
    );
    await readValidationHostRepairDiff({ projectRoot: root, planName, identity: repair.identity });
    const setupAttempt = join(repair.cwd, ".wld", "setup-attempt");
    await assert.rejects(readFile(setupAttempt), { code: "ENOENT" });
    const report = complete(repair);
    const setupRepair = hostRequest(await processTurn(report), "repair");
    assert.match(setupRepair.prompt, /Worktree setup failed \(exit 7\)/);
    assert.ok(setupRepair.prompt.includes(repair.cwd));
    assert.match(setupRepair.prompt, /fixture install failed/);
    assert.doesNotMatch(setupRepair.prompt, /merge conflict/i);
    await readFile(setupAttempt);
    assert.equal(await git(root, ["--git-dir", bare, "rev-parse", "main"]), target);
    assert.equal(await git(repair.cwd, ["rev-parse", "HEAD"]), target);
    assert.equal(await git(repair.cwd, ["rev-parse", "MERGE_HEAD"]), source);
    assert.equal(await git(repair.cwd, ["ls-files", "--stage"]), index);
    assert.equal(await readFile(stagedFile, "utf8"), resolved);
    await assert.rejects(readFile(hookProof), { code: "ENOENT" });

    setExactProjectCustomSetting(
        "worktree_setup_command",
        `${installDependency} && git reset HEAD implementation.ts`,
        root,
    );
    hostRequest(await processTurn(complete(setupRepair)), "recorder");
    const plan = await store.plans.get(planId);
    assert.equal(plan.state.publication.status, "published");
    const landed = await git(root, ["--git-dir", bare, "rev-parse", "main"]);
    assert.equal(plan.state.publication.commit, landed);
    assert.equal(await git(root, ["show", "-s", "--format=%P", landed]), `${target} ${source}`);
    assert.equal(await git(root, ["show", `${landed}:implementation.ts`]), resolved.trim());
    assert.equal((await readFile(hookProof, "utf8")).trim(), stageGitDir);
    assert.equal(await readFile(join(root, ".git", "dependency"), "utf8"), "installed\n");
    await assert.rejects(lstat(repair.cwd), { code: "ENOENT" });
    assert.equal(await git(cwd, ["rev-parse", "HEAD"]), source);
    assert.equal(await git(cwd, ["status", "--porcelain"]), "");
    await assert.rejects(readFile(join(cwd, ".wld", "dependency")), { code: "ENOENT" });
});

test("CORE-PUB-27: fresh setup edits join an already staged conflict resolution", async (t) => {
    const { repair, root, planId, store, processTurn } = await beforeConflict(t);
    const resolution = "export const value = 3; // resolved";
    await writeFile(join(repair.cwd, "implementation.ts"), `${resolution}\n`);
    await git(repair.cwd, ["add", "implementation.ts"]);
    setExactProjectCustomSetting("worktree_setup_command", "printf 'setup-installed\\n' >> .gitignore", root);
    const recorder = hostRequest(await processTurn(complete(repair)), "recorder");
    assert.match(recorder.prompt, /Worktree setup adjusted \.gitignore/);
    assert.equal(await git(root, ["show", "main:implementation.ts"]), resolution);
    assert.match(await git(root, ["show", "main:.gitignore"]), /setup-installed/);
    const { publication } = (await store.plans.get(planId)).state;
    assert.ok(publication.status === "published");
    assert.deepEqual(
        publication.hookAdjustments?.map(({ site, files }) => ({ site, files })),
        [{ site: "setup", files: [".gitignore"] }],
    );
});

for (const mode of ["staged", "committed", "hook rejection"]) {
    test(`CORE-PUB-27: a repository-file setup fix resumes a ${mode} resolution`, async (t) => {
        const { repair, root, planId, store, processTurn } = await beforeConflict(t);
        const resolution = "export const value = 3; // resolved";
        await writeFile(join(repair.cwd, "implementation.ts"), `${resolution}\n`);
        await git(repair.cwd, ["add", "implementation.ts"]);
        if (mode !== "staged")
            await writeFile(
                join(root, ".git/hooks/pre-commit"),
                "#!/bin/sh\nif test -e .wld/reject-seal; then echo 'seal hook details' >&2; exit 1; fi\n",
                { mode: 0o700 },
            );
        setExactProjectCustomSetting(
            "worktree_setup_command",
            "test -f setup.sh || { printf 'exit 7\\n' > setup.sh; echo old-setup-output >&2; exit 7; }; sh setup.sh",
            root,
        );
        const setupRepair = hostRequest(await processTurn(complete(repair)), "repair");
        assert.match(setupRepair.prompt, /old-setup-output/);
        await writeFile(join(repair.cwd, "setup.sh"), "printf 'setup installed\\n' > installed.txt\n");
        if (mode === "committed") {
            await git(repair.cwd, ["add", "setup.sh"]);
            await git(repair.cwd, ["commit", "--no-edit"]);
        }
        if (mode === "hook rejection") {
            await mkdir(join(repair.cwd, ".wld"), { recursive: true });
            await writeFile(join(repair.cwd, ".wld/reject-seal"), "");
        }
        let result = await processTurn(complete(setupRepair));
        if (mode === "hook rejection") {
            const hookRepair = hostRequest(result, "repair");
            assert.equal(hookRepair.cwd, setupRepair.cwd);
            assert.notEqual(hookRepair.repairGeneration, setupRepair.repairGeneration);
            assert.match(hookRepair.prompt, /Git hook output:[\s\S]*seal hook details/);
            assert.doesNotMatch(hookRepair.prompt, /old-setup-output/);
            await rm(join(repair.cwd, ".wld/reject-seal"));
            result = await processTurn(complete(hookRepair));
        }
        const recorder = hostRequest(result, "recorder");
        assert.match(recorder.prompt, /Worktree setup adjusted .*installed\.txt/);
        assert.equal(await git(root, ["show", "main:implementation.ts"]), resolution);
        assert.equal(await git(root, ["show", "main:installed.txt"]), "setup installed");
        const { publication } = (await store.plans.get(planId)).state;
        assert.ok(publication.status === "published");
        assert.ok(
            publication.hookAdjustments?.some(({ site, files }) => site === "setup" && files.includes("installed.txt")),
        );
    });
}

test("CORE-PUB-27: a merge committed by the repair records the setup edits it includes", async (t) => {
    const { repair, root, processTurn } = await beforeConflict(t, false, "printf 'setup installed\\n' > installed.txt");
    await writeFile(join(repair.cwd, "implementation.ts"), "export const value = 3; // resolved\n");
    await git(repair.cwd, ["add", "implementation.ts"]);
    await git(repair.cwd, ["commit", "--no-edit"]);
    const recorder = hostRequest(await processTurn(complete(repair)), "recorder");
    assert.match(recorder.prompt, /Worktree setup adjusted installed\.txt/);
    assert.equal(await git(root, ["show", "main:installed.txt"]), "setup installed");
});

for (const changed of ["conflict stages", "merge parents"]) {
    test(`publication refuses setup that changes ${changed} without discarding the checkout`, async (t) => {
        const { repair, root, processTurn, target, source } = await beforeConflict(t);
        const working = await readFile(join(repair.cwd, "implementation.ts"), "utf8");
        const unmerged = await git(repair.cwd, ["ls-files", "--unmerged"]);
        const replacement = await git(repair.cwd, ["rev-parse", ":3:implementation.ts"]);
        const command =
            changed === "conflict stages"
                ? setupCommand(`
                    import { execFileSync } from 'node:child_process';
                    execFileSync('git', ['update-index', '--index-info'], {
                        input: '100644 ${replacement} 1\\timplementation.ts\\n',
                    });
                `)
                : setupCommand(`
                    import { execFileSync } from 'node:child_process';
                    import { writeFileSync } from 'node:fs';
                    const path = execFileSync('git', ['rev-parse', '--git-path', 'MERGE_HEAD'], { encoding: 'utf8' }).trim();
                    writeFileSync(path, '${target}\\n');
                `);
        setExactProjectCustomSetting("worktree_setup_command", command, root);

        const moved = hostRequest(await processTurn(), "repair");
        assert.match(
            moved.prompt,
            changed === "conflict stages" ? /changed the unmerged index entries/ : /changed MERGE_HEAD/,
        );
        const preserved = moved.prompt.match(/Files and Git state were preserved at (.+)\.\n/)?.[1];
        assert.ok(preserved);
        assert.equal(moved.cwd, repair.cwd);
        assert.equal(await git(root, ["rev-parse", "main"]), target);
        assert.equal(await git(moved.cwd, ["rev-parse", "HEAD"]), target);
        assert.equal(await git(moved.cwd, ["rev-parse", "MERGE_HEAD"]), source);
        assert.equal(await git(moved.cwd, ["ls-files", "--unmerged"]), unmerged);
        assert.equal(await readFile(join(preserved, "implementation.ts"), "utf8"), working);
        if (changed === "conflict stages") {
            assert.notEqual(await git(preserved, ["ls-files", "--unmerged"]), unmerged);
            assert.equal(await git(preserved, ["rev-parse", "MERGE_HEAD"]), source);
        } else {
            assert.equal(await git(preserved, ["ls-files", "--unmerged"]), unmerged);
            assert.equal(await git(preserved, ["rev-parse", "MERGE_HEAD"]), target);
        }
        const again = await processTurn(complete(moved));
        assert.equal(again.kind, "paused");
        assert.match(again.reason ?? "", /moved Git history again.*staging-preserved/);
    });
}

for (const execution of ["changed", "removed"] as const) {
    test(`a fresh host confirms a pushed repair after the execution checkout was ${execution}`, async (t) => {
        const { repair, root, cwd, processTurn, bare, landing, store, planId } = await beforeConflict(t, true);
        assert.ok(bare);
        await writeFile(join(repair.cwd, "implementation.ts"), "export const value = 3; // accepted merge\n");
        await git(repair.cwd, ["add", "implementation.ts"]);
        const hook = join(bare, "hooks", "pre-receive");
        await writeFile(hook, "#!/bin/sh\nexit 1\n", { mode: 0o700 });
        assert.equal((await processTurn(complete(repair))).kind, "paused");
        const resolved = await git(repair.cwd, ["rev-parse", "HEAD"]);
        assert.equal((await store.plans.get(planId)).state.publication.status, "failed");

        // Reproduce the durable state after the remote accepts the push before the host saves a receipt.
        await rm(hook);
        await git(repair.cwd, ["push", "origin", `${resolved}:refs/heads/main`]);
        await git(landing, ["pull", "--ff-only", "origin", "main"]);
        await git(landing, ["commit", "--allow-empty", "-m", "A later upstream commit"]);
        const newer = await git(landing, ["rev-parse", "HEAD"]);
        await git(landing, ["push", "origin", "main"]);
        await git(root, ["worktree", "remove", repair.cwd]);
        const laterEdit = "Still working in the execution checkout.\n";
        if (execution === "changed") await writeFile(join(cwd, "implementation.ts"), laterEdit);
        else await git(root, ["worktree", "remove", cwd]);

        const recorder = hostRequest(await processTurn(), "recorder");
        assert.match(recorder.prompt, new RegExp(resolved));
        assert.equal(await git(root, ["--git-dir", bare, "rev-parse", "main"]), newer);
        const plan = await store.plans.get(planId);
        assert.equal(plan.state.status, "verified");
        assert.deepEqual(plan.state.publication, {
            status: "published",
            landingBranch: "main",
            commit: resolved,
            remote: { name: "origin", ref: "refs/heads/main" },
        });
        if (execution === "changed") assert.equal(await readFile(join(cwd, "implementation.ts"), "utf8"), laterEdit);
    });
}
