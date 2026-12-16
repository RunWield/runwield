import { deepEqual, equal, rejects } from "node:assert/strict";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { approvalHash, openPlanStore } from "@runwield/plan-store";
import { openRegistry, projects, planWorkspace } from "@runwield/projects";
import { openCheckoutWorkflow } from "@runwield/workflow/checkout";
import { defineCommittedGitFixture, git } from "../../git-test-fixture.ts";

const fixture = defineCommittedGitFixture({ "file.txt": "before", "generated.txt": "tracked" });

async function execution(t: TestContext) {
    const root = await fixture.checkout();
    const project = await projects.open(root);
    const { plans } = openPlanStore(project);
    const draft = await plans.write({ name: "feature", body: "Update file.txt" });
    const writer = await plans.lock(draft.id, "review");
    await plans.approve(draft.id, approvalHash(draft.body), writer);
    await plans.advance(writer, { type: "set_status", status: "ready_for_work" });
    await plans.unlock(writer);
    const workflow = await openCheckoutWorkflow({ cwd: root, planId: draft.id, planName: draft.name });
    const started = await workflow.startOrResume();
    t.after(async () => {
        await started.release();
        await rm(root, { recursive: true, force: true });
        await rm(project.path, { recursive: true, force: true });
    });
    return {
        project,
        root,
        id: draft.id,
        cwd: started.state.executionCwd!,
        complete: () => started.acceptCompletion({ executionReport: "Done" }),
    };
}

test("implementation keeps the Project marker, saved state and primary staging out of the commit", async (t) => {
    const { project, root, cwd, id, complete } = await execution(t);
    const marker = join(root, ".wld", "project.json");
    const original = await readFile(marker, "utf8");
    await openRegistry(project).linkSession(id, "session-1");
    await writeFile(join(root, "file.txt"), "primary staged");
    await git(root, ["add", "file.txt"]);
    await writeFile(join(root, "file.txt"), "primary unstaged");
    await writeFile(join(cwd, "file.txt"), "implementation");
    await mkdir(join(cwd, ".wld"), { recursive: true });
    await writeFile(join(cwd, ".wld", "team.md"), "shared project guidance");
    await writeFile(join(cwd, "[literal].ts"), "export {}");
    await complete();
    equal(await git(root, ["show", ":file.txt"]), "primary staged");
    equal(await readFile(join(root, "file.txt"), "utf8"), "primary unstaged");
    equal(await readFile(marker, "utf8"), original);
    equal(await git(cwd, ["show", "HEAD:file.txt"]), "implementation");
    deepEqual((await git(cwd, ["ls-tree", "-r", "--name-only", "HEAD"])).split("\n"), [
        ".wld/team.md",
        "[literal].ts",
        "file.txt",
        "generated.txt",
    ]);
    deepEqual((await openRegistry(project).get(id))?.sessions, ["session-1"]);
});

test("checkpoint respects ignored files and the staged removal of a generated file", async (t) => {
    const { cwd, complete } = await execution(t);
    await writeFile(join(cwd, ".gitignore"), "generated.txt\n.wld/\n");
    await git(cwd, ["rm", "--cached", "generated.txt"]);
    await mkdir(join(cwd, ".wld"), { recursive: true });
    await writeFile(join(cwd, ".wld", "local.json"), "private");
    await complete();
    equal(await readFile(join(cwd, "generated.txt"), "utf8"), "tracked");
    equal(await git(cwd, ["ls-tree", "-r", "--name-only", "HEAD"]), ".gitignore\nfile.txt");
});

test("unpublished work includes untracked files and unfinished publication staging", async (t) => {
    const { cwd, id, project } = await execution(t);
    const workspace = planWorkspace(project);
    const commit = await git(cwd, ["rev-parse", "HEAD"]);
    equal(await workspace.hasUnpublishedWork(id, commit), false);
    await writeFile(join(cwd, "untracked"), "pending");
    equal(await workspace.hasUnpublishedWork(id, commit), true);
    await rm(join(cwd, "untracked"));
    const stage = join(project.path, "staging", id);
    await mkdir(stage, { recursive: true });
    await writeFile(join(stage, "partial"), "staged");
    equal(await workspace.hasUnpublishedWork(id, commit), true);
    await rejects(readFile(join(project.root, "partial")), { code: "ENOENT" });
    equal(await readFile(join(stage, "partial"), "utf8"), "staged");
});
