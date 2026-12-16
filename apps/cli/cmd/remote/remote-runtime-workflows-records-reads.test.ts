import { test } from "node:test";
import { ok as assert } from "node:assert/strict";
import { appendFile } from "node:fs/promises";
import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai";
import { assertEquals } from "../../../../test-support/assertions.ts";
import { savePlanReviewImages } from "@runwield/session-runtime/persistence";
import { parseRemoteSessionTranscript, sessionDigest } from "@runwield/session-runtime/persistence/jsonl";
import {
    assertRemoteStorageAbsent,
    largeReviewPng,
    withRemoteRuntimeFixture,
    withRemoteWorkflowFixture,
} from "./testing/remote-runtime-test-fixture.ts";
import { deliveryStore, readWorkflowResult, writeFixturePlan } from "./testing/remote-runtime-workflows-fixture.ts";
import { savedExecutionFeedback, seedLaptopRecords } from "./testing/remote-records-reads-fixture.ts";

test("remote reads find laptop-seeded review and associations and enforce committed tutorial identity", async () => {
    await withRemoteWorkflowFixture(async (f) => {
        const { id: planId } = await writeFixturePlan(f.remoteProject, {
            name: "laptop-only",
            body: "# Laptop-only Plan\n",
            initialSettings: { classification: "QUICK_FIX" },
        });
        f.setModelResponseFactory(() => fauxAssistantMessage(fauxText("Saved conversation.")));
        const client = await f.start();
        await client.read();
        await client.send({ kind: "turn", text: "Create laptop-owned history." });
        const ready = await client.read();
        assert(ready.savedId);
        await seedLaptopRecords(f, ready.savedId, "planning", undefined, planId);
        await client.send({ kind: "load", sessionId: ready.savedId, attachReview: true });
        const loaded = await client.read();
        assertEquals(loaded.ok, true, loaded.error);
        assertEquals(loaded.canReopen, true);
        assertEquals(loaded.tutorialContext?.shownExplanationIds, ["laptop-saved"]);
        await client.send({ kind: "plan-sessions", planId });
        const found = await client.read();
        assertEquals(found.candidates?.length, 1);
        const candidate = found.candidates![0];
        assertEquals(candidate.runwieldSessionId, ready.savedId);
        assertEquals(candidate.safePlanningResume, true);
        assertEquals(candidate.transcriptPath, "");
        await client.send({ kind: "tutorial", tutorial: { planId: "unassociated-plan" } });
        const refused = await client.read();
        assertEquals(refused.ok, false);
        assertEquals(refused.error, "tutorial_context_plan_association_required");
        await client.send({
            kind: "tutorial",
            tutorial: { planId, shownExplanationIds: ["laptop-saved", "remote-read"] },
        });
        assertEquals((await client.read()).ok, true);
        assertEquals(
            f.saves.some((request) => request.kind === "plan-association" || request.kind === "plan-review"),
            false,
            "The remote client did not create the facts it read",
        );
        await client.send({ kind: "reopen-review" });
        const review = await client.read();
        assertEquals(review.reviewCount, 1);
        assertEquals(review.reviewKind, "unanswered");
        assertEquals(f.modelRequests.length, 1, "Read and review operations do not run a model");
        await client.close();
        await assertRemoteStorageAbsent(f);
    });
});

test("a reattached dormant remote Session saves its approval and reads it from the laptop owner", async () => {
    await withRemoteWorkflowFixture(async (f) => {
        const { id: planId } = await writeFixturePlan(f.remoteProject, {
            name: "laptop-only",
            body: "# Checked Plan\n",
            initialSettings: {
                classification: "PLANNED_CHANGE",
                executionAgent: "engineer",
                collaborationRecommendation: "autonomous",
            },
        });
        f.setModelResponseFactory(() => fauxAssistantMessage(fauxText("Saved conversation.")));
        const client = await f.start();
        await client.read();
        await client.send({ kind: "turn", text: "Create laptop-owned history." });
        const created = await client.read();
        assert(created.savedId);
        const id = created.savedId;
        await seedLaptopRecords(f, id, "planning", undefined, planId);
        await client.send({ kind: "load", sessionId: id });
        const loaded = await client.read();
        assertEquals(loaded.ok, true, loaded.error);
        assertEquals(loaded.dormant, true);
        await client.send({ kind: "reopen-review", acceptForLater: true });
        const reviewed = await client.read();
        assertEquals(reviewed.reviewKind, "complete", reviewed.error);
        const accepted = f.store.getLastPlanReview(id);
        assert(accepted?.submission);
        const readyStatus = async () => (await deliveryStore(f).plans.get(planId)).state.status;
        assertEquals(await readyStatus(), "approved");

        await client.send({ kind: "load", sessionId: id, attachReview: true });
        assertEquals((await client.read()).ok, true);
        assertEquals(f.store.getLastPlanReview(id)?.submission, accepted.submission);
        assertEquals(await readyStatus(), "approved");
        assertEquals(f.modelRequests.length, 1, "Approve Later does not start a second model turn");
        await client.close();
        await assertRemoteStorageAbsent(f);
    });
});

test("remote reattachment reads a large approved review image through the Session writer", async () => {
    await withRemoteWorkflowFixture(async (f) => {
        const { id: planId } = await writeFixturePlan(f.remoteProject, {
            name: "laptop-only",
            body: "# Approved remote Epic\n",
            type: "epic",
            initialSettings: { classification: "PROJECT" },
        });
        let providerCalls = 0;
        f.setModelResponseFactory(() => {
            providerCalls += 1;
            return fauxAssistantMessage(fauxText("Saved conversation."));
        });
        const client = await f.start();
        await client.read();
        await client.send({ kind: "turn", text: "Create the Epic review Session." });
        const created = await client.read();
        assert(created.savedId);
        const id = created.savedId;
        await seedLaptopRecords(f, id, "planning", undefined, planId);
        const segment = f.store.getCurrentSessionSegment(id);
        assert(segment);
        const bytes = largeReviewPng();
        const images = savePlanReviewImages(
            [{ name: "decomposition-evidence.png", base64: bytes.toString("base64"), mimeType: "image/png" }],
            segment,
        );
        assert(images);

        await client.send({ kind: "load", sessionId: id });
        assertEquals((await client.read()).ok, true);
        await client.send({ kind: "reopen-review", acceptDecomposition: true, planReviewImages: images });
        const reviewed = await client.read();
        assertEquals(reviewed.reviewKind, "complete", JSON.stringify(reviewed));
        const accepted = f.store.getLastPlanReview(id);
        assert(accepted?.submission && accepted.approvalImages);
        await client.close();

        const fresh = await f.start();
        await fresh.read();
        await fresh.send({ kind: "load", sessionId: id });
        const reattached = await fresh.read();
        assertEquals(reattached.ok, true, reattached.error);
        await fresh.send({ kind: "image-read", sessionId: id, planReviewImages: accepted.approvalImages });
        const readBack = await fresh.read();
        assertEquals(readBack.reviewImages, [
            {
                name: "decomposition-evidence.png",
                mimeType: "image/png",
                byteLength: bytes.length,
                digest: sessionDigest(bytes),
            },
        ]);
        const imageRead = f.saves.findLast(({ kind }) => kind === "plan-review-attachment-read");
        assert(imageRead);
        assert(
            f.controls.some(
                ({ request }) => request.kind === "checkpoint" && request.operation === imageRead.operation,
            ),
        );
        assert(providerCalls > 0);
        await fresh.close();
        await assertRemoteStorageAbsent(f);
    });
});

test("project-scoped lookup preserves non-planning reasons and verifies current laptop evidence, not the caller's path", async () => {
    await withRemoteRuntimeFixture(async (f) => {
        f.setModelResponseFactory(() => fauxAssistantMessage(fauxText("Saved.")));
        const client = await f.start();
        await client.read();
        await client.send({ kind: "turn", text: "Create laptop-owned history." });
        const first = await client.read();
        assert(first.savedId);
        await seedLaptopRecords(f, first.savedId, "execution");
        await client.send({ kind: "plan-sessions", planId: "laptop-only-plan" });
        const found = await client.read();
        const candidate = found.candidates![0];
        assertEquals(candidate.safePlanningResume, false);
        assertEquals(candidate.reason, "non_planning_purpose");
        await client.send({
            kind: "verify-plan-session",
            candidate: { ...candidate, transcriptPath: "/not-a-laptop-path" },
        });
        assertEquals((await client.read()).ok, true);
        const segment = f.store.getCurrentSessionSegment(first.savedId)!;
        // Corrupt a sealed predecessor: verification must include all committed segments.
        await client.send({ kind: "load", sessionId: first.savedId });
        assertEquals((await client.read()).ok, true);
        await client.send({ kind: "rollover", segmentKind: "execution" });
        assertEquals((await client.read()).ok, true);
        await client.send({ kind: "tutorial", tutorial: { shownExplanationIds: ["release-pending-owner"] } });
        assertEquals((await client.read()).ok, true);
        await client.send({ kind: "plan-sessions", planId: "laptop-only-plan" });
        const rolled = (await client.read()).candidates![0];
        assertEquals(rolled.reason, "execution_segment");
        await appendFile(segment.transcriptPath, "damaged sealed evidence\n");
        await client.send({ kind: "verify-plan-session", candidate: rolled });
        const damaged = await client.read();
        assertEquals(damaged.ok, false);
        await client.send({
            kind: "verify-plan-session",
            candidate: { ...rolled, runwieldSessionId: crypto.randomUUID() },
        });
        assertEquals((await client.read()).ok, false);
        await client.close();
        await assertRemoteStorageAbsent(f);
    });
});

for (const classification of ["QUICK_FIX", "PLANNED_CHANGE"] as const) {
    test(`remote reconnect restores laptop ${classification} execution and tutorial context and dispatches an untouched handoff`, async () => {
        await withRemoteWorkflowFixture(async (f) => {
            f.setModelResponseFactory(() => fauxAssistantMessage(fauxText("Saved before interruption.")));
            const client = await f.start();
            await client.read();
            await client.send({ kind: "turn", text: "Create laptop-owned history." });
            const ready = await client.read();
            assert(ready.savedId);
            const { id: planId } = await writeFixturePlan(
                f.remoteProject,
                {
                    name: "laptop-only",
                    body: "# Prepared remote execution\n",
                    initialSettings: { classification, executionAgent: "engineer", complexity: "LOW" },
                },
                true,
            );
            await seedLaptopRecords(f, ready.savedId, "execution", undefined, planId, classification);
            const before = (await f.control.list(ready.savedId))[0].contents!;
            await client.close();
            const resumed = await f.start();
            await resumed.read();
            await resumed.send({ kind: "load", sessionId: ready.savedId });
            const loaded = await resumed.read();
            assertEquals(loaded.ok, true, loaded.error);
            assertEquals(loaded.activeWorkflow?.planName, "laptop-only");
            assertEquals(loaded.activeWorkflow?.executionMode, "non_git_in_place");
            assertEquals(loaded.workflowContext?.status, "implemented");
            assertEquals(loaded.tutorialContext?.shownExplanationIds, ["laptop-saved"]);
            assertEquals(
                (await f.control.list(ready.savedId))[0].contents,
                before,
                "Reconnect must not rewrite saved continuation evidence",
            );
            assertEquals(f.modelRequests.length, 1);

            await resumed.send({ kind: "workflow-execute", planName: "laptop-only" });
            const execution = await readWorkflowResult(resumed);
            assertEquals(execution.result?.executionComplete, false, JSON.stringify(execution));
            assertEquals(execution.result?.error, undefined);
            assertEquals(f.modelRequests.length, 2);
            const after = (await f.control.list(ready.savedId))[0].contents!;
            const dispatches = parseRemoteSessionTranscript(after).filter(
                (entry) =>
                    entry.type === "message" &&
                    entry.message.role === "user" &&
                    JSON.stringify(entry.message.content).includes(savedExecutionFeedback),
            );
            assertEquals(dispatches.length, 1);
            await resumed.close();
            await assertRemoteStorageAbsent(f);
        });
    });
}
