import { rm as fsRm, writeFile as fsWriteFile } from "node:fs/promises";
import { test } from "node:test";
import { assertEquals, assertRejects } from "../../test-support/assertions.ts";
import { defineCommittedGitFixture, git } from "../../test-support/git-test-fixture.ts";
import {
    defaultPlanBranchName,
    deletePlanBranch,
    ensurePlanBranch,
    repositoryDefaultBranch,
    shouldAdoptPlanBranch,
} from "./plan-branch.ts";
import { setCustomSetting } from "@runwield/pi-ai/settings";

const repo = defineCommittedGitFixture();

test("Plan Branch names use the full worktree slug", () => {
    assertEquals(defaultPlanBranchName("Fix/API auth"), "plan/fix-api-auth");
    assertEquals(defaultPlanBranchName("A".repeat(60)), `plan/${"a".repeat(48)}`);
});

test("Plan Branch starts from an explicit source and existing work is retained", async () => {
    const root = await repo.checkout();
    try {
        await git(root, ["checkout", "-b", "release"]);
        await fsWriteFile(`${root}/release.txt`, "release\n");
        await git(root, ["add", "."]);
        await git(root, ["commit", "-m", "release"]);
        const head = await git(root, ["rev-parse", "HEAD"]);
        assertEquals(
            await ensurePlanBranch({ projectRoot: root, planId: "fix", planName: "fix", sourceBranch: "release" }),
            {
                branch: "plan/fix",
                created: true,
            },
        );
        assertEquals(await git(root, ["rev-parse", "plan/fix"]), head);
        assertEquals(
            await ensurePlanBranch({ projectRoot: root, planId: "fix", planName: "fix", sourceBranch: "main" }),
            {
                branch: "plan/fix",
                created: false,
            },
        );
        assertEquals(await git(root, ["rev-parse", "plan/fix"]), head);
        assertEquals(await git(root, ["branch", "--show-current"]), "release");
    } finally {
        await fsRm(root, { recursive: true });
    }
});

test("a Plan Branch can be reserved at an exact commit instead of the source branch tip", async () => {
    const root = await repo.checkout();
    try {
        const start = await git(root, ["rev-parse", "HEAD"]);
        await git(root, ["commit", "--allow-empty", "-m", "Later commit"]);
        const options = { projectRoot: root, planId: "exact", planName: "exact", sourceBranch: "main" };
        await assertRejects(() => ensurePlanBranch({ ...options, sourceCommit: "-invalid" }));
        assertEquals(await git(root, ["branch", "--list", "plan/*"]), "");
        const { branch } = await ensurePlanBranch({ ...options, sourceCommit: start });
        assertEquals(await git(root, ["rev-parse", branch]), start);
    } finally {
        await fsRm(root, { recursive: true });
    }
});

test("Plan Branch defaults to main locally rather than the current checkout", async () => {
    const root = await repo.checkout();
    try {
        const base = await git(root, ["rev-parse", "main"]);
        await git(root, ["checkout", "-b", "scratch"]);
        await git(root, ["commit", "--allow-empty", "-m", "scratch"]);
        await ensurePlanBranch({ projectRoot: root, planId: "fix", planName: "fix" });
        assertEquals(await git(root, ["rev-parse", "plan/fix"]), base);
        assertEquals(await git(root, ["branch", "--show-current"]), "scratch");
        await assertRejects(
            () =>
                ensurePlanBranch({
                    projectRoot: root,
                    planId: "missing",
                    planName: "missing",
                    sourceBranch: "missing",
                }),
            Error,
            "Source branch does not exist",
        );
    } finally {
        await fsRm(root, { recursive: true });
    }
});

test("Plan Branch uses origin's default and explicit remote sources", async () => {
    const remote = await repo.checkout();
    const root = await repo.checkout();
    try {
        await git(remote, ["branch", "-m", "master"]);
        await git(remote, ["commit", "--allow-empty", "-m", "remote default"]);
        const base = await git(remote, ["rev-parse", "HEAD"]);
        await git(root, ["remote", "add", "origin", remote]);
        await ensurePlanBranch({ projectRoot: root, planId: "default", planName: "default" });
        assertEquals(await git(root, ["rev-parse", "plan/default"]), base);
        await git(remote, ["branch", "release"]);
        await ensurePlanBranch({
            projectRoot: root,
            planId: "release",
            planName: "release",
            sourceBranch: "origin/release",
        });
        assertEquals(await git(root, ["rev-parse", "plan/release"]), base);
    } finally {
        await fsRm(root, { recursive: true });
        await fsRm(remote, { recursive: true });
    }
});

test("a tracked default branch can be prepared offline from its saved Git ref", async () => {
    const root = await repo.checkout();
    try {
        const main = await git(root, ["rev-parse", "main"]);
        await git(root, ["update-ref", "refs/remotes/origin/stable", main]);
        await git(root, ["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/stable"]);
        assertEquals(await repositoryDefaultBranch(root), "stable");
        assertEquals(await git(root, ["rev-parse", "refs/heads/stable"]), main);
    } finally {
        await fsRm(root, { recursive: true });
    }
});

test("only standalone Planned Changes without an authored Plan Branch adopt one", async () => {
    const projectRoot = await repo.checkout();
    try {
        assertEquals(shouldAdoptPlanBranch(projectRoot, { classification: "PLANNED_CHANGE" }), true);
        assertEquals(shouldAdoptPlanBranch(projectRoot, { classification: "PLANNED_CHANGE" }), true);
        assertEquals(shouldAdoptPlanBranch(projectRoot, { classification: "PROJECT" }), false);
        assertEquals(shouldAdoptPlanBranch(projectRoot, { classification: "QUICK_FIX" }), false);
        assertEquals(
            shouldAdoptPlanBranch(projectRoot, { classification: "PLANNED_CHANGE", parentPlan: "epic" }),
            false,
        );
        assertEquals(
            shouldAdoptPlanBranch(projectRoot, { classification: "PLANNED_CHANGE", targetBranch: " plan/custom " }),
            false,
        );
        await setCustomSetting("plans", { autoMergeIntoTargetBranch: true }, "project", projectRoot);
        assertEquals(shouldAdoptPlanBranch(projectRoot, { classification: "PLANNED_CHANGE" }), false);
    } finally {
        await fsRm(projectRoot, { recursive: true });
    }
});

test("branch cleanup leaves both refs when the inspected branch tip has moved", async () => {
    const root = await repo.checkout();
    try {
        const base = await git(root, ["rev-parse", "main"]);
        const { branch } = await ensurePlanBranch({ projectRoot: root, planId: "cleanup", planName: "cleanup" });
        const reservation = `refs/runwield/plan-branches/${branch}`;
        const owner = await git(root, ["rev-parse", reservation]);
        await git(root, ["commit", "--allow-empty", "-m", "Advance branch"]);
        const latest = await git(root, ["rev-parse", "HEAD"]);
        await git(root, ["update-ref", `refs/heads/${branch}`, latest, base]);
        await assertRejects(() => deletePlanBranch(root, "cleanup", branch, base), Error, "changed or is in use");
        assertEquals(await git(root, ["rev-parse", branch]), latest);
        assertEquals(await git(root, ["rev-parse", reservation]), owner);
    } finally {
        await fsRm(root, { recursive: true });
    }
});

test("branch cleanup leaves both refs when the verified landing tip changes", async () => {
    const root = await repo.checkout();
    try {
        const base = await git(root, ["rev-parse", "main"]);
        await git(root, ["commit", "--allow-empty", "-m", "Deliver change"]);
        const tip = await git(root, ["rev-parse", "main"]);
        const { branch } = await ensurePlanBranch({ projectRoot: root, planId: "cleanup", planName: "cleanup" });
        const reservation = `refs/runwield/plan-branches/${branch}`;
        const owner = await git(root, ["rev-parse", reservation]);
        const ref = "refs/heads/main";
        await git(root, ["update-ref", ref, base, tip]);
        await assertRejects(() => deletePlanBranch(root, "cleanup", branch, tip, { ref, tip }), Error, ref);
        assertEquals(await git(root, ["rev-parse", branch]), tip);
        assertEquals(await git(root, ["rev-parse", reservation]), owner);
    } finally {
        await fsRm(root, { recursive: true });
    }
});
