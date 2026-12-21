import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, rmdir, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { projectGit, projects } from "@runwield/projects";
import { approvalHash, openPlanStore, planBodyHash } from "@runwield/plan-store";
import type { ToolParameters } from "@runwield/tools";
import { workflowEvents } from "@runwield/workflow/events";
import { HostedSession } from "../hosted-session.ts";
import type { RuntimeInteractionRequest } from "../interactions.ts";
import { createReadPlanTool } from "./read-plan.ts";
import { configureFixtureIdentity, git } from "../../../test-support/git-test-fixture.ts";
import { createWritePlanTool } from "./write-plan.ts";

async function fixture(t: import("node:test").TestContext) {
    const cwd = await mkdtemp(join(tmpdir(), "write-plan-"));
    const project = await projects.open(cwd);
    const { plans } = openPlanStore(project);
    const requests: RuntimeInteractionRequest[] = [];
    const checks = { atReview: async (_request: RuntimeInteractionRequest) => {} };
    const session = new HostedSession({
        id: "planner",
        cwd,
        interactionAdapter: {
            async requestInteraction(request) {
                requests.push(request);
                await checks.atReview(request);
                return { outcome: "accepted", _meta: { approved: true, approvalAction: "run" } };
            },
        },
    });
    t.after(() => session.dispose());
    const writer = createWritePlanTool(cwd, session, {
        executionAgent: "frontend-engineer",
        targetBranch: "main",
        complexity: "LOW",
        collaborationRecommendation: "pair",
        affectedPaths: ["a", "b"],
        tickets: [{ url: "https://example.org/1" }],
    });
    const reader = createReadPlanTool(cwd);
    const run = (input: ToolParameters<"write_plan">) =>
        writer.execute(crypto.randomUUID(), input, undefined, undefined, {} as ExtensionToolContext);
    const read = (id: string) => reader.execute("read", { id }, undefined, undefined, {} as ExtensionToolContext);
    return { project, plans, session, requests, checks, run, read };
}

test("write_plan saves drafts quietly and refuses a selector-only write", async (t) => {
    const { project, plans, session, requests, run, read } = await fixture(t);
    const first = await run({
        name: "account",
        body: "scope",
        type: "epic",
        settings: { executionAgent: "frontend-engineer" },
    });
    const id = first.details?.id;
    assert(id);
    assert.equal(session.getWorkflowContext()?.planId, id);
    assert.deepEqual((await plans.get(id)).settings, {
        targetBranch: "main",
        complexity: "LOW",
        collaborationRecommendation: "pair",
        affectedPaths: ["a", "b"],
        tickets: [{ url: "https://example.org/1" }],
        executionAgent: "frontend-engineer",
    });
    await assert.rejects(run({ id }), /Use read_plan/);
    const receipt = await read(id);
    const lock = await plans.lock(id, "Other Session");
    const update = { id, body: "new scope", expectedHash: receipt.details.hash };
    await assert.rejects(run(update), /in use/);
    await plans.unlock(lock);
    const revised = await run({ ...update, settings: { targetBranch: "other" } });
    assert.equal(revised.details?.id, id);
    const revisedHash = revised.details?.hash;
    assert(revisedHash);
    assert.equal((await read(id)).details.body, "new scope");
    assert.equal((await plans.get(id)).settings.targetBranch, "other");
    assert.equal((await plans.review(id)).previousBody, "scope");
    assert.equal((await plans.get(id)).state.approvedHash, null);
    await writeFile(join(project.path, "plans", "account", "body.md"), "editor change");
    await assert.rejects(run({ ...update, expectedHash: revisedHash }), /The Plan changed/);
    assert.equal((await read(id)).details.body, "editor change");
    assert.equal((await plans.review(id)).previousBody, undefined);
    const second = await run({ name: "profile", body: "Other scope" });
    assert(second.details?.id);
    assert.equal(session.getWorkflowContext()?.planId, second.details.id);
    assert.equal(session.getWorkflowContext()?.planName, "profile");
    assert.equal(requests.length, 0);
    assert.deepEqual(workflowEvents(session).pending(), []);
});

test("read_plan displays the saved child and its dependency states", async (t) => {
    const { run, read } = await fixture(t);
    const parent = await run({ name: "account", body: "Scope", type: "epic" });
    const parentId = parent.details?.id;
    assert(parentId);
    const first = await run({ name: "step", body: "First", parentId });
    const dependencyId = first.details?.id;
    assert(dependencyId);
    const second = await run({ name: "step", body: "Second", parentId, dependencies: [dependencyId] });
    const id = second.details?.id;
    assert(id);
    assert.deepEqual((await read(id)).content, [
        {
            type: "text",
            text: `step-2 (${id})\nHash: ${second.details?.hash}\nStatus: draft\nParent: ${parentId}\nDependencies: step ${dependencyId} (draft)\n\nSecond`,
        },
    ]);
});

test("an exact read revision lets review replace the body and display its comparison", async (t) => {
    const { project, plans, session, requests, run, read } = await fixture(t);
    const saved = await plans.write({ name: "account", body: "Existing scope" });
    const old = await read(saved.id);
    await writeFile(join(project.path, "plans", saved.name, "body.md"), "External change");
    await assert.rejects(
        run({ id: saved.id, name: "changed", body: "Proposed", mode: "review", expectedHash: old.details.hash }),
        /changed/,
    );
    assert.equal(requests.length, 0);
    assert.deepEqual(workflowEvents(session).pending(), []);
    assert.equal((await plans.get(saved.id)).name, saved.name);
    const current = await read(saved.id);
    const reviewed = await run({
        id: saved.id,
        body: "Revised scope",
        mode: "review",
        expectedHash: current.details.hash,
    });
    assert.equal(requests[0]._meta?.planContent, "Revised scope");
    assert.equal(requests[0]._meta?.previousPlan, "External change");
    assert.equal(reviewed.details?.outcome, "approved_execute");
    assert.equal(reviewed.terminate, true);
    assert.equal(workflowEvents(session).pending()[0].kind, "plan_review");
});

test("reviewing a saved Plan leaves body and metadata untouched until the decision", async (t) => {
    const { project, plans, requests, checks, run } = await fixture(t);
    const saved = await plans.write({ name: "account", body: "Existing scope" });
    const dir = join(project.path, "plans", saved.name);
    const paths = [join(dir, "body.md"), join(dir, `${saved.id}.json`)];
    const snapshot = () =>
        Promise.all(paths.map(async (path) => ({ bytes: await readFile(path), mtime: (await stat(path)).mtimeMs })));
    const before = await snapshot();
    checks.atReview = async () => assert.deepEqual(await snapshot(), before);
    await run({ id: saved.id, mode: "review" });
    assert.equal(requests.length, 1);
    assert.equal((await plans.get(saved.id)).state.approvedHash, approvalHash(saved.body));
});

test("review mode can create one Plan and open one review", async (t) => {
    const { plans, requests, run } = await fixture(t);
    const result = await run({
        name: "new-review",
        body: "# Implementation\n\n## Verification Plan\n\nCheck behavior.",
        mode: "review",
    });
    assert.equal(result.details?.outcome, "approved_execute");
    assert.equal(requests.length, 1);
    assert.deepEqual(
        (await plans.list()).map(({ id }) => id),
        [result.details?.planId],
    );
});

test("review-only submission refuses a Plan that has started execution", async (t) => {
    const { plans, requests, run } = await fixture(t);
    const saved = await plans.write({ name: "running", body: "Approved scope" });
    const writer = await plans.lock(saved.id, "Execution");
    await plans.approve(saved.id, approvalHash(saved.body), writer);
    await plans.start(writer);
    await plans.unlock(writer);

    await assert.rejects(run({ id: saved.id, mode: "review" }), /Plan Deviation or pair checkpoint/);
    assert.equal(requests.length, 0);
    assert.equal((await plans.getById(saved.id)).body, saved.body);
});

test("review and approval use edited Plan settings and do not restore cleared triage choices", async (t) => {
    const { requests, run } = await fixture(t);
    const saved = await run({ name: "edited", body: "Scope" });
    const id = saved.details?.id;
    assert(id);
    await run({ id, settings: { executionAgent: "", collaborationRecommendation: "", complexity: "HIGH" } });
    const accepted = await run({ id, mode: "review" });
    const displayed = requests[0]._meta?.triageMeta;
    assert.equal(displayed?.complexity, "HIGH");
    assert.equal(displayed?.executionAgent, undefined);
    assert.equal(displayed?.collaborationRecommendation, undefined);
    assert.equal(accepted.details?.outcome, "approved_execute");
    assert.equal(accepted.details?.triageMeta?.complexity, "HIGH");
    assert.equal(accepted.details?.triageMeta?.executionAgent, undefined);
    assert.equal(accepted.details?.triageMeta?.collaborationRecommendation, undefined);
});

test("retrying the first write recovers the same draft and checkout without replacing newer edits", async (t) => {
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
        const session = new HostedSession({ id: "fixture-session", cwd });
        t.after(() => session.dispose());
        const tool = createWritePlanTool(checkout.path, session);
        const run = (input: ToolParameters<"write_plan">) =>
            tool.execute("call", input, undefined, undefined, {} as ExtensionToolContext);
        const registry = join(project.path, "registry.json");
        await mkdir(registry);
        const result = await run({ name: "login", body: "Initial draft" });
        assert.ok(result.details);
        assert.match(JSON.stringify(result.content), /checkout link failed/);
        const { id, hash } = result.details;
        assert(id && hash);
        assert.equal((await plans.get(id)).settings.targetBranch, "feature/login");
        await rmdir(registry);
        await plans.write({ id, expectedHash: planBodyHash("Initial draft"), body: "Newer draft" });
        await assert.rejects(run({ id, expectedHash: hash, body: "Initial draft" }), /The Plan changed.*Use read_plan/);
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

test("editing an unrelated top-level draft does not claim the current planning checkout", async (t) => {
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
        const session = new HostedSession({ id: "fixture-session", cwd });
        t.after(() => session.dispose());
        const tool = createWritePlanTool(checkout.path, session);
        const run = (input: ToolParameters<"write_plan">) =>
            tool.execute("call", input, undefined, undefined, {} as ExtensionToolContext);
        const opened = await createReadPlanTool(checkout.path).execute(
            "read",
            { id: unrelated.id },
            undefined,
            undefined,
            {} as ExtensionToolContext,
        );
        await run({ id: unrelated.id, expectedHash: opened.details.hash, body: "Incidental edit" });
        const intended = await run({ name: "intended", body: "Owns the planning work" });
        assert.equal((await plans.get(unrelated.id)).body, "Incidental edit");
        assert.equal(await projectGit.worktree(project, unrelated.id), undefined);
        assert(intended.details?.id);
        assert.equal((await projectGit.worktree(project, intended.details.id))?.path, checkout.path);
    } finally {
        await rm(cwd, { recursive: true, force: true });
    }
});
