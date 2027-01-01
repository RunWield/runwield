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
import {
    inspectCheckoutCleanup,
    removeCleanPublicationStage,
    removeInspectedCheckout,
} from "./isolated-publication.ts";

const repo = defineCommittedGitFixture({ ".gitignore": ".wld/\n", "README.md": "# Fixture\n" });
const dependencyRepo = defineCommittedGitFixture({ "file.txt": "original\n" });

async function checkout(t: TestContext, fixture = repo) {
    const root = await fixture.checkout();
    t.after(() => rm(root, { recursive: true, force: true }));
    return root;
}

for (const localWork of [
    "untracked file",
    "later commit",
    "submodule edit",
    "unpublished submodule commit",
    "deinitialized submodule commit",
    "skip-worktree edit",
    "none",
]) {
    test(`CORE-PUB-18: cleanup keeps local work (${localWork})`, async (t) => {
        const root = await checkout(t);
        const hasSubmodule = localWork !== "untracked file" && localWork !== "later commit";
        if (hasSubmodule) {
            const dependency = await checkout(t, dependencyRepo);
            await git(root, ["-c", "protocol.file.allow=always", "submodule", "add", dependency, "dependency"]);
            if (localWork === "deinitialized submodule commit")
                await git(root, ["-c", "protocol.file.allow=always", "submodule", "add", dependency, "other"]);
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
        if (localWork === "skip-worktree edit") {
            await git(path, ["update-index", "--skip-worktree", "README.md"]);
            await writeFile(join(path, "README.md"), "local configuration\n");
        }
        let submoduleGitDir = "";
        if (localWork.endsWith("submodule commit")) {
            submoduleGitDir = await git(submodule, ["rev-parse", "--absolute-git-dir"]);
            const head = await git(submodule, ["rev-parse", "HEAD"]);
            await configureFixtureIdentity(submodule);
            await git(submodule, ["commit", "--allow-empty", "-m", "Unpublished commit"]);
            await git(submodule, ["switch", "--detach", head]);
            if (localWork === "deinitialized submodule commit") await git(path, ["submodule", "deinit", "dependency"]);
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
        if (localWork === "skip-worktree edit")
            assert.equal(await readFile(join(path, "README.md"), "utf8"), "local configuration\n");
        if (submoduleGitDir)
            assert.match(await git(path, [`--git-dir=${submoduleGitDir}`, "reflog"]), /Unpublished commit/);
    });
}

for (const kept of [
    "none",
    "prunable Git entry",
    "uncontained",
    "checked out elsewhere",
    "another Plan's landing branch",
]) {
    test(`resumes cleanup after worktree removal (${kept})`, async (t) => {
        const root = await checkout(t);
        const project = await projects.open(root);
        const {
            plans,
            registry,
            delivered,
            writer,
            path,
            branch,
            planningBranch,
            checkoutId,
            sessionId,
            commit,
            baseCommit,
        } = await deliveredWorktreeFixture(project, "interrupted");
        t.after(() => plans.unlock(writer));
        await git(root, ["branch", planningBranch, baseCommit]);
        if (kept === "prunable Git entry") {
            await rm(path, { recursive: true });
            assert.match(await git(root, ["worktree", "list", "--porcelain"]), /prunable/);
        } else {
            await git(root, ["worktree", "remove", path]);
        }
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
        if (kept === "none" || kept === "prunable Git entry") {
            assert.equal(cleanup.kind, "removed", JSON.stringify(cleanup));
            assert.equal(await git(root, ["branch", "--list", branch]), "");
            assert.ok(!(await git(root, ["worktree", "list", "--porcelain"])).includes(path));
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

test("cleanup keeps the Git index of a missing worktree with staged edits", async (t) => {
    const root = await checkout(t);
    const project = await projects.open(root);
    const { plans, registry, delivered, writer, path, branch, commit } = await deliveredWorktreeFixture(
        project,
        "prunable-with-staged-work",
    );
    t.after(() => plans.unlock(writer));
    const gitDir = await git(path, ["rev-parse", "--absolute-git-dir"]);
    await writeFile(join(path, "local.txt"), "staged work\n");
    await git(path, ["add", "--", "local.txt"]);
    await rm(path, { recursive: true });
    const cleanup = await cleanDeliveredPlan(project, writer);
    assert.equal(cleanup.kind, "kept", JSON.stringify(cleanup));
    assert.match(cleanup.leftovers[0]?.reason ?? "", /index could not be verified/);
    assert.equal(await git(root, [`--git-dir=${gitDir}`, "show", ":local.txt"]), "staged work");
    assert.equal(await git(root, ["rev-parse", branch]), commit);
    assert.ok((await registry.get(delivered.id))?.worktree);
});

test("cleanup keeps all work when the landing branch no longer contains delivery", async (t) => {
    const root = await checkout(t);
    const project = await projects.open(root);
    const { plans, registry, delivered, writer, path, branch, planningBranch, baseCommit, commit } =
        await deliveredWorktreeFixture(project, "rewritten");
    t.after(() => plans.unlock(writer));
    await git(root, ["branch", planningBranch, baseCommit]);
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

test("CORE-PUB-18: removal keeps a checkout whose HEAD changed after inspection", async (t) => {
    const root = await checkout(t);
    const project = await projects.open(root);
    const { plans, writer, path } = await deliveredWorktreeFixture(project, "moved-head");
    t.after(() => plans.unlock(writer));
    const inspection = await inspectCheckoutCleanup(path);
    assert.equal(inspection.kind, "clean");
    await git(path, ["switch", "--detach"]);
    await git(path, ["commit", "--allow-empty", "-m", "Unpublished detached commit"]);
    await assert.rejects(removeInspectedCheckout(project, path, inspection), /HEAD|changed/);
    assert.equal(await git(path, ["log", "-1", "--format=%s"]), "Unpublished detached commit");
});

async function withGitScript<T>(root: string, script: string, operation: () => Promise<T>) {
    const bin = join(root, ".wld", "git-shim");
    await mkdir(bin, { recursive: true });
    await writeFile(
        join(bin, "git"),
        `#!/bin/sh
export PATH="${"${PATH#*:}"}"
${script}
exec git "$@"
`,
        { mode: 0o700 },
    );
    return await withProcessGlobalTestLock(async () => {
        const path = process.env.PATH;
        process.env.PATH = `${bin}:${path ?? ""}`;
        try {
            return await operation();
        } finally {
            if (path === undefined) delete process.env.PATH;
            else process.env.PATH = path;
        }
    });
}

test(
    "cleanup keeps all leftovers when the landing branch resets during inspection",
    { skip: process.platform === "win32" },
    async (t) => {
        const root = await checkout(t);
        const project = await projects.open(root);
        const { plans, registry, delivered, writer, path, branch, planningBranch, baseCommit, commit } =
            await deliveredWorktreeFixture(project, "reset-during-cleanup");
        t.after(() => plans.unlock(writer));
        await git(root, ["branch", planningBranch, baseCommit]);
        const result = await withGitScript(
            root,
            `
if [ "$*" = 'worktree list --porcelain -z' ]; then
    git update-ref refs/heads/main ${baseCommit} || exit $?
fi`,
            () => cleanDeliveredPlan(project, writer),
        );
        assert.equal(await git(root, ["rev-parse", "main"]), baseCommit);
        assert.equal(result.kind, "kept", JSON.stringify(result));
        assert.match(result.leftovers[0]?.reason ?? "", /landing branch main no longer contains/);
        assert.equal(await git(path, ["rev-parse", "HEAD"]), commit);
        assert.equal(await git(root, ["rev-parse", branch]), commit);
        assert.equal(await git(root, ["rev-parse", planningBranch]), baseCommit);
        assert.ok((await registry.get(delivered.id))?.worktree);
    },
);

test("CORE-PUB-15: cleanup removes clean Plan and staging checkouts with CRLF conversion", async (t) => {
    const root = await checkout(t);
    await writeFile(join(root, ".gitattributes"), "converted.txt text eol=crlf\n");
    await writeFile(join(root, "converted.txt"), "line\r\n");
    await git(root, ["add", ".gitattributes", "converted.txt"]);
    await git(root, ["commit", "-m", "Add CRLF checkout file"]);
    const project = await projects.open(root);
    const { plans, writer, delivered, path, branch, commit } = await deliveredWorktreeFixture(project, "line-endings");
    t.after(() => plans.unlock(writer));
    const stage = join(project.path, "staging", delivered.id);
    await git(root, ["worktree", "add", "--detach", stage, commit]);
    assert.equal(await readFile(join(path, "converted.txt"), "utf8"), "line\r\n");
    assert.equal(await readFile(join(stage, "converted.txt"), "utf8"), "line\r\n");
    assert.equal(await removeCleanPublicationStage(project, delivered.id, commit), true);
    await assert.rejects(lstat(stage), { code: "ENOENT" });
    const cleanup = await cleanDeliveredPlan(project, writer);
    assert.equal(cleanup.kind, "removed", JSON.stringify(cleanup));
    await assert.rejects(lstat(path), { code: "ENOENT" });
    assert.equal(await git(root, ["branch", "--list", branch]), "");
});

for (const change of [
    "untracked file",
    "earlier submodule edit",
    "file in an empty directory",
    "file in an earlier submodule's empty directory",
    "unpublished source tip",
    "landing branch reset",
]) {
    test(
        `CORE-PUB-18: cleanup keeps the checkout when inspection finds ${change}`,
        { skip: process.platform === "win32" },
        async (t) => {
            const root = await checkout(t);
            const dependency = await checkout(t, dependencyRepo);
            for (const name of ["first", "last"])
                await git(root, ["-c", "protocol.file.allow=always", "submodule", "add", dependency, name]);
            await git(root, ["commit", "-m", "Add dependencies"]);
            const project = await projects.open(root);
            const { plans, delivered, registry, writer, path, branch, planningBranch, baseCommit, commit } =
                await deliveredWorktreeFixture(project, "scan-race");
            t.after(() => plans.unlock(writer));
            await git(path, ["-c", "protocol.file.allow=always", "submodule", "update", "--init"]);
            const submoduleScratch = change === "file in an earlier submodule's empty directory";
            await mkdir(join(path, submoduleScratch ? "first/scratch" : "scratch"));
            const localFile = join(
                path,
                submoduleScratch
                    ? "first/scratch/local.txt"
                    : change === "untracked file"
                      ? "local.txt"
                      : change === "earlier submodule edit"
                        ? "first/file.txt"
                        : "scratch/local.txt",
            );
            const unpublished =
                change === "unpublished source tip"
                    ? await git(root, ["commit-tree", `${commit}^{tree}`, "-p", commit, "-m", "Unpublished commit"])
                    : undefined;
            let mutation = `printf 'unpublished work\n' > "${localFile}"`;
            if (unpublished) mutation = `git -C "${root}" update-ref refs/heads/${branch} ${unpublished} ${commit}`;
            if (change === "landing branch reset")
                mutation = `git -C "${root}" update-ref refs/heads/main ${baseCommit} ${commit}`;
            await git(root, ["branch", planningBranch, baseCommit]);
            const firstScan = change === "untracked file" || change === "earlier submodule edit";
            const marker = join(root, ".wld", "first-scan");
            const result = await withGitScript(
                root,
                `
${
    submoduleScratch
        ? `case "$PWD:$*" in */last:*' ls-files --others -z') ${mutation} || exit $? ;; esac`
        : `case "$PWD:$*" in
    */last:*rev-list*)
        if [ -f "${marker}" ] || [ '${firstScan}' = true ]; then
            ${mutation} || exit $?
        else
            touch "${marker}" || exit $?
        fi ;;
esac`
}`,
                () => cleanDeliveredPlan(project, writer),
            );
            if (unpublished) assert.equal(await git(root, ["rev-parse", branch]), unpublished);
            else if (change === "landing branch reset")
                assert.equal(await git(root, ["rev-parse", "main"]), baseCommit);
            assert.equal(await readFile(join(path, "scan-race.txt"), "utf8"), "delivered\n");
            assert.equal(result.kind, "kept", JSON.stringify(result));
            if (!unpublished && change !== "landing branch reset")
                assert.equal(await readFile(localFile, "utf8"), "unpublished work\n");
            assert.equal(await git(path, ["rev-parse", "HEAD"]), unpublished ?? commit);
            assert.equal(await git(root, ["rev-parse", planningBranch]), baseCommit);
            assert.equal((await plans.get(delivered.id)).state.status, "verified");
            assert.ok((await registry.get(delivered.id))?.worktree);
        },
    );
}

test(
    "CORE-PUB-18: cleanup keeps an unpublished submodule branch created during final checkout checks",
    { skip: process.platform === "win32" },
    async (t) => {
        const root = await checkout(t);
        const dependency = await checkout(t, dependencyRepo);
        await git(root, ["-c", "protocol.file.allow=always", "submodule", "add", dependency, "dependency"]);
        await git(root, ["commit", "-m", "Add dependency"]);
        const project = await projects.open(root);
        const { plans, delivered, registry, writer, path, commit, checkoutId } = await deliveredWorktreeFixture(
            project,
            "save-branch",
        );
        t.after(() => plans.unlock(writer));
        await git(path, ["-c", "protocol.file.allow=always", "submodule", "update", "--init"]);
        const submodule = join(path, "dependency");
        await configureFixtureIdentity(submodule);
        const unpublished = await git(submodule, [
            "commit-tree",
            "HEAD^{tree}",
            "-p",
            "HEAD",
            "-m",
            "Unpublished work",
        ]);
        assert.equal(await git(submodule, ["rev-list", "--all", "--reflog", "--not", "--remotes"]), "");
        const marker = join(root, ".wld", "first-head-check");
        const branchCreated = join(root, ".wld", "branch-created");
        const result = await withGitScript(
            root,
            `
case "$PWD:$*" in
    */worktrees/${checkoutId}:*' rev-parse --verify HEAD^{commit}')
        if [ -f "${marker}" ]; then
            git -C "${submodule}" branch saved ${unpublished} && touch "${branchCreated}" || exit $?
        else
            touch "${marker}" || exit $?
        fi ;;
esac`,
            () => cleanDeliveredPlan(project, writer),
        );
        assert.ok((await lstat(branchCreated)).isFile());
        assert.equal(result.kind, "kept", JSON.stringify(result));
        assert.equal(await git(submodule, ["rev-parse", "refs/heads/saved"]), unpublished);
        assert.equal(await git(path, ["rev-parse", "HEAD"]), commit);
        assert.ok((await registry.get(delivered.id))?.worktree);
    },
);

test(
    "CORE-PUB-18: Git cannot change the source or landing tip during worktree removal",
    { skip: process.platform === "win32" },
    async (t) => {
        const root = await checkout(t);
        const project = await projects.open(root);
        const { plans, writer, path, branch, baseCommit, commit } = await deliveredWorktreeFixture(
            project,
            "ref-locks",
        );
        t.after(() => plans.unlock(writer));
        const result = await withGitScript(
            root,
            `
case "$*" in
    'worktree remove '*)
        for ref in refs/heads/${branch} refs/heads/main; do
            if git update-ref "$ref" ${baseCommit} ${commit}; then exit 1; fi
        done ;;
esac`,
            () => cleanDeliveredPlan(project, writer),
        );
        assert.equal(result.kind, "removed", JSON.stringify(result));
        await assert.rejects(lstat(path), { code: "ENOENT" });
        assert.equal(await git(root, ["rev-parse", "main"]), commit);
        assert.equal(await git(root, ["branch", "--list", branch]), "");
    },
);
