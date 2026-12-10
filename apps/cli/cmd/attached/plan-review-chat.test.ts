import { checkoutPlanDocuments } from "@runwield/plans/checkout-plan-documents";
import { recordPlanEvent, seedPlanState } from "../../../../test-support/integration/plans/testing/plan-state-fixture.ts";
import { readAttachedAction } from "@runwield/connect";
import { test } from "node:test";
import type { AttachedJsonObject } from "@runwield/workflow/attached-operations";
import { ok as assert } from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { assertEquals, assertStringIncludes } from "../../../../test-support/assertions.ts";
import { NO_OPEN_BROWSER_PORT } from "@runwield/resources/browser";
import { ensureReviewHosted, stopHostedAttachedReviews } from "./review-host.ts";
import {
    EVIDENCE,
    planWrittenInput,
    readRecordBytes,
    runOperation,
    spawnAttachedCli,
    submitReview,
    withProject,
} from "./attached-test-fixture.ts";
import { conversation, pendingChat, reply, reviewApi, sendChat, status } from "./review-chat-test-fixture.ts";
import { loadAttachedWorkflowRecord, locateAttachedWorkflows } from "@runwield/workflow/attached-record-store";

import { readReviewPagePayload } from "../../../../test-support/browser-review/scripted-review-browser.ts";

test("Plan page chat queues in order, replies through the saved source, and still accepts a structured decision", async () => {
    await withProject(async (root) => {
        try {
            const workflow = await submitReview(root);
            const hosted = await ensureReviewHosted(root, workflow, NO_OPEN_BROWSER_PORT);
            assert(hosted);
            const before = await conversation(hosted.url);
            const original = await checkoutPlanDocuments.open(root).load("dark-mode-toggle");
            await sendChat(hosted.url, "First private question");
            await sendChat(hosted.url, "Second private question");
            let current = await status(root, workflow.workflowId);
            const first = pendingChat(current);
            assertEquals(first.message, "First private question");
            assertEquals(first.selections, [{ file: "implementation.ts", line: 1, text: "Selected value" }]);
            assertEquals(current.review?.status, "pending");
            assertEquals(
                (await checkoutPlanDocuments.open(root).load("dark-mode-toggle"))?.markdown,
                original?.markdown,
            );
            assertEquals((await conversation(hosted.url)).revision, before.revision);
            const loaded = await loadAttachedWorkflowRecord(locateAttachedWorkflows(root), workflow.workflowId);
            assert(loaded.status === "found");
            const second = loaded.record.review?.chat?.turns[1];
            assert(second);
            const outOfOrder = await reply(root, current, { turnId: second.turnId, text: "Too early" });
            assert(!outOfOrder.ok && outOfOrder.rejection.code === "action_superseded");
            const stale = await reply(root, workflow, { turnId: first.turnId, text: "Stale" });
            assert(!stale.ok && stale.rejection.code === "revision_conflict");
            const answered = await reply(
                root,
                current,
                { turnId: first.turnId, text: "First private answer" },
                "plan-answer",
            );
            assert(answered.ok);
            const beforeReplay = await readRecordBytes(root, workflow.workflowId);
            const replay = await reply(
                root,
                current,
                {
                    turnId: first.turnId,
                    text: "Changed retry answer",
                    change: { summary: "Do not revise on replay" },
                },
                "plan-answer",
            );
            assert(replay.ok);
            assertEquals(replay.workflow.revision, answered.workflow.revision);
            assertEquals(await readRecordBytes(root, workflow.workflowId), beforeReplay);
            const live = await conversation(hosted.url);
            assertEquals(live.revision, before.revision + 1);
            assertEquals(
                live.events.map((event) => event.delta),
                ["First private answer"],
            );
            current = await status(root, workflow.workflowId);
            assertEquals(pendingChat(current).turnId, second.turnId);
            const answeredAgain = await reply(root, current, { turnId: first.turnId, text: "Duplicate" });
            assert(!answeredAgain.ok && answeredAgain.rejection.code === "action_superseded");
            assert((await reply(root, current, { turnId: second.turnId, text: "Second private answer" })).ok);
            const approved = await fetch(reviewApi(hosted.url, "decision"), {
                method: "POST",
                body: JSON.stringify({
                    documentRevision: before.documentRevision,
                    approvalAction: "run",
                    executionAgent: "engineer",
                    collaborationRecommendation: "autonomous",
                    reviewRevision: 0,
                }),
            });
            assertEquals(approved.status, 200, await approved.text());
            current = await status(root, workflow.workflowId);
            assertEquals(current.state, "plan_ready");
            const closed = await reply(root, current, { turnId: second.turnId, text: "Late" });
            assert(!closed.ok && closed.rejection.code === "action_superseded");
            const bytes = await readRecordBytes(root, workflow.workflowId);
            for (const text of [
                "First private question",
                "Second private question",
                "First private answer",
                "Second private answer",
            ])
                assertEquals(bytes.includes(text), false);
            assertEquals((await conversation(hosted.url)).events, []);
        } finally {
            await stopHostedAttachedReviews();
        }
    });
});

test("a refreshed Attached Plan tab can send chat after the saved work kind changes", async () => {
    await withProject(async (root) => {
        try {
            const workflow = await submitReview(root);
            const hosted = await ensureReviewHosted(root, workflow, NO_OPEN_BROWSER_PORT);
            assert(hosted);
            const oldView = await readReviewPagePayload(hosted.url);
            const before = await checkoutPlanDocuments.open(root).load("dark-mode-toggle");
            assert(before);
            await seedPlanState(
                root,
                "dark-mode-toggle",
                { workKind: "REFACTOR" },
                {},
                { expectedRevision: before.revision },
            );
            assertEquals((await checkoutPlanDocuments.open(root).load("dark-mode-toggle"))?.attrs.workKind, "REFACTOR");
            const refreshed = await readReviewPagePayload(hosted.url);
            assert(refreshed.documentRevision !== oldView.documentRevision);
            const stale = await fetch(reviewApi(hosted.url, "deny"), {
                method: "POST",
                body: JSON.stringify({
                    conversationTurn: true,
                    documentRevision: oldView.documentRevision,
                    feedback: "An outdated question",
                    reviewRevision: oldView.reviewRevision,
                }),
            });
            assertEquals(stale.status, 409);
            await sendChat(hosted.url, "A question about the refreshed Plan", refreshed.reviewRevision);
            const active = await status(root, workflow.workflowId);
            assertEquals(pendingChat(active).message, "A question about the refreshed Plan");
            assertEquals(active.review?.status, "pending");
        } finally {
            await stopHostedAttachedReviews();
        }
    });
});

test("a queued Plan chat survives fresh Core processes and browser rehosting", async () => {
    await withProject(async (root) => {
        try {
            const workflow = await submitReview(root);
            const hosted = await ensureReviewHosted(root, workflow, NO_OPEN_BROWSER_PORT);
            assert(hosted);
            await sendChat(hosted.url, "Recover this private question");
            await stopHostedAttachedReviews();
            const fresh = await spawnAttachedCli("status", root, { workflowId: workflow.workflowId });
            assertEquals(fresh.code, 0);
            assert(fresh.result.ok && fresh.result.workflow.review);
            const chat = await readAttachedAction({
                evidence: EVIDENCE,
                projectRoot: root,
                workflowId: workflow.workflowId,
                actionId: fresh.result.workflow.review.actionId,
                content: "chat",
            });
            assert(chat.ok && "chat" in chat);
            const turn = chat.chat;
            assertEquals(turn.message, "Recover this private question");
            const restored = await ensureReviewHosted(
                root,
                await status(root, workflow.workflowId),
                NO_OPEN_BROWSER_PORT,
            );
            assert(restored);
            const queued = await conversation(restored.url);
            assertEquals(queued.turns, [{ turnId: turn.turnId, message: turn.message }]);
            assertEquals(queued.pending, true);
            const answered = await spawnAttachedCli("review_reply", root, {
                workflowId: workflow.workflowId,
                expectedRevision: fresh.result.workflow.revision,
                operationId: "fresh-reply",
                evidence: EVIDENCE,
                payload: { turnId: turn.turnId, text: "Reply from another process" },
            });
            assert(answered.result.ok, JSON.stringify(answered));
            const restoredReply = await conversation(restored.url);
            assertEquals(restoredReply.events[0].delta, "Reply from another process");
            assertEquals(restoredReply.turns?.[0].reply, "Reply from another process");
            assertEquals(restoredReply.pending, false);
            await stopHostedAttachedReviews();
            const afterReply = await status(root, workflow.workflowId);
            const restoredAnswer = await ensureReviewHosted(root, afterReply, NO_OPEN_BROWSER_PORT);
            assert(restoredAnswer);
            assertEquals((await conversation(restoredAnswer.url)).events[0].delta, "Reply from another process");
        } finally {
            await stopHostedAttachedReviews();
        }
    });
});

test("a Plan change from chat has no Feedback and opens the next round on the same page", async () => {
    await withProject(async (root) => {
        try {
            const workflow = await submitReview(root);
            const hosted = await ensureReviewHosted(root, workflow, NO_OPEN_BROWSER_PORT);
            assert(hosted);
            await sendChat(hosted.url, "PRIVATE_PLAN_CHANGE");
            const current = await status(root, workflow.workflowId);
            const turn = pendingChat(current);
            const invalidChanges: AttachedJsonObject[] = [{}, { summary: " " }];
            for (const change of invalidChanges) {
                const invalid = await reply(root, current, { turnId: turn.turnId, text: "Revising", change });
                assert(!invalid.ok && invalid.rejection.code === "invalid_input");
            }
            const changed = await reply(
                root,
                current,
                {
                    turnId: turn.turnId,
                    text: "PRIVATE_PLAN_REPLY",
                    change: { summary: "Use a selector" },
                },
                "plan-change",
            );
            assert(changed.ok && changed.workflow.nextAction.kind === "plan");
            const beforeReplay = await readRecordBytes(root, workflow.workflowId);
            const replay = await reply(
                root,
                current,
                {
                    turnId: turn.turnId,
                    text: "PRIVATE_PLAN_REPLY",
                    change: { summary: "Use a selector" },
                },
                "plan-change",
            );
            assert(replay.ok && replay.workflow.nextAction.kind === "plan");
            assertEquals(replay.workflow.nextAction.actionId, changed.workflow.nextAction.actionId);
            assertEquals(await readRecordBytes(root, workflow.workflowId), beforeReplay);
            await ensureReviewHosted(root, changed.workflow, NO_OPEN_BROWSER_PORT, changed.reviewReply);
            assertEquals((await conversation(hosted.url)).events.at(-1)?.delta, "PRIVATE_PLAN_REPLY");
            assertEquals(changed.workflow.state, "awaiting_planning");
            assertEquals(changed.workflow.nextAction.feedback, undefined);
            const instructions = await spawnAttachedCli("get_instructions", root, {
                evidence: EVIDENCE,
                workflowId: workflow.workflowId,
                actionId: changed.workflow.nextAction.actionId,
            });
            assert(instructions.result.ok && "context" in instructions.result);
            assertStringIncludes(JSON.stringify(instructions.result.context), "Use a selector");
            assertEquals((await readRecordBytes(root, workflow.workflowId)).includes("PRIVATE_PLAN"), false);
            assertEquals(changed.workflow.review?.outcome, undefined);
            const plan = await checkoutPlanDocuments.open(root).load("dark-mode-toggle");
            assert(plan);
            assertEquals(plan.attrs.status, "draft");
            await writeFile(plan.path, plan.markdown.replace("Add a toggle.", "Add a selector."));
            const submitted = await runOperation(
                "plan_written",
                root,
                planWrittenInput({
                    workflowId: workflow.workflowId,
                    expectedRevision: changed.workflow.revision,
                    actionId: changed.workflow.nextAction.actionId,
                    operationId: "new-plan-round",
                }),
            );
            assert(submitted.ok);
            const next = await ensureReviewHosted(root, submitted.workflow, NO_OPEN_BROWSER_PORT);
            assert(next);
            assertEquals(next.url, hosted.url);
            assertEquals(next.round, 2);
            const live = await conversation(next.url);
            assert(live.revision > 0);
            assertStringIncludes(live.plan, "Add a selector.");
            assertEquals(live.events.at(-1)?.delta, "PRIVATE_PLAN_REPLY");
            // The reply is delivered once with the new artifact, not retained as page history.
            await conversation(next.url);
            assertEquals((await conversation(next.url)).events, []);
            assertEquals((await readRecordBytes(root, workflow.workflowId)).includes("PRIVATE_PLAN"), false);
            assertEquals((await readRecordBytes(root, workflow.workflowId)).includes("Use a selector"), false);
            const late = await reply(root, submitted.workflow, { turnId: turn.turnId, text: "Late" });
            assert(!late.ok && late.rejection.code === "action_superseded");
            assertEquals(live.reviewRevision, 1);
            await sendChat(next.url, "Question on revised Plan", live.reviewRevision);
            const revised = await status(root, workflow.workflowId);
            assert((await reply(root, revised, { turnId: pendingChat(revised).turnId, text: "Revised answer" })).ok);
            const approved = await fetch(reviewApi(next.url, "decision"), {
                method: "POST",
                body: JSON.stringify({
                    documentRevision: live.documentRevision,
                    approvalAction: "run",
                    executionAgent: "engineer",
                    collaborationRecommendation: "autonomous",
                    reviewRevision: live.reviewRevision,
                }),
            });
            assertEquals(approved.status, 200, await approved.text());
            assertEquals((await status(root, workflow.workflowId)).state, "plan_ready");
        } finally {
            await stopHostedAttachedReviews();
        }
    });
});

test("Core advancement scrubs active Plan chat and all old operation snapshots", async () => {
    await withProject(async (root) => {
        try {
            const workflow = await submitReview(root);
            const hosted = await ensureReviewHosted(root, workflow, NO_OPEN_BROWSER_PORT);
            assert(hosted);
            await sendChat(hosted.url, "PRIVATE_EXTERNAL_CLOSE");
            const current = await status(root, workflow.workflowId);
            assert(
                (await reply(root, current, { turnId: pendingChat(current).turnId, text: "PRIVATE_EXTERNAL_ANSWER" }))
                    .ok,
            );
            await recordPlanEvent({
                cwd: root,
                planName: "dark-mode-toggle",
                event: "review_approved",
                currentStatus: "draft",
            });
            assertEquals((await status(root, workflow.workflowId)).state, "plan_ready");
            assertEquals((await readRecordBytes(root, workflow.workflowId)).includes("PRIVATE_EXTERNAL"), false);
        } finally {
            await stopHostedAttachedReviews();
        }
    });
});
