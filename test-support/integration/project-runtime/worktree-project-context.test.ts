import { deepEqual, equal, rejects } from "node:assert/strict";
import { mkdir, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { openRegistry, projectGit, projects } from "@runwield/projects";
import { defineCommittedGitFixture, git } from "../../git-test-fixture.ts";

const fixture = defineCommittedGitFixture();

async function checkout(t: TestContext) {
    const root = await fixture.checkout();
    const project = await projects.open(root);
    t.after(async () => {
        await rm(root, { recursive: true, force: true });
        await rm(project.path, { recursive: true, force: true });
    });
    return project;
}

test("independent Plan worktrees use the selected branch and leave primary edits and staging alone", async (t) => {
    const project = await checkout(t);
    const { root } = project;
    await writeFile(join(root, "README.md"), "staged");
    await git(root, ["add", "README.md"]);
    await writeFile(join(root, "README.md"), "unstaged");
    await writeFile(join(root, "local.txt"), "private");
    const before = await git(root, ["status", "--porcelain"]);
    const [a, b] = await Promise.all(["first", "second"].map((id) => projectGit.prepareWorktree(project, id, "main")));
    equal(a.path, join(project.path, "worktrees", "first"));
    equal(b.path, join(project.path, "worktrees", "second"));
    await writeFile(join(a.path, "README.md"), "first");
    equal(await readFile(join(b.path, "README.md"), "utf8"), "# Fixture\n");
    await rejects(readFile(join(b.path, "local.txt")), { code: "ENOENT" });
    equal((await projects.open(a.path)).id, project.id);
    equal((await projects.open(b.path)).root, project.root);
    equal(await git(root, ["status", "--porcelain"]), before);
    equal(await git(root, ["show", ":README.md"]), "staged");
    equal(await readFile(join(root, "README.md"), "utf8"), "unstaged");
});

test("retry restores a missing registration without losing the existing checkout or Session links", async (t) => {
    const project = await checkout(t);
    const registry = openRegistry(project);
    const tree = await projectGit.prepareWorktree(project, "feature", "main");
    await registry.linkSession("feature", "session");
    await registry.setWorktree("feature", undefined);
    await writeFile(join(tree.path, "notes"), "unfinished");
    deepEqual(await projectGit.prepareWorktree(project, "feature", "main"), tree);
    equal(await readFile(join(tree.path, "notes"), "utf8"), "unfinished");
    deepEqual(await registry.get("feature"), { sessions: ["session"], worktree: "worktrees/feature" });
});

test("retry refuses an independent checkout with the expected name and branch", async (t) => {
    const project = await checkout(t);
    const path = join(project.path, "worktrees", "feature");
    await mkdir(path, { recursive: true });
    await git(path, ["init", "-b", "wld/feature"]);
    await writeFile(join(path, "notes"), "unrelated");
    await rejects(projectGit.prepareWorktree(project, "feature", "main"), /does not belong/);
    equal(await readFile(join(path, "notes"), "utf8"), "unrelated");
    equal(await openRegistry(project).get("feature"), undefined);
});

test("a redirected worktrees folder is rejected before Git writes files or creates a branch", async (t) => {
    const project = await checkout(t);
    const outside = join(project.root, "outside");
    await mkdir(outside);
    await symlink(outside, join(project.path, "worktrees"), "junction");
    await rejects(projectGit.prepareWorktree(project, "feature", "main"), /Symbolic link/);
    deepEqual(await readdir(outside), []);
    equal(await git(project.root, ["branch", "--list", "wld/feature"]), "");
});
