import { test } from "node:test";
import { ok as assert } from "node:assert/strict";
import { appendFile, readFile, writeFile } from "node:fs/promises";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import { assertEquals } from "../../../../test-support/assertions.ts";
import { loadPlanActionEvidence } from "@runwield/workflow/plan-actions";
import { workflowSegmentHandoffs } from "@runwield/workflow/segment-handoff";
import { createValidationProgress, type ActiveExecutionWorkflow } from "@runwield/workflow/state";

import { getRemoteSessionOwner } from "@runwield/session-runtime/persistence/file-store";
import { savePlanReviewImages } from "@runwield/session-runtime/persistence";
import {
    recordPendingSegmentContinuation,
    recordNormalizedWorkflowContext,
    recordTutorialContext,
    appendExecutionWorkflowSnapshot,
} from "@runwield/session-runtime/transcript";
import { parseRemoteSessionTranscript, sessionDigest } from "@runwield/session-runtime/persistence/jsonl";
import {
    assertRemoteStorageAbsent,
    largeReviewPng,
    withRemoteRuntimeFixture,
    withRemoteWorkflowFixture,
    type RuntimeFixture,
} from "./testing/remote-runtime-test-fixture.ts";
import {
    deliveryStore,
    finishFixturePlan,
    readWorkflowResult,
    writeFixturePlan,
} from "./testing/remote-runtime-workflows-fixture.ts";

import { join } from "node:path";
import { TASK_COMPLETION_CUSTOM_TYPE } from "@runwield/workflow/completion-outbox";
import { setCustomSetting } from "@runwield/pi-ai/settings";

const savedExecutionFeedback = "Keep the approved offline behavior.";

/** Trusted laptop producer. These records never pass through the remote process or its save Worker. */
async function seedLaptopRecords(
    f: RuntimeFixture,
    id: string,
    purpose: "planning" | "execution" = "planning",
    tutorialPlanId?: string | null,
    planId = "laptop-only-plan",
    executionClassification?: "QUICK_FIX" | "PLANNED_CHANGE",
    savedExecutionWorkflow?: ActiveExecutionWorkflow,
) {
    const operation = await f.control.begin(id);
    const owner = getRemoteSessionOwner(operation);
    let sequence = 0;
    const hydrated = owner.handle({ operation, sequence: sequence++, kind: "hydrate", contents: "" });
    const manager = SessionManager.inMemory(
        f.remoteProject,
        undefined,
        parseRemoteSessionTranscript(hydrated.contents),
    );
    const segment = f.store.getCurrentSessionSegment(id)!;
    // Deliberately use a different property order from normalizePlanAssociation.
    const association = {
        purpose,
        planName: "laptop-only",
        recordedAt: "2026-01-01T00:00:00.000Z",
        segmentKind: segment.kind,
        segmentId: segment.segmentId,
        planId,
    };
    const previous = manager.getEntries().length;
    manager.appendCustomEntry("runwield.plan_association", association);
    recordNormalizedWorkflowContext(manager, {
        planId,
        planName: "laptop-only",
        status: "implemented",
    });
    recordTutorialContext(manager, {
        version: 1,
        guidanceEnabled: true,
        shownExplanationIds: ["laptop-saved"],
        recapShown: true,
        planId: tutorialPlanId === undefined ? planId : tutorialPlanId,
    });
    if (savedExecutionWorkflow) appendExecutionWorkflowSnapshot(manager, savedExecutionWorkflow);
    if (purpose === "execution" && executionClassification) {
        const { plans } = deliveryStore(f);
        const writer = await plans.lock(planId, "fixture");
        const plan = await plans.start(writer, undefined, { mode: "non_git_in_place" });
        await plans.advance(writer, { type: "implement" });
        await plans.unlock(writer);
        const activeWorkflow: ActiveExecutionWorkflow = {
            planName: "laptop-only",
            executionAgent: "engineer",
            executionStarted: true,
            executionId: plan.state.executionId,
            projectRoot: f.remoteProject,
            executionCwd: f.remoteProject,
            executionMode: "non_git_in_place",
            triageMeta: {
                planId,
                status: "implemented",
                classification: executionClassification,
                complexity: "LOW",
            },
        };
        const prepared = await loadPlanActionEvidence(f.remoteProject, planId);
        assert(prepared.kind === "success");
        appendExecutionWorkflowSnapshot(manager, activeWorkflow);
        recordPendingSegmentContinuation(
            manager,
            workflowSegmentHandoffs.prepareExecution({
                runwieldSessionId: id,
                planId,
                planName: "laptop-only",
                approvedRevision: prepared.evidence.revision,
                approvedStatus: prepared.evidence.status,
                approvedMarkdown: "# Prepared remote execution\n",
                approvalFeedback: savedExecutionFeedback,
                preparedEvidence: prepared.evidence,
                activeWorkflow,
                executionOwner: "plan-engineer",
                collaborationStyle: "autonomous",
                collaborationRecommendation: "autonomous",
            }),
        );
    }
    for (const entry of manager.getEntries().slice(previous)) {
        owner.handle({ operation, sequence: sequence++, kind: "append", contents: JSON.stringify(entry) + "\n" });
    }
    owner.handle({ operation, sequence: sequence++, kind: "plan-association", contents: JSON.stringify(association) });
    owner.handle({
        operation,
        sequence: sequence++,
        kind: "plan-review",
        contents: JSON.stringify({
            planId,
            planName: "laptop-only",
            planningAgentName: "remote-runtime",
        }),
    });
    await f.control.checkpoint(operation);
}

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
for (const proof of ["missing", "mismatch", "exact"] as const) {
    test(`remote resume of a named QUICK_FIX checks the saved completion with ${proof} attempt proof`, async () => {
        await withRemoteWorkflowFixture(async (f) => {
            const planName = "quick-fix";
            await writeFixturePlan(
                f.remoteProject,
                {
                    name: planName,
                    body: "# Named Quick Fix\n",
                    initialSettings: { classification: "QUICK_FIX" },
                },
                true,
            );
            const validationLog = join(f.remoteProject, "validation-runs.txt");
            const validationScript = join(f.remoteProject, "validation.sh");
            await writeFile(validationScript, `printf 'ran\\n' >> "${validationLog}"\n`);
            await setCustomSetting("verification_command", `sh "${validationScript}"`, "project", f.remoteProject);
            f.setModelResponseFactory(() => fauxAssistantMessage(fauxText("Current conversation.")));
            const original = await f.start();
            await original.read();
            await original.send({ kind: "turn", text: "Create saved history." });
            const { savedId } = await original.read();
            assert(savedId);
            await original.send({ kind: "workflow-execute", planName });
            const execution = await readWorkflowResult(original);
            assertEquals(execution.result?.error, undefined, JSON.stringify(execution));
            const activeWorkflow = execution.activeWorkflow;
            assert(activeWorkflow?.executionId, JSON.stringify(execution));
            await original.close();

            const operation = await f.control.begin(savedId);
            const owner = getRemoteSessionOwner(operation);
            let sequence = 0;
            const hydrated = owner.handle({ operation, sequence: sequence++, kind: "hydrate", contents: "" });
            const manager = SessionManager.inMemory(
                f.remoteProject,
                undefined,
                parseRemoteSessionTranscript(hydrated.contents),
            );
            const previous = manager.getEntries().length;
            const restoredWorkflow =
                proof === "missing"
                    ? { ...activeWorkflow, executionId: undefined, worktreeId: undefined }
                    : activeWorkflow;
            appendExecutionWorkflowSnapshot(manager, restoredWorkflow);
            const completionId = crypto.randomUUID();
            manager.appendCustomEntry(TASK_COMPLETION_CUSTOM_TYPE, {
                version: 1,
                state: "accepted",
                completionId,
                owner: "root",
                agentName: "engineer",
                timestampMs: Date.now(),
                report: "Saved Quick Fix completion.",
                workflow:
                    proof === "mismatch" ? { ...restoredWorkflow, executionId: crypto.randomUUID() } : restoredWorkflow,
            });
            for (const entry of manager.getEntries().slice(previous)) {
                owner.handle({
                    operation,
                    sequence: sequence++,
                    kind: "append",
                    contents: JSON.stringify(entry) + "\n",
                });
            }
            await f.control.checkpoint(operation);

            const resumed = await f.start();
            await resumed.read();
            await resumed.send({ kind: "load", sessionId: savedId });
            const loaded = await resumed.read();
            assertEquals(loaded.ok, true, loaded.error);
            assertEquals(loaded.activeWorkflow?.planName, proof === "missing" ? undefined : planName);
            assertEquals(
                loaded.activeWorkflow?.triageMeta.classification,
                proof === "missing" ? undefined : "QUICK_FIX",
            );
            const modelCalls = f.modelRequests.length;
            const qaPrompts: boolean[] = [];
            f.setModelResponseFactory((context) => {
                qaPrompts.push(JSON.stringify(context.messages.at(-1)).includes("Call manual_qa_completed"));
                return fauxAssistantMessage(
                    fauxToolCall("manual_qa_completed", {
                        checklistMarkdown: "Confirm the Quick Fix.\n- [ ] Check the expected behavior.",
                    }),
                );
            });
            await resumed.send({ kind: "turn", text: "resume", agentName: "engineer" });
            const result = await resumed.read();
            assertEquals(result.ok, true, JSON.stringify(result));
            assertEquals(f.modelRequests.length - modelCalls, proof === "exact" ? 1 : 0);
            assertEquals(qaPrompts, proof === "exact" ? [true] : []);
            assertEquals(
                result.workflowSystemStatuses?.some(({ message }) =>
                    message.includes("cannot be matched to its original execution"),
                ),
                proof !== "exact",
            );
            const transcript = (await f.control.list(savedId))[0].contents!;
            assert(transcript.includes(completionId));
            assertEquals(
                transcript.includes(`"state":"consumed","completionId":"${completionId}"`),
                proof === "exact",
                JSON.stringify({ loaded: loaded.activeWorkflow, result }),
            );
            assertEquals(
                await readFile(join(f.remoteProject, "validation-runs.txt"), "utf8").catch(() => null),
                proof === "exact" ? "ran\n" : null,
            );
            await resumed.close();
            await assertRemoteStorageAbsent(f);
        });
    });
}

test("remote reconnect reconciles confirmed legacy completion from remote Plan evidence without rewriting it", async () => {
    await withRemoteWorkflowFixture(async (f) => {
        f.setModelResponseFactory(() => fauxAssistantMessage(fauxText("Saved history.")));
        const client = await f.start();
        await client.read();
        await client.send({ kind: "turn", text: "Retain legacy completion evidence." });
        const ready = await client.read();
        assert(ready.savedId);
        const plan = await writeFixturePlan(
            f.remoteProject,
            {
                name: "laptop-only",
                body: "# Confirmed remote delivery\n",
                initialSettings: { classification: "QUICK_FIX" },
            },
            true,
        );
        const settled = await finishFixturePlan(f.remoteProject, plan.id);
        await client.close();
        const resumed = await f.start();
        await resumed.read();
        for (const proof of ["missing", "mismatch", "exact"] as const) {
            const recorded: ActiveExecutionWorkflow | undefined =
                proof === "missing"
                    ? undefined
                    : {
                          planName: plan.name,
                          triageMeta: { planId: plan.id, classification: "QUICK_FIX" },
                          executionAgent: "engineer",
                          executionId: proof === "exact" ? settled.state.executionId : crypto.randomUUID(),
                      };
            await seedLaptopRecords(f, ready.savedId, "planning", undefined, plan.id, undefined, recorded);
            const before = (await f.control.list(ready.savedId))[0].contents;
            await resumed.send({ kind: "load", sessionId: ready.savedId });
            const loaded = await resumed.read();
            assertEquals(loaded.ok, true, loaded.error);
            assertEquals(loaded.workflowContext?.status, proof === "exact" ? "verified" : "implemented", proof);
            assertEquals((await f.control.list(ready.savedId))[0].contents, before);
        }
        assertEquals(f.modelRequests.length, 1);
        await resumed.close();
        await assertRemoteStorageAbsent(f);
    });
});

test("remote reconnect releases only the active owner of the current settled delivery", async () => {
    await withRemoteWorkflowFixture(async (f) => {
        f.setModelResponseFactory(() => fauxAssistantMessage(fauxText("Saved history.")));
        const client = await f.start();
        try {
            await client.read();
            await client.send({ kind: "turn", text: "Create the saved Session." });
            const first = await client.read();
            const sessionId = first.savedId;
            assert(sessionId);
            const planName = "reconnect-delivery";
            const { id: planId } = await writeFixturePlan(
                f.remoteProject,
                {
                    name: planName,
                    body: "# Current Plan\n",
                    initialSettings: { classification: "PLANNED_CHANGE", executionAgent: "engineer" },
                },
                true,
            );
            const settled = await finishFixturePlan(f.remoteProject, planId);
            const attemptId = settled.state.executionId;
            const workflow: ActiveExecutionWorkflow = {
                planName,
                executionAgent: "engineer",
                projectRoot: f.remoteProject,
                executionCwd: f.remoteProject,
                executionStarted: true,
                executionMode: "non_git_in_place",
                executionId: attemptId,
                triageMeta: { planId, classification: "PLANNED_CHANGE" },
            };
            const next = await writeFixturePlan(
                f.remoteProject,
                {
                    name: "newer-plan",
                    body: "# Newer Plan",
                    initialSettings: { classification: "PLANNED_CHANGE" },
                },
                true,
            );
            const { plans } = deliveryStore(f);
            const nextWriter = await plans.lock(next.id, "fixture");
            const nextExecution = await plans.start(nextWriter, undefined, { mode: "non_git_in_place" });
            await plans.unlock(nextWriter);
            for (const scenario of ["settled", "different-plan", "different-attempt", "cleared"] as const) {
                const active =
                    scenario === "different-plan"
                        ? {
                              ...workflow,
                              planName: next.name,
                              executionId: nextExecution.state.executionId,
                              triageMeta: { ...workflow.triageMeta, planId: next.id },
                          }
                        : scenario === "different-attempt"
                          ? { ...workflow, executionId: "second-in-place-attempt" }
                          : scenario === "cleared"
                            ? null
                            : workflow;
                const operation = await f.control.begin(sessionId);
                const owner = getRemoteSessionOwner(operation);
                let sequence = 0;
                const hydrated = owner.handle({ operation, sequence: sequence++, kind: "hydrate", contents: "" });
                const manager = SessionManager.inMemory(
                    f.remoteProject,
                    undefined,
                    parseRemoteSessionTranscript(hydrated.contents),
                );
                const previous = manager.getEntries().length;
                recordNormalizedWorkflowContext(manager, {
                    planId,
                    planName,
                    status: "reviewed",
                    validationProgress: createValidationProgress({ outcome: "running", stage: "merge" }),
                });
                appendExecutionWorkflowSnapshot(manager, active);
                for (const entry of manager.getEntries().slice(previous)) {
                    owner.handle({
                        operation,
                        sequence: sequence++,
                        kind: "append",
                        contents: JSON.stringify(entry) + "\n",
                    });
                }
                await f.control.checkpoint(operation);
                const before = (await f.control.list(sessionId))[0].contents;
                await client.send({ kind: "load", sessionId });
                const loaded = await client.read();
                assertEquals(loaded.ok, true, loaded.error);
                assertEquals(
                    loaded.workflowContext?.validationProgress?.outcome,
                    scenario === "settled" ? "verified" : "paused",
                    scenario,
                );
                assertEquals(
                    loaded.activeWorkflow?.triageMeta.planId,
                    scenario === "different-plan" ? next.id : undefined,
                    scenario,
                );
                assertEquals(
                    loaded.activeWorkflow?.executionId,
                    scenario === "different-plan" ? nextExecution.state.executionId : undefined,
                    scenario,
                );
                assertEquals((await f.control.list(sessionId))[0].contents, before);
            }
            assertEquals(f.modelRequests.length, 1);
        } finally {
            await client.close();
        }
        await assertRemoteStorageAbsent(f);
    });
});

test("remote turn hydration checks initial tutorial identity against committed laptop associations", async () => {
    await withRemoteRuntimeFixture(async (f) => {
        f.setModelResponseFactory(() => fauxAssistantMessage(fauxText("Saved context.")));
        const client = await f.start();
        await client.read();
        await client.send({ kind: "turn", text: "Create saved history." });
        const first = await client.read();
        assert(first.savedId);
        await seedLaptopRecords(f, first.savedId, "planning", null);
        await client.send({
            kind: "turn-tutorial",
            initialTutorial: {
                version: 1,
                guidanceEnabled: true,
                recapShown: false,
                shownExplanationIds: ["hydrated"],
                planId: "laptop-only-plan",
            },
        });
        const applied = await client.read();
        assertEquals(applied.ok, true, applied.error);
        assertEquals(applied.tutorialContext?.planId, "laptop-only-plan");
        assertEquals(applied.tutorialContext?.shownExplanationIds, ["hydrated"]);
        await client.close();
        await assertRemoteStorageAbsent(f);
    });
});

test("remote project lookup reports another Session's active and uncertain owner without taking it over", async () => {
    await withRemoteRuntimeFixture(async (f) => {
        f.setModelResponseFactory(() => fauxAssistantMessage(fauxText("Saved history.")));
        const first = await f.start();
        await first.read();
        await first.send({ kind: "turn", text: "Create the associated Session." });
        const saved = await first.read();
        assert(saved.savedId);
        await seedLaptopRecords(f, saved.savedId);
        await first.close();
        const second = await f.start();
        await second.read();
        await second.send({ kind: "turn", text: "Create the querying Session." });
        assertEquals((await second.read()).ok, true);
        const operation = await f.control.begin(saved.savedId);
        const owner = getRemoteSessionOwner(operation);
        owner.handle({ operation, sequence: 0, kind: "hydrate", contents: "" });
        try {
            await second.send({ kind: "plan-sessions", planId: "laptop-only-plan" });
            const active = (await second.read()).candidates![0];
            assertEquals(active.runwieldSessionId, saved.savedId);
            assertEquals(active.reason, "active_elsewhere");
            assertEquals(active.safePlanningResume, false);
            assertEquals(f.store.inspectSessionActivation(saved.savedId).activation?.state, "active");
        } finally {
            await f.control.markUncertain(operation);
        }
        await second.send({ kind: "plan-sessions", planId: "laptop-only-plan" });
        const uncertain = (await second.read()).candidates![0];
        assertEquals(uncertain.reason, "uncertain");
        assertEquals(uncertain.safePlanningResume, false);
        assertEquals(f.store.inspectSessionActivation(saved.savedId).activation?.state, "uncertain");
        await second.close();
        await assertRemoteStorageAbsent(f);
    });
});

test("normal record reads omit project history; Plan Session lookup requests its own bounded projection on the save channel", async () => {
    await withRemoteRuntimeFixture(async (f) => {
        f.setModelResponseFactory(() => fauxAssistantMessage(fauxText("A small normal turn.")));
        const client = await f.start();
        await client.read();
        await client.send({ kind: "turn", text: "Create committed history." });
        const first = await client.read();
        assert(first.savedId);
        await seedLaptopRecords(f, first.savedId);
        let normalReads = 0;
        let lookups = 0;
        f.policy.handle = async (request, path, response) => {
            if (path === "/session/request" && request.kind === "records" && response.ok) {
                const result = await response.clone().json();
                const records = JSON.parse(result.contents);
                assertEquals(records.planSessions, [], "A normal turn must not project other Session transcripts");
                normalReads++;
            }
            if (path === "/session/request" && request.kind === "plan-sessions") {
                assertEquals(JSON.parse(request.contents), { planId: "laptop-only-plan" });
                lookups++;
            }
            return response;
        };
        await client.send({ kind: "turn", text: "Do not scan project history." });
        assertEquals((await client.read()).ok, true);
        assert(normalReads > 0);
        assertEquals(lookups, 0);
        await client.send({ kind: "plan-sessions", planId: "laptop-only-plan" });
        assertEquals((await client.read()).candidates?.length, 1);
        assertEquals(lookups, 1);
        await client.close();
        await assertRemoteStorageAbsent(f);
    });
});
