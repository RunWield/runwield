import { deepEqual, equal, rejects } from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { approvalHash, openPlanStore, PlanInUse } from "@runwield/plan-store";
import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { workflowEvents, type PlanWrittenEventPayload } from "@runwield/workflow/events";
import { reviewLoadedPlanDirectly } from "./direct-plan-review.ts";
import { HostedSession } from "./hosted-session.ts";
import { createPlanWrittenTool } from "./plan-written-tool.ts";
import { projects } from "@runwield/projects";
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

test("plan_written reviews and saves a Sequence and dispatches its first approved child", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "review-sequence-"));
    try {
        const project = await projects.open(cwd);
        const { plans } = openPlanStore(project);
        const sequence = await plans.write({ name: "sequence", type: "sequence", body: "# Sequence" });
        const first = await plans.write({ name: "phase-z", parentId: sequence.id, body: "First change" });
        const second = await plans.write({ name: "phase-a", parentId: sequence.id, body: "Second change" });
        const session = new HostedSession({
            id: "review-test",
            cwd,
            interactionAdapter: {
                requestInteraction(request) {
                    equal(request.type, "plan_review");
                    deepEqual(
                        request._meta?.sequenceDocuments?.map(({ planId }) => planId),
                        [sequence.id, first.id, second.id],
                    );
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
            const result = await createPlanWrittenTool({ hostedSession: session }).execute(
                "review-sequence",
                { planName: sequence.id, plans: [{ planName: first.id }, { planName: second.id }] },
                undefined,
                undefined,
                {} as ExtensionToolContext,
            );
            equal(result.details?.outcome, "approved_execute");
            const events = workflowEvents(session).pending();
            equal(events.length, 1);
            const handoff = events[0].payload as PlanWrittenEventPayload;
            equal(handoff.approval?.planId, first.id);
            equal((await plans.get(sequence.id)).state.approvedHash, approvalHash(sequence.body));
            equal((await plans.get(first.id)).state.approvedHash, approvalHash(first.body));
            deepEqual((await plans.get(second.id)).dependencies, [first.id]);
            equal((await plans.get(second.id)).state.approvedHash, approvalHash(second.body));
        } finally {
            await session.dispose();
        }
    } finally {
        await rm(cwd, { recursive: true, force: true });
    }
});

for (const conversationTurn of [false, true]) {
    test(`direct review keeps its writer when sending ${conversationTurn ? "a question" : "feedback"} to the Planner`, async () => {
        const root = await mkdtemp(join(tmpdir(), "review-writer-"));
        const session = new HostedSession({ id: crypto.randomUUID(), cwd: root });
        try {
            const project = await projects.open(root);
            const { plans } = openPlanStore(project);
            const plan = await plans.write({ name: "proposal", body: "Draft" });
            const unexpected = () => {
                throw new Error("Unexpected handoff.");
            };
            const result = await reviewLoadedPlanDirectly({
                projectRoot: root,
                plan,
                agentName: "planner",
                activatePlanningAgent: false,
                uiAPI: { appendSystemMessage: unexpected, promptSelect: unexpected },
                session: {
                    switchAgent: unexpected,
                    executePlan: unexpected,
                    runSlicerAgent: unexpected,
                    reviewPlan: () =>
                        Promise.resolve({
                            canceled: false,
                            approved: false,
                            feedback: "Explain the change.",
                            conversationTurn,
                        }),
                    async runPlanningAgent({ planningWriter }) {
                        await rejects(plans.lock(plan.id, "another client"), PlanInUse);
                        if (!planningWriter) throw new Error("Missing Planner writer.");
                        await plans.write({ id: plan.id, body: "Clarification" }, planningWriter.writer);
                        await session.keepDraftOpen(project, planningWriter);
                        return { outcome: "no_call" };
                    },
                },
            });
            equal(result.keepPlanAgentActive, true);
            equal((await plans.get(plan.id)).body, "Clarification");
            await rejects(plans.lock(plan.id, "another client"), PlanInUse);
            await session.leaveDraft();
            await plans.unlock(await plans.lock(plan.id, "another client"));
        } finally {
            await session.leaveDraft();
            await rm(root, { recursive: true, force: true });
        }
    });
}
