import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { writeFile } from "node:fs/promises";
import { test } from "node:test";
import { startReviewWorkspaceServer } from "@runwield/browser-review/server/review-server";
import { ok as assert } from "node:assert/strict";
import { assertEquals, assertRejects, assertStringIncludes } from "../../../../test-support/assertions.ts";
import { join } from "node:path";
import { attachedValidationFixture } from "./validation-test-fixture.ts";
import { toDelivery } from "./delivery-test-fixture.ts";
import { loadAttachedWorkflowRecord, locateAttachedWorkflows } from "@runwield/workflow/attached-record-store";
import { applyAttachedCodeReviewDecision } from "./code-review-decision.ts";
import { openPlanStore } from "@runwield/plan-store";
import { projects } from "@runwield/projects";

for (const answer of ["open", "skip"]) {
    test(`Attached ask code review honors ${answer}`, async () => {
        const fixture = await attachedValidationFixture({ attrs: { humanReviewMode: "ask" } });
        try {
            const offered = await toDelivery(fixture);
            assert(offered.workflow.nextAction.kind === "validation");
            assert(offered.workflow.nextAction.request.kind === "decision");
            const answered = await fixture.call("validation_decision", offered.workflow, {
                actionId: offered.workflow.nextAction.actionId,
                answer: { outcome: "selected", value: answer },
            });
            assert(answered.ok, JSON.stringify(answered));
            assertEquals(answered.workflow.nextAction.kind, answer === "open" ? "code_review" : "recorder");
        } finally {
            await fixture.close();
        }
    });
}

test("Attached browser feedback preserves images for the Claude repair", async () => {
    const fixture = await attachedValidationFixture();
    const uploads = join(tmpdir(), "runwield-plan-review");
    await mkdir(uploads, { recursive: true });
    const directory = await mkdtemp(join(uploads, "fixture-"));
    try {
        const started = await toDelivery(fixture);
        assert(started.workflow.nextAction.kind === "code_review");
        const image = join(directory, "feedback.png");
        await writeFile(
            image,
            Uint8Array.from(
                atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aHuoAAAAASUVORK5CYII="),
                (char) => char.charCodeAt(0),
            ),
        );
        await applyAttachedCodeReviewDecision(
            fixture.root,
            started.workflow.workflowId,
            started.workflow.nextAction.actionId,
            {
                approved: false,
                feedback: "",
                globalAttachments: [{ path: image, name: "reference" }],
            },
        );
        const status = await fixture.status();
        assert(status.nextAction.kind === "validation" && status.nextAction.request.kind === "repair");
        assertStringIncludes(status.nextAction.request.prompt, image);
        await writeFile(join(fixture.cwd, "implementation.ts"), "export const value = 3;\n");
        const repaired = await fixture.call("task_completed", status, {
            actionId: status.nextAction.actionId,
            message: "- Applied the image reference.",
        });
        assert(repaired.ok, JSON.stringify(repaired));
        assert(repaired.workflow.nextAction.kind === "code_review");
        assertStringIncludes(String(repaired.workflow.nextAction.request.interaction._meta?.diffText), "value = 3");
        assertEquals(await fixture.ciCount(), 2);
    } finally {
        await fixture.close();
        await rm(directory, { recursive: true, force: true });
    }
});

test("Core code decisions return their own durable receipt and reject superseded actions without one", async () => {
    const fixture = await attachedValidationFixture();
    try {
        const started = await toDelivery(fixture);
        assert(started.workflow.nextAction.kind === "code_review");
        const action = started.workflow.nextAction;
        const rejected = () =>
            applyAttachedCodeReviewDecision(fixture.root, fixture.workflowId, "another-action", { approved: true });
        await assertRejects(rejected, Error, "round changed");
        const receipt = await applyAttachedCodeReviewDecision(fixture.root, fixture.workflowId, action.actionId, {
            approved: true,
        });
        assert(receipt);
        assert(/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(receipt.operationId));
        assertEquals(receipt.workflowId, fixture.workflowId);
        assertEquals(receipt.actionId, action.actionId);
        assertEquals(receipt.attemptId, action.request.identity.attemptId);
        assertEquals(receipt.generation, action.request.identity.generation);
        assertEquals(receipt.decisionKey, action.request.identity.key);
        const location = locateAttachedWorkflows(fixture.root);
        const saved = await loadAttachedWorkflowRecord(location, fixture.workflowId);
        assert(saved.status === "found");
        const durable = saved.record.acceptedOperations[receipt.operationId].result;
        assert(
            durable.ok &&
                durable.operation === "validation_decision" &&
                durable.workflow.nextAction.kind === "recorder",
        );
        await assertRejects(
            () =>
                applyAttachedCodeReviewDecision(fixture.root, fixture.workflowId, action.actionId, { approved: true }),
            Error,
            "round changed",
        );
        const after = await loadAttachedWorkflowRecord(location, fixture.workflowId);
        assert(after.status === "found");
        assertEquals(after.record.acceptedOperations, saved.record.acceptedOperations);
    } finally {
        await fixture.close();
    }
});

test("Attached delivery leaves valid supersession proposals for wld wr supersede", async () => {
    const fixture = await attachedValidationFixture({ attrs: { humanReviewMode: "none" } });
    try {
        const { workRecords } = openPlanStore(await projects.open(fixture.root));
        const previous = await workRecords.write({
            name: "old-value",
            body: "# Previous value\n\nThe old value was implemented.",
        });
        const oldId = previous.id;
        const started = await toDelivery(fixture);
        assert(started.workflow.nextAction.kind === "recorder");
        const completed = await fixture.call("work_record_completed", started.workflow, {
            actionId: started.workflow.nextAction.actionId,
            title: "New value",
            summary: "Implemented the new value.",
            supersessionProposals: [{ recordId: oldId, reason: "The new value replaces the old one." }],
        });
        assert(completed.ok && completed.workflow.nextAction.kind === "delivered", JSON.stringify(completed));
        assertStringIncludes(completed.workflow.nextAction.guidance, "wld wr supersede");
        assertEquals((await workRecords.get(oldId)).supersededBy, undefined);
        const proposals = await workRecords.pendingProposals();
        assertEquals(
            proposals.map(({ recordId, reason }) => ({ recordId, reason })),
            [{ recordId: oldId, reason: "The new value replaces the old one." }],
        );
    } finally {
        await fixture.close();
    }
});

test("Attached code review cannot launch a Core Guided Review model turn", async () => {
    const fixture = await attachedValidationFixture();
    const token = crypto.randomUUID();
    const server = startReviewWorkspaceServer({
        cwd: fixture.cwd,
        token,
        reviewType: "code",
        reviewPayload: { rawPatch: "", agentTurnOwner: "host" },
    });
    try {
        const capabilitiesUrl = new URL("/api/agents/capabilities", server.url);
        capabilitiesUrl.searchParams.set("token", token);
        const capabilities = await fetch(capabilitiesUrl);
        assertEquals((await capabilities.json()).available, false);
        const jobsUrl = new URL("/api/agents/jobs", server.url);
        jobsUrl.searchParams.set("token", token);
        const job = await fetch(jobsUrl, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ provider: "guide" }),
        });
        assertEquals(job.status, 403);
        assertStringIncludes((await job.json()).error, "Claude Code owns agent turns");
    } finally {
        server.stop();
        await fixture.close();
    }
});

test("closing the ask Code Review offer leaves a fresh choice on continuation", async () => {
    const fixture = await attachedValidationFixture({ attrs: { humanReviewMode: "ask" } });
    try {
        const offered = await toDelivery(fixture);
        assert(offered.workflow.nextAction.kind === "validation");
        const closed = await fixture.call("validation_decision", offered.workflow, {
            actionId: offered.workflow.nextAction.actionId,
            answer: { outcome: "selected", value: "close" },
        });
        assert(closed.ok && closed.workflow.nextAction.kind === "validation_recovery", JSON.stringify(closed));
        const resumed = await fixture.call("start_validation", closed.workflow);
        assert(resumed.ok && resumed.workflow.nextAction.kind === "validation", JSON.stringify(resumed));
        assertEquals(resumed.workflow.nextAction.request.kind, "decision");
        assert(resumed.workflow.nextAction.actionId !== offered.workflow.nextAction.actionId);
        const opened = await fixture.call("validation_decision", resumed.workflow, {
            actionId: resumed.workflow.nextAction.actionId,
            answer: { outcome: "selected", value: "open" },
        });
        assert(opened.ok && opened.workflow.nextAction.kind === "code_review", JSON.stringify(opened));
        assertEquals(await fixture.ciCount(), 1);
    } finally {
        await fixture.close();
    }
});
