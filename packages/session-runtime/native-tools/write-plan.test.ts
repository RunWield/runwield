import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, rmdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { projectGit, projects } from "@runwield/projects";
import { openPlanStore } from "@runwield/plan-store";
import type { ToolParameters } from "@runwield/tools";
import { configureFixtureIdentity, git } from "../../../test-support/git-test-fixture.ts";
import { createWritePlanTool } from "./write-plan.ts";

test("write_plan gives each draft an ID and protects both agent and external edits", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "write-plan-"));
    const links: string[] = [];
    const tool = createWritePlanTool(
        cwd,
        {
            recordPlanAssociation({ planId }) {
                links.push(planId);
            },
        },
        { targetBranch: "main", affectedPaths: ["a", "b"], tickets: [{ url: "https://example.org/1" }] },
    );
    const run = (input: ToolParameters<"write_plan">) =>
        tool.execute("call", input, undefined, undefined, {} as ExtensionToolContext);
    const first = await run({ name: "account", body: "scope", type: "epic", executionAgent: "frontend-engineer" });
    const id = first.details!.id;
    const project = await projects.open(cwd);
    const { plans } = openPlanStore(project);
    const initial = (await plans.get(id)).initialSettings;
    assert.deepEqual(initial, {
        targetBranch: "main",
        affectedPaths: "a\nb",
        tickets: "https://example.org/1",
        executionAgent: "frontend-engineer",
    });
    const file = join(project.path, "plans", "account", "body.md");
    assert.equal(await readFile(file, "utf8"), "scope");
    const opened = await run({ id });
    assert.equal(opened.details!.hash, first.details!.hash);
    const writer = await plans.lock(id, "TUI");
    const update = { id, body: "new scope", expectedHash: opened.details!.hash };
    await assert.rejects(run(update), /in use/);
    await plans.unlock(writer);
    await assert.rejects(run({ ...update, targetBranch: "other" }), /initial settings/);
    const next = await run(update);
    assert.deepEqual((await plans.get(id)).initialSettings, initial);
    assert.equal(next.details!.id, id);
    assert.equal((await plans.review(id)).previousBody, "scope");
    assert.equal((await plans.get(id)).state.approvedHash, null);
    await writeFile(file, "editor change");
    await assert.rejects(run({ ...update, expectedHash: next.details!.hash }), /Read the current Plan/);
    assert.equal((await plans.get(id)).body, "editor change");
    assert.equal((await plans.review(id)).previousBody, undefined);
    const child = await run({ name: "step", body: "first", parentId: id });
    const second = await run({ name: "step", body: "second", parentId: id, dependencies: [child.details!.id] });
    assert.equal(second.details!.name, "step-2");
    assert.equal((await plans.get(second.details!.id)).parentId, id);
    assert.deepEqual((await plans.get(second.details!.id)).dependencies, [child.details!.id]);
    assert.deepEqual(links, [id, id, child.details!.id, second.details!.id]);
});

test("retrying the first write recovers the same draft and checkout without replacing newer edits", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "write-plan-retry-"));
    try {
        await git(cwd, ["init", "-b", "feature/login"]);
        await configureFixtureIdentity(cwd);
        await git(cwd, ["commit", "--allow-empty", "-m", "Initial"]);
        const project = await projects.open(cwd);
        const checkout = await projectGit.createPlanningCheckout(project, {
            sessionId: "fixture-session",
            targetBranch: "feature/login",
            startCommit: await git(cwd, ["rev-parse", "HEAD"]),
        });
        await writeFile(join(checkout.path, "notes.txt"), "Keep the planning edits.");
        const { plans } = openPlanStore(project);
        const tool = createWritePlanTool(checkout.path, { recordPlanAssociation() {} });
        const run = (input: ToolParameters<"write_plan">) =>
            tool.execute("call", input, undefined, undefined, {} as ExtensionToolContext);
        const registry = join(project.path, "registry.json");
        await mkdir(registry);
        const result = await run({ name: "login", body: "Initial draft" });
        assert.ok(result.details);
        assert.match(JSON.stringify(result.content), /checkout link failed/);
        const { id, hash } = result.details;
        assert.equal((await plans.get(id)).initialSettings.targetBranch, "feature/login");
        await rmdir(registry);
        await plans.write({ id, expectedBody: "Initial draft", body: "Newer draft" });
        await assert.rejects(run({ id, expectedHash: hash, body: "Initial draft" }), /Read the current Plan/);
        const retry = await run({ name: "login", body: "Initial draft" });
        assert.equal(retry.details?.id, id);
        assert.notEqual(retry.details?.hash, hash);
        const afterBinding = await run({ name: "login", body: "Initial draft" });
        assert.deepEqual(afterBinding.details, retry.details);
        const linked = await projectGit.worktree(project, id);
        assert.equal(linked?.path, checkout.path);
        assert.equal(linked?.branch, checkout.branch);
        assert.equal(await readFile(join(checkout.path, "notes.txt"), "utf8"), "Keep the planning edits.");
        assert.deepEqual(
            (await plans.list()).map((plan) => plan.id),
            [id],
        );
        assert.equal((await plans.get(id)).body, "Newer draft");
    } finally {
        await rm(cwd, { recursive: true, force: true });
    }
});

test("editing an unrelated top-level draft does not claim the current planning checkout", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "write-plan-owner-"));
    try {
        await git(cwd, ["init", "-b", "main"]);
        await configureFixtureIdentity(cwd);
        await git(cwd, ["commit", "--allow-empty", "-m", "Initial"]);
        const project = await projects.open(cwd);
        const { plans } = openPlanStore(project);
        const unrelated = await plans.write({ name: "unrelated", body: "An older draft" });
        const checkout = await projectGit.createPlanningCheckout(project, {
            sessionId: "fixture-session",
            targetBranch: "main",
            startCommit: await git(cwd, ["rev-parse", "HEAD"]),
        });
        const tool = createWritePlanTool(checkout.path, { recordPlanAssociation() {} });
        const run = (input: ToolParameters<"write_plan">) =>
            tool.execute("call", input, undefined, undefined, {} as ExtensionToolContext);
        const opened = await run({ id: unrelated.id });
        await run({ id: unrelated.id, expectedHash: opened.details!.hash, body: "Incidental edit" });
        const intended = await run({ name: "intended", body: "Owns the planning work" });
        assert.equal((await plans.get(unrelated.id)).body, "Incidental edit");
        assert.equal(await projectGit.worktree(project, unrelated.id), undefined);
        assert.equal((await projectGit.worktree(project, intended.details!.id))?.path, checkout.path);
    } finally {
        await rm(cwd, { recursive: true, force: true });
    }
});
