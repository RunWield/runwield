import { afterEach, expect, test } from "bun:test";
import { rm } from "node:fs/promises";
import { openPlanStore } from "@runwield/plan-store";
import { projectGit, projects } from "@runwield/projects";
import { setExactProjectCustomSetting } from "@runwield/pi-ai/settings";
import { defineCommittedGitFixture, git } from "../../test-support/git-test-fixture.ts";
import { resolvePlanDelivery, resolvePlanTarget } from "./plan-target.ts";

const repo = defineCommittedGitFixture();
const roots: string[] = [];
afterEach(async () => {
    await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true })));
});

async function fixture() {
    const root = await repo.checkout();
    roots.push(root);
    const project = await projects.open(root);
    return { root, project, plans: openPlanStore(project).plans };
}

test("CORE-EPIC-8: Epics use the default or explicit target, not the planning checkout source", async () => {
    const { root, project, plans } = await fixture();
    await git(root, ["switch", "-c", "feature"]);
    const epic = await plans.write({ name: "bigger change", type: "epic", body: "# Epic" });
    await projectGit.createPlanningCheckout(project, {
        sessionId: "session-default",
        planId: epic.id,
        targetBranch: "feature",
        startCommit: await projectGit.branchHead(root, "feature"),
    });
    expect(await resolvePlanTarget(project, epic)).toBe("main");
    await setExactProjectCustomSetting("targetBranch", "configured", root);
    expect(await resolvePlanTarget(project, epic)).toBe("configured");
    expect(await resolvePlanTarget(project, { ...epic, settings: { targetBranch: "epic/bigger-change" } })).toBe(
        "configured",
    );
    expect(await resolvePlanTarget(project, { ...epic, settings: { targetBranch: "explicit" } })).toBe("explicit");
});

test("CORE-EPIC-8: an unknown repository default does not turn the launch branch into the Epic target", async () => {
    const { root, project, plans } = await fixture();
    await git(root, ["branch", "-m", "feature"]);
    await git(root, ["config", "init.defaultBranch", "trunk"]);
    const epic = await plans.write({ name: "bigger change", type: "epic", body: "# Epic" });
    const change = await plans.write({ name: "standalone", body: "# Change" });
    await expect(resolvePlanTarget(project, epic)).rejects.toThrow("Could not determine the repository default branch");
    expect(await resolvePlanDelivery(project, change)).toMatchObject({ target: "feature" });
});

test("CORE-EPIC-9: a stale child target cannot stand in for the Epic integration branch", async () => {
    const { project, plans } = await fixture();
    const epic = await plans.write({ name: "bigger change", type: "epic", body: "# Epic" });
    const child = await plans.write({
        name: "slice",
        parentId: epic.id,
        body: "# Slice",
        settings: { targetBranch: `wld/${epic.id}` },
    });
    await expect(resolvePlanTarget(project, child)).rejects.toThrow(
        `Epic ${epic.name} has no registered integration branch.`,
    );
    await projectGit.prepareWorktree(project, epic.id, "main");
    await projectGit.useWorktreeBranch(project, epic.id, "epic/bigger-change");
    expect(await resolvePlanTarget(project, child)).toBe("epic/bigger-change");
    expect(await resolvePlanDelivery(project, child)).toEqual({
        kind: "git",
        target: "epic/bigger-change",
        landingBranch: "epic/bigger-change",
        merge: "runwield",
    });
});

test("CORE-EPIC-10: child overrides take effect only after detachment", async () => {
    const { project, plans } = await fixture();
    const epic = await plans.write({ name: "bigger change", type: "epic", body: "# Epic" });
    await projectGit.prepareWorktree(project, epic.id, "main");
    await projectGit.useWorktreeBranch(project, epic.id, "epic/bigger-change");
    const child = await plans.write({
        name: "slice",
        parentId: epic.id,
        body: "# Slice",
        settings: { targetBranch: "feature", deliveryBranch: "delivery" },
    });
    expect(await resolvePlanTarget(project, child)).toBe("epic/bigger-change");
    expect(await resolvePlanDelivery(project, child)).toEqual({
        kind: "git",
        target: "epic/bigger-change",
        landingBranch: "epic/bigger-change",
        merge: "runwield",
    });
    const detached = await plans.write({ id: child.id, parentId: null });
    expect(await resolvePlanDelivery(project, detached)).toEqual({
        kind: "git",
        target: "feature",
        landingBranch: "delivery",
        merge: "user",
    });
});

test("Sequence children use an explicit override before the common target", async () => {
    const { project, plans } = await fixture();
    const sequence = await plans.write({
        name: "series",
        type: "sequence",
        body: "# Series",
        settings: { targetBranch: "main" },
    });
    const child = await plans.write({ name: "step", parentId: sequence.id, body: "# Step" });
    expect(await resolvePlanTarget(project, child)).toBe("main");
    expect(await resolvePlanTarget(project, { ...child, settings: { targetBranch: "override" } })).toBe("override");
});
