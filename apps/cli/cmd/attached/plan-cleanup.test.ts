import { test } from "node:test";
import assert from "node:assert/strict";
import { approvalHash, openPlanStore } from "@runwield/plan-store";
import { projects } from "@runwield/projects";
import type { AttachedJsonObject } from "@runwield/workflow/attached-operations";
import {
    activateInput,
    EVIDENCE,
    pendingTriage,
    preparePlanning,
    reachPlanning,
    readRecordBytes,
    runOperation,
    withProject,
    writePlanInput,
    type PendingPlanning,
} from "./attached-test-fixture.ts";

function cleanupInput(
    planning: PendingPlanning,
    fields: AttachedJsonObject,
    operationId: string = crypto.randomUUID(),
) {
    return {
        workflowId: planning.workflowId,
        expectedRevision: planning.expectedRevision,
        operationId,
        evidence: EVIDENCE,
        payload: { actionId: planning.actionId, ...fields },
    };
}

test("Connect cleans an unrelated child by ID, then replaces its own archived Plan without reusing the import", async () => {
    await withProject(async (root) => {
        const { planning } = await reachPlanning(root);
        const ready = await preparePlanning(root, planning);
        const linked = await runOperation(
            "write_plan",
            root,
            writePlanInput({ ...ready, name: "linked", body: "Original work" }),
        );
        assert(linked.ok && linked.workflow.plan);
        const id = linked.workflow.plan.planId;
        const project = await projects.open(root);
        const { plans } = openPlanStore(project);
        const parent = await plans.write({ name: "sequence", body: "Overview", type: "sequence" });
        const obsolete = await plans.write({ name: "obsolete", body: "Unused", parentId: parent.id });
        const survivor = await plans.write({ name: "survivor", body: "Needed", parentId: parent.id });
        const target = { ...ready, expectedRevision: linked.workflow.revision };

        const removed = await runOperation(
            "write_plan",
            root,
            cleanupInput(target, { mode: "delete", id: obsolete.id }),
        );
        assert(removed.ok);
        assert.deepEqual(removed.cleanup, { mode: "delete", id: obsolete.id, affectedIds: [obsolete.id] });
        assert.equal(removed.workflow.plan?.planId, id);
        assert.equal(removed.workflow.review, null);
        assert.equal(removed.workflow.execution, null);
        const status = await runOperation("status", root, { workflowId: planning.workflowId });
        assert(status.ok && status.workflow.nextAction.kind === "plan");
        assert.equal(status.workflow.nextAction.planId, id);
        assert.equal(status.workflow.nextAction.planningRequired, false);
        assert.equal(status.workflow.nextAction.actionId, planning.actionId);
        const reopened = openPlanStore(project).plans;
        await assert.rejects(reopened.getById(obsolete.id), /not found/);
        assert.deepEqual(await reopened.getById(survivor.id), survivor);
        assert.deepEqual(await reopened.getById(parent.id), parent);

        const approved = await plans.approve(id, approvalHash("Original work"));
        const input = cleanupInput({ ...ready, expectedRevision: status.workflow.revision }, { mode: "archive", id });
        const archived = await runOperation("write_plan", root, input);
        assert(archived.ok && archived.workflow.nextAction.kind === "plan");
        assert.deepEqual(archived.cleanup, { mode: "archive", id, affectedIds: [id], status: "approved" });
        assert.equal(archived.workflow.plan, null);
        assert.equal(archived.workflow.nextAction.planningRequired, false);
        const saved = await reopened.getById(id);
        assert.deepEqual(saved, { ...approved, archived: true, archivedAt: saved.archivedAt });
        const afterArchive = await readRecordBytes(root, planning.workflowId);
        assert.deepEqual(await runOperation("write_plan", root, input), archived);
        assert.equal(await readRecordBytes(root, planning.workflowId), afterArchive);

        const fresh = await runOperation(
            "write_plan",
            root,
            writePlanInput({
                ...ready,
                expectedRevision: archived.workflow.revision,
                name: "linked",
                body: "Fresh plan",
                operationId: "fresh",
            }),
        );
        assert(fresh.ok && fresh.workflow.plan);
        assert.notEqual(fresh.workflow.plan.planId, id);
        assert.equal((await reopened.getById(fresh.workflow.plan.planId)).body, "Fresh plan");
        const review = await runOperation(
            "write_plan",
            root,
            writePlanInput({
                ...ready,
                expectedRevision: fresh.workflow.revision,
                mode: "review",
                operationId: "fresh-review",
            }),
        );
        assert(review.ok && review.workflow.nextAction.kind === "review");
        assert.equal(review.workflow.plan?.planId, fresh.workflow.plan.planId);
        assert.equal(review.workflow.execution, null);
        assert.deepEqual(await reopened.getById(id), saved);
        assert.deepEqual(await runOperation("write_plan", root, input), archived);
    });
});

test("Connect clears its linked child when the parent is archived with the family", async () => {
    await withProject(async (root) => {
        const { planning } = await reachPlanning(root);
        const { plans } = openPlanStore(await projects.open(root));
        const parent = await plans.write({ name: "sequence", body: "Overview", type: "sequence" });
        const child = await plans.write({ name: "child", body: "Scope", parentId: parent.id });
        await plans.approve(parent.id, approvalHash(parent.body));
        const ready = await preparePlanning(root, planning, EVIDENCE, { planId: child.id, planName: child.name });
        const result = await runOperation("write_plan", root, cleanupInput(ready, { mode: "archive", id: parent.id }));
        assert(result.ok && result.workflow.nextAction.kind === "plan");
        assert.deepEqual(result.cleanup?.affectedIds, [parent.id, child.id]);
        assert.equal(result.workflow.plan, null);
        assert.equal(result.workflow.nextAction.planningRequired, false);
        assert.deepEqual(await plans.list(), []);
        assert.equal((await plans.getById(child.id)).parentId, parent.id);
    });
});

test("Connect Verify and Archive records the user's note on the selected child only, and refuses a missing note or writer conflict", async () => {
    await withProject(async (root) => {
        const { planning } = await reachPlanning(root);
        const ready = await preparePlanning(root, planning);
        const project = await projects.open(root);
        const { plans } = openPlanStore(project);
        const parent = await plans.write({ name: "sequence", body: "Overview", type: "sequence" });
        const child = await plans.write({ name: "child", body: "Scope", parentId: parent.id });
        const approved = await plans.approve(child.id, approvalHash(child.body));
        const sibling = await plans.write({
            name: "sibling",
            body: "Scope",
            parentId: parent.id,
            dependencies: [child.id],
        });
        const next = await plans.approve(sibling.id, approvalHash(sibling.body));
        const note = "I checked the change in my environment.";
        const before = await readRecordBytes(root, planning.workflowId);
        const request = { mode: "verify_and_archive", id: child.id };
        const missing = await runOperation("write_plan", root, cleanupInput(ready, request));
        assert(!missing.ok);
        assert.match(missing.rejection.message, /nonblank verification note/);
        const writer = await plans.lock(parent.id, "Another Session");
        const denied = await runOperation(
            "write_plan",
            root,
            cleanupInput(ready, { ...request, userVerificationNote: note }),
        );
        assert(!denied.ok);
        assert.match(denied.rejection.message, /Another Session/);
        assert.deepEqual(await plans.getById(child.id), approved);
        assert.deepEqual(await plans.list(true), []);
        assert.equal(await readRecordBytes(root, planning.workflowId), before);
        await plans.unlock(writer);

        const result = await runOperation(
            "write_plan",
            root,
            cleanupInput(ready, { ...request, userVerificationNote: note }),
        );
        assert(result.ok);
        assert.deepEqual(result.cleanup, {
            mode: "verify_and_archive",
            id: child.id,
            affectedIds: [child.id],
            status: "user_verified",
        });
        assert.equal(result.workflow.nextAction.kind, "plan");
        assert.equal(result.workflow.execution, null);
        const reopened = openPlanStore(project).plans;
        const saved = await reopened.getById(child.id);
        assert.equal(saved.archived, true);
        assert.equal(saved.parentId, undefined);
        assert.deepEqual(saved.state, {
            ...approved.state,
            status: "user_verified",
            completion: { kind: "user", note, at: saved.archivedAt },
        });
        assert.deepEqual(await reopened.getById(parent.id), parent);
        assert.deepEqual(await reopened.getById(sibling.id), next);
        const dependent = await reopened.lock(sibling.id, "Dependency check");
        await reopened.checkStart(dependent);
        await reopened.unlock(dependent);
    });
});

test("Connect rejects unauthorized cleanup and cleanup-only selectors in ordinary saves and reviews", async () => {
    await withProject(async (root) => {
        const { plans } = openPlanStore(await projects.open(root));
        const target = await plans.write({ name: "target", body: "Scope" });
        const activation = await runOperation("activate", root, activateInput());
        assert(activation.ok);
        const triaging = { ...pendingTriage(activation), expectedRevision: activation.workflow.revision };
        const request = { mode: "delete", id: target.id };
        const routerAttempt = await runOperation("write_plan", root, cleanupInput(triaging, request));
        assert(!routerAttempt.ok);
        assert.equal(routerAttempt.rejection.code, "action_superseded");

        const { planning } = await reachPlanning(root);
        const unprepared = await runOperation("write_plan", root, cleanupInput(planning, request));
        assert(!unprepared.ok);
        assert.equal(unprepared.rejection.code, "action_superseded");
        const ready = await preparePlanning(root, planning);
        const before = await readRecordBytes(root, planning.workflowId);
        const cases: [PendingPlanning, AttachedJsonObject, string][] = [
            [{ ...ready, actionId: "old-action" }, request, "action_superseded"],
            [{ ...ready, expectedRevision: ready.expectedRevision - 1 }, request, "revision_conflict"],
            [ready, { mode: "delete" }, "invalid_input"],
            [ready, { ...request, body: "Edit" }, "invalid_input"],
            [ready, { ...request, mode: "archive", userVerificationNote: "I checked it." }, "invalid_input"],
            [ready, { ...request, mode: "verify_and_archive", userVerificationNote: 23 }, "invalid_input"],
            [ready, { id: target.id, body: "Edit" }, "unknown_field"],
            [ready, { id: target.id, mode: "review" }, "unknown_field"],
            [ready, { ...request, id: target.name }, "invalid_outcome"],
        ];
        for (const [position, fields, code] of cases) {
            const refused = await runOperation("write_plan", root, cleanupInput(position, fields));
            assert(!refused.ok);
            assert.equal(refused.rejection.code, code, JSON.stringify(refused));
        }
        await withProject(async (otherRoot) => {
            const otherStore = openPlanStore(await projects.open(otherRoot)).plans;
            const foreign = await otherStore.write({ name: "target", body: "Other Project" });
            const foreignTarget = await runOperation(
                "write_plan",
                root,
                cleanupInput(ready, { ...request, id: foreign.id }),
            );
            assert(!foreignTarget.ok);
            assert.match(foreignTarget.rejection.message, /not found/);
            const foreignWorkflow = await runOperation(
                "write_plan",
                otherRoot,
                cleanupInput(ready, { ...request, id: foreign.id }),
            );
            assert(!foreignWorkflow.ok);
            assert.deepEqual(await otherStore.getById(foreign.id), foreign);
        });
        assert.equal(await readRecordBytes(root, planning.workflowId), before);
        assert.deepEqual(await plans.getById(target.id), target);
        assert.deepEqual(await plans.list(true), []);
    });
});
