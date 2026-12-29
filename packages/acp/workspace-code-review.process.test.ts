import { deepEqual, equal, match, ok, rejects } from "node:assert/strict";
import { test } from "node:test";
import { readFile, rename, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { planRevision } from "@runwield/plan-store";
import { projectGit } from "@runwield/projects";
import { git } from "../../test-support/git-test-fixture.ts";
import { prepareCodeReview, reviewImage, reviewReply } from "../../test-support/desktop/code-review-fixture.ts";
import { makeSessionProcessFixture, waitForSession } from "../../test-support/desktop/session-process-fixture.ts";
import { WORKSPACE_CODE_REVIEW_PREFIX, type WorkspaceCodeReviewDisplay } from "./workspace-contract.ts";

async function withReview(check: (review: Awaited<ReturnType<typeof openReview>>) => Promise<void>) {
    const fixture = await makeSessionProcessFixture();
    try { await check(await openReview(fixture)); }
    finally { await fixture.cleanup(); }
}

async function enterReview(fixture: Awaited<ReturnType<typeof makeSessionProcessFixture>>, omitCodeReview = false) {
    const runtime = fixture.launch(true, omitCodeReview);
    const registration = await runtime.client.registerProject({ root: fixture.project });
    ok(registration.status === "ok");
    const saved = await prepareCodeReview(fixture);
    const { project, plan } = saved;
    const context = (await runtime.client.readProject({ projectId: project.id })).context;
    const started = await runtime.client.workflowRequest("act", {
        context, planId: plan.id, requestId: "review-plan", expectedRevision: planRevision(plan), action: "review_plan",
    });
    ok(started.kind === "review", JSON.stringify(started));
    const review = { context, planId: plan.id, sessionId: started.sessionId, operationId: started.operationId, interactionId: started.interactionId };
    const shown = await runtime.client.planRequest("readReview", review);
    equal((await runtime.client.planRequest("decideReview", {
        ...review, requestId: "approve-run", memberId: plan.id, stateRevision: shown.stateRevision,
        documentRevision: shown.review.documentRevision, decision: { approved: true, approvalAction: "run" },
    })).status, "accepted");
    await runtime.client.openProject({ projectId: project.id });
    await runtime.client.load(review.sessionId);
    await waitForSession(async () => {
        if (runtime.view().question?.choices.some(({ value }) => value === "open")) return true;
        const status = await runtime.client.workflowRequest("progress", { context, planId: plan.id });
        if (!("kind" in status) && status.liveDecision) return false;
        const snapshot = await runtime.client.snapshot({ context, sessionId: review.sessionId });
        if (snapshot.state === "idle") throw new Error(JSON.stringify({ status, snapshot, plan: (await saved.plans.readById(plan.id)).state, provider: fixture.provider.requests.map(({ messages }) => messages.filter(({ role }) => role === "tool").slice(-2)) }));
        return false;
    }, runtime.stderr);
    const offer = runtime.view().question;
    ok(offer);
    await runtime.client.answer(runtime.binding(), { requestId: offer.requestId, action: "accept", answer: "open" });
    await runtime.wait((view) => Boolean(view.codeReview));
    return { ...saved, fixture, runtime, context };
}

async function openReview(fixture: Awaited<ReturnType<typeof makeSessionProcessFixture>>) {
    const entered = await enterReview(fixture);
    const { runtime, context, project, plan } = entered;
    const reference = runtime.view().codeReview;
    ok(reference);
    const { sessionId, operationId, interactionId } = reference;
    const address = { context, sessionId, operationId, interactionId };
    const display = await runtime.client.codeReviewRequest("read", address);
    ok("rawPatch" in display);
    const tree = await projectGit.worktree(project, plan.id);
    ok(tree);
    return { ...entered, address, display, tree };
}

test("ACP-WORKSPACE-3: Code Review decisions apply once to the displayed diff", { timeout: 60000 }, async () => {
    await withReview(async ({ fixture, runtime, address, display, tree, project, plan, plans, workRecords }) => {
        const snapshot = await runtime.client.snapshot({ context: address.context, sessionId: address.sessionId });
        match(JSON.stringify(snapshot.operation?.liveInteraction), /"type":"code_review"/);
        equal(JSON.stringify(snapshot).includes('"rawPatch"'), false);
        equal(JSON.stringify(snapshot).includes('"reviewUrl"'), false);
        equal(runtime.view().question, null);
        const generic = await runtime.requestRaw("_dev.runwield/workspace/sessions/answer", {
            ...address, context: { ...address.context }, requestId: "generic-review-answer", response: { action: "accept", answer: "approve" },
        });
        match(generic.error?.message || "", /Use the Code Review decision operation/);
        const decision = { ...address, requestId: "approve-code", documentRevision: display.documentRevision, kind: "approved" };
        await rejects(runtime.client.codeReviewRequest("read", { ...address, context: { ...address.context, projectId: "foreign" } }), { data: { code: "wrong_review_context" } });
        await rejects(runtime.client.codeReviewRequest("read", { ...address, sessionId: "foreign" }), { data: { code: "wrong_review_context" } });
        await rejects(runtime.client.codeReviewRequest("read", { ...address, interactionId: "replaced" }), { data: { code: "review_unavailable" } });
        await writeFile(join(tree.path, "README.md"), "Change made after the read.\n");
        await rejects(runtime.client.codeReviewRequest("decide", { ...decision, requestId: "stale" }), { data: { code: "stale_review" } });
        equal((await plans.getById(plan.id)).state.status, "reviewed");
        await writeFile(join(tree.path, "README.md"), "# Fixture\n\nImplementation for review.\n");
        fixture.provider.enqueue({ workRecord: { title: "Reviewed changes", summary: "Updated the README and published to main." } });
        const gate = runtime.delayNextResponse(`${WORKSPACE_CODE_REVIEW_PREFIX}decide`);
        const pending = runtime.client.codeReviewRequest("decide", decision);
        try {
            await gate.received;
            deepEqual(await runtime.client.codeReviewRequest("resolveDecision", { ...address, requestId: decision.requestId }), { status: "accepted" });
            deepEqual(await runtime.client.codeReviewRequest("decide", decision), { status: "accepted" });
            await rejects(runtime.client.codeReviewRequest("decide", { ...decision, message: "Different input" }), { data: { code: "receipt_conflict" } });
        } finally { gate.release(); await pending; }
        await waitForSession(async () => (await plans.getById(plan.id)).state.status === "verified", runtime.stderr);
        equal((await plans.getById(plan.id)).state.publication?.status, "published");
        match(await git(project.root, ["show", "main:README.md"]), /Implementation for review/);
        await waitForSession(async () => (await workRecords.list()).length === 1, runtime.stderr);
        const progress = await runtime.client.workflowRequest("progress", { context: address.context, planId: plan.id });
        ok(!("kind" in progress));
        ok(progress.progressFacts?.some((fact) => "phase" in fact && fact.phase === "target_published"));
        equal(fixture.provider.failures.length, 0);
    });
});

test("ACP-WORKSPACE-3: a connection without Code Review v1 keeps its review link", { timeout: 60000 }, async () => {
    const fixture = await makeSessionProcessFixture();
    try {
        const { runtime, context } = await enterReview(fixture, true);
        const view = runtime.view();
        ok(view.codeReview);
        equal(view.codeReviewAvailable, false);
        equal(view.question, null);
        const snapshot = await runtime.client.snapshot({ context, sessionId: view.codeReview.sessionId });
        const serialized = JSON.stringify(snapshot.operation?.liveInteraction);
        match(serialized, /"reviewUrl":"[^"]+\/review\/code\?/);
        match(serialized, /"rawPatch":"diff --git a\/README.md b\/README.md/);
    } finally { await fixture.cleanup(); }
});

test("WS-DESKTOP-10: Code Review reads only the displayed comparison", { timeout: 60000 }, async () => {
    await withReview(async ({ runtime, address, display, tree }) => {
        const file = { ...address, documentRevision: display.documentRevision, path: "README.md" };
        deepEqual(await runtime.client.codeReviewRequest("readFile", file), {
            oldContent: "# Fixture\n", newContent: "# Fixture\n\nImplementation for review.\n",
            filepath: "README.md", contents: "# Fixture\n\nImplementation for review.\n", codeFile: true,
        });
        for (const path of ["../README.md", "/etc/passwd", "not-in-tree.txt"])
            await rejects(runtime.client.codeReviewRequest("readFile", { ...file, path }), { data: { code: "outside_review" } });
        await rename(join(tree.path, "README.md"), join(tree.path, "renamed.md"));
        await writeFile(join(tree.path, "large.txt"), "x".repeat(2 * 1024 * 1024));
        await writeFile(join(tree.path, "review.png"), Buffer.from(reviewImage, "base64"));
        await symlink("/etc/passwd", join(tree.path, "outside.txt"));
        const current = await runtime.client.codeReviewRequest("read", address);
        ok("rawPatch" in current);
        const source = { ...address, documentRevision: current.documentRevision };
        const renamed = await runtime.client.codeReviewRequest("readFile", { ...source, path: "renamed.md", oldPath: "README.md" });
        equal(renamed.oldContent, "# Fixture\n");
        ok(typeof renamed.newContent === "string");
        match(renamed.newContent, /Implementation for review/);
        await rejects(runtime.client.codeReviewRequest("readFile", { ...source, path: "outside.txt" }), { data: { code: "outside_review" } });
        await rejects(runtime.client.codeReviewRequest("readFile", { ...source, path: "large.txt" }), { data: { code: "too_large" } });
        const image = await runtime.client.codeReviewRequest("readImage", { ...source, path: "review.png", side: "new" });
        equal(image.mimeType, "image/png");
        equal(image.base64, reviewImage);
        await rejects(runtime.client.codeReviewRequest("readFile", file), { data: { code: "stale_review" } });
    });
});

test("WS-DESKTOP-11: Code Review chat and repair stay in the same review", { timeout: 60000 }, async () => {
    await withReview(async ({ runtime, address, display, fixture, ciRuns }) => {
        const initialCi = await readFile(ciRuns, "utf8");
        equal(initialCi.length, 1);
        const reviewReads = () => fixture.provider.requests.filter(({ messages }) => messages.some(({ role, content }) =>
            role === "tool" && typeof content === "string" && content.includes("## Diff:"),
        )).length;
        const initialReviewReads = reviewReads();
        ok(initialReviewReads > 0);
        fixture.provider.enqueue({ text: reviewReply });
        const requestId = "discussion";
        const result = await runtime.client.codeReviewRequest("decide", { ...address, requestId,
            documentRevision: display.documentRevision, kind: "conversationTurn", message: "What changed?" });
        equal(result.status, "accepted");
        let next: WorkspaceCodeReviewDisplay | undefined;
        await waitForSession(async () => {
            const round = await runtime.client.codeReviewRequest("read", { ...address, afterRequestId: requestId });
            if (!("rawPatch" in round)) return false;
            next = round;
            return true;
        }, runtime.stderr);
        ok(next);
        equal(next.documentRevision, display.documentRevision);
        equal(await readFile(ciRuns, "utf8"), initialCi);
        ok(next.interactionId !== address.interactionId);
        match(JSON.stringify(next.conversationEvents), /adds a local review fixture/);
        fixture.provider.enqueue(
            { bash: "printf '\\nRepair from Code Review.\\n' >> README.md" },
            { taskCompleted: "Updated the README based on the review." },
        );
        const repairAddress = { ...address, interactionId: next.interactionId };
        equal((await runtime.client.codeReviewRequest("decide", { ...repairAddress, requestId: "repair",
            documentRevision: next.documentRevision, kind: "conversationTurn", message: "Please add a repair note.",
            annotations: [{ file: "README.md", line: 3, text: "Explain the change here." }],
            images: [{ name: "review.png", mimeType: "image/png", base64: reviewImage }],
        })).status, "accepted");
        let repaired: WorkspaceCodeReviewDisplay | undefined;
        await waitForSession(async () => {
            const round = await runtime.client.codeReviewRequest("read", { ...repairAddress, afterRequestId: "repair" });
            if (!("rawPatch" in round)) return false;
            repaired = round;
            return true;
        }, runtime.stderr);
        ok(repaired);
        ok(repaired.documentRevision !== display.documentRevision);
        match(repaired.rawPatch, /Repair from Code Review/);
        equal(await readFile(ciRuns, "utf8"), initialCi + "x");
        equal(reviewReads(), initialReviewReads);
        const repairPrompt = fixture.provider.requests.find(({ raw }) => raw.includes("Explain the change here."));
        ok(repairPrompt, "Expected the file annotation in the repair prompt");
        ok(repairPrompt.raw.includes(reviewImage), "Expected the attached image bytes in the repair prompt");
        equal(fixture.provider.failures.length, 0);
    });
});
