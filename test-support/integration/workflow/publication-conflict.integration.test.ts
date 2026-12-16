import assert from "node:assert/strict";
import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { readValidationHostRepairDiff } from "@runwield/workflow/validation-supervisor";
import { git } from "../../git-test-fixture.ts";
import { beforeConflict } from "./testing/publication-conflict-fixture.ts";
import { complete, hostRequest } from "./testing/validation-host-fixture.ts";

test("a fresh host publishes staged conflict resolutions after accepting the current repair report", async (t) => {
    const fixture = await beforeConflict(t, true);
    const { processTurn, repair, root, planId, planName, cwd, source, target, store, bare } = fixture;
    assert.ok(bare);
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
    assert.equal(premature.kind, "paused");
    assert.match(premature.reason, /stage the conflict resolutions/);
    const next = hostRequest(await processTurn(), "repair");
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
    const recorder = hostRequest(await processTurn(complete(next)), "recorder");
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
