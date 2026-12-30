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

async function fixture(t: import("node:test").TestContext, agentName = "planner") {
    const cwd = await mkdtemp(join(tmpdir(), "write-plan-"));
    const project = await projects.open(cwd);
    const { plans } = openPlanStore(project);
    const requests: RuntimeInteractionRequest[] = [];
    const checks = { atReview: async (_request: RuntimeInteractionRequest) => {} };
    const session = new HostedSession({
        id: agentName,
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
    const writer = createWritePlanTool(
        cwd,
        session,
        {
            executionAgent: "frontend-engineer",
            targetBranch: "main",
            complexity: "LOW",
            collaborationRecommendation: "pair",
            affectedPaths: ["a", "b"],
            tickets: [{ url: "https://example.org/1" }],
        },
        agentName,
    );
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
    assert.deepEqual(first.details, { id, name: "account", hash: planBodyHash("scope"), planTitle: "account" });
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
    const update = { id, body: "# Revised account scope", expectedHash: receipt.details.hash };
    await assert.rejects(run(update), /in use/);
    await plans.unlock(lock);
    const revised = await run({ ...update, settings: { targetBranch: "other" } });
    assert.equal(revised.details?.id, id);
    const revisedHash = revised.details?.hash;
    assert(revisedHash);
    assert.equal(revised.details?.planTitle, "Revised account scope");
    assert.equal((await read(id)).details.body, update.body);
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
            text: [
                "Current Plan Store metadata:",
                `Saved ID: ${id}`,
                "Name: step-2",
                "Status: draft",
                "Type: plan",
                "Placement: active",
                `Hash: ${second.details?.hash}`,
                `Parent: account (${parentId})`,
                `Dependencies: step ${dependencyId} (draft)`,
                "",
                "Saved Markdown body (verbatim):",
                "Second",
            ].join("\n"),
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
    assert.equal(result.details?.planTitle, "Implementation");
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

test("failed review checkout setup reports the saved draft ID so review can be retried", async (t) => {
    const cwd = await mkdtemp(join(tmpdir(), "write-plan-review-retry-"));
    await git(cwd, ["init", "-b", "main"]);
    await configureFixtureIdentity(cwd);
    await git(cwd, ["commit", "--allow-empty", "-m", "Initial"]);
    const project = await projects.open(cwd);
    const checkout = await projectGit.createPlanningCheckout(project, {
        sessionId: "fixture-session",
        targetBranch: "main",
        startCommit: await git(cwd, ["rev-parse", "HEAD"]),
    });
    const requests: RuntimeInteractionRequest[] = [];
    const session = new HostedSession({
        id: "fixture-session",
        cwd,
        interactionAdapter: {
            requestInteraction(request) {
                requests.push(request);
                return { outcome: "canceled" };
            },
        },
    });
    t.after(async () => {
        await session.dispose();
        await rm(cwd, { recursive: true, force: true });
    });
    const tool = createWritePlanTool(checkout.path, session, undefined, "planner");
    const run = (input: ToolParameters<"write_plan">) =>
        tool.execute(crypto.randomUUID(), input, undefined, undefined, {} as ExtensionToolContext);
    const registry = join(project.path, "registry.json");
    const invalidPlanId = crypto.randomUUID();
    await writeFile(registry, JSON.stringify({ [invalidPlanId]: { sessions: null } }));

    const { plans } = openPlanStore(project);
    let message = "";
    await assert.rejects(run({ name: "login", body: "Initial draft", mode: "review" }), (error: Error) => {
        message = error.message;
        return true;
    });
    const saved = await plans.get("login");
    assert.equal(saved.body, "Initial draft");
    assert.equal(saved.state.status, "draft");
    assert.ok(message.includes(`write_plan({"id":"${saved.id}","mode":"review"})`), message);
    assert.ok(message.includes(`Invalid registration for Plan "${invalidPlanId}".`), message);
    assert.equal(requests.length, 0);

    await writeFile(registry, "{}");
    await run({ id: saved.id, mode: "review" });
    assert.equal(requests[0]?._meta?.planId, saved.id);
    assert.equal((await projectGit.worktree(project, saved.id))?.path, checkout.path);
    assert.deepEqual(
        (await plans.list()).map((plan) => plan.id),
        [saved.id],
    );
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

test("Planner deletes an obsolete draft and submits only the two surviving Sequence children in order", async (t) => {
    const { project, plans, session, requests, run } = await fixture(t);
    const parentId = (await run({ name: "sequence", body: "Parent requirements", type: "sequence" })).details?.id;
    assert(parentId);
    const second = await plans.write({ name: "A", body: "Second", parentId, settings: { order: 3 } });
    const first = await plans.write({ name: "Z", body: "First", parentId, settings: { order: 1 } });
    const obsolete = await plans.write({ name: "obsolete", body: "Obsolete", parentId, settings: { order: 2 } });
    await plans.approve(parentId, approvalHash("Parent requirements"));
    const parent = await plans.getById(parentId);
    const record = await openPlanStore(project).workRecords.write({
        name: "history",
        body: "Decision",
        planIds: [obsolete.id],
    });

    const result = await run({ mode: "delete", id: obsolete.id });
    assert.deepEqual(result.details?.cleanup, { mode: "delete", id: obsolete.id, affectedIds: [obsolete.id] });
    assert.equal(requests.length, 0);
    assert.equal(session.getWorkflowContext()?.planId, parentId);
    assert.deepEqual(workflowEvents(session).pending(), []);
    const reopened = openPlanStore(project);
    await assert.rejects(reopened.plans.getById(obsolete.id), /not found/);
    assert.deepEqual(await reopened.plans.getById(parentId), parent);
    assert.deepEqual((await reopened.workRecords.get(record.id)).planIds, [obsolete.id]);

    await run({ mode: "review", id: parentId });
    assert.equal(requests.length, 1);
    assert.deepEqual(
        requests[0]._meta?.sequenceDocuments?.map(({ planId }) => planId),
        [parentId, first.id, second.id],
    );
});

test("Planner archives an approved child without satisfying its dependent, then restores it standalone", async (t) => {
    const { project, plans, requests, run } = await fixture(t);
    const parent = await plans.write({ name: "sequence", body: "Overview", type: "sequence" });
    const prerequisite = await plans.write({ name: "foundation", body: "Foundation" });
    const draft = await plans.write({
        name: "child",
        body: "Approved scope",
        parentId: parent.id,
        dependencies: [prerequisite.id],
    });
    const approved = await plans.approve(draft.id, approvalHash(draft.body));
    const sibling = await plans.write({
        name: "sibling",
        body: "Follow-up",
        parentId: parent.id,
        dependencies: [draft.id],
    });
    await plans.approve(sibling.id, approvalHash(sibling.body));

    const result = await run({ mode: "archive", id: draft.id });
    assert.deepEqual(result.details?.cleanup, {
        mode: "archive",
        id: draft.id,
        affectedIds: [draft.id],
        status: "approved",
    });
    const reopened = openPlanStore(project).plans;
    assert.deepEqual(
        (await reopened.list()).filter(({ parentId }) => parentId === parent.id).map(({ id }) => id),
        [sibling.id],
    );
    const archived = await reopened.getById(draft.id);
    assert(archived.archivedAt);
    assert.deepEqual(archived, { ...approved, parentId: undefined, archived: true, archivedAt: archived.archivedAt });
    const siblingWriter = await reopened.lock(sibling.id, "Dependency check");
    await assert.rejects(reopened.checkStart(siblingWriter), /dependencies are incomplete.*approved/);
    await reopened.unlock(siblingWriter);
    await reopened.restore(draft.id);
    const restored = await openPlanStore(project).plans.getById(draft.id);
    assert.deepEqual(restored, { ...approved, parentId: undefined, archived: false });
    assert.equal(requests.length, 0);
});

test("Planner records User Verification on one archived child and its dependent can start", async (t) => {
    const { project, plans, session, requests, run } = await fixture(t);
    const parent = await plans.write({ name: "sequence", body: "Overview", type: "sequence" });
    const draft = await plans.write({ name: "child", body: "Scope", parentId: parent.id });
    const approved = await plans.approve(draft.id, approvalHash(draft.body));
    const sibling = await plans.write({
        name: "sibling",
        body: "Follow-up",
        parentId: parent.id,
        dependencies: [draft.id],
    });
    const ready = await plans.approve(sibling.id, approvalHash(sibling.body));
    const note = "I clicked through the settings form and confirmed the saved value.";
    const result = await run({ mode: "verify_and_archive", id: draft.id, userVerificationNote: note });
    assert.deepEqual(result.details?.cleanup, {
        mode: "verify_and_archive",
        id: draft.id,
        affectedIds: [draft.id],
        status: "user_verified",
    });
    const reopened = openPlanStore(project).plans;
    const saved = await reopened.getById(draft.id);
    assert.equal(saved.archived, true);
    assert.equal(saved.parentId, undefined);
    assert.deepEqual(saved.state, {
        ...approved.state,
        status: "user_verified",
        completion: { kind: "user", at: saved.archivedAt, note },
    });
    assert.deepEqual(await reopened.getById(sibling.id), ready);
    const writer = await reopened.lock(sibling.id, "Dependency check");
    await reopened.checkStart(writer);
    await reopened.unlock(writer);
    assert.equal(requests.length, 0);
    assert.deepEqual(workflowEvents(session).pending(), []);
});

test("Native cleanup refuses mixed fields, missing IDs, names and invalid notes before changing any Plan", async (t) => {
    const { plans, requests, run } = await fixture(t);
    const draft = await plans.write({ name: "candidate", body: "Scope" });
    await assert.rejects(run({ mode: "delete" }), /stable Plan ID/);
    await assert.rejects(run({ mode: "delete", id: draft.name }), /not found/);
    await assert.rejects(run({ mode: "delete", id: draft.id, expectedHash: "a".repeat(64) }), /Do not mix/);
    await assert.rejects(run({ mode: "delete", id: draft.id, parentId: null }), /Do not mix/);
    await assert.rejects(run({ mode: "archive", id: draft.id }), /only archive a non-draft/);
    await assert.rejects(
        run({ mode: "verify_and_archive", id: draft.id, userVerificationNote: "Checked" }),
        /only archive a non-draft/,
    );
    await assert.rejects(
        run({ mode: "archive", id: draft.id, userVerificationNote: "I verified it" }),
        /only for verify_and_archive/,
    );
    await assert.rejects(run({ mode: "verify_and_archive", id: draft.id, userVerificationNote: " \t\n" }), /nonblank/);
    await assert.rejects(
        run({ mode: "review", id: draft.id, userVerificationNote: "I verified it" }),
        /only for verify_and_archive/,
    );
    assert.deepEqual(await plans.getById(draft.id), draft);
    assert.deepEqual(await plans.list(true), []);
    assert.equal(requests.length, 0);
});

test("Native write_plan gives no cleanup authority to a non-planning Agent", async (t) => {
    const { plans, run } = await fixture(t, "guide");
    const draft = await plans.write({ name: "candidate", body: "Scope" });
    await assert.rejects(run({ mode: "delete", id: draft.id }), /Only Planner and Architect/);
    assert.deepEqual(await plans.getById(draft.id), draft);
});
