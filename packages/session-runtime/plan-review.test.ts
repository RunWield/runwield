import { deepEqual, equal, match, rejects } from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { approvalHash, openPlanStore, PlanInUse } from "@runwield/plan-store";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { workflowEvents, type PlanWrittenEventPayload } from "@runwield/workflow/events";
import { HostedSession } from "./hosted-session.ts";
import { createPlanWrittenTool } from "./plan-written-tool.ts";
import { projects } from "@runwield/projects";
import { SessionHost } from "./host.ts";
import { InteractiveSessionRuntime } from "./services.ts";
import { reviewLoadedPlanDirectly } from "./direct-plan-review.ts";
import { requestSessionPlanReview } from "./plan-review.ts";
import { openFileSessionStore } from "./persistence/file-session-store.ts";
import { withRuntimeCommandFixture } from "../../apps/cli/cmd/testing/runtime-command-fixture.ts";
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

test("resuming a draft owns its writer before the Agent runs and reuses it for editing and review", async () => {
    await withRuntimeCommandFixture("resume-plan-writer-", async ({ projectRoot, setModelResponseFactories }) => {
        const project = await projects.open(projectRoot);
        const { plans } = openPlanStore(project);
        const plan = await plans.write({ name: "existing", body: "Draft to resume" });
        const other = await plans.lock(plan.id, "Another Session");
        const runtime = new InteractiveSessionRuntime({
            sessionHost: new SessionHost(),
            sessionStore: openFileSessionStore(),
            ownerProcessKind: "test",
            ownerInstanceId: crypto.randomUUID(),
        });
        try {
            const { sessionId } = await runtime.createSession({ cwd: projectRoot, selectDefaultAgent: true });
            let providerCalls = 0;
            let reviewCalls = 0;
            let takeoverPrompts = 0;
            let confirmTakeover = false;
            runtime.setInteractionAdapter(sessionId, {
                supportsInteraction: () => true,
                async requestInteraction(request) {
                    equal(request.type, "plan_review");
                    reviewCalls++;
                    equal(request._meta?.planContent, "Updated draft");
                    await rejects(plans.lock(plan.id, "Concurrent Session"), PlanInUse);
                    return { outcome: "accepted", _meta: { approved: true, approvalAction: "save" } };
                },
            });
            setModelResponseFactories([
                async () => {
                    providerCalls++;
                    await rejects(plans.lock(plan.id, "Concurrent Session"), PlanInUse);
                    return fauxAssistantMessage(
                        fauxToolCall("write_plan", {
                            id: plan.id,
                            body: "Updated draft",
                            expectedHash: createHash("sha256").update(plan.body).digest("hex"),
                        }),
                    );
                },
                () => {
                    providerCalls++;
                    return fauxAssistantMessage(fauxToolCall("plan_written", { planName: plan.id }));
                },
            ]);
            const resume = () =>
                reviewLoadedPlanDirectly({
                    intent: "resume",
                    projectRoot,
                    plan,
                    agentName: "planner",
                    uiAPI: {
                        appendSystemMessage() {},
                        promptSelect(prompt) {
                            takeoverPrompts++;
                            match(prompt, /Another Session/);
                            return Promise.resolve(confirmTakeover ? "confirm" : "cancel");
                        },
                    },
                    session: {
                        async switchAgent(agentName) {
                            await runtime.switchAgent(sessionId, { agentName });
                        },
                        executePlan: (options) => runtime.executePlan(sessionId, options),
                        runPlanningAgent: (options) => runtime.runPlanningAgent(sessionId, options),
                        runSlicerAgent: (options) => runtime.runSlicerAgent(sessionId, options),
                        reviewPlan: (request) => requestSessionPlanReview(runtime, sessionId, projectRoot, request),
                    },
                });
            await resume();
            equal(providerCalls, 0);
            await plans.checkWriter(other);
            confirmTakeover = true;
            await resume();
            equal(takeoverPrompts, 2);
            equal(providerCalls, 2);
            equal(reviewCalls, 1);
            const saved = await plans.get(plan.id);
            equal(saved.state.approvedHash, approvalHash("Updated draft"));
            await plans.unlock(await plans.lock(plan.id, "New Session"));
        } finally {
            await runtime.closeAllSessionsWhenIdle();
        }
    });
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
