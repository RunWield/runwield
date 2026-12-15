import { writeFile } from "node:fs/promises";
import { test } from "node:test";
import { ok as assert } from "node:assert/strict";
import { assertEquals, assertStringIncludes } from "../../../../test-support/assertions.ts";
import { join } from "node:path";
import { attachedValidationFixture } from "./validation-test-fixture.ts";
import { approveSemantic, toDelivery } from "./delivery-test-fixture.ts";
import { readValidationCheckpoint } from "@runwield/workflow/validation-attempt";

test("Attached code review rejects an approval after the worktree changes", async () => {
    const fixture = await attachedValidationFixture();
    try {
        const result = await toDelivery(fixture);
        assert(result.workflow.nextAction.kind === "code_review", JSON.stringify(result));
        const action = result.workflow.nextAction;
        await writeFile(join(fixture.cwd, "implementation.ts"), "export const value = 9;\n");
        const rejected = await fixture.call("validation_decision", result.workflow, {
            actionId: action.actionId,
            answer: { outcome: "approved" },
        });
        assert(!rejected.ok, JSON.stringify(rejected));
        assertEquals((await fixture.plan()).state.publication.status, "pending");
        const revalidating = await fixture.call("start_validation", await fixture.status());
        assert(revalidating.ok && revalidating.workflow.nextAction.kind === "validation", JSON.stringify(revalidating));
        assertEquals(revalidating.workflow.nextAction.request.kind, "reviewer");
        assertEquals(await fixture.ciCount(), 2);
        const refreshed = await approveSemantic(fixture, revalidating.workflow);
        assert(refreshed.workflow.nextAction.kind === "code_review", JSON.stringify(refreshed));
        assert(refreshed.workflow.nextAction.actionId !== action.actionId);
        assertStringIncludes(String(refreshed.workflow.nextAction.request.interaction._meta?.diffText), "value = 9");
    } finally {
        await fixture.close();
    }
});

test("human feedback runs in a Claude repair action and re-verifies before a new code review", async () => {
    const fixture = await attachedValidationFixture();
    try {
        const started = await toDelivery(fixture);
        assert(started.workflow.nextAction.kind === "code_review");
        const feedback = await fixture.call("validation_decision", started.workflow, {
            actionId: started.workflow.nextAction.actionId,
            answer: { outcome: "feedback", message: "Export value 3." },
        });
        assert(feedback.ok && feedback.workflow.nextAction.kind === "validation", JSON.stringify(feedback));
        const repair = feedback.workflow.nextAction;
        assert(repair.request.kind === "repair");
        assertStringIncludes(repair.request.prompt, "Export value 3.");
        assertEquals(readValidationCheckpoint(await fixture.plan())?.repair?.trigger, "human");
        await writeFile(join(fixture.cwd, "implementation.ts"), "export const value = 3;\n");
        const reviewed = await fixture.call("task_completed", feedback.workflow, {
            actionId: repair.actionId,
            message: "- Exported value 3 as requested.",
        });
        assert(reviewed.ok, JSON.stringify(reviewed));
        assert(reviewed.workflow.nextAction.kind === "code_review");
        assertStringIncludes(String(reviewed.workflow.nextAction.request.interaction._meta?.diffText), "value = 3");
        assertEquals(await fixture.ciCount(), 2);
        assert(reviewed.workflow.nextAction.actionId !== started.workflow.nextAction.actionId);
        await writeFile(join(fixture.cwd, "implementation.ts"), "export const value = 4;\n");
        const stale = await fixture.call("validation_decision", reviewed.workflow, {
            actionId: reviewed.workflow.nextAction.actionId,
            answer: { outcome: "approved" },
        });
        assert(!stale.ok);
        const retry = await fixture.call("start_validation", await fixture.status());
        assert(retry.ok && retry.workflow.nextAction.kind === "validation", JSON.stringify(retry));
        assert(retry.workflow.nextAction.request.kind === "reviewer");
        assertEquals(retry.workflow.nextAction.request.requiredScope, "full");
        assertEquals(await fixture.ciCount(), 3);
    } finally {
        await fixture.close();
    }
});

test("canceled code review pauses validation and can reopen its pending decision", async () => {
    const fixture = await attachedValidationFixture();
    try {
        const started = await toDelivery(fixture);
        assert(started.workflow.nextAction.kind === "code_review");
        const canceled = await fixture.call("validation_decision", started.workflow, {
            actionId: started.workflow.nextAction.actionId,
            answer: { outcome: "canceled" },
        });
        assert(canceled.ok, JSON.stringify(canceled));
        assertEquals(canceled.workflow.nextAction.kind, "validation_recovery");
        assertEquals((await fixture.plan()).state.publication.status, "pending");
        const resumed = await fixture.call("start_validation", canceled.workflow);
        assert(resumed.ok && resumed.workflow.nextAction.kind === "code_review", JSON.stringify(resumed));
    } finally {
        await fixture.close();
    }
});
