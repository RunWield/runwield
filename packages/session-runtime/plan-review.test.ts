import { deepEqual, equal, rejects } from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { approvalHash, openPlanStore } from "@runwield/plan-store";
import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { workflowEvents, type PlanWrittenEventPayload } from "@runwield/workflow/events";
import { HostedSession } from "./hosted-session.ts";
import { createPlanWrittenTool } from "./plan-written-tool.ts";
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
                await plans.write({ id: draft.id, body: "Support Linux.\n", review: true }, writer);
                const changed = await capturePlanReview(plans, draft.id);
                equal(reviewRequest(changed, "planner", cwd).previousPlan, draft.body);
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
            initialSettings: { targetBranch: "feature/login" },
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
        await plans.write({ id: plan.id, body: "TUI change" }, other);
        await withReviewWriter(
            plans,
            plan,
            "Desktop",
            () => Promise.resolve(true),
            async (writer) => {
                await plans.write({ id: plan.id, body: "Desktop change" }, writer);
                await rejects(plans.write({ id: plan.id, body: "Late TUI change" }, other), /lock lost/);
            },
        );
        equal((await plans.get(plan.id)).body, "Desktop change");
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
            initialSettings: { targetBranch: "feature/common" },
        });
        const first = await plans.write({ name: "phase-z", parentId: sequence.id, body: "First change" });
        const second = await plans.write({
            name: "phase-a",
            parentId: sequence.id,
            body: "Second change",
            initialSettings: { targetBranch: "feature/override" },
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
                const result = await createPlanWrittenTool({ hostedSession: session }).execute(
                    `review-${action}`,
                    { planName: sequence.id, plans: [{ planName: first.id }, { planName: second.id }] },
                    undefined,
                    undefined,
                    {} as ExtensionToolContext,
                );
                equal(result.details?.outcome, action === "save" ? "saved" : "approved_execute");
                const events = workflowEvents(session).pending();
                equal(events.length, 1);
                const handoff = events[0].payload as PlanWrittenEventPayload;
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
            const tool = createPlanWrittenTool({ cwd: tree.path, hostedSession: session });
            const context = {} as ExtensionToolContext;
            const incidental = await tool.execute("other", { planName: other.id }, undefined, undefined, context);
            equal(incidental.details?.outcome, "saved");
            equal(await projectGit.worktree(project, other.id), undefined);
            const intended = await tool.execute(
                "new",
                { planName: "intended", contextMarkdown: "New scope" },
                undefined,
                undefined,
                context,
            );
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
