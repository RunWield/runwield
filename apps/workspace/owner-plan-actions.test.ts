import { planBodyHash, approvalHash, openPlanStore, planRevision } from "@runwield/plan-store";
import { projects } from "@runwield/projects";
import { loadPlanActionEvidence } from "@runwield/workflow/plan-actions";

import { assertEquals } from "../../test-support/assertions.ts";
import { mkdir } from "node:fs/promises";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { dirname, join } from "node:path";
import { type PlanActionRequest } from "@runwield/workflow/plan-actions";
import { withSavedPlanSessionFixture, type SavedPlanSessionFixture } from "./testing/saved-plan-session-fixture.ts";
import { runOwnerPlanAction, type OwnerPlanActionServiceRequest } from "./server/owner-plan-actions.ts";
import { ownerProjectPlanActionApi } from "./routes/owner-api.ts";

async function planStore(root: string) {
    return openPlanStore(await projects.open(root)).plans;
}

async function makeAction(root: string): Promise<PlanActionRequest> {
    const plan = await (await planStore(root)).get("demo");
    const evidence = await loadPlanActionEvidence(root, plan.id);
    if (evidence.kind !== "success") throw new Error(evidence.message);
    return {
        planId: plan.id,
        expectedRevision: evidence.evidence.revision,
        expectedStatus: evidence.evidence.status,
        expectedWorktree: evidence.evidence.worktree,
        action: "put_on_hold",
    };
}

test("applies a Plan action to a saved Session and replays the receipt without applying it twice", async () => {
    await withActionFixture(async (fixture) => {
        const request = makeRequest(fixture, await makeAction(fixture.projectRoot));
        const first = await runOwnerPlanAction(fixture.store, request);
        const beforeReplay = await (await planStore(fixture.projectRoot)).get("demo");
        const duplicate = await runOwnerPlanAction(fixture.store, request);
        assertEquals(first.status, 200);
        assertEquals(duplicate, first);
        const current = await (await planStore(fixture.projectRoot)).get("demo");
        assertEquals(current.state.status, "on_hold");
        assertEquals(planRevision(current), planRevision(beforeReplay));
        const receipt = fixture.store.findOperationReceiptByRequest(request);
        assertEquals(receipt?.status, "completed");
        assertEquals(receipt?.resultHttpStatus, 200);
    });
});

test("an exact retry can replay a Plan action receipt written by an older Workspace", async () => {
    await withActionFixture(async ({ store, project, session, projectRoot }) => {
        const action = await makeAction(projectRoot);
        const { projectId } = project;
        const { runwieldSessionId } = session;
        const requestId = "old-action";
        const expectedGeneration = 5;
        const requestHash = createHash("sha256")
            .update(JSON.stringify({ projectId, runwieldSessionId, expectedGeneration, action }))
            .digest("hex");
        const receipt = store.createOrGetOperationReceipt({
            projectId,
            runwieldSessionId,
            requestId,
            requestHash,
            kind: "plan_action",
        });
        const result = { kind: "invalid_action", message: "Previous Plan action was refused." };
        store.updateOperationReceipt(receipt.operationId, {
            status: "completed",
            resultHttpStatus: 400,
            resultBody: { result },
        });
        const response = await ownerProjectPlanActionApi({
            req: new Request("http://workspace.local", {
                method: "POST",
                body: JSON.stringify({ requestId, runwieldSessionId, expectedGeneration, action }),
            }),
            params: { projectId, planId: action.planId },
            state: { store },
        });
        assertEquals(response.status, 400);
        assertEquals(await response.json(), { result });
        assertEquals((await (await planStore(projectRoot)).get("demo")).state.status, "draft");
    });
});

test("returns recovery guidance for an accepted duplicate without replaying", async () => {
    await withActionFixture(async (fixture) => {
        const request = makeRequest(fixture, await makeAction(fixture.projectRoot));
        fixture.store.createOrGetOperationReceipt({ ...request, kind: "plan_action" });
        const duplicate = await runOwnerPlanAction(fixture.store, request);
        assertEquals(duplicate.status, 409);
        assertEquals(duplicate.body.result.kind, "recovery_required");
        assertEquals((await (await planStore(fixture.projectRoot)).get("demo")).state.status, "draft");
    });
});

test("revalidates canonical evidence for a new request id", async () => {
    await withActionFixture(async (fixture) => {
        const action = await makeAction(fixture.projectRoot);
        const before = await (await planStore(fixture.projectRoot)).get("demo");
        await (
            await planStore(fixture.projectRoot)
        ).write({
            id: before.id,
            body: "# Changed Demo\n",
            expectedHash: planBodyHash(before.body),
        });
        const result = await runOwnerPlanAction(fixture.store, makeRequest(fixture, action));
        assertEquals(result.status, 409);
        assertEquals(result.body.result.kind, "refresh_required");
        assertEquals((await (await planStore(fixture.projectRoot)).get("demo")).state.status, "draft");
    });
});

test("Workspace Plan action rejects a changed status with a real owner store", async () => {
    await withActionFixture(async (fixture) => {
        const action = await makeAction(fixture.projectRoot);
        const before = await (await planStore(fixture.projectRoot)).get("demo");
        const plans = await planStore(fixture.projectRoot);
        await plans.approve(before.id, approvalHash(before.body));
        const result = await runOwnerPlanAction(fixture.store, makeRequest(fixture, action));
        assertEquals(result.status, 409);
        assertEquals(result.body.result.kind, "refresh_required");
        assertEquals((await (await planStore(fixture.projectRoot)).get("demo")).state.status, "approved");
    });
});

test("conflicts when a request id is reused with different input", async () => {
    await withActionFixture(async (fixture) => {
        const request = makeRequest(fixture, await makeAction(fixture.projectRoot));
        assertEquals((await runOwnerPlanAction(fixture.store, request)).status, 200);
        const conflict = await runOwnerPlanAction(fixture.store, { ...request, requestHash: "changed" });
        assertEquals(conflict.status, 409);
        assertEquals(conflict.body.result.kind, "invalid_action");
    });
});

test("a saved Session cannot authorize a Plan action in another Project", async () => {
    await withActionFixture(async (fixture) => {
        const otherRoot = join(dirname(fixture.projectRoot), "other-project");
        await mkdir(otherRoot);
        const other = fixture.store.projects.register({ root: otherRoot });
        const request = makeRequest(fixture, await makeAction(fixture.projectRoot));
        const result = await runOwnerPlanAction(fixture.store, { ...request, projectId: other.projectId });
        assertEquals(result.status, 404);
        assertEquals(fixture.store.findOperationReceiptByRequest(request), null);
    });
});

async function withActionFixture(body: (fixture: SavedPlanSessionFixture) => Promise<void>) {
    await withSavedPlanSessionFixture(async (fixture) => {
        await (await planStore(fixture.projectRoot)).write({ name: "demo", body: "# Demo\n" });
        await body(fixture);
    });
}

function makeRequest(fixture: SavedPlanSessionFixture, action: PlanActionRequest): OwnerPlanActionServiceRequest {
    return {
        projectId: fixture.project.projectId,
        runwieldSessionId: fixture.session.runwieldSessionId,
        deviceId: "device-1",
        requestId: "req-1",
        requestHash: "hash-1",
        action,
    };
}
