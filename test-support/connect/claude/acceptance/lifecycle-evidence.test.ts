import { test } from "node:test";
import { ok as assert, strictEqual as equal } from "node:assert/strict";
import { approvalHash, openPlanStore } from "@runwield/plan-store";
import { projects } from "@runwield/projects";
import { applyAttachedReviewDecision, openAttachedReviewRound } from "@runwield/connect";
import {
    EVIDENCE,
    writePlanInput,
    runOperation,
    submitReview,
    withProject,
} from "../../../../apps/cli/cmd/attached/attached-test-fixture.ts";
import { evaluateEvidence } from "./evaluator.ts";
import { completeEvidence, editJson, METADATA_FILE, RECORD } from "./evidence-test-fixture.ts";
import { field, jsonMap } from "./evidence.ts";

test("Core records approval against the same saved Plan after feedback and resubmission", async () => {
    await withProject(async (root) => {
        const workflow = await submitReview(root);
        assert(workflow.plan);
        const { plans } = openPlanStore(await projects.open(root));
        const first = await openAttachedReviewRound(root, workflow.workflowId);
        assert(first.kind === "opened");
        equal(
            (await applyAttachedReviewDecision(root, workflow.workflowId, first.basis, { feedback: "Use a selector." }))
                .kind,
            "feedback",
        );
        equal((await plans.get(workflow.plan.planId)).state.status, "draft");
        const fresh = await runOperation("status", root, { workflowId: workflow.workflowId });
        assert(fresh.ok && fresh.workflow.nextAction.kind === "plan");
        const started = await runOperation("start_planning", root, {
            operationId: "start-revision",
            workflowId: workflow.workflowId,
            expectedRevision: fresh.workflow.revision,
            evidence: EVIDENCE,
            payload: { actionId: fresh.workflow.nextAction.actionId },
        });
        assert(started.ok);
        const resubmitted = await runOperation(
            "write_plan",
            root,
            writePlanInput({
                workflowId: workflow.workflowId,
                actionId: fresh.workflow.nextAction.actionId,
                expectedRevision: started.workflow.revision,
                operationId: "resubmit-after-feedback",
                mode: "review",
            }),
        );
        assert(resubmitted.ok);
        equal(resubmitted.workflow.plan?.planId, workflow.plan.planId);
        const second = await openAttachedReviewRound(root, workflow.workflowId);
        assert(second.kind === "opened");
        equal(
            (
                await applyAttachedReviewDecision(root, workflow.workflowId, second.basis, {
                    approved: true,
                    approvalAction: "run",
                })
            ).kind,
            "approved",
        );
        const saved = await plans.get(workflow.plan.planId);
        equal(saved.state.status, "ready_for_work");
        equal(saved.state.approvedHash, approvalHash(saved.body));
    });
});

for (const variant of [
    "complete",
    "wrong-plan",
    "missing-approval",
    "failed-operation",
    "missing-operation",
] as const) {
    test(`durable lifecycle evidence requires the saved Plan and committed operations: ${variant}`, () => {
        const evidence = completeEvidence();
        const approved = evidence.snapshots["plan-approved"]!;
        const implemented = evidence.snapshots.implemented!;
        if (variant === "wrong-plan") {
            editJson(approved, RECORD, (record) => {
                jsonMap(record.plan)!.planId = "different-plan";
            });
        }
        if (variant === "missing-approval") {
            editJson(approved, METADATA_FILE, (plan) => {
                jsonMap(plan.state)!.status = "draft";
            });
        }
        if (variant === "failed-operation" || variant === "missing-operation") {
            editJson(implemented, RECORD, (record) => {
                const operations = jsonMap(record.acceptedOperations)!;
                const completion = Object.keys(operations).find(
                    (id) => field(operations[id], "result", "operation") === "task_completed",
                );
                assert(completion);
                if (variant === "missing-operation") delete operations[completion];
                else jsonMap(field(operations[completion], "result"))!.ok = false;
            });
        }
        const outcome = evaluateEvidence(evidence).checks.find(({ id }) => id === "lifecycle-events")?.outcome;
        equal(outcome, variant === "complete" ? "pass" : "fail");
    });
}
