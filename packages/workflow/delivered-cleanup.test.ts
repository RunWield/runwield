import assert from "node:assert/strict";
import { lstat, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { chdir } from "node:process";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { projects } from "@runwield/projects";
import { getCwd } from "@runwield/resources/home";
import { withProcessGlobalTestLock } from "../../test-support/process-global-lock.ts";
import { deliveredWorktreeFixture } from "../../test-support/fixtures/delivered-worktree.ts";
import { configureFixtureIdentity, defineCommittedGitFixture, git } from "../../test-support/git-test-fixture.ts";
import { cleanDeliveredPlan, inspectDeliveredPlanCleanup } from "./delivered-cleanup.ts";

const repo = defineCommittedGitFixture({ ".gitignore": ".wld/\n", "README.md": "# Fixture\n" });
const dependencyRepo = defineCommittedGitFixture({ "file.txt": "original\n" });

async function checkout(t: TestContext, fixture = repo) {
    const root = await fixture.checkout();
    t.after(() => rm(root, { recursive: true, force: true }));
    return root;
}

for (const localWork of ["untracked file", "later commit", "submodule edit", "unpublished submodule commit", "none"]) {
    test(`CORE-PUB-18: cleanup keeps local work (${localWork})`, async (t) => {
        const root = await checkout(t);
        const hasSubmodule = localWork.includes("submodule") || localWork === "none";
        if (hasSubmodule) {
            const dependency = await checkout(t, dependencyRepo);
            await git(root, ["-c", "protocol.file.allow=always", "submodule", "add", dependency, "dependency"]);
            await git(root, ["commit", "-m", "Add dependency"]);
        }
        const project = await projects.open(root);
        const { delivered, plans, registry, writer, path, branch } = await deliveredWorktreeFixture(project, "cleanup");
        t.after(() => plans.unlock(writer));
        const submodule = join(path, "dependency");
        if (hasSubmodule) await git(path, ["-c", "protocol.file.allow=always", "submodule", "update", "--init"]);
        if (localWork === "untracked file") await writeFile(join(path, "local.txt"), "local work\n");
        if (localWork === "later commit") await git(path, ["commit", "--allow-empty", "-m", "Later commit"]);
        if (localWork === "submodule edit") await writeFile(join(submodule, "file.txt"), "local edit\n");
        if (localWork === "unpublished submodule commit") {
            const head = await git(submodule, ["rev-parse", "HEAD"]);
            await configureFixtureIdentity(submodule);
            await git(submodule, ["commit", "--allow-empty", "-m", "Unpublished commit"]);
            await git(submodule, ["switch", "--detach", head]);
        }
        const inspection = await inspectDeliveredPlanCleanup(project, delivered);
        const result = await cleanDeliveredPlan(project, writer);
        if (localWork === "none") {
            assert.equal(inspection.kind, "ready", JSON.stringify(inspection));
            assert.equal(result.kind, "removed", JSON.stringify(result));
            await assert.rejects(lstat(path), { code: "ENOENT" });
            return;
        }
        assert.equal(inspection.kind, "kept", JSON.stringify(inspection));
        assert.equal(result.kind, "kept", JSON.stringify(result));
        assert.deepEqual(result.leftovers, inspection.leftovers);
        assert.equal(result.leftovers[0]?.path, path);
        assert.equal(result.leftovers[0]?.branch, branch);
        assert.equal((await plans.get(delivered.id)).state.status, "verified");
        assert.ok((await registry.get(delivered.id))?.worktree);
        if (localWork === "untracked file")
            assert.equal(await readFile(join(path, "local.txt"), "utf8"), "local work\n");
        if (localWork === "later commit") assert.equal(await git(path, ["log", "-1", "--format=%s"]), "Later commit");
        if (localWork === "submodule edit")
            assert.equal(await readFile(join(submodule, "file.txt"), "utf8"), "local edit\n");
        if (localWork === "unpublished submodule commit")
            assert.match(await git(submodule, ["reflog"]), /Unpublished commit/);
    });
}

for (const kept of ["none", "uncontained", "checked out elsewhere", "another Plan's landing branch"]) {
    test(`resumes cleanup after worktree removal (${kept})`, async (t) => {
        const root = await checkout(t);
        const project = await projects.open(root);
        const { plans, registry, delivered, writer, path, branch, planningBranch, checkoutId, sessionId, commit } =
            await deliveredWorktreeFixture(project, "interrupted");
        t.after(() => plans.unlock(writer));
        await git(root, ["worktree", "remove", path]);
        let expectedTip = commit;
        if (kept === "uncontained") {
            const tree = await git(root, ["rev-parse", `${commit}^{tree}`]);
            expectedTip = await git(root, ["commit-tree", tree, "-p", commit, "-m", "Unpublished branch commit"]);
            await git(root, ["update-ref", `refs/heads/${branch}`, expectedTip, commit]);
        }
        if (kept === "checked out elsewhere") {
            const otherPath = join(root, "other-worktree");
            await git(root, ["worktree", "add", otherPath, branch]);
        }
        if (kept === "another Plan's landing branch") {
            await plans.write({ name: "other", body: "# Other", settings: { deliveryBranch: branch } });
        }
        const cleanup = await cleanDeliveredPlan(project, writer);
        if (kept === "none") {
            assert.equal(cleanup.kind, "removed", JSON.stringify(cleanup));
            assert.equal(await git(root, ["branch", "--list", branch]), "");
            assert.equal(await git(root, ["for-each-ref", `refs/runwield/plan-branches/${branch}`]), "");
        } else {
            assert.equal(cleanup.kind, "kept", JSON.stringify(cleanup));
            assert.equal(cleanup.leftovers[0]?.branch, branch);
            assert.equal(await git(root, ["rev-parse", branch]), expectedTip);
            assert.notEqual(await git(root, ["for-each-ref", `refs/runwield/plan-branches/${branch}`]), "");
        }
        assert.equal(await git(root, ["branch", "--list", planningBranch]), "");
        assert.deepEqual(await registry.get(delivered.id), { sessions: [sessionId] });
        assert.ok(!(await registry.checkouts()).some(({ id }) => id === checkoutId));
        assert.deepEqual(await cleanDeliveredPlan(project, writer), { kind: "nothing_to_do" });
    });
}

test("cleanup keeps all work when the landing branch no longer contains delivery", async (t) => {
    const root = await checkout(t);
    const project = await projects.open(root);
    const { plans, registry, delivered, writer, path, branch, planningBranch, baseCommit, commit } =
        await deliveredWorktreeFixture(project, "rewritten");
    t.after(() => plans.unlock(writer));
    await git(root, ["update-ref", "refs/heads/main", baseCommit, commit]);
    const result = await cleanDeliveredPlan(project, writer);
    assert.equal(result.kind, "kept", JSON.stringify(result));
    assert.match(result.leftovers[0]?.reason ?? "", /landing branch main no longer contains/);
    assert.equal(await git(path, ["rev-parse", "HEAD"]), commit);
    assert.equal(await git(root, ["rev-parse", branch]), commit);
    assert.equal(await git(root, ["rev-parse", planningBranch]), baseCommit);
    assert.ok((await registry.get(delivered.id))?.worktree);
});

test("cleanup cannot use a displaced Plan writer", async (t) => {
    const root = await checkout(t);
    const project = await projects.open(root);
    const { plans, delivered, writer, path, branch, commit } = await deliveredWorktreeFixture(project, "locked");
    await plans.unlock(writer);
    const next = await plans.lock(delivered.id, "new writer");
    t.after(() => plans.unlock(next));
    const result = await cleanDeliveredPlan(project, writer);
    assert.equal(result.kind, "kept", JSON.stringify(result));
    assert.match(result.leftovers[0]?.reason ?? "", /Plan lock lost/);
    assert.equal(await git(path, ["rev-parse", "HEAD"]), commit);
    assert.equal(await git(root, ["rev-parse", branch]), commit);
});

test("cleanup keeps a worktree that contains the process working directory", async (t) => {
    const root = await checkout(t);
    const project = await projects.open(root);
    const { plans, writer, path, branch, commit } = await deliveredWorktreeFixture(project, "current-directory");
    t.after(() => plans.unlock(writer));
    const nested = join(path, ".wld", "nested");
    await mkdir(nested, { recursive: true });
    const result = await withProcessGlobalTestLock(async () => {
        const original = getCwd();
        chdir(nested);
        try {
            return await cleanDeliveredPlan(project, writer);
        } finally {
            chdir(original);
        }
    });
    assert.equal(result.kind, "kept", JSON.stringify(result));
    assert.match(result.leftovers[0]?.reason ?? "", /running inside the worktree/);
    assert.equal(await git(path, ["rev-parse", "HEAD"]), commit);
    assert.equal(await git(root, ["rev-parse", branch]), commit);
});
