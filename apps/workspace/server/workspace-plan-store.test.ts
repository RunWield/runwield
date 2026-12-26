import { expect, test } from "bun:test";
import { mkdir, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { approvalHash, openPlanStore, PlanInUse } from "@runwield/plan-store";
import { projects } from "@runwield/projects";
import { openOwnerCoordinationStore } from "@runwield/owner-coordination";
import {
    loadBoard,
    loadWorkspaceDetail,
    saveWorkspacePlanBody,
    StaleWorkspacePlanBodyError,
    applyWorkspaceLifecycleAction,
    loadRegisteredProjectBoard,
} from "./plan-adapter.ts";

import { createWorkspaceSearchService } from "./workspace-search.ts";
import { readProjectArtifact } from "./project-artifacts.ts";

test("Workspace follows Plan IDs across renames and recognizes completed archived dependencies", async () => {
    const project = await projects.open(await mkdtemp(join(tmpdir(), "workspace-plan-store-")));
    const { plans } = openPlanStore(project);
    const prerequisite = await plans.write({ name: "prerequisite", body: "# Prerequisite" });
    const epic = await plans.write({ name: "delivery", body: "# Delivery", type: "epic" });
    const child = await plans.write({
        name: "release",
        body: "# Publish the release",
        parentId: epic.id,
        dependencies: [prerequisite.id],
    });

    const writer = await plans.lock(prerequisite.id, "Terminal");
    expect((await loadWorkspaceDetail(project.root, prerequisite.id)).body).toBe(prerequisite.body);
    expect((await loadWorkspaceDetail(project.root, child.id)).blockedByDependencies).toBe(true);
    await plans.advance(writer, { type: "user_verify", at: "2026-12-15T13:00:00Z", note: "Done." });
    await plans.unlock(writer);
    await plans.archive(prerequisite.id);
    await plans.rename(epic.id, "delivery-renamed");

    const board = await loadBoard(project.root);
    expect(board.plans.map((plan) => plan.planId)).not.toContain(prerequisite.id);
    const detail = await loadWorkspaceDetail(project.root, child.id);
    expect(detail.parentPlanId).toBe(epic.id);
    expect(detail.parentPlan).toBe("delivery-renamed");
    expect(detail.blockedByDependencies).toBe(false);
    expect(detail.dependencyStates).toEqual([
        {
            dependency: prerequisite.id,
            name: prerequisite.name,
            planId: prerequisite.id,
            state: "verified",
            status: "user_verified",
        },
    ]);
});

test("Workspace body edits keep the Plan ID, clear approval, and reject stale saves and competing writers", async () => {
    const project = await projects.open(await mkdtemp(join(tmpdir(), "workspace-plan-edit-")));
    const { plans } = openPlanStore(project);
    const plan = await plans.write({ name: "draft", body: "# Draft" });
    const initial = await loadWorkspaceDetail(project.root, plan.id);

    const writer = await plans.lock(plan.id, "Terminal");
    await expect(
        saveWorkspacePlanBody(project.root, plan.id, "# Browser edit", initial.bodyHash, initial.revision),
    ).rejects.toBeInstanceOf(PlanInUse);
    await plans.unlock(writer);

    const approvedHash = approvalHash(plan.body);
    await plans.approve(plan.id, approvedHash);
    expect((await plans.get(plan.id)).state).toMatchObject({ status: "approved", approvedHash });
    await expect(
        saveWorkspacePlanBody(project.root, plan.id, "# Browser edit", initial.bodyHash, initial.revision),
    ).rejects.toBeInstanceOf(StaleWorkspacePlanBodyError);

    const approved = await loadWorkspaceDetail(project.root, plan.id);
    await saveWorkspacePlanBody(project.root, plan.id, "# Browser edit", approved.bodyHash, approved.revision);
    expect(await plans.get(plan.id)).toMatchObject({
        id: plan.id,
        body: "# Browser edit",
        state: { status: "draft", approvedHash: null },
    });
});

test("Workspace lifecycle checks the displayed revision and saves hold evidence through the Plan Store", async () => {
    const project = await projects.open(await mkdtemp(join(tmpdir(), "workspace-plan-hold-")));
    const { plans } = openPlanStore(project);
    const plan = await plans.write({ name: "release", body: "# Release" });
    const original = await loadWorkspaceDetail(project.root, plan.id);

    const held = await applyWorkspaceLifecycleAction(project.root, plan.id, {
        action: "put_on_hold",
        expectedRevision: original.revision,
        holdReason: "Awaiting team feedback",
    });
    expect(held.blocked).toBe(false);
    expect((await plans.get(plan.id)).state).toMatchObject({
        status: "on_hold",
        heldFromStatus: "draft",
        holdReason: "Awaiting team feedback",
    });

    const refreshed = await loadWorkspaceDetail(project.root, plan.id);
    const stale = await applyWorkspaceLifecycleAction(project.root, plan.id, {
        action: "resume_from_hold",
        expectedRevision: original.revision,
    });
    expect(stale.blocked).toBe(true);

    const resumed = await applyWorkspaceLifecycleAction(project.root, plan.id, {
        action: "resume_from_hold",
        expectedRevision: refreshed.revision,
    });
    expect(resumed.blocked).toBe(false);
    expect((await plans.get(plan.id)).state.status).toBe("draft");
});

test("Workspace search and artifact detail keep Work Records after deleting the source Plan", async () => {
    const dir = await mkdtemp(join(tmpdir(), "workspace-search-store-"));
    const root = join(dir, "project");
    const otherRoot = join(dir, "other");
    await Promise.all([mkdir(root), mkdir(otherRoot)]);
    const owner = openOwnerCoordinationStore({ dbPath: ":memory:" });
    const project = owner.projects.register({ root, displayName: "Main Project" });
    const other = owner.projects.register({ root: otherRoot, displayName: "Other Project" });
    const { plans, workRecords } = openPlanStore(projects.inspect(root)!);
    const plan = await plans.write({ name: "release", body: "# Verification needle" });
    const record = await workRecords.write({
        name: "release-results",
        body: `# Verification needle

Deployed and checked.`,
        planIds: [plan.id],
        completionMode: "user_verified",
    });

    const search = createWorkspaceSearchService({ store: owner, dbPath: ":memory:" });
    try {
        const board = await loadRegisteredProjectBoard(project.projectId, owner.projects);
        expect(board.plans.map((entry) => entry.planId)).toEqual([plan.id]);
        await search.refresh();
        const initial = await search.search({ query: "Verification needle", projectId: project.projectId });
        expect(initial.results.map((entry) => entry.sourceId).sort()).toEqual([plan.id, record.id].sort());
        await plans.delete(plan.id);
        const afterDeletion = await search.search({ query: "Verification needle", projectId: project.projectId });
        expect(afterDeletion.results).toMatchObject([
            { sourceId: record.id, sourceLinks: [plan.id], completionMode: "user_verified" },
        ]);
        const artifact = await readProjectArtifact(root, "work-record", record.id, {
            projectId: project.projectId,
            registry: owner.projects,
        });
        expect(artifact.sourceLinks).toEqual([plan.id]);
        const otherResults = await search.search({ query: "Verification needle", projectId: other.projectId });
        expect(otherResults.total).toBe(0);
    } finally {
        await search.close();
        owner.close();
    }
});
