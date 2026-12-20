import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { approvalHash, openPlanStore } from "@runwield/plan-store";
import { projects } from "@runwield/projects";
import { openCheckoutWorkflow } from "@runwield/workflow/checkout";
import { loadPlanActionEvidence } from "@runwield/workflow/plan-actions";
import { workflowExecutionPreferences } from "@runwield/workflow/execution-preferences";
import { workflowSegmentHandoffs } from "@runwield/workflow/segment-handoff";
import { hostFixture } from "./testing/validation-host-fixture.ts";

async function markerFixture(t: TestContext) {
    const directory = await mkdtemp(join(tmpdir(), "runwield-segment-handoff-"));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const project = await projects.open(directory);
    const { plans } = openPlanStore(project);
    const draft = await plans.write({ name: "handoff", body: "# Plan\n\nApproved requirements." });
    const plan = await plans.approve(draft.id, approvalHash(draft.body));
    workflowExecutionPreferences.rememberNonGitConsent(project.root, "featurePlan");
    const workflow = await openCheckoutWorkflow({ cwd: project.root, planId: plan.id, planName: plan.name });
    const started = await workflow.startOrResume();
    const evidence = await loadPlanActionEvidence(project.root, plan.id);
    assert.equal(evidence.kind, "success");
    const continuation = workflowSegmentHandoffs.prepareExecution({
        runwieldSessionId: "session-one",
        planId: plan.id,
        planName: plan.name,
        approvedRevision: evidence.evidence.revision,
        approvedStatus: evidence.evidence.status,
        approvedMarkdown: plan.body,
        preparedEvidence: evidence.evidence,
        activeWorkflow: started.state,
        executionOwner: "plan-engineer",
        collaborationStyle: "autonomous",
        collaborationRecommendation: "autonomous",
    });
    const marker = { payload: continuation, entryIndex: 0, entries: [{ type: "custom" }] };
    await started.release();
    return { project, plan, marker };
}

test("saved handoff requires the original Session and the approved Plan revision", async (t) => {
    const { project, plan, marker } = await markerFixture(t);
    const request = { marker, projectRoot: project.root, runwieldSessionId: "session-one" };
    assert.equal((await workflowSegmentHandoffs.resolvePending(request)).kind, "pending");
    assert.equal(
        (await workflowSegmentHandoffs.resolvePending({ ...request, runwieldSessionId: "different" })).kind,
        "recovery_required",
    );
    await writeFile(join(project.path, "plans", plan.name, "body.md"), "Updated requirements.");
    assert.equal((await workflowSegmentHandoffs.resolvePending(request)).kind, "refresh_required");
});

test("a persisted message consumes the marker without repeating activation or reviving old Plan evidence", async (t) => {
    const { project, plan, marker } = await markerFixture(t);
    await writeFile(join(project.path, "plans", plan.name, "body.md"), "Updated requirements after dispatch.");
    marker.entries.push({ type: "message" });
    const result = await workflowSegmentHandoffs.resolvePending({
        marker,
        projectRoot: project.root,
        runwieldSessionId: "session-one",
    });
    assert.deepEqual(result, { kind: "consumed" });
});

test("existing legacy owner spelling can recover only its retained execution attempt", async (t) => {
    const { project, marker } = await markerFixture(t);
    const older = { ...marker, payload: { ...marker.payload, executionOwner: "engineer" as const } };
    const args = { marker: older, projectRoot: project.root, runwieldSessionId: "session-one" };
    assert.equal((await workflowSegmentHandoffs.resolvePending(args)).kind, "pending");
    const wrongExecution = {
        ...older,
        payload: {
            ...older.payload,
            activeWorkflow: { ...older.payload.activeWorkflow, executionId: "unknown" },
        },
    };
    assert.equal(
        (await workflowSegmentHandoffs.resolvePending({ ...args, marker: wrongExecution })).kind,
        "recovery_required",
    );
});

test("a worktree handoff cannot substitute in-place evidence for the saved Git worktree", async (t) => {
    const fixture = await hostFixture();
    t.after(() => fixture.dispose());
    const evidence = await loadPlanActionEvidence(fixture.root, fixture.planId);
    assert.equal(evidence.kind, "success");
    const workflow = await openCheckoutWorkflow({
        cwd: fixture.root,
        planId: fixture.planId,
        planName: fixture.planName,
    });
    const started = await workflow.resumeAttempt();
    const plan = await fixture.store.plans.get(fixture.planId);
    const continuation = workflowSegmentHandoffs.prepareExecution({
        runwieldSessionId: "session-one",
        planId: plan.id,
        planName: plan.name,
        approvedRevision: evidence.evidence.revision,
        approvedStatus: evidence.evidence.status,
        approvedMarkdown: plan.body,
        preparedEvidence: evidence.evidence,
        activeWorkflow: started.state,
        executionOwner: "plan-engineer",
        collaborationStyle: "autonomous",
        collaborationRecommendation: "autonomous",
    });
    const resolve = (payload: typeof continuation) =>
        workflowSegmentHandoffs.resolvePending({
            marker: { payload, entryIndex: 0, entries: [{ type: "custom" }] },
            projectRoot: fixture.root,
            runwieldSessionId: "session-one",
        });
    assert.equal((await resolve(continuation)).kind, "pending");
    assert.equal(
        (
            await resolve({
                ...continuation,
                preparedEvidence: { ...continuation.preparedEvidence, worktree: { kind: "none" } },
            })
        ).kind,
        "recovery_required",
    );
});
