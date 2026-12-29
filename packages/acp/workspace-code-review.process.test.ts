import { deepEqual, equal, match, ok, rejects } from "node:assert/strict";
import { test } from "node:test";
import { readFile, rename, symlink, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { planRevision } from "@runwield/plan-store";
import { readValidationCheckpoint } from "@runwield/workflow/validation-attempt";
import { projectGit } from "@runwield/projects";
import { git } from "../../test-support/git-test-fixture.ts";
import { prepareCodeReview, reviewImage, reviewReply } from "../../test-support/desktop/code-review-fixture.ts";
import { makeSessionProcessFixture, waitForSession } from "../../test-support/desktop/session-process-fixture.ts";
import { CODE_REVIEW_TEXT_LIMIT, validCodeReviewRequest, WORKSPACE_CODE_REVIEW_PREFIX, type WorkspaceCodeReviewDecision, type WorkspaceCodeReviewDisplay } from "./workspace-contract.ts";

async function withReview(check: (review: Awaited<ReturnType<typeof openReview>>) => Promise<void>) {
    const fixture = await makeSessionProcessFixture();
    try { await check(await openReview(fixture)); }
    finally { await fixture.cleanup(); }
}

async function enterReview(fixture: Awaited<ReturnType<typeof makeSessionProcessFixture>>) {
    const runtime = fixture.launch(true);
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
        await rejects(runtime.client.codeReviewRequest("decide", { ...decision, context: { ...address.context, projectId: "foreign" } }), { data: { code: "wrong_review_context" } });
        await rejects(runtime.client.codeReviewRequest("decide", { ...decision, sessionId: "foreign" }), { data: { code: "wrong_review_context" } });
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
        const published = await plans.getById(plan.id);
        equal(published.state.publication?.status, "published");
        equal(readValidationCheckpoint(published)?.codeReview?.decision, "approved");
        match(await git(project.root, ["show", "main:README.md"]), /Implementation for review/);
        await waitForSession(async () => (await workRecords.list()).length === 1, runtime.stderr);
        const progress = await runtime.client.workflowRequest("progress", { context: address.context, planId: plan.id });
        ok(!("kind" in progress));
        equal(progress.progressFacts?.filter((fact) => "phase" in fact && fact.phase === "target_published").length, 1);
        equal(fixture.provider.failures.length, 0);
    });
});

test("ACP-WORKSPACE-3: a connection without Code Review v1 keeps its review link", { timeout: 60000 }, async () => {
    const fixture = await makeSessionProcessFixture();
    try {
        const { address } = await openReview(fixture);
        const ordinary = fixture.launch();
        await ordinary.wait((view) => view.connection === "ready");
        const listed = await ordinary.requestRaw("session/list", {});
        const sessions = listed.result?.sessions;
        ok(Array.isArray(sessions), JSON.stringify(listed));
        const live = sessions.find((session) => session && typeof session === "object" && !Array.isArray(session) &&
            typeof session.sessionId === "string" && session.sessionId.startsWith("acp-live-") &&
            JSON.stringify(session._meta).includes(address.sessionId));
        ok(live && typeof live === "object" && !Array.isArray(live) && typeof live.sessionId === "string" && typeof live.cwd === "string", JSON.stringify(listed));
        const resumed = await ordinary.requestRaw("session/resume", { cwd: live.cwd, sessionId: live.sessionId, mcpServers: [] });
        ok(resumed.result, JSON.stringify(resumed));
        let link: string | undefined;
        await waitForSession(() => {
            for (const { method, params } of ordinary.notifications) {
                if (method !== "session/update" || params?.sessionId !== live.sessionId) continue;
                const update = params?.update;
                if (!update || typeof update !== "object" || Array.isArray(update)) continue;
                const content = update.content;
                if (!content || typeof content !== "object" || Array.isArray(content) || typeof content.text !== "string") continue;
                link = /^Open this RunWield review to continue: (http:\/\/(?:127\.0\.0\.1|localhost):\d+\/\S+)/.exec(content.text)?.[1];
                if (link) return true;
            }
            return false;
        }, ordinary.stderr);
        ok(link);
        const response = await fetch(link);
        equal(response.status, 200);
        match(await response.text(), /Implementation for review/);
    } finally { await fixture.cleanup(); }
});

test("WS-DESKTOP-10: Code Review reads only the displayed comparison", { timeout: 60000 }, async () => {
    await withReview(async ({ runtime, address, display, tree, fixture }) => {
        const file = { ...address, documentRevision: display.documentRevision, path: "README.md" };
        const captured = {
            oldContent: "# Fixture\n", newContent: "# Fixture\n\nImplementation for review.\n",
            filepath: "README.md", contents: "# Fixture\n\nImplementation for review.\n", codeFile: true,
        };
        deepEqual(await runtime.client.codeReviewRequest("readFile", file), captured);
        for (const path of ["../README.md", "/etc/passwd", "not-in-tree.txt"])
            await rejects(runtime.client.codeReviewRequest("readFile", { ...file, path }), { data: { code: "outside_review" } });
        await writeFile(join(tree.path, "README.md"), "Later bytes outside the displayed comparison.\n");
        deepEqual(await runtime.client.codeReviewRequest("readFile", file), captured);
        await writeFile(join(tree.path, "README.md"), captured.newContent);
        await rename(join(tree.path, "README.md"), join(tree.path, "renamed.md"));
        await writeFile(join(tree.path, "large.txt"), "x".repeat(2 * 1024 * 1024));
        await writeFile(join(tree.path, "review.png"), Buffer.from(reviewImage, "base64"));
        await symlink("/etc/passwd", join(tree.path, "outside.txt"));
        const current = await runtime.client.codeReviewRequest("read", address);
        ok("rawPatch" in current);
        ok(current.documentRevision !== display.documentRevision);
        await runtime.wait((view) => view.codeReview?.documentRevision === current.documentRevision);
        const source = { ...address, documentRevision: current.documentRevision };
        const renamed = await runtime.client.codeReviewRequest("readFile", { ...source, path: "renamed.md", oldPath: "README.md" });
        ok("oldContent" in renamed);
        equal(renamed.oldContent, "# Fixture\n");
        ok(typeof renamed.newContent === "string");
        match(renamed.newContent, /Implementation for review/);
        await rejects(runtime.client.codeReviewRequest("readFile", { ...source, path: "outside.txt" }), { data: { code: "outside_review" } });
        await rejects(runtime.client.codeReviewRequest("readFile", { ...source, path: "large.txt" }), { data: { code: "too_large" } });
        const image = await runtime.client.codeReviewRequest("readImage", { ...source, path: "review.png", side: "new" });
        equal(image.mimeType, "image/png");
        equal(image.base64, reviewImage);
        await rejects(runtime.client.codeReviewRequest("readFile", file), { data: { code: "stale_review" } });
        const temporary = fixture.temporary;
        await rename(temporary, `${temporary}-saved`);
        try {
            await writeFile(temporary, "A file prevents creation of the comparison index directory.");
            await rejects(runtime.client.codeReviewRequest("read", address), { data: { code: "review_unavailable" } });
        } finally {
            await unlink(temporary);
            await rename(`${temporary}-saved`, temporary);
        }
        await rename(tree.path, `${tree.path}-unavailable`);
        try {
            await rejects(runtime.client.codeReviewRequest("read", address), { data: { code: "review_unavailable" } });
        } finally { await rename(`${tree.path}-unavailable`, tree.path); }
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
        await rejects(runtime.client.codeReviewRequest("decide", { ...address, requestId: "replaced-decision",
            documentRevision: next.documentRevision, kind: "approved" }), { data: { code: "review_unavailable" } });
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


test("WS-DESKTOP-11: Send Feedback delivers anchored images and edit suggestions to the Engineer", { timeout: 60000 }, async () => {
    await withReview(async ({ runtime, address, display, fixture, tree }) => {
        const gif = "R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7";
        const request = { ...address, requestId: "final-feedback", documentRevision: display.documentRevision,
            kind: "feedback", message: "",
            annotations: [
                { file: "README.md", line: 3, endLine: 3, side: "new", text: "", imageIndexes: [0] },
                { file: "config.ts", text: "", imageIndexes: [1] },
            ],
            editSuggestions: [{ file: "README.md", line: 3, endLine: 4, side: "old",
                text: "Remove the installation note.", originalCode: "Run the installer.\nThen restart.", suggestedCode: "" }],
            images: [
                { name: "readme.png", mimeType: "image/png", base64: reviewImage },
                { name: "config.gif", mimeType: "image/gif", base64: gif },
            ],
        } satisfies WorkspaceCodeReviewDecision;
        fixture.provider.enqueue(
            { bash: "printf '\nRepaired after final feedback.\n' >> README.md" },
            { taskCompleted: "Repaired after final feedback." },
        );
        equal((await runtime.client.codeReviewRequest("decide", request)).status, "accepted");
        const [readmeNote, configNote] = request.annotations;
        ok(readmeNote && configNote);
        await rejects(runtime.client.codeReviewRequest("decide", {
            ...request, annotations: [{ ...readmeNote, imageIndexes: [1] }, configNote],
        }), { data: { code: "receipt_conflict" } });
        await waitForSession(() => fixture.provider.requests.some(({ raw }) => raw.includes("Remove the installation note.")), runtime.stderr);
        const dispatched = fixture.provider.requests.find(({ raw }) => raw.includes("Remove the installation note."));
        ok(dispatched);
        ok(dispatched.raw.includes(reviewImage) && dispatched.raw.includes(gif));
        const prompt = dispatched.messages.flatMap(({ content }) => typeof content === "string"
            ? [content] : (content ?? []).flatMap(({ text }) => text ?? [])).join("\n");
        const readme = /README\.md:3 \(new side\): Image 1: readme\.png \(([^)]+)\)/.exec(prompt);
        const config = /config\.ts: Image 2: config\.gif \(([^)]+)\)/.exec(prompt);
        ok(readme && config, prompt);
        equal((await readFile(readme[1])).toString("base64"), reviewImage);
        equal((await readFile(config[1])).toString("base64"), gif);
        match(prompt, /README\.md:3-4 \(old side\): Remove the installation note\.\nOriginal code:\nRun the installer\.\nThen restart\.\nSuggested edit: delete these lines\./);
        await runtime.wait((view) => Boolean(view.codeReview && view.codeReview.interactionId !== address.interactionId));
        match(await readFile(join(tree.path, "README.md"), "utf8"), /Repaired after final feedback/);
        equal(fixture.provider.failures.length, 0);
    });
});


test("Code Review limits UTF-8 feedback text separately from JSON and attachments", () => {
    const address = {
        context: { connectionId: "connection", projectId: "project", canonicalRoot: "/project" },
        sessionId: "session", operationId: "operation", interactionId: "interaction",
        documentRevision: "0".repeat(64),
    };
    const message = '\n"'.repeat(CODE_REVIEW_TEXT_LIMIT / 2);
    const decision = { ...address, requestId: "feedback", kind: "feedback", message };
    equal(validCodeReviewRequest("decide", decision), true);
    equal(validCodeReviewRequest("decide", { ...decision, message: `${message}é` }), false);
    equal(validCodeReviewRequest("decide", { ...decision, annotations: [{ text: "Note" }] }), false);
    equal(validCodeReviewRequest("readImage", { ...address, path: "review.png" }), false);
});
