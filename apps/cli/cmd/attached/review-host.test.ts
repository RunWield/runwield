import { applyAttachedReviewDecision, openAttachedReviewRound } from "@runwield/connect";
import { planBodyHash, approvalHash, openPlanStore } from "@runwield/plan-store";
import { openRegistry, projects } from "@runwield/projects";
import { test } from "node:test";
import { ok as assert } from "node:assert/strict";
import { assertEquals, assertRejects, assertStringIncludes } from "../../../../test-support/assertions.ts";
import type { AttachedJsonObject } from "@runwield/workflow/attached-operations";
import { NO_OPEN_BROWSER_PORT } from "@runwield/resources/browser";
import { ensureReviewHosted, stopHostedAttachedReviews } from "./review-host.ts";
import {
    loadAttachedWorkflowRecord,
    locateAttachedWorkflows,
    writeAttachedWorkflowRecord,
} from "@runwield/workflow/attached-record-store";
import { attachedValidationFixture } from "./validation-test-fixture.ts";
import { toDelivery } from "./delivery-test-fixture.ts";
import { stopActiveReviewSurfaces } from "@runwield/browser-review/review-launcher";
import {
    EVIDENCE,
    activateInput,
    pendingTriage,
    triageReportInput,
    writePlanInput,
    runOperation,
    spawnAttachedCli,
    submitReview,
    withProject,
} from "./attached-test-fixture.ts";

import { readReviewPagePayload } from "../../../../test-support/browser-review/scripted-review-browser.ts";

test("Attached Sequence review hosts ordered tabs, restores chat, and refreshes a changed child", async () => {
    await withProject(async (root) => {
        const { plans } = openPlanStore(await projects.open(root));
        const parent = await plans.write({ name: "browser-sequence", body: "# Sequence overview\n", type: "sequence" });
        const children = await Promise.all(
            [
                ["second", 2],
                ["first", 1],
            ].map(([name, order]) =>
                plans.write({
                    name: String(name),
                    body: `# ${name}\n\nOriginal child text.\n`,
                    parentId: parent.id,
                    settings: { order },
                }),
            ),
        );
        const opened = await runOperation("open_sequence_review", root, {
            operationId: "open-browser-sequence",
            evidence: EVIDENCE,
            payload: { planId: parent.id },
        });
        assert(opened.ok && opened.workflow.nextAction.kind === "review", JSON.stringify(opened));
        const workflowId = opened.workflow.workflowId;
        try {
            const hosted = await ensureReviewHosted(root, opened.workflow, NO_OPEN_BROWSER_PORT);
            assert(hosted);
            const url = new URL(hosted.url);
            const endpoint = (path: string) => new URL(`/api/review/${path}${url.search}`, url);
            const initial = await readReviewPagePayload(url);
            assert(initial.sequenceDocuments);
            assertEquals(
                initial.sequenceDocuments.map(({ planName }) => planName),
                ["browser-sequence", "first", "second"],
            );
            const submission = (page: Awaited<ReturnType<typeof readReviewPagePayload>>) => {
                assert(page.documentRevision && page.reviewRevision !== undefined && page.sequenceDocuments);
                return {
                    documentRevision: page.documentRevision,
                    reviewRevision: page.reviewRevision,
                    documents: page.sequenceDocuments.map(({ plan, planId }) => ({ plan, planId })),
                };
            };
            const post = (path: string, body: AttachedJsonObject) =>
                fetch(endpoint(path), { method: "POST", body: JSON.stringify(body) });
            const message = "Why does the first child come first?";
            const chat = await post("deny", {
                ...submission(initial),
                feedback: message,
                conversationTurn: true,
            });
            assertEquals(chat.status, 200, await chat.text());
            const status = await runOperation("status", root, { workflowId });
            assert(status.ok && status.workflow.nextAction.kind === "review" && status.workflow.nextAction.chat);
            const replyText = "The second child uses the first child's output.";
            const replied = await runOperation("review_reply", root, {
                operationId: "sequence-chat-reply",
                workflowId,
                expectedRevision: status.workflow.revision,
                evidence: EVIDENCE,
                payload: { turnId: status.workflow.nextAction.chat.turnId, text: replyText },
            });
            assert(replied.ok && replied.workflow.nextAction.kind === "review", JSON.stringify(replied));
            const polled = await fetch(endpoint("conversation"));
            assertEquals(polled.status, 200);
            assertStringIncludes(await polled.text(), replyText);

            const changed = children[0];
            await plans.write({
                id: changed.id,
                expectedHash: planBodyHash((await plans.get(changed.id)).body),
                body: changed.body.replace("Original child text.", "Revised outside the page."),
            });
            const stale = await post("decision", { ...submission(initial), approvalAction: "later" });
            assertEquals(stale.status, 409, await stale.text());
            const refreshed = await readReviewPagePayload(url);
            assert(refreshed.documentRevision !== initial.documentRevision);
            assertEquals(refreshed.reviewRevision, (initial.reviewRevision ?? 0) + 1);
            assertStringIncludes(refreshed.sequenceDocuments?.[2]?.plan ?? "", "Revised outside the page.");
            const saved = await post("decision", { ...submission(refreshed), approvalAction: "later" });
            assertEquals(saved.status, 200, await saved.text());
            const settled = await runOperation("status", root, { workflowId });
            assert(settled.ok && settled.workflow.nextAction.kind === "plan_saved", JSON.stringify(settled));
        } finally {
            await stopHostedAttachedReviews();
        }
    });
});

test("Codex browser review and restored chat identify the coordinating host", async () => {
    await withProject(async (root) => {
        const evidence = { ...EVIDENCE, host: "codex", hostVersion: "0.164.0-alpha.11.1" };
        try {
            const activated = await runOperation("activate", root, { ...activateInput(), evidence });
            const planned = await runOperation("triage_report", root, {
                ...triageReportInput(pendingTriage(activated)),
                evidence,
            });
            assert(planned.ok && planned.workflow.nextAction.kind === "plan");
            const { workflowId, revision, nextAction } = planned.workflow;
            const started = await runOperation("start_planning", root, {
                operationId: "start-planning",
                workflowId,
                expectedRevision: revision,
                evidence,
                payload: { actionId: nextAction.actionId },
            });
            assert(started.ok);
            const submitted = await runOperation("write_plan", root, {
                operationId: "write-plan",
                workflowId,
                expectedRevision: started.workflow.revision,
                evidence,
                payload: { actionId: nextAction.actionId, name: "dark-mode-toggle", mode: "review", body: "# Toggle" },
            });
            assert(submitted.ok);
            for (let round = 0; round < 2; round++) {
                const hosted = await ensureReviewHosted(
                    root,
                    submitted.workflow,
                    NO_OPEN_BROWSER_PORT,
                    undefined,
                    "codex",
                );
                assert(hosted);
                const url = new URL(hosted.url);
                const conversation = await (await fetch(new URL(`/api/review/conversation${url.search}`, url))).json();
                assertEquals(conversation.agentLabel, "Codex");
                assertStringIncludes(hosted.guidance, "$runwield:run implement");
                assertEquals(hosted.guidance.includes("/runwield:implement"), false);
                await stopHostedAttachedReviews();
            }
        } finally {
            await stopHostedAttachedReviews();
        }
    });
});

test("the production decision route acknowledges only a committed Attached outcome and reuses its page", async () => {
    await withProject(async (root) => {
        try {
            const workflow = await submitReview(root);
            const hosted = await ensureReviewHosted(root, workflow, NO_OPEN_BROWSER_PORT);
            assert(hosted);
            assertEquals(await ensureReviewHosted(root, workflow, NO_OPEN_BROWSER_PORT), hosted);
            const url = new URL(hosted.url);
            const revisionUrl = new URL(`/api/review/revision${url.search}`, url);
            assertEquals((await (await fetch(revisionUrl)).json()).revision, 0);
            const unauthorized = await fetch(new URL("/api/review/revision", url));
            assertEquals(unauthorized.status, 401);
            await unauthorized.text();
            const conversation = await fetch(new URL(`/api/review/conversation${url.search}`, url));
            assertEquals(conversation.status, 200);
            await conversation.text();
            const project = await projects.open(root);
            const { plans } = openPlanStore(project);
            const oldPlan = await plans.get(workflow.plan!.planId);
            assert(oldPlan);
            const oldView = await readReviewPagePayload(url);
            const response = await fetch(new URL(`/api/review/deny${url.search}`, url), {
                method: "POST",
                body: JSON.stringify({
                    documentRevision: oldView.documentRevision,
                    feedback: "Revise the title.",
                    reviewRevision: 0,
                }),
            });
            assertEquals(response.status, 200);
            assertEquals(await response.text(), '{"ok":true}');
            const saved = await loadAttachedWorkflowRecord(locateAttachedWorkflows(root), workflow.workflowId);
            assert(saved.status === "found");
            assertEquals(saved.record.review?.status, "applied");
            assertEquals(saved.record.review?.outcome?.feedback, "Revise the title.");
            const status = await runOperation("status", root, { workflowId: workflow.workflowId });
            assert(status.ok && status.workflow.nextAction.kind === "plan");
            const planning = { workflowId: workflow.workflowId, actionId: status.workflow.nextAction.actionId };
            const started = await runOperation("start_planning", root, {
                operationId: "prepare-second-review",
                workflowId: planning.workflowId,
                expectedRevision: status.workflow.revision,
                evidence: EVIDENCE,
                payload: { actionId: planning.actionId },
            });
            assert(started.ok);
            await plans.write({
                id: oldPlan.id,
                expectedHash: planBodyHash((await plans.get(oldPlan.id)).body),
                body: oldPlan.body.replace("Add a toggle.", "Add a selector."),
            });
            const next = await runOperation(
                "write_plan",
                root,
                writePlanInput({
                    ...planning,
                    expectedRevision: started.workflow.revision,
                    operationId: "second-review",
                    mode: "review",
                }),
            );
            assert(next.ok);
            const second = await ensureReviewHosted(root, next.workflow, NO_OPEN_BROWSER_PORT);
            assert(second);
            assertEquals(second.url, hosted.url);
            assertEquals(second.round, 2);
            assertEquals((await (await fetch(revisionUrl)).json()).revision, 1);
            const newView = await readReviewPagePayload(url);
            const staleTab = await fetch(new URL(`/api/review/decision${url.search}`, url), {
                method: "POST",
                body: JSON.stringify({
                    documentRevision: oldView.documentRevision,
                    approvalAction: "run",
                    executionAgent: "engineer",
                    collaborationRecommendation: "autonomous",
                    reviewRevision: 0,
                    plan: oldPlan.body,
                }),
            });
            assertEquals(staleTab.status, 409);
            await staleTab.text();
            assertStringIncludes((await plans.get("dark-mode-toggle")).body, "Add a selector.");
            const approved = await fetch(new URL(`/api/review/decision${url.search}`, url), {
                method: "POST",
                body: JSON.stringify({
                    documentRevision: newView.documentRevision,
                    approvalAction: "run",
                    executionAgent: "engineer",
                    collaborationRecommendation: "autonomous",
                    reviewRevision: 1,
                }),
            });
            assertEquals(approved.status, 200);
            await approved.text();
            assertEquals((await plans.get("dark-mode-toggle")).state.status, "ready_for_work");
            const committed = await loadAttachedWorkflowRecord(locateAttachedWorkflows(root), workflow.workflowId);
            assert(committed.status === "found");
            assertEquals(committed.record.review?.outcome, { kind: "approved", approvalAction: "run" });
            await stopHostedAttachedReviews();
            const resumed = await spawnAttachedCli("status", root, { workflowId: workflow.workflowId });
            assert(resumed.result.ok);
            assertEquals(resumed.result.workflow.nextAction.kind, "plan_ready");
            assertEquals(await openRegistry(project).get(oldPlan.id), undefined);
        } finally {
            await stopHostedAttachedReviews();
        }
    });
});

test("restoring hosting retains the durable round and does not invent cancellation", async () => {
    await withProject(async (root) => {
        try {
            const workflow = await submitReview(root);
            const original = await ensureReviewHosted(root, workflow, NO_OPEN_BROWSER_PORT);
            assert(original);
            await stopHostedAttachedReviews();
            await assertRejects(() => fetch(original.url));
            const status = await runOperation("status", root, { workflowId: workflow.workflowId });
            assert(status.ok);
            assertEquals(status.workflow.review, workflow.review);
            const restored = await ensureReviewHosted(root, status.workflow, NO_OPEN_BROWSER_PORT);
            assert(restored);
            assertEquals(restored.round, original.round);
            assert(restored.url !== original.url);
            const url = new URL(restored.url);
            const view = await readReviewPagePayload(url);
            const canceled = await fetch(new URL(`/api/review/exit${url.search}`, url), {
                method: "POST",
                body: JSON.stringify({
                    documentRevision: view.documentRevision,
                    reviewRevision: 0,
                }),
            });
            assertEquals(canceled.status, 200);
            await canceled.text();
            const after = await runOperation("status", root, { workflowId: workflow.workflowId });
            assert(after.ok && after.workflow.nextAction.kind === "plan");
            assertStringIncludes(after.workflow.nextAction.note ?? "", "canceled");
        } finally {
            await stopHostedAttachedReviews();
        }
    });
});

test("the production stale-review response preserves the pending durable round", async () => {
    await withProject(async (root) => {
        try {
            const workflow = await submitReview(root);
            const hosted = await ensureReviewHosted(root, workflow, NO_OPEN_BROWSER_PORT);
            assert(hosted);
            const { plans } = openPlanStore(await projects.open(root));
            const plan = await plans.get(workflow.plan!.planId);
            assert(plan);
            const url = new URL(hosted.url);
            const oldView = await readReviewPagePayload(url);
            await plans.write({
                id: plan.id,
                expectedHash: planBodyHash((await plans.get(plan.id)).body),
                body: plan.body.replace("Add a toggle.", "Delete the toggle."),
            });
            const newView = await readReviewPagePayload(url);
            assertStringIncludes(newView.plan, "Delete the toggle.");
            assert(newView.documentRevision !== oldView.documentRevision);
            const rejected = await fetch(new URL(`/api/review/decision${url.search}`, url), {
                method: "POST",
                body: JSON.stringify({
                    documentRevision: oldView.documentRevision,
                    approvalAction: "run",
                    executionAgent: "engineer",
                    collaborationRecommendation: "autonomous",
                    reviewRevision: 0,
                }),
            });
            assertEquals(rejected.status, 409);
            assertEquals((await rejected.json()).error, "stale_plan_review");
            const saved = await loadAttachedWorkflowRecord(locateAttachedWorkflows(root), workflow.workflowId);
            assert(saved.status === "found");
            assertEquals(saved.record.review?.status, "pending");
            const page = await fetch(hosted.url);
            assertEquals(page.status, 200);
            assertStringIncludes(await page.text(), "Delete the toggle.");
            assertEquals((await (await fetch(new URL(`/api/review/revision${url.search}`, url))).json()).revision, 1);
            for (let poll = 0; poll < 3; poll++) {
                const status = await runOperation("status", root, { workflowId: workflow.workflowId });
                assert(status.ok);
                await ensureReviewHosted(root, status.workflow, NO_OPEN_BROWSER_PORT);
                assertEquals(
                    (await (await fetch(new URL(`/api/review/revision${url.search}`, url))).json()).revision,
                    1,
                );
            }
            const accepted = await fetch(new URL(`/api/review/decision${url.search}`, url), {
                method: "POST",
                body: JSON.stringify({
                    documentRevision: newView.documentRevision,
                    approvalAction: "run",
                    executionAgent: "engineer",
                    collaborationRecommendation: "autonomous",
                    reviewRevision: 1,
                }),
            });
            assertEquals(accepted.status, 200);
            await accepted.text();
            assertEquals((await plans.get("dark-mode-toggle")).state.status, "ready_for_work");
        } finally {
            await stopHostedAttachedReviews();
        }
    });
});

test("a Core-advanced browser reload returns its position without waiting on its own shutdown", async () => {
    await withProject(async (root) => {
        try {
            const workflow = await submitReview(root);
            const hosted = await ensureReviewHosted(root, workflow, NO_OPEN_BROWSER_PORT);
            assert(hosted);
            const view = await readReviewPagePayload(hosted.url);
            const { plans } = openPlanStore(await projects.open(root));
            const plan = await plans.get(workflow.plan!.planId);
            await plans.approve(plan.id, approvalHash(plan.body));
            const url = new URL(hosted.url);
            const rejected = await fetch(new URL(`/api/review/decision${url.search}`, url), {
                method: "POST",
                body: JSON.stringify({
                    documentRevision: view.documentRevision,
                    approvalAction: "run",
                    executionAgent: "engineer",
                    collaborationRecommendation: "autonomous",
                    reviewRevision: 0,
                }),
            });
            assertEquals(rejected.status, 409);
            await rejected.text();
            const reloaded = await fetch(hosted.url, { signal: AbortSignal.timeout(5000) });
            assertEquals(reloaded.status, 409);
            assertStringIncludes(await reloaded.text(), "advanced in Core");
            const status = await runOperation("status", root, { workflowId: workflow.workflowId });
            assert(status.ok);
            assertEquals(status.workflow.state, "plan_ready");
        } finally {
            await stopHostedAttachedReviews();
        }
    });
});

async function withinFiveSeconds<T>(task: Promise<T>): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
        return await Promise.race([
            task,
            new Promise<never>((_, reject) => {
                timer = setTimeout(() => reject(new Error("Review hosting exceeded five seconds")), 5000);
            }),
        ]);
    } finally {
        clearTimeout(timer);
    }
}

for (const pollCompletesFirst of [false, true]) {
    test(
        pollCompletesFirst
            ? "a Plan poll keeps its original browser port when it opens code review"
            : "a Plan conversation poll can overlap code-review hosting and both servers close with the host",
        async () => {
            const fixture = await attachedValidationFixture();
            const requests = new AbortController();
            const codeOpening = Promise.withResolvers<void>();
            const browserRelease = Promise.withResolvers<void>();
            const browser = {
                async open(url: string): Promise<boolean> {
                    if (new URL(url).pathname === "/review/code") {
                        codeOpening.resolve();
                        await browserRelease.promise;
                    }
                    return false;
                },
            };
            try {
                // Keep the real implemented Plan and worktree intact while seeding the preceding browser round.
                const { plans } = openPlanStore(await projects.open(fixture.root));
                const previous = await plans.write({
                    name: "previous-plan",
                    body: "# Previous Plan\n\nImplement the value.\n",
                });
                const location = locateAttachedWorkflows(fixture.root);
                const original = await loadAttachedWorkflowRecord(location, fixture.workflowId);
                assert(original.status === "found");
                assertEquals(
                    (
                        await writeAttachedWorkflowRecord(
                            location,
                            {
                                ...original.record,
                                revision: original.record.revision + 1,
                                state: "awaiting_review",
                                plan: { planId: previous.id, planName: previous.name },
                                review: {
                                    round: 1,
                                    actionId: "previous-plan-review",
                                    planRevision: "",
                                    controllerRevision: 0,
                                    waitingReason: "user_decision",
                                    status: "pending",
                                },
                            },
                            original.record.revision,
                        )
                    ).status,
                    "written",
                );
                const planReview = await ensureReviewHosted(fixture.root, await fixture.status(), browser);
                assert(planReview);
                const opened = await loadAttachedWorkflowRecord(location, fixture.workflowId);
                assert(opened.status === "found");
                assertEquals(
                    (
                        await writeAttachedWorkflowRecord(
                            location,
                            { ...original.record, revision: opened.record.revision + 1 },
                            opened.record.revision,
                        )
                    ).status,
                    "written",
                );
                const started = await toDelivery(fixture);
                assert(started.workflow.nextAction.kind === "code_review");
                const oldUrl = new URL(planReview.url);
                const polling = fetch(new URL(`/api/review/conversation${oldUrl.search}`, oldUrl), {
                    signal: requests.signal,
                }).then(async (response) => {
                    await response.text();
                    return response.status;
                });
                // Cleanup can abort this request before the browser-boundary wait completes.
                void polling.catch(() => undefined);
                // Starting fetch does not prove the retiring server has accepted it. Wait until the
                // poll opens code review, and hold the browser boundary while another caller joins.
                await withinFiveSeconds(codeOpening.promise);
                if (pollCompletesFirst) {
                    browserRelease.resolve();
                    assertEquals(await withinFiveSeconds(polling), 200);
                }
                const hosting = ensureReviewHosted(fixture.root, started.workflow, NO_OPEN_BROWSER_PORT);
                browserRelease.resolve();
                const [status, codeReview] = await withinFiveSeconds(Promise.all([polling, hosting]));
                assertEquals(status, 200);
                assert(codeReview);
                assertEquals(new URL(codeReview.url).pathname, "/review/code");
                const page = await fetch(codeReview.url, { signal: requests.signal });
                assertEquals(page.status, 200);
                await page.text();
                await withinFiveSeconds(stopHostedAttachedReviews());
                await assertRejects(() => fetch(planReview.url, { signal: AbortSignal.timeout(5000) }));
                await assertRejects(() => fetch(codeReview.url, { signal: AbortSignal.timeout(5000) }));
            } finally {
                browserRelease.resolve();
                requests.abort();
                // A failing handover can leave an opening blocked and a new surface outside the host map.
                // Bound cleanup too, so that a regression reports failure instead of deadlocking the runner.
                await withinFiveSeconds(Promise.all([stopHostedAttachedReviews(), stopActiveReviewSurfaces()])).catch(
                    () => undefined,
                );
                await fixture.close();
            }
        },
    );
}

test("Connect rejects an edit to an executing child without closing the Sequence review", async () => {
    await withProject(async (root) => {
        const { plans } = openPlanStore(await projects.open(root));
        const parent = await plans.write({ name: "sequence", body: "Overview", type: "sequence" });
        const child = await plans.write({ name: "child", body: "Approved scope", parentId: parent.id });
        await plans.approve(child.id, approvalHash(child.body));
        const writer = await plans.lock(child.id, "Execution");
        await plans.start(writer);
        await plans.unlock(writer);
        const running = await plans.getById(child.id);
        const opened = await runOperation("open_sequence_review", root, {
            operationId: "review-active-child",
            evidence: EVIDENCE,
            payload: { planId: parent.id },
        });
        assert(opened.ok);
        const { workflowId } = opened.workflow;
        const round = await openAttachedReviewRound(root, workflowId);
        assert(round.kind === "opened");

        await assertRejects(
            () =>
                applyAttachedReviewDecision(root, workflowId, round.basis, {
                    approved: false,
                    feedback: "Revise the overview",
                    documents: [
                        { planId: parent.id, plan: "Edited overview" },
                        { planId: child.id, plan: "Unapproved replacement" },
                    ],
                }),
            Error,
            "Use a Plan Deviation or pair checkpoint",
        );
        assertEquals(await plans.getById(parent.id), parent);
        assertEquals(await plans.getById(child.id), running);
        const corrected = await applyAttachedReviewDecision(root, workflowId, round.basis, {
            approved: false,
            feedback: "Revise the overview only",
            documents: [{ planId: parent.id, plan: "Edited overview" }],
        });
        assertEquals(corrected.kind, "feedback");
        assertEquals((await plans.getById(parent.id)).body, "Edited overview");
        assertEquals(await plans.getById(child.id), running);
    });
});

for (const kind of ["change", "sequence"] as const) {
    test(`Connect saves blocked Approve & Run for a ${kind} without dispatching`, async () => {
        await withProject(async (root) => {
            const { plans } = openPlanStore(await projects.open(root));
            const dependency = await plans.write({ name: "prerequisite", body: "Not complete" });
            let workflow;
            let candidate;
            if (kind === "sequence") {
                const parent = await plans.write({ name: "group", body: "Overview", type: "sequence" });
                candidate = await plans.write({
                    name: "first-child",
                    body: "Child scope",
                    parentId: parent.id,
                    dependencies: [dependency.id],
                });
                const opened = await runOperation("open_sequence_review", root, {
                    operationId: "open-blocked-sequence",
                    evidence: EVIDENCE,
                    payload: { planId: parent.id },
                });
                assert(opened.ok);
                workflow = opened.workflow;
            } else {
                workflow = await submitReview(root);
                candidate = await plans.write({ id: workflow.plan!.planId, dependencies: [dependency.id] });
            }
            const round = await openAttachedReviewRound(root, workflow.workflowId);
            assert(round.kind === "opened");
            const outcome = await applyAttachedReviewDecision(root, workflow.workflowId, round.basis, {
                approved: true,
                approvalAction: "run",
            });
            assert(outcome.kind === "approved");
            assertEquals(outcome.approvalAction, "save");
            assertStringIncludes(outcome.executionBlocker ?? "", candidate.name);
            assertStringIncludes(outcome.executionBlocker ?? "", dependency.name);
            const status = await runOperation("status", root, { workflowId: workflow.workflowId });
            assert(status.ok && status.workflow.nextAction.kind === "plan_saved");
            assertStringIncludes(status.workflow.nextAction.guidance, dependency.name);
            assertEquals(status.workflow.review?.outcome, outcome);
            const saved = await plans.getById(candidate.id);
            assertEquals(saved.state.approvedHash, approvalHash(saved.body));
            assertEquals(saved.state.status, "ready_for_work");
            assertEquals(status.workflow.execution, null);
        });
    });
}
