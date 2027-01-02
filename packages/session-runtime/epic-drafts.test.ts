import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { projectGit, projects } from "@runwield/projects";
import { openPlanStore, approvalHash, planRevision } from "@runwield/plan-store";
import { setExactProjectCustomSetting } from "@runwield/pi-ai/settings";
import { resolveEpicContinuation } from "@runwield/workflow/epic-continuation";
import { finalizeEpic, identifyEpic } from "./epic-drafts.ts";

test("Epic drafts resolve dependencies by ID, reject cycles and wait for verified work", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "slicer-"));
    const { plans } = openPlanStore(await projects.open(cwd));
    const epic = await plans.write({ type: "epic", name: "delivery", body: "Split this work" });
    await plans.approve(epic.id, approvalHash(epic.body));
    const writer = await plans.lock(epic.id, "test");
    await plans.advance(writer, { type: "set_status", status: "ready_for_decomposition" });
    await plans.unlock(writer);
    const identity = await identifyEpic(cwd, epic.id);
    const draft = (title: string, order: number, dependencies: string[]) => ({
        title,
        order,
        dependencies,
        summary: title,
        content: "Implement " + title,
        affectedPaths: ["src"],
        executionAgent: "engineer" as const,
        collaborationRecommendation: "autonomous" as const,
    });
    await assert.rejects(finalizeEpic(cwd, epic.name, [draft("b", 2, ["a"]), draft("a", 1, ["b"])], identity), /cycle/);
    assert.equal((await plans.list()).length, 1);
    await finalizeEpic(cwd, epic.name, [draft("b", 2, ["a"]), draft("a", 1, [])], identity);
    const first = await plans.get("a");
    const second = await plans.get("b");
    assert.deepEqual(second.dependencies, [first.id]);
    await assert.rejects(plans.write({ id: first.id, dependencies: [second.id] }), /indirectly/);
    const next = () => resolveEpicContinuation({ cwd, completedPlanName: first.name, completedPlanId: first.id });
    assert.equal((await next()).kind, "none");
    const active = await plans.lock(first.id, "verify");
    await plans.advance(active, { type: "user_verify", note: "checked", at: new Date().toISOString() });
    await plans.unlock(active);
    assert.equal((await next()).childAttrs?.planId, second.id);
    await plans.approve(second.id, approvalHash(second.body));
    const parent = await plans.lock(epic.id, "hold");
    await plans.advance(parent, { type: "set_status", status: "on_hold" });
    await plans.unlock(parent);
    assert.equal((await next()).kind, "blocked");
    const blocked = await plans.lock(second.id, "start");
    await assert.rejects(plans.start(blocked), /parent/);
    await plans.unlock(blocked);
});

test("an Epic approved for later cannot start integration after the Project target changes", async (t) => {
    const cwd = await mkdtemp(join(tmpdir(), "slicer-target-"));
    t.after(() => rm(cwd, { recursive: true, force: true }));
    const git = (...args: string[]) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();
    git("init", "-q", "-b", "main");
    git("config", "user.name", "Test User");
    git("config", "user.email", "test@example.com");
    git("commit", "-q", "--allow-empty", "-m", "Base");
    git("branch", "other");
    const project = await projects.open(cwd);
    const { plans } = openPlanStore(project);
    setExactProjectCustomSetting("targetBranch", "main", cwd);
    const epic = await plans.write({ type: "epic", name: "delivery", body: "Split this work" });
    const writer = await plans.lock(epic.id, "Plan Review");
    await plans.saveReview({
        documents: [
            { writer, expectedRevision: planRevision(epic), delivery: { kind: "git", target: "main", merge: "user" } },
        ],
        approved: true,
    });
    await plans.unlock(writer);
    setExactProjectCustomSetting("targetBranch", "other", cwd);
    const identity = await identifyEpic(cwd, epic.id);
    const slice = () =>
        finalizeEpic(
            cwd,
            epic.id,
            [
                {
                    title: "child",
                    order: 1,
                    dependencies: [],
                    summary: "Child change",
                    content: "Implement the child change",
                    affectedPaths: ["src"],
                    executionAgent: "engineer",
                    collaborationRecommendation: "autonomous",
                },
            ],
            identity,
        );
    await assert.rejects(slice(), /delivery changed after approval/);
    assert.equal(await projectGit.worktree(project, epic.id), undefined);
    assert.equal((await plans.list()).length, 1);
    assert.equal((await plans.get(epic.id)).state.status, "ready_for_decomposition");
    setExactProjectCustomSetting("targetBranch", "main", cwd);
    await slice();
    const execution = (await plans.get(epic.id)).state.execution;
    assert.equal(execution?.mode === "worktree" && execution.baseBranch, "main");
});

test("re-slicing updates child settings and clears old targets on all draft children", async (t) => {
    const cwd = await mkdtemp(join(tmpdir(), "reslice-"));
    t.after(() => rm(cwd, { recursive: true, force: true }));
    const { plans } = openPlanStore(await projects.open(cwd));
    const epic = await plans.write({ type: "epic", name: "family", body: "# Family" });
    const draft = (name: string) =>
        plans.write({
            name,
            parentId: epic.id,
            body: "# Old",
            settings: {
                targetBranch: `wld/${epic.id}`,
                summary: "Old",
                tickets: [{ url: "https://example.test/ticket" }],
                workKind: "DOCUMENTATION",
            },
        });
    const existing = await draft("existing");
    const untouched = await draft("untouched");
    await plans.approve(epic.id, approvalHash(epic.body));
    const writer = await plans.lock(epic.id, "review");
    await plans.advance(writer, { type: "set_status", status: "ready_for_decomposition" });
    await plans.unlock(writer);
    const descriptor = (title: string, order: number) => ({
        title,
        order,
        dependencies: [],
        summary: "Revised",
        content: "# Revised",
        affectedPaths: ["src"],
        executionAgent: "engineer" as const,
        collaborationRecommendation: "autonomous" as const,
    });
    await finalizeEpic(
        cwd,
        epic.id,
        [descriptor("existing", 2), descriptor("new", 3)],
        await identifyEpic(cwd, epic.id),
    );
    const updated = await plans.get(existing.id);
    assert.equal(updated.body, "# Revised");
    assert.equal(updated.settings.order, 2);
    assert.equal(updated.settings.summary, "Revised");
    assert.equal(updated.settings.workKind, "DOCUMENTATION");
    assert.deepEqual(updated.settings.tickets, existing.settings.tickets);
    for (const name of [existing.id, untouched.id, "new"])
        assert.equal((await plans.get(name)).settings.targetBranch, undefined);
    assert.equal((await plans.get(untouched.id)).settings.summary, "Old");
});
