import { test } from "node:test";
import { deepEqual, equal, rejects } from "node:assert/strict";
import { join } from "node:path";
import { writeFile } from "node:fs/promises";
import { openPlanStore } from "@runwield/plan-store";
import { openRegistry, projectGit, projects } from "@runwield/projects";
import { defineCommittedGitFixture, git } from "../../../test-support/git-test-fixture.ts";
import { readScenarioRegistryForPoll } from "./scenario-registry-poll.ts";

const fixture = defineCommittedGitFixture({ "README.md": "# Registry polling\n" });

test("Golden registry polling observes only worktrees registered to saved Plans", async () => {
    const root = await fixture.checkout();
    const project = await projects.open(root);
    const { plans } = openPlanStore(project);
    const plan = await plans.write({ name: "publish", body: "# Publish changes" });
    const ref = await git(root, ["branch", "--show-current"]);
    const branch = String(ref).trim();
    const linked = root + "-unregistered";
    await git(root, ["worktree", "add", "-b", "unregistered", linked]);
    try {
        deepEqual((await readScenarioRegistryForPoll(root)).entries, []);
        const worktree = await projectGit.prepareWorktree(project, plan.id, branch);
        const { entries } = await readScenarioRegistryForPoll(root);
        equal(entries.length, 1);
        equal(entries[0].planId, plan.id);
        equal(entries[0].path, worktree.path);
        await git(root, ["worktree", "remove", worktree.path]);
        await openRegistry(project).setWorktree(plan.id, undefined);
        deepEqual((await readScenarioRegistryForPoll(root)).entries, []);
    } finally {
        await git(root, ["worktree", "remove", linked]);
    }
});

test("Golden registry polling reports unreadable stored registry data", async () => {
    const root = await fixture.checkout();
    const project = await projects.open(root);
    await openPlanStore(project).plans.write({ name: "publish", body: "# Publish changes" });
    await writeFile(join(project.path, "registry.json"), "malformed");
    await rejects(readScenarioRegistryForPoll(root), SyntaxError);
});
