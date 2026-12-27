import { planBodyHash, approvalHash, openPlanStore } from "@runwield/plan-store";
import { projects } from "@runwield/projects";
import { test } from "node:test";
import { ok as assert } from "node:assert/strict";
import { assertEquals, assertStringIncludes } from "../../../../test-support/assertions.ts";

import { openAttachedReviewRound } from "@runwield/connect";
import { readRecordBytes, runOperation, spawnAttachedCli, submitReview, withProject } from "./attached-test-fixture.ts";
import { loadAttachedWorkflowRecord, locateAttachedWorkflows } from "@runwield/workflow/attached-record-store";

test("opening and restoring a round pin the current Plan document without changing its review identity", async () => {
    await withProject(async (projectRoot) => {
        const submitted = await submitReview(projectRoot);
        const first = await openAttachedReviewRound(projectRoot, submitted.workflowId);
        assert(first.kind === "opened");
        const { documentRevision, basisApprovedHash: _hash, basisStatus: _status, ...openedRound } = first.basis.review;
        assert(documentRevision);
        assertEquals(openedRound, submitted.review);
        assertStringIncludes(first.basis.markdown, "Add a toggle.");
        const { plans } = openPlanStore(await projects.open(projectRoot));
        const saved = await plans.get(submitted.plan!.planId);
        const actual = await plans.write({
            id: saved.id,
            expectedHash: planBodyHash((await plans.get(saved.id)).body),
            body: saved.body.replace("Add a toggle.", "Add a theme selector."),
        });
        const restored = await openAttachedReviewRound(projectRoot, submitted.workflowId);
        assert(restored.kind === "opened");
        assert(actual);
        assertEquals(restored.basis.review.round, first.basis.review.round);
        assertEquals(restored.basis.review.actionId, first.basis.review.actionId);
        assert(restored.basis.review.documentRevision !== documentRevision);
        assertStringIncludes(restored.basis.markdown, "Add a theme selector.");
        assertEquals(restored.basis.attrs.planId, actual.id);
        assertEquals(restored.basis.triageMeta, submitted.triageOutcome);
        const record = await loadAttachedWorkflowRecord(locateAttachedWorkflows(projectRoot), submitted.workflowId);
        assert(record.status === "found");
        assertEquals(record.record.review, restored.basis.review);
        const bytes = await readRecordBytes(projectRoot, submitted.workflowId);
        const reopened = await openAttachedReviewRound(projectRoot, submitted.workflowId);
        assert(reopened.kind === "opened");
        assertEquals(reopened.basis.review, restored.basis.review);
        assertEquals(
            reopened.basis.displayedVersion.documentRevision,
            restored.basis.displayedVersion.documentRevision,
        );
        assertEquals(restored.basis.displayedVersion.planId, actual.id);
        assertStringIncludes(reopened.basis.displayedMarkdown, "Add a theme selector.");
        assertEquals(await readRecordBytes(projectRoot, submitted.workflowId), bytes);
    });
});

for (const canonicalStatus of ["approved", "ready_for_work", "in_progress"] as const) {
    test(`status reads Core ${canonicalStatus} without writing; opening reconciles without a review payload`, async () => {
        await withProject(async (projectRoot) => {
            const workflow = await submitReview(projectRoot);
            const { plans } = openPlanStore(await projects.open(projectRoot));
            const plan = await plans.get(workflow.plan!.planId);
            const writer = await plans.lock(plan.id, "Core");
            await plans.approve(plan.id, approvalHash(plan.body), writer);
            if (canonicalStatus !== "approved")
                await plans.advance(writer, { type: "set_status", status: "ready_for_work" });
            if (canonicalStatus === "in_progress") await plans.start(writer);
            await plans.unlock(writer);
            const before = await readRecordBytes(projectRoot, workflow.workflowId);
            const fresh = await spawnAttachedCli("status", projectRoot, { workflowId: workflow.workflowId });
            assertEquals(fresh.code, 0, fresh.stderr);
            assert(fresh.result.ok);
            const expectedState = canonicalStatus === "in_progress" ? "closed" : "plan_ready";
            assertEquals(fresh.result.workflow.state, expectedState);
            assertEquals(await readRecordBytes(projectRoot, workflow.workflowId), before);
            const opened = await openAttachedReviewRound(projectRoot, workflow.workflowId);
            assert(opened.kind === "not_pending");
            assertEquals(opened.workflow.state, expectedState);
            assertEquals((await plans.get(plan.id)).state.status, canonicalStatus);
            const record = await loadAttachedWorkflowRecord(locateAttachedWorkflows(projectRoot), workflow.workflowId);
            assert(record.status === "found");
            assertEquals(record.record.state, expectedState);
            if (canonicalStatus === "in_progress") {
                assertEquals(record.record.closure?.reason, "plan_advanced_in_core");
            }
        });
    });
}

test("Core draft edits refresh the pending review body without changing status reads", async () => {
    await withProject(async (projectRoot) => {
        const workflow = await submitReview(projectRoot);
        const first = await openAttachedReviewRound(projectRoot, workflow.workflowId);
        assert(first.kind === "opened");
        const { plans } = openPlanStore(await projects.open(projectRoot));
        const plan = await plans.get(workflow.plan!.planId);
        await plans.write({
            id: plan.id,
            expectedHash: planBodyHash((await plans.get(plan.id)).body),
            body: `${plan.body}\n\nVerify keyboard access.`,
        });
        const before = await readRecordBytes(projectRoot, workflow.workflowId);
        const status = await runOperation("status", projectRoot, { workflowId: workflow.workflowId });
        assert(status.ok);
        assertEquals(status.workflow.state, "awaiting_review");
        assertEquals(status.workflow.nextAction.kind, "review");
        assertEquals(await readRecordBytes(projectRoot, workflow.workflowId), before);
        const opened = await openAttachedReviewRound(projectRoot, workflow.workflowId);
        assert(opened.kind === "opened");
        assertEquals(opened.basis.review.round, first.basis.review.round);
        assertEquals(opened.basis.review.actionId, first.basis.review.actionId);
        assert(opened.basis.displayedVersion.documentRevision !== first.basis.displayedVersion.documentRevision);
        assertStringIncludes(opened.basis.displayedMarkdown, "Verify keyboard access.");
        assertEquals((await plans.get(plan.id)).state.status, "draft");
    });
});

test("an archived Core Plan closes Attached review without a payload", async () => {
    await withProject(async (projectRoot) => {
        const workflow = await submitReview(projectRoot);
        const { plans } = openPlanStore(await projects.open(projectRoot));
        await plans.archive(workflow.plan!.planId);
        const status = await runOperation("status", projectRoot, { workflowId: workflow.workflowId });
        assert(status.ok);
        assertEquals(status.workflow.state, "closed");
        assertEquals(status.workflow.closure?.reason, "plan_advanced_in_core");
        const opened = await openAttachedReviewRound(projectRoot, workflow.workflowId);
        assert(opened.kind === "not_pending");
        assertEquals(opened.workflow.state, "closed");
    });
});
