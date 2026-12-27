import { deepEqual, equal, ok, rejects } from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { planBodyHash, approvalHash, openPlanStore, planRevision } from "@runwield/plan-store";
import { workflowEvents, type PlanReviewEventPayload } from "@runwield/workflow/events";
import { reviewLoadedPlanDirectly } from "./direct-plan-review.ts";
import { HostedSession } from "./hosted-session.ts";
import { submitPlanForReview } from "./plan-review-submission.ts";
import { openRegistry, projectGit, projects } from "@runwield/projects";
import { startActiveExecutionWorkflow } from "@runwield/workflow/execution-start";
import { workflowExecutionPreferences } from "@runwield/workflow/execution-preferences";
import { configureFixtureIdentity, git } from "../../test-support/git-test-fixture.ts";
import {
    capturePlanReview,
    reviewRequest,
    ReviewChanged,
    saveReviewDecision,
    withReviewWriter,
} from "./plan-review.ts";

test("a review answer applies only to the displayed Plan and changed approval requires a decision", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "review-plan-"));
    try {
        const project = await projects.open(cwd);
        const { plans } = openPlanStore(project);
        const draft = await plans.write({ name: "platforms", body: "Support Linux and macOS.\n" });
        const bodyPath = join(project.path, "plans", "platforms", "body.md");
        await withReviewWriter(
            plans,
            draft,
            "Planner",
            () => Promise.resolve(false),
            async (writer) => {
                const writers = new Map([[draft.id, writer]]);
                const approved = await capturePlanReview(plans, draft.id);
                await saveReviewDecision(plans, approved, { canceled: false, approved: true }, writers);
                await writeFile(bodyPath, "Support Linux.\n");
                const changed = await capturePlanReview(plans, draft.id);
                equal(reviewRequest(changed, "planner", cwd).changed, true);
                await writeFile(bodyPath, "Support Windows.\n");
                await rejects(
                    saveReviewDecision(plans, changed, { canceled: false, approved: true }, writers),
                    ReviewChanged,
                );
                const latest = await capturePlanReview(plans, draft.id);
                equal(reviewRequest(latest, "planner", cwd).previousPlan, undefined);
                const declined = await saveReviewDecision(plans, latest, { canceled: false, approved: false }, writers);
                equal(declined.state.approvedHash, approvalHash(draft.body));
                equal(declined.state.status, "on_hold");
                equal(declined.body, "Support Windows.\n");
                const accepted = await saveReviewDecision(plans, latest, { canceled: false, approved: true }, writers);
                equal(accepted.state.approvedHash, approvalHash("Support Windows.\n"));
                equal(accepted.state.deviations.length, 1);
            },
        );
    } finally {
        await rm(cwd, { recursive: true, force: true });
    }
});

test("approval rejects a stale Git delivery policy and passive review does not create a checkout", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "review-delivery-"));
    try {
        await git(cwd, ["init", "-b", "main"]);
        await configureFixtureIdentity(cwd);
        await git(cwd, ["commit", "--allow-empty", "-m", "Initial"]);
        await git(cwd, ["branch", "feature/login"]);
        const project = await projects.open(cwd);
        const { plans } = openPlanStore(project);
        const plan = await plans.write({
            name: "login",
            body: "Improve login.",
            settings: { targetBranch: "feature/login" },
        });
        const shown = await capturePlanReview(plans, plan.id, project);
        deepEqual(reviewRequest(shown, "planner", cwd).triageMeta?.delivery, {
            kind: "git",
            target: "feature/login",
            merge: "user",
        });
        await workflowExecutionPreferences.update(cwd, "project", {
            key: "autoMergePlansIntoTargetBranch",
            enabled: true,
        });
        const writer = await plans.lock(plan.id, "review");
        const approval = { canceled: false, approved: true, approvalAction: "save" as const };
        const writers = new Map([[plan.id, writer]]);
        await rejects(saveReviewDecision(plans, shown, approval, writers), ReviewChanged);
        const latest = await capturePlanReview(plans, plan.id, project);
        deepEqual(reviewRequest(latest, "planner", cwd).triageMeta?.delivery, {
            kind: "git",
            target: "feature/login",
            merge: "runwield",
        });
        await workflowExecutionPreferences.update(cwd, "project", {
            key: "autoMergePlansIntoTargetBranch",
            enabled: false,
        });
        equal((await saveReviewDecision(plans, shown, approval, writers)).state.approvedHash, approvalHash(plan.body));
        deepEqual(await openRegistry(project).checkouts(), []);
        equal(await openRegistry(project).get(plan.id), undefined);
        await plans.unlock(writer);
        await workflowExecutionPreferences.update(cwd, "project", {
            key: "autoMergePlansIntoTargetBranch",
            enabled: true,
        });
        await rejects(startActiveExecutionWorkflow({ project, planId: plan.id }), /delivery changed.*review/i);
        equal((await plans.get(plan.id)).state.executionId, undefined);
        equal(await openRegistry(project).get(plan.id), undefined);

        const current = await capturePlanReview(plans, plan.id, project);
        const newWriter = await plans.lock(plan.id, "review changed delivery");
        await saveReviewDecision(plans, current, approval, new Map([[plan.id, newWriter]]));
        const attempt = await startActiveExecutionWorkflow({ project, planId: plan.id, writer: newWriter });
        equal(attempt.worktreeBaseBranch, "feature/login");
        equal(attempt.triageMeta.deliveryBranch, "feature/login");
        await plans.unlock(newWriter);
    } finally {
        await rm(cwd, { recursive: true, force: true });
    }
});

test("review lock takeover asks the user and displaces only the confirmed writer", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "review-lock-"));
    try {
        const { plans } = openPlanStore(await projects.open(cwd));
        const plan = await plans.write({ name: "review", body: "Original" });
        const other = await plans.lock(plan.id, "TUI");
        await rejects(
            withReviewWriter(
                plans,
                plan,
                "Desktop",
                (name, owner) => {
                    equal(name, plan.name);
                    equal(owner, other.owner);
                    return Promise.resolve(false);
                },
                () => {
                    throw new Error("Canceled takeover reached review.");
                },
            ),
            /in use by TUI/,
        );
        await plans.write(
            { id: plan.id, expectedHash: planBodyHash((await plans.get(plan.id)).body), body: "TUI change" },
            other,
        );
        await withReviewWriter(
            plans,
            plan,
            "Desktop",
            () => Promise.resolve(true),
            async (writer) => {
                await plans.write(
                    {
                        id: plan.id,
                        expectedHash: planBodyHash((await plans.get(plan.id)).body),
                        body: "Desktop change",
                    },
                    writer,
                );
                await rejects(
                    plans.write(
                        {
                            id: plan.id,
                            expectedHash: planBodyHash((await plans.get(plan.id)).body),
                            body: "Late TUI change",
                        },
                        other,
                    ),
                    /lock lost/,
                );
            },
        );
        equal((await plans.get(plan.id)).body, "Desktop change");
    } finally {
        await rm(cwd, { recursive: true, force: true });
    }
});

test("Review mode saves approval without dispatching a Plan with a draft dependency", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "review-blocked-"));
    try {
        const { plans } = openPlanStore(await projects.open(cwd));
        const prerequisite = await plans.write({ name: "prerequisite", body: "First change" });
        const draft = await plans.write({ name: "dependent", body: "Second change", dependencies: [prerequisite.id] });
        const session = new HostedSession({
            id: "review-blocked-test",
            cwd,
            interactionAdapter: {
                requestInteraction(request) {
                    equal(request.type, "plan_review");
                    return {
                        outcome: "accepted",
                        _meta: {
                            approved: true,
                            approvalAction: "run",
                            documentRevision: request._meta?.displayedVersion?.documentRevision,
                        },
                    };
                },
            },
        });
        try {
            const result = await submitPlanForReview({
                toolCallId: "review-blocked",
                hostedSession: session,
                edits: { id: draft.id },
            });
            deepEqual(result.content, [
                {
                    type: "text",
                    text: `Plan "dependent" approved and saved. Execution did not start. Plan dependencies are incomplete: prerequisite ${prerequisite.id} (draft).`,
                },
            ]);
            equal(result.details?.outcome, "saved");
            const events = workflowEvents(session).pending();
            equal(events.length, 1);
            const blocked = events[0].payload as PlanReviewEventPayload;
            equal(blocked.outcome, "saved");
            equal(blocked.approval, undefined);
            equal(blocked.executionBlocker, result.details?.executionBlocker);
            equal((await plans.get(draft.id)).state.approvedHash, approvalHash(draft.body));
            equal((await plans.get(draft.id)).state.status, "approved");

            const writer = await plans.lock(prerequisite.id, "Complete prerequisite");
            await plans.advance(writer, {
                type: "user_verify",
                note: "Verified prerequisite",
                at: new Date().toISOString(),
            });
            await plans.unlock(writer);
            const unblocked = await submitPlanForReview({
                toolCallId: "review-unblocked",
                hostedSession: session,
                edits: { id: draft.id },
            });
            equal(unblocked.details?.outcome, "approved_execute");
            equal(unblocked.terminate, true);
            const approved = workflowEvents(session)
                .pending()
                .find(({ toolCallId }) => toolCallId === "review-unblocked");
            equal((approved?.payload as PlanReviewEventPayload | undefined)?.approval?.planId, draft.id);
        } finally {
            await session.dispose();
        }
    } finally {
        await rm(cwd, { recursive: true, force: true });
    }
});

test("joint Sequence approval shows each Git target and Run dispatches the first child after Later", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "review-sequence-"));
    try {
        await git(cwd, ["init", "-b", "main"]);
        await configureFixtureIdentity(cwd);
        await git(cwd, ["commit", "--allow-empty", "-m", "Initial"]);
        await git(cwd, ["branch", "feature/common"]);
        await git(cwd, ["branch", "feature/override"]);
        const project = await projects.open(cwd);
        const { plans } = openPlanStore(project);
        const sequence = await plans.write({
            name: "sequence",
            type: "sequence",
            body: "# Sequence",
            settings: { targetBranch: "feature/common" },
        });
        const first = await plans.write({
            name: "phase-z",
            parentId: sequence.id,
            body: "First change",
            settings: { order: 1 },
        });
        const second = await plans.write({
            name: "phase-a",
            parentId: sequence.id,
            body: "Second change",
            dependencies: [first.id],
            settings: { targetBranch: "feature/override" },
        });
        for (const action of ["save", "run"] as const) {
            const session = new HostedSession({
                id: `sequence-${action}`,
                cwd,
                interactionAdapter: {
                    requestInteraction(request) {
                        equal(request.type, "plan_review");
                        deepEqual(
                            request._meta?.sequenceDocuments?.map(({ planId, frontmatter }) => [
                                planId,
                                frontmatter.delivery,
                            ]),
                            [
                                [sequence.id, undefined],
                                [first.id, { kind: "git", target: "feature/common", merge: "runwield" }],
                                [second.id, { kind: "git", target: "feature/override", merge: "runwield" }],
                            ],
                        );
                        return {
                            outcome: "accepted",
                            _meta: {
                                approved: true,
                                approvalAction: action,
                                documentRevision: request._meta?.displayedVersion?.documentRevision,
                            },
                        };
                    },
                },
            });
            try {
                const result = await submitPlanForReview({
                    toolCallId: `review-${action}`,
                    hostedSession: session,
                    edits: { id: sequence.id },
                });
                equal(result.details?.outcome, action === "save" ? "saved" : "approved_execute");
                const events = workflowEvents(session).pending();
                equal(events.length, 1);
                const handoff = events[0].payload as PlanReviewEventPayload;
                equal(handoff.approval?.planId, action === "save" ? undefined : first.id);
                equal((await plans.get(sequence.id)).state.approvedHash, approvalHash(sequence.body));
                equal((await plans.get(first.id)).state.approvedHash, approvalHash(first.body));
                deepEqual((await plans.get(second.id)).dependencies, [first.id]);
                equal((await plans.get(second.id)).state.approvedHash, approvalHash(second.body));
                deepEqual(await openRegistry(project).checkouts(), []);
            } finally {
                await session.dispose();
            }
        }
    } finally {
        await rm(cwd, { recursive: true, force: true });
    }
});

test("a refreshed Agent review can approve a Sequence child added during the previous round", async (t) => {
    const cwd = await mkdtemp(join(tmpdir(), "sequence-review-refresh-"));
    t.after(() => rm(cwd, { recursive: true, force: true }));
    const { plans } = openPlanStore(await projects.open(cwd));
    const sequence = await plans.write({ name: "sequence", type: "sequence", body: "# Sequence" });
    const first = await plans.write({ name: "first", parentId: sequence.id, body: "First change" });
    let addedId: string | undefined;
    const session = new HostedSession({
        id: "sequence-review-refresh",
        cwd,
        interactionAdapter: {
            async requestInteraction(request) {
                equal(request.type, "plan_review");
                const ids = request._meta?.sequenceDocuments?.map(({ planId }) => planId);
                if (!addedId) {
                    deepEqual(ids, [sequence.id, first.id]);
                    addedId = (await plans.write({ name: "second", parentId: sequence.id, body: "Second change" })).id;
                    return { outcome: "selected", _meta: { planReviewChanged: true } };
                }
                deepEqual(ids, [sequence.id, first.id, addedId]);
                ok(ids && request._meta?.checkPlanReviewWriters);
                await request._meta.checkPlanReviewWriters(ids);
                return { outcome: "accepted", _meta: {
                    approved: true, approvalAction: "save", documentRevision: request._meta?.displayedVersion?.documentRevision,
                } };
            },
        },
    });
    try {
        const result = await submitPlanForReview({ toolCallId: "review", hostedSession: session, edits: { id: sequence.id } });
        equal(result.details?.outcome, "saved");
        ok(addedId);
        for (const id of [sequence.id, first.id, addedId]) equal((await plans.getById(id)).state.status, "approved");
    } finally {
        await session.dispose();
    }
});

test("submitting an incidental existing draft does not claim a new Plan's checkout", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "review-checkout-owner-"));
    try {
        await git(cwd, ["init", "-b", "main"]);
        await configureFixtureIdentity(cwd);
        await git(cwd, ["commit", "--allow-empty", "-m", "Initial"]);
        const project = await projects.open(cwd);
        const { plans } = openPlanStore(project);
        const other = await plans.write({ name: "other", body: "Earlier draft" });
        const tree = await projectGit.createPlanningCheckout(project, {
            sessionId: "planning-session",
            targetBranch: "main",
            startCommit: await git(cwd, ["rev-parse", "HEAD"]),
        });
        const session = new HostedSession({
            id: "planning-session",
            cwd,
            interactionAdapter: {
                requestInteraction: () => ({ outcome: "accepted", _meta: { approved: true, approvalAction: "save" } }),
            },
        });
        try {
            const incidental = await submitPlanForReview({
                toolCallId: "other",
                cwd: tree.path,
                hostedSession: session,
                edits: { id: other.id },
            });
            equal(incidental.details?.outcome, "saved");
            equal(await projectGit.worktree(project, other.id), undefined);
            const intended = await submitPlanForReview({
                toolCallId: "new",
                cwd: tree.path,
                hostedSession: session,
                edits: { name: "intended", body: "New scope" },
            });
            equal(intended.details?.outcome, "saved");
            const plan = await plans.get("intended");
            equal((await projectGit.worktree(project, plan.id))?.path, tree.path);
        } finally {
            await session.dispose();
        }
    } finally {
        await rm(cwd, { recursive: true, force: true });
    }
});

for (const confirm of [false, true]) {
    test(`WS-PLAN-3: direct Sequence review preserves the Session when ${confirm ? "the draft changes during takeover" : "child takeover is declined"}`, async (t) => {
        const cwd = await mkdtemp(join(tmpdir(), "sequence-review-takeover-"));
        t.after(() => rm(cwd, { recursive: true, force: true }));
        const project = await projects.open(cwd);
        const { plans } = openPlanStore(project);
        const previous = await plans.write({ name: "previous", body: "Previous draft" });
        const previousWriter = await plans.lock(previous.id, "Current Session");
        const sequence = await plans.write({ name: "sequence", type: "sequence", body: "Displayed draft" });
        const child = await plans.write({ name: "child", parentId: sequence.id, body: "Child scope" });
        const childWriter = await plans.lock(child.id, "Other Session");
        let title = "Previous draft";
        let agent = "Previous agent";
        let reviewOpened = false;
        const review = reviewLoadedPlanDirectly({
            projectRoot: cwd,
            plan: sequence,
            agentName: "planner",
            ...(confirm && { expectedDraftRevision: planRevision(sequence) }),
            uiAPI: {
                appendSystemMessage() {},
                async promptSelect(prompt) {
                    ok(prompt.includes(child.name) && prompt.includes(childWriter.owner));
                    if (!confirm) return "cancel";
                    await writeFile(join(project.path, "plans", sequence.name, "body.md"), "Changed draft");
                    return "confirm";
                },
            },
            session: {
                leaveDraft: () => plans.unlock(previousWriter),
                activateForPlan(nextTitle) {
                    title = nextTitle;
                    return Promise.resolve();
                },
                switchAgent(nextAgent) {
                    agent = nextAgent;
                    return Promise.resolve();
                },
                reviewPlan() {
                    reviewOpened = true;
                    return Promise.resolve({ approved: true, canceled: false, approvalAction: "save" });
                },
                executePlan: () => Promise.reject(new Error("Unexpected execution")),
                runPlanningAgent: () => Promise.reject(new Error("Unexpected planning turn")),
                runSlicerAgent: () => Promise.reject(new Error("Unexpected Slicer turn")),
            },
        });
        if (confirm) {
            await rejects(review, /The saved draft changed/);
            equal((await plans.get(sequence.id)).body, "Changed draft");
            await plans.unlock(await plans.lock(child.id, "New Session"));
        } else {
            equal((await review).reviewUnanswered, true);
            await plans.checkWriter(childWriter);
        }
        equal(reviewOpened, false);
        equal(title, "Previous draft");
        equal(agent, "Previous agent");
        await plans.checkWriter(previousWriter);
        await plans.unlock(await plans.lock(sequence.id, "New Session"));
    });
}

for (const type of ["change", "sequence"] as const) {
    test(`Direct review saves a blocked ${type} without starting execution`, async (t) => {
        const cwd = await mkdtemp(join(tmpdir(), "direct-review-blocked-"));
        t.after(() => rm(cwd, { recursive: true, force: true }));
        const { plans } = openPlanStore(await projects.open(cwd));
        const dependency = await plans.write({ name: "needs-work", body: "Prerequisite" });
        const plan = await plans.write({
            name: "review",
            body: "Review body",
            type,
            dependencies: type === "change" ? [dependency.id] : [],
        });
        const candidate =
            type === "change"
                ? plan
                : await plans.write({
                      name: "first",
                      body: "Child scope",
                      parentId: plan.id,
                      dependencies: [dependency.id],
                  });
        const messages: string[] = [];
        let executions = 0;
        const result = await reviewLoadedPlanDirectly({
            projectRoot: cwd,
            plan,
            agentName: "planner",
            uiAPI: {
                appendSystemMessage(message) {
                    messages.push(message);
                },
                promptSelect: () => Promise.reject(new Error("Unexpected question")),
            },
            session: {
                switchAgent: async () => {},
                reviewPlan: () => Promise.resolve({ approved: true, canceled: false, approvalAction: "run" }),
                executePlan: () => {
                    executions++;
                    return Promise.reject(new Error("Blocked Plan started"));
                },
                runPlanningAgent: () => Promise.reject(new Error("Unexpected planning turn")),
                runSlicerAgent: () => Promise.reject(new Error("Unexpected Slicer turn")),
            },
        });
        equal(executions, 0);
        equal(result.executionToStart, undefined);
        equal((await plans.getById(plan.id)).state.approvedHash, approvalHash(plan.body));
        equal((await plans.getById(candidate.id)).state.approvedHash, approvalHash(candidate.body));
        equal(
            messages
                .join("\n")
                .includes(
                    `Execution did not start. Plan dependencies are incomplete: needs-work ${dependency.id} (draft).`,
                ),
            true,
        );
    });
}
