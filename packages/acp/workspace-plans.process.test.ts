import { deepEqual, equal, ok, rejects } from "node:assert/strict";
import { mkdir, readFile, readdir, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { git } from "../../test-support/git-test-fixture.ts";
import { test } from "node:test";
import { makeSessionProcessFixture } from "../../test-support/desktop/session-process-fixture.ts";
import { approvalHash, openPlanStore, planBodyHash, planRevision } from "@runwield/plan-store";
import { projects } from "@runwield/projects";

const scenarioTimeout = { timeout: 40000 };

test("ACP-WORKSPACE-1 Plan decisions apply once to the displayed review", scenarioTimeout, async () => {
    const fixture = await makeSessionProcessFixture();
    try {
        const runtime = fixture.launch(true);
        const registration = await runtime.client.registerProject({ root: fixture.project });
        ok(registration.status === "ok");
        const projectId = registration.project.projectId;
        const { context } = await runtime.client.readProject({ projectId });
        const project = await projects.byId(projectId);
        ok(project);
        const { plans } = openPlanStore(project);
        await writeFile(join(project.root, "desktop-reference.md"), "# Scoped source\n");
        const saved = await plans.write({ name: "desktop-review", body: "# Displayed review\n\n[Source](desktop-reference.md)\n" });
        const request = { context, planId: saved.id, requestId: "open", expectedRevision: planRevision(saved) };
        await rejects(runtime.client.planRequest("openDraftReview", { ...request, expectedRevision: "0".repeat(64) }), /saved draft changed/i);
        const opened = await runtime.client.planRequest("openDraftReview", request);
        ok(opened.kind === "review", JSON.stringify(opened));
        const { sessionId, operationId, planId, interactionId } = opened;
        const address = { context, sessionId, operationId, planId, interactionId };
        const displayed = await runtime.client.planRequest("readReview", address);
        equal(displayed.review.plan, saved.body);
        deepEqual(fixture.provider.requests, []);
        const displayedDecision = {
            ...address,
            requestId: "approval",
            memberId: planId,
            stateRevision: displayed.stateRevision,
            documentRevision: displayed.review.documentRevision,
            decision: { approved: true, approvalAction: "save", plan: "# Approved revision\n" },
        };
        const resource = { ...address, memberId: planId, stateRevision: displayed.stateRevision,
            documentRevision: displayed.review.documentRevision, path: "desktop-reference.md" };
        equal((await runtime.client.planRequest("readReviewResource", resource)).contents, "# Scoped source\n");
        await rejects(runtime.client.planRequest("readReviewResource", { ...resource, path: "../desktop-reference.md" }), /not a local reference/);
        await rejects(runtime.client.planRequest("readReviewResource", { ...resource, memberId: "different-plan" }), /does not match/);
        const method = "_dev.runwield/workspace/plans/decideReview";
        await rejects(runtime.client.planRequest("decideReview", { ...displayedDecision, decision: { approved: "true" } }), /Invalid Plan review decision/);
        for (const malformed of [
            {},
            { conversationTurn: true },
            { conversationTurn: true, approved: false, feedback: "Discuss the scope." },
            { plan: "# No decision" },
            { approved: true, approvalAction: "save", plan: "" },
        ]) {
            await rejects(runtime.client.planRequest("decideReview", { ...displayedDecision, decision: malformed }),
                { data: { code: "invalid_params" } });
        }
        equal((await runtime.client.planRequest("readReview", address)).interactionId, interactionId);
        await rejects(runtime.client.planRequest("decideReview", { ...displayedDecision, stateRevision: "0".repeat(64) }));
        await git(project.root, ["branch", "delivery-target"]);
        await mkdir(join(project.root, ".wld"), { recursive: true });
        await writeFile(join(project.root, ".wld", "settings.json"), JSON.stringify({ targetBranch: "delivery-target" }));
        await rejects(runtime.client.planRequest("decideReview", displayedDecision), /displayed Plan revision changed/);
        equal((await plans.getById(planId)).body, saved.body);
        equal((await plans.getById(planId)).state.status, "draft");
        const fresh = await runtime.client.planRequest("refreshReview", address);
        ok(fresh.interactionId !== interactionId);
        await rejects(runtime.client.planRequest("decideReview", displayedDecision), {
            message: "This Plan review is no longer waiting. Reopen the review to try again.",
            data: { code: "review_unavailable" },
        });
        const decision = { ...displayedDecision, interactionId: fresh.interactionId, stateRevision: fresh.stateRevision, documentRevision: fresh.review.documentRevision };
        const current = { ...address, interactionId: fresh.interactionId };
        const gate = runtime.delayNextResponse(method);
        const answer = runtime.client.planRequest("decideReview", decision);
        await gate.received;
        try {
            const resolved = await runtime.client.planRequest("resolveDecision", { ...current, requestId: decision.requestId });
            equal(resolved.status, "accepted", "the read-only lookup must recover acceptance before any retry");
            const retry = await runtime.client.planRequest("decideReview", decision);
            equal(retry.status, resolved.status);
            await rejects(runtime.client.planRequest("decideReview", { ...decision, decision: { ...decision.decision, plan: "# Different\n" } }), /reused with different input/i);
        } finally {
            gate.release();
            await answer;
        }
        let approved = await plans.getById(planId);
        for (let attempt = 0; approved.state.status === "draft" && attempt < 100; attempt++) {
            await Bun.sleep(25);
            approved = await plans.getById(planId);
        }
        equal(approved.body, decision.decision.plan);
        equal(approved.state.status, "approved");
        equal(approved.state.executionId, undefined);
        deepEqual(fixture.provider.requests, []);
    } finally {
        await fixture.cleanup();
    }
});

async function snapshotFiles(folder: string) {
    const entries = await readdir(folder, { withFileTypes: true, recursive: true });
    return Object.fromEntries(await Promise.all(entries.filter((entry) => entry.isFile()).map(async (entry) => {
        const path = join(entry.parentPath, entry.name);
        return [path, await readFile(path, "utf8")];
    })));
}

test("WS-DESKTOP-6 board and Plan Home read saved work without starting it", scenarioTimeout, async () => {
    const fixture = await makeSessionProcessFixture();
    try {
        const runtime = fixture.launch(true);
        const registration = await runtime.client.registerProject({ root: fixture.project });
        ok(registration.status === "ok");
        const projectId = registration.project.projectId;
        const { context } = await runtime.client.readProject({ projectId });
        const project = await projects.byId(projectId);
        ok(project);
        const { plans } = openPlanStore(project);
        const folder = join(project.root, "docs", "plans");
        await mkdir(folder, { recursive: true });
        const source = join(folder, "legacy.md");
        await writeFile(source, "# Imported scope\n");
        const imported = await plans.import({ name: "legacy", sourceKey: "docs/plans/legacy.md", body: await readFile(source, "utf8") });
        await rename(source, join(project.root, "legacy-source.removed"));
        await writeFile(join(folder, "unimported.md"), "# Outside the Store\n");
        const broken = await plans.write({ name: "unreadable", body: "# Unreadable\n" });
        await writeFile(join(project.path, "plans", broken.name, `${broken.id}.json`), "{");
        const incomplete = await plans.write({ name: "incomplete-state", body: "# Incomplete state\n" });
        const { validation: _validation, ...state } = incomplete.state;
        await writeFile(join(project.path, "plans", incomplete.name, `${incomplete.id}.json`), JSON.stringify({ ...incomplete, state }));
        const invalidStatuses: (typeof incomplete)[] = [];
        for (const [name, status] of [["unknown-status", "unknown"], ["empty-status", ""]]) {
            const invalid = await plans.write({ name, body: "# Invalid status\n" });
            await writeFile(join(project.path, "plans", name, `${invalid.id}.json`), JSON.stringify({ ...invalid, state: { ...invalid.state, status } }));
            invalidStatuses.push(invalid);
        }
        const parent = await plans.write({ name: "family", body: "# Family\n", type: "epic" });
        const first = await plans.write({ name: "z-child", body: "# First\n", parentId: parent.id, settings: { order: 1 } });
        const second = await plans.write({ name: "a-child", body: "# Second\n", parentId: parent.id, settings: { order: 2 } });
        await plans.write({ id: parent.id, name: "renamed-family" });

        const storeBefore = await snapshotFiles(project.path);
        const checkoutBefore = await git(project.root, ["status", "--porcelain", "--untracked-files=all"]);
        const refsBefore = await git(project.root, ["show-ref"]);
        const worktreesBefore = await git(project.root, ["worktree", "list", "--porcelain"]);
        const registryBefore = await runtime.client.listProjects();
        for (let read = 0; read < 2; read++) {
            const active = await runtime.client.planRequest("board", { context, view: "active" });
            const cards = active.board.columns.flatMap(({ cards }) => cards);
            ok(cards.some(({ planId }) => planId === imported.id));
            ok(cards.some(({ planId, planName }) => planId === parent.id && planName === "renamed-family"));
            ok(!cards.some(({ planName }) => planName === "unimported"));
            for (const malformed of [broken, incomplete, ...invalidStatuses]) {
                ok(active.diagnostics.some(({ name, planId }) => name === malformed.name && planId === malformed.id),
                    `Expected a named warning for ${malformed.name}`);
                ok(!cards.some(({ planId }) => planId === malformed.id));
            }
            for (const view of ["closed", "onHold"] as const) {
                const result = await runtime.client.planRequest("board", { context, view });
                ok(result.board.columns.every(({ cards }) => cards.length === 0));
            }
            const detail = await runtime.client.planRequest("detail", { context, planId: parent.id });
            deepEqual(detail.plan.children?.map(({ planId }) => planId), [first.id, second.id]);
            const legacy = await runtime.client.planRequest("detail", { context, planId: imported.id });
            equal(legacy.plan.packageDocument?.body, imported.body);
            deepEqual(legacy.sessions, []);
        }
        deepEqual(await snapshotFiles(project.path), storeBefore);
        equal(await git(project.root, ["status", "--porcelain", "--untracked-files=all"]), checkoutBefore);
        equal(await git(project.root, ["show-ref"]), refsBefore);
        equal(await git(project.root, ["worktree", "list", "--porcelain"]), worktreesBefore);
        deepEqual(await runtime.client.listProjects(), registryBefore);
        deepEqual(fixture.provider.requests, []);

        for (const state of ["verified", "mixed", "malformed", "missing-body"]) {
            const mixed = state === "mixed";
            const sequence = await plans.write({ name: state, type: "sequence", body: "# Sequence\n" });
            const children = await Promise.all(["first", "last"].map((name) => plans.write({ name, body: name, parentId: sequence.id })));
            const parentWriter = await plans.lock(sequence.id, "Review Session");
            await plans.approve(sequence.id, approvalHash(sequence.body), parentWriter);
            for (const child of children) {
                const writer = await plans.lock(child.id, "Child Session");
                if (mixed && child.name === "last") {
                    await plans.advance(writer, { type: "user_verify", at: "2026-12-20T12:00:00Z", note: "Manual assessment" });
                } else {
                    await plans.approve(child.id, approvalHash(child.body), writer);
                    await plans.start(writer);
                    await plans.advance(writer, { type: "implement" });
                    await plans.advance(writer, { type: "set_status", status: "reviewed" });
                    await plans.advance(writer, { type: "validation", outcome: { status: "passed" } });
                    await plans.advance(writer, { type: "publication", outcome: { status: "in_place" } });
                    await plans.advance(writer, { type: "verify", at: "2026-12-20T12:00:00Z" });
                }
                await plans.unlock(writer);
            }
            await plans.unlock(parentWriter);
            if (state === "malformed" || state === "missing-body") {
                const child = await plans.getById(children[0].id);
                const folder = join(project.path, "plans", sequence.name, "children", child.name);
                if (state === "malformed") {
                    const { validation: _validation, ...incompleteState } = child.state;
                    await writeFile(join(folder, `${child.id}.json`), JSON.stringify({ ...child, state: incompleteState }));
                } else {
                    await rename(join(folder, "body.md"), join(folder, "body.missing"));
                }
                const result = await runtime.client.planRequest("board", { context, view: "active" });
                ok(result.diagnostics.some(({ planId }) => planId === child.id));
                equal((await plans.getById(sequence.id)).state.status, "approved");
                continue;
            }
            const result = await runtime.client.planRequest("board", { context, view: mixed ? "active" : "closed" });
            const card = result.board.columns.flatMap(({ cards }) => cards).find(({ planId }) => planId === sequence.id);
            equal(card?.status, mixed ? "approved" : "verified");
            equal(card?.childProgress?.userVerified, mixed ? 1 : 0);
        }
    } finally {
        await fixture.cleanup();
    }
});

test("A lost Plan body save reply resolves once without replaying a write", scenarioTimeout, async () => {
    const fixture = await makeSessionProcessFixture();
    try {
        const runtime = fixture.launch(true);
        const registration = await runtime.client.registerProject({ root: fixture.project });
        ok(registration.status === "ok");
        const { context } = await runtime.client.readProject({ projectId: registration.project.projectId });
        const project = await projects.byId(context.projectId);
        ok(project);
        const { plans } = openPlanStore(project);
        const saved = await plans.write({ name: "save-receipt", body: "# Original\n" });
        const request = { context, planId: saved.id, requestId: "save-once", expectedBodyHash: planBodyHash(saved.body),
            expectedRevision: planRevision(saved), body: "# Edited\n" };
        const gate = runtime.delayNextResponse("_dev.runwield/workspace/plans/saveBody");
        const write = runtime.client.planRequest("saveBody", request);
        await gate.received;
        try {
            const recovered = await runtime.client.planRequest("resolveSave", { context, planId: saved.id, requestId: request.requestId });
            equal(recovered.kind, "saved");
            equal((await plans.getById(saved.id)).body, request.body);
            deepEqual(await runtime.client.planRequest("saveBody", request), recovered);
            await rejects(runtime.client.planRequest("saveBody", { ...request, body: "# Different\n" }), /already used with different input/);
            equal((await readdir(join(project.path, "plan-save-receipts"))).length, 1);
        } finally {
            gate.release();
            await write;
        }
    } finally {
        await fixture.cleanup();
    }
});

test("R2-10: discussions leave an idle draft open for review and approval", scenarioTimeout, async () => {
    const fixture = await makeSessionProcessFixture();
    try {
        const runtime = fixture.launch(true);
        const linked = await runtime.client.registerProject({ root: fixture.project });
        ok(linked.status === "ok");
        const { context } = await runtime.client.readProject({ projectId: linked.project.projectId });
        const project = await projects.byId(context.projectId);
        ok(project);
        const { plans } = openPlanStore(project);
        const plan = await plans.write({ name: "idle-discussion", body: "# Saved scope\n" });
        const opened = await runtime.client.planRequest("openDraftReview", {
            context, planId: plan.id, requestId: "open-discussion", expectedRevision: planRevision(plan),
        });
        ok(opened.kind === "review");
        const address = { context, sessionId: opened.sessionId, planId: plan.id, operationId: opened.operationId,
            interactionId: opened.interactionId };
        let displayed = await runtime.client.planRequest("readReview", address);
        for (const reply of ["Keep the first part.", "Keep the second part too."]) {
            fixture.provider.enqueue({ text: reply });
            const requestId = `discuss-${displayed.interactionId}`;
            equal((await runtime.client.planRequest("decideReview", { ...address, requestId, memberId: plan.id,
                stateRevision: displayed.stateRevision, documentRevision: displayed.review.documentRevision,
                decision: { conversationTurn: true, feedback: "What scope should we keep?" },
            })).status, "accepted");
            for (let attempt = 0; ; attempt++) {
                try {
                    displayed = await runtime.client.planRequest("refreshReview", { ...address, afterRequestId: requestId });
                    break;
                } catch (error) {
                    if (attempt === 100 || !(error instanceof Error) || !error.message.includes("Waiting for the next Plan review.")) throw error;
                    await Bun.sleep(25);
                }
            }
            equal(displayed.discussionReply, reply);
            equal(displayed.planId, plan.id);
            equal(displayed.operationId, address.operationId);
            ok(displayed.interactionId !== address.interactionId);
            equal(displayed.review.plan, plan.body);
            address.interactionId = displayed.interactionId;
        }
        equal((await runtime.client.planRequest("decideReview", { ...address, requestId: "approve-discussed", memberId: plan.id,
            stateRevision: displayed.stateRevision, documentRevision: displayed.review.documentRevision,
            decision: { approved: true, approvalAction: "save" },
        })).status, "accepted");
        let approved = await plans.getById(plan.id);
        for (let i = 0; i < 100 && approved.state.status === "draft"; i++) {
            await Bun.sleep(25);
            approved = await plans.getById(plan.id);
        }
        equal(approved.state.status, "approved");
    } finally {
        await fixture.cleanup();
    }
});

test("R2-11: a Planner can save quietly and continue a typed review of a same-named child", scenarioTimeout, async () => {
    const fixture = await makeSessionProcessFixture();
    try {
        const runtime = fixture.launch(true);
        const linked = await runtime.client.registerProject({ root: fixture.project });
        ok(linked.status === "ok");
        const projectId = linked.project.projectId;
        const { context } = await runtime.client.openProject({ projectId });
        const project = await projects.byId(projectId);
        ok(project);
        const { plans } = openPlanStore(project);
        await runtime.client.create();
        const options = await runtime.client.sessionOptions(context);
        const planner = options.agents.find((agent) => agent.name.toLowerCase() === "planner");
        ok(planner);
        await runtime.client.stageConfiguration(runtime.binding(), { agentName: planner.name });
        fixture.provider.enqueue({ writePlan: { name: "quiet-plan", body: "# Quiet draft\n" } }, { text: "Draft saved quietly." });
        await runtime.client.send(runtime.binding(), "Save a draft without asking for review.");
        const draft = await plans.get("quiet-plan");
        const family = await plans.write({ name: "first-family", type: "epic", body: "# Family\n" });
        const otherFamily = await plans.write({ name: "second-family", type: "epic", body: "# Other family\n" });
        const other = await plans.write({ name: "first", parentId: otherFamily.id, body: "# Other draft\n" });
        const quiet = await plans.write({ id: draft.id, name: "first", parentId: family.id });
        equal(runtime.view().planReview, undefined);
        equal(quiet.state.status, "draft");
        fixture.provider.enqueue({ writePlan: { id: quiet.id, mode: "review" } }, { text: "The scope is unchanged." }, { text: "Review finished." });
        const turn = runtime.client.send(runtime.binding(), "Open the saved Plan for review.");
        await runtime.wait((view) => view.planReview?.planId === quiet.id);
        const pending = runtime.view().planReview;
        ok(pending);
        equal(pending.sessionId, runtime.view().durableSessionId);
        equal(runtime.view().question, null);
        const address = { context, planId: pending.planId, sessionId: pending.sessionId, operationId: pending.operationId, interactionId: pending.interactionId };
        const reopened = await runtime.client.planRequest("reopenReview", { context, sessionId: pending.sessionId, requestId: "reopen-live" });
        ok(reopened.kind === "review");
        equal(reopened.interactionId, pending.interactionId);
        equal(fixture.provider.requests.length, 3, "reopen observes the pending work without a provider turn");
        let displayed = await runtime.client.planRequest("readReview", address);
        const discussion = { ...address, memberId: quiet.id, stateRevision: displayed.stateRevision,
            documentRevision: displayed.review.documentRevision, requestId: "discussion", decision: {
                conversationTurn: true, feedback: "Discuss scope before applying the proposed text.", plan: "# Suggested edit\n",
            } };
        const accepted = await runtime.client.planRequest("decideReview", discussion);
        equal(accepted.status, "accepted");
        await runtime.wait((view) => !!view.planReview && view.planReview.interactionId !== pending.interactionId);
        displayed = await runtime.client.planRequest("refreshReview", { ...address, afterRequestId: discussion.requestId });
        equal(displayed.discussionReply, "The scope is unchanged.");
        equal(displayed.review.plan, quiet.body);
        equal((await plans.getById(quiet.id)).body, quiet.body, "discussion does not save ordinary body edits");
        ok(fixture.provider.requests.some((request) => request.raw.includes("Suggested edit")));
        const approved = await runtime.client.planRequest("decideReview", { ...address, interactionId: displayed.interactionId, memberId: quiet.id,
            stateRevision: displayed.stateRevision, documentRevision: displayed.review.documentRevision, requestId: "final-approval",
            decision: { approved: true, approvalAction: "save" } });
        equal(approved.status, "accepted");
        await turn;
        equal((await plans.getById(quiet.id)).state.status, "approved");
        equal((await plans.getById(other.id)).state.status, "draft");
    } finally {
        await fixture.cleanup();
    }
});

test("ACP-WORKSPACE-1: Sequence approval checks every displayed member before saving", scenarioTimeout, async () => {
    const fixture = await makeSessionProcessFixture();
    try {
        const runtime = fixture.launch(true);
        const registration = await runtime.client.registerProject({ root: fixture.project });
        ok(registration.status === "ok");
        const projectId = registration.project.projectId;
        const { context } = await runtime.client.openProject({ projectId });
        const project = await projects.byId(projectId);
        ok(project);
        const { plans } = openPlanStore(project);
        const parent = await plans.write({ name: "sequence-review", type: "sequence", body: "# Sequence\n" });
        const child = await plans.write({ name: "review-member", body: "# Child scope\n", parentId: parent.id });
        const opened = await runtime.client.planRequest("openDraftReview", {
            context, planId: parent.id, requestId: "open-sequence", expectedRevision: planRevision(parent),
        });
        ok(opened.kind === "review", JSON.stringify(opened));
        const { planId, sessionId, operationId, interactionId } = opened;
        const address = { context, planId, sessionId, operationId, interactionId };
        const initial = await runtime.client.planRequest("readReview", address);
        const documents = initial.review.sequenceDocuments;
        ok(documents);
        deepEqual(documents.map(({ planId }) => planId), [parent.id, child.id]);
        const decision = { ...address, memberId: child.id, stateRevision: initial.stateRevision,
            documentRevision: initial.review.documentRevision, requestId: "approve-sequence", decision: {
                approved: true, approvalAction: "save" as const, feedback: "",
                documents: documents.map(({ planId }) => ({ planId, feedback: "", plan: `# Approved ${planId}\n` })),
            } };
        await rejects(runtime.client.planRequest("decideReview", { ...decision, sessionId: "other-session" }), /Saved Session does not belong to this Project/);
        await rejects(runtime.client.planRequest("decideReview", { ...decision,
            decision: { ...decision.decision, documents: decision.decision.documents.slice(0, 1) } }), /do not match/);
        await rejects(runtime.client.planRequest("decideReview", { ...decision, decision: { ...decision.decision,
            documents: decision.decision.documents.map((document) => ({ ...document, plan: " \n" })),
        } }), { data: { code: "invalid_params" } });
        const added = await plans.write({ name: "added-member", body: "# Added during review\n", parentId: parent.id });
        await writeFile(join(project.path, "plans", parent.name, "children", child.name, "body.md"), "# External change\n");
        await rejects(runtime.client.planRequest("decideReview", decision), /displayed Plan revision changed/);
        equal((await plans.getById(parent.id)).body, parent.body);
        equal((await plans.getById(parent.id)).state.status, "draft");
        equal((await plans.getById(child.id)).body, "# External change\n");
        equal((await plans.getById(child.id)).state.status, "draft");
        const refreshed = await runtime.client.planRequest("refreshReview", address);
        const revisedMembers = refreshed.review.sequenceDocuments;
        ok(revisedMembers);
        deepEqual(new Set(revisedMembers.map(({ planId }) => planId)), new Set([parent.id, child.id, added.id]));
        const fresh = { ...decision, interactionId: refreshed.interactionId, stateRevision: refreshed.stateRevision,
            documentRevision: refreshed.review.documentRevision, requestId: "approve-refreshed-sequence",
            decision: { ...decision.decision, documents: revisedMembers.map(({ planId }) => ({ planId })) },
        };
        const accepted = await runtime.client.planRequest("decideReview", fresh);
        equal(accepted.status, "accepted");
        for (let i = 0; i < 100 && (await plans.getById(added.id)).state.status === "draft"; i++) await Bun.sleep(25);
        for (const plan of [parent, child, added]) equal((await plans.getById(plan.id)).state.status, "approved");

        // Reopen a separate draft to verify that losing a displayed member's writer refuses the decision.
        const lockedParent = await plans.write({ name: "writer-review", type: "sequence", body: "# Writer review\n" });
        const lockedChild = await plans.write({ name: "writer-member", body: "# Writer member\n", parentId: lockedParent.id });
        const locked = await runtime.client.planRequest("openDraftReview", {
            context, planId: lockedParent.id, requestId: "open-writer-review", expectedRevision: planRevision(lockedParent),
        });
        ok(locked.kind === "review");
        const lockedAddress = { context, planId: lockedParent.id, sessionId: locked.sessionId,
            operationId: locked.operationId, interactionId: locked.interactionId };
        const shown = await runtime.client.planRequest("readReview", lockedAddress);
        const competitor = await plans.lock(lockedChild.id, "Competing Session", () => Promise.resolve(true));
        try {
            await rejects(runtime.client.planRequest("decideReview", { ...lockedAddress, requestId: "approve-writer-review", memberId: lockedChild.id,
                stateRevision: shown.stateRevision, documentRevision: shown.review.documentRevision,
                decision: { approved: true, approvalAction: "save", documents: [lockedParent, lockedChild].map(({ id }) => ({ planId: id })) } }), /Another Session/);
        } finally {
            await plans.unlock(competitor);
        }
        equal((await plans.getById(lockedParent.id)).state.status, "draft");
        equal((await plans.getById(lockedChild.id)).state.status, "draft");
        deepEqual(fixture.provider.requests, []);
    } finally {
        await fixture.cleanup();
    }
});

for (const handoff of ["run", "blocked", "slice"] as const) {
    test(`ACP-WORKSPACE-1: ${handoff} follows the Core Plan handoff`, scenarioTimeout, async () => {
        const fixture = await makeSessionProcessFixture();
        try {
            const runtime = fixture.launch(true);
            const registration = await runtime.client.registerProject({ root: fixture.project });
            ok(registration.status === "ok");
            const projectId = registration.project.projectId;
            const { context } = await runtime.client.openProject({ projectId });
            const project = await projects.byId(projectId);
            ok(project);
            const { plans } = openPlanStore(project);
            const prerequisite = handoff === "blocked" && await plans.write({ name: "dependency", body: "# Dependency\n" });
            const saved = await plans.write({ name: `${handoff}-handoff`, type: handoff === "slice" ? "epic" : "change",
                body: "# Handoff scope\n\nUpdate the README.\n", dependencies: prerequisite ? [prerequisite.id] : [],
                settings: { executionAgent: "engineer", collaborationRecommendation: "autonomous" } });
            const opened = await runtime.client.planRequest("openDraftReview", { context, planId: saved.id,
                requestId: "open-handoff", expectedRevision: planRevision(saved) });
            ok(opened.kind === "review", JSON.stringify(opened));
            const { planId, sessionId, operationId, interactionId } = opened;
            const address = { context, planId, sessionId, operationId, interactionId };
            const displayed = await runtime.client.planRequest("readReview", address);
            equal(fixture.provider.requests.length, 0);
            fixture.provider.enqueue({ text: "Handoff provider called.", hold: true });
            const answer = await runtime.client.planRequest("decideReview", { ...address, requestId: "handoff", memberId: planId,
                stateRevision: displayed.stateRevision, documentRevision: displayed.review.documentRevision,
                decision: { approved: true, approvalAction: handoff === "slice" ? "decompose" : "run" } });
            equal(answer.status, "accepted");
            if (handoff === "blocked") {
                for (let i = 0; i < 100 && (await plans.getById(planId)).state.status === "draft"; i++) await Bun.sleep(25);
                const result = await plans.getById(planId);
                equal(result.state.status, "approved");
                equal(result.state.executionId, undefined);
                deepEqual(fixture.provider.requests, []);
            } else {
                for (let i = 0; i < 120 && !fixture.provider.requests.length; i++) await Bun.sleep(50);
                equal(fixture.provider.requests.length, 1);
                const result = await plans.getById(planId);
                if (handoff === "slice") {
                    ok(fixture.provider.requests[0].raw.includes("slice-handoff"));
                    equal(result.state.executionId, undefined);
                } else {
                    ok(result.state.executionId, "the eligible change started the approved execution");
                }
            }
        } finally {
            await fixture.cleanup();
        }
    });
}

test("WS-DESKTOP-7: guarded body saves use the full revision and Core approval rules", scenarioTimeout, async () => {
    const fixture = await makeSessionProcessFixture();
    try {
        const runtime = fixture.launch(true);
        const registration = await runtime.client.registerProject({ root: fixture.project });
        ok(registration.status === "ok");
        const { context } = await runtime.client.openProject({ projectId: registration.project.projectId });
        const project = await projects.byId(context.projectId);
        ok(project);
        const { plans } = openPlanStore(project);
        const draft = await plans.write({ name: "guarded-approval", body: "# Scope\n\nAdd the summary.\n" });
        const approved = await plans.approve(draft.id, approvalHash(draft.body));
        const save = (shown: typeof draft, requestId: string, body: string) => runtime.client.planRequest("saveBody", {
            context, planId: shown.id, requestId, body, expectedRevision: planRevision(shown), expectedBodyHash: planBodyHash(shown.body),
        });
        const formattingOnly = "Scope\n=====\n\nAdd the summary.\n";
        equal(approvalHash(formattingOnly), approved.state.approvedHash);
        const formatted = await save(approved, "format", formattingOnly);
        ok(formatted.kind === "saved");
        equal(formatted.status, "approved");
        const formattedPlan = await plans.getById(draft.id);
        equal(formattedPlan.body, formattingOnly);
        equal(formattedPlan.state.approvedHash, approved.state.approvedHash);
        const changed = await plans.write({ id: draft.id, settings: { summary: "Changed elsewhere" } });
        deepEqual(await save(formattedPlan, "stale-settings", "# New scope\n"), { kind: "refused", code: "stale_revision" });
        const held = await plans.lock(draft.id, "Other Session");
        try {
            deepEqual(await save(changed, "held", "# New scope\n"), { kind: "refused", code: "writer_conflict" });
        } finally {
            await plans.unlock(held);
        }
        const edited = await save(changed, "material", "# New scope\n");
        ok(edited.kind === "saved");
        equal(edited.status, "draft");
        const saved = await plans.getById(draft.id);
        equal(saved.body, "# New scope\n");
        equal(saved.state.approvedHash, null);
        await plans.archive(draft.id);
        await rejects(runtime.client.planRequest("detail", { context, planId: draft.id }), /saved Plan was not found/);
        const refused = await save(saved, "archived", "# Hidden update\n");
        ok(refused.kind === "refused");
        equal((await plans.getById(draft.id)).body, saved.body);
    } finally {
        await fixture.cleanup();
    }
});
