import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext } from "node:test";
import { setExactProjectCustomSetting } from "@runwield/pi-ai/settings";
import { git } from "../../../git-test-fixture.ts";
import { coverage, hostFixture, hostRequest } from "./validation-host-fixture.ts";

/** Prepare an isolated validation host fixture with a conflicting upstream commit on main. */
export async function beforeConflict(t: TestContext, remote = false, stagingSetup?: string) {
    const fixture = await hostFixture({ command: "true", codeReview: "none", autoMerge: true });
    const { root, cwd, processTurn } = fixture;
    t.after(async () => {
        const stage = join(fixture.project.path, "staging", fixture.planId);
        await git(root, ["worktree", "remove", "--force", stage]).catch(() => {});
        await fixture.dispose();
    });
    const source = await git(cwd, ["rev-parse", "HEAD"]);
    let landing = root;
    let bare: string | undefined;
    if (remote) {
        const parent = await mkdtemp(join(tmpdir(), "runwield-conflict-origin-"));
        t.after(() => rm(parent, { recursive: true, force: true }));
        bare = join(parent, "origin.git");
        landing = join(parent, "upstream");
        await git(root, ["clone", "--bare", ".", bare]);
        await git(root, ["remote", "add", "origin", bare]);
        await git(root, ["fetch", "origin"]);
        await git(root, ["branch", "--set-upstream-to=origin/main", "main"]);
        await git(parent, ["clone", bare, landing]);
        await git(landing, ["config", "user.name", "Fixture"]);
        await git(landing, ["config", "user.email", "fixture@example.test"]);
        await writeFile(join(root, "implementation.ts"), "unsaved primary edits\n");
    }
    await writeFile(join(landing, "implementation.ts"), "export const value = 2; // upstream\n");
    await git(landing, ["commit", "-am", "Independent landing change"]);
    const target = await git(landing, ["rev-parse", "HEAD"]);
    if (remote) await git(landing, ["push", "origin", "main"]);

    if (stagingSetup !== undefined) setExactProjectCustomSetting("worktree_setup_command", stagingSetup, root);
    const reviewer = hostRequest(await processTurn(), "reviewer");
    assert.match(reviewer.fullDiff, /value = 1/);
    const repair = hostRequest(
        await processTurn({
            kind: "reviewer",
            identity: reviewer.identity,
            coverage: coverage(reviewer),
            outcome: { approved: true },
        }),
        "repair",
    );
    assert.notEqual(repair.cwd, cwd);
    assert.notEqual(repair.cwd, root);
    assert.equal(await git(repair.cwd, ["rev-parse", "HEAD"]), target);
    assert.equal(await git(repair.cwd, ["rev-parse", "MERGE_HEAD"]), source);
    assert.equal(await git(cwd, ["rev-parse", "HEAD"]), source);
    assert.deepEqual(hostRequest(await processTurn(), "repair"), repair);
    return { ...fixture, repair, source, target, bare, landing };
}
