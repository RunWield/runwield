import { approvalHash, openPlanStore, planRevision } from "@runwield/plan-store";
import { projects } from "@runwield/projects";
import process from "node:process";

import { assertEquals } from "../../test-support/assertions.ts";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { test } from "node:test";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { loadPlanActionEvidence, type PlanActionRequest } from "@runwield/workflow/plan-actions";
import {
    makeManagedSessionFixture,
    type ManagedSessionFixture,
} from "../../test-support/integration/session-runtime/testing/managed-session-fixture.ts";
import { withProcessGlobalTestLock } from "../../test-support/process-global-lock.ts";
import { runOwnerPlanAction, type OwnerPlanActionServiceRequest } from "./server/owner-plan-actions.ts";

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

test("returns the stored result for an exact duplicate request", async () => {
    await withActionFixture(async (fixture) => {
        const request = makeRequest(fixture, await makeAction(fixture.projectRoot));
        const first = await runOwnerPlanAction(fixture.store, request);
        const beforeReplay = await (await planStore(fixture.projectRoot)).get("demo");
        const duplicate = await runOwnerPlanAction(fixture.store, request);
        assertEquals(first.status, 200);
        assertEquals(JSON.stringify(duplicate), JSON.stringify(first));
        const current = await (await planStore(fixture.projectRoot)).get("demo");
        assertEquals(current.state.status, "on_hold");
        assertEquals(planRevision(current), planRevision(beforeReplay));
        assertEquals(
            fixture.store.inspectSessionActivation(fixture.session.runwieldSessionId).activation?.state,
            "idle",
        );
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
        assertEquals(
            fixture.store.inspectSessionActivation(fixture.session.runwieldSessionId).activation?.state,
            "idle",
        );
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
            expectedBody: before.body,
        });
        const result = await runOwnerPlanAction(fixture.store, makeRequest(fixture, action));
        assertEquals(result.status, 409);
        assertEquals(result.body.result.kind, "refresh_required");
        assertEquals((await (await planStore(fixture.projectRoot)).get("demo")).state.status, "draft");
        assertEquals(
            fixture.store.inspectSessionActivation(fixture.session.runwieldSessionId).activation?.state,
            "idle",
        );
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
        assertEquals(
            fixture.store.inspectSessionActivation(fixture.session.runwieldSessionId).generation?.generation,
            0,
        );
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

async function withActionFixture(body: (fixture: ManagedSessionFixture) => Promise<void>) {
    await withProcessGlobalTestLock(async () => {
        const home = await realpath(await mkdtemp(join(tmpdir(), "runwield-owner-plan-action-")));
        const previousHome = process.env.HOME;
        process.env.HOME = home;
        try {
            const fixture = await makeManagedSessionFixture({ home });
            try {
                await (
                    await planStore(fixture.projectRoot)
                ).write({
                    name: "demo",
                    body: "# Demo\n",
                });
                await body(fixture);
            } finally {
                await fixture.cleanup();
            }
        } finally {
            if (previousHome === undefined) delete process.env.HOME;
            else process.env.HOME = previousHome;
            await rm(home, { recursive: true, force: true });
        }
    });
}

function makeRequest(fixture: ManagedSessionFixture, action: PlanActionRequest): OwnerPlanActionServiceRequest {
    return {
        projectId: fixture.project.projectId,
        runwieldSessionId: fixture.session.runwieldSessionId,
        deviceId: "device-1",
        requestId: "req-1",
        requestHash: "hash-1",
        expectedGeneration: 0,
        action,
    };
}
