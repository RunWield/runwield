import { ensurePlanIdentity } from "@runwield/plans/checkout-plan-identity";
import { checkoutPlanDocuments } from "@runwield/plans/checkout-plan-documents";
import { seedPlanState, seedPlan } from "../../../../test-support/integration/plans/testing/plan-state-fixture.ts";
import { readFile as fsReadFile, rm as fsRm } from "node:fs/promises";
import { test } from "node:test";
import { ok as assert } from "node:assert/strict";
import { assertEquals, assertStringIncludes } from "../../../../test-support/assertions.ts";
import { dirname, join } from "node:path";
import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai";
import { defineCommittedGitFixture } from "../../../../test-support/git-test-fixture.ts";

import { archivePlan } from "@runwield/plans/testing/checkout-archive";

import { createInteractiveSessionRuntime as createSessionRuntime } from "@runwield/session-runtime/services";
import { openOwnerCoordinationStore } from "@runwield/owner-coordination";
import { RuntimeInteractionTypes } from "@runwield/session-runtime/interactions";
import { withRuntimeCommandFixture } from "../testing/runtime-command-fixture.ts";

const gitFixture = defineCommittedGitFixture();

async function createReviewPlan(root: string, name: string, content = `# ${name}\n\n## Context\n\nOriginal.\n`) {
    await seedPlan(root, name, content, {
        classification: "PLANNED_CHANGE",
        status: "draft",
        affectedPaths: [],
        executionAgent: "engineer",
        collaborationRecommendation: "autonomous",
    });
    const plan = await ensurePlanIdentity(root, name);
    assert(plan.attrs.planId);
    return plan;
}

test("the Session reopens B with its latest contents after reviews of A and B and a newer unrelated C", async () => {
    await withRuntimeCommandFixture("reopen-last-target-", async ({ homeDir, setModelResponseFactory }) => {
        const root = await gitFixture.checkout();
        const store = openOwnerCoordinationStore({ dbPath: join(homeDir, "owner.sqlite3") });
        let runtime = createSessionRuntime({ sessionStore: store, ownerProcessKind: "test" });
        try {
            const a = await createReviewPlan(root, "a");
            const b = await createReviewPlan(root, "b");
            const { sessionId } = await runtime.createSession({ cwd: root });
            runtime.setInteractionAdapter(sessionId, { requestInteraction: () => ({ outcome: "canceled" }) });
            for (const [name, id] of [
                ["a", a.attrs.planId],
                ["b", b.attrs.planId],
            ]) {
                await runtime.requestInteraction(sessionId, {
                    type: RuntimeInteractionTypes.PLAN_REVIEW,
                    prompt: `Review ${name}`,
                    _meta: { planName: name, planId: id, planningAgentName: "architect" },
                });
            }
            const stableSessionId = runtime.getSessionSnapshot(sessionId)?.managed?.runwieldSessionId;
            assert(stableSessionId);
            await runtime.closeAllSessionsWhenIdle();
            runtime = createSessionRuntime({ sessionStore: store, ownerProcessKind: "test" });
            const resumed = await runtime.resumeSession({
                cwd: root,
                sessionId: stableSessionId,
            });
            assertEquals(runtime.getSessionSnapshot(resumed.sessionId)?.managed?.runwieldSessionId, stableSessionId);
            const before = await checkoutPlanDocuments.open(root).load("b");
            assert(before);
            await seedPlan(root, "b", "# B\n\n## Context\n\nThe revised B, not A or C.\n", before.attrs, {
                expectedRevision: before.revision,
            });
            await createReviewPlan(root, "c", "# C\n\n## Context\n\nNewest unrelated Plan.\n");
            let modelTurns = 0;
            setModelResponseFactory(() => {
                modelTurns++;
                return fauxAssistantMessage(fauxText("Unexpected model turn"));
            });
            let reviewCount = 0;
            runtime.setInteractionAdapter(resumed.sessionId, {
                async requestInteraction(request) {
                    if (request.type !== RuntimeInteractionTypes.PLAN_REVIEW) return { outcome: "canceled" };
                    reviewCount++;
                    assertEquals(request._meta?.planName, "b");
                    assertEquals(request._meta?.planningAgentName, "architect");
                    assertEquals(request._meta?.planId, b.attrs.planId);
                    assertStringIncludes(
                        await fsReadFile(String(request._meta?.planPath), "utf8"),
                        "The revised B, not A or C.",
                    );
                    return { outcome: "canceled" };
                },
            });
            const result = await runtime.reopenPlanReview(resumed.sessionId);
            assertEquals(result.kind, "unanswered", result.message);
            assertEquals(reviewCount, 1);
            assertEquals(modelTurns, 0);
            assertEquals((await checkoutPlanDocuments.open(root).load("b"))?.attrs.status, "draft");

            const other = await runtime.createSession({ cwd: root });
            assertEquals((await runtime.reopenPlanReview(other.sessionId)).kind, "no_reference");
            assertEquals(reviewCount, 1);
        } finally {
            await runtime.closeAllSessionsWhenIdle();
            store.close();
            await fsRm(root, { recursive: true });
        }
    });
});

test("a deleted reviewed Plan is not replaced by another Plan", async () => {
    await withRuntimeCommandFixture("reopen-deleted-", async ({ homeDir, setModelResponseFactory }) => {
        const root = await gitFixture.checkout();
        const store = openOwnerCoordinationStore({ dbPath: join(homeDir, "owner.sqlite3") });
        const runtime = createSessionRuntime({ sessionStore: store, ownerProcessKind: "test" });
        try {
            const target = await createReviewPlan(root, "target");
            const { sessionId } = await runtime.createSession({ cwd: root });
            runtime.setInteractionAdapter(sessionId, { requestInteraction: () => ({ outcome: "canceled" }) });
            await runtime.requestInteraction(sessionId, {
                type: RuntimeInteractionTypes.PLAN_REVIEW,
                prompt: "Review target",
                _meta: { planId: target.attrs.planId, planName: "target", planningAgentName: "planner" },
            });
            await fsRm(dirname(target.path), { recursive: true });
            await createReviewPlan(root, "other");
            let turns = 0;
            setModelResponseFactory(() => {
                turns++;
                return fauxAssistantMessage(fauxText("Unexpected turn"));
            });
            assertEquals((await runtime.reopenPlanReview(sessionId)).kind, "missing_plan");
            assertEquals(turns, 0);
        } finally {
            await runtime.closeAllSessionsWhenIdle();
            store.close();
            await fsRm(root, { recursive: true });
        }
    });
});

test("a reused Plan name with a different identity is not reopened", async () => {
    await withRuntimeCommandFixture("reopen-reused-name-", async ({ homeDir }) => {
        const root = await gitFixture.checkout();
        const store = openOwnerCoordinationStore({ dbPath: join(homeDir, "owner.sqlite3") });
        const runtime = createSessionRuntime({ sessionStore: store, ownerProcessKind: "test" });
        try {
            const target = await createReviewPlan(root, "target");
            const { sessionId } = await runtime.createSession({ cwd: root });
            runtime.setInteractionAdapter(sessionId, { requestInteraction: () => ({ outcome: "canceled" }) });
            await runtime.requestInteraction(sessionId, {
                type: RuntimeInteractionTypes.PLAN_REVIEW,
                prompt: "Review target",
                _meta: { planId: target.attrs.planId, planName: "target", planningAgentName: "planner" },
            });
            await fsRm(dirname(target.path), { recursive: true });
            const replacement = await createReviewPlan(
                root,
                "target",
                "# Replacement\n\n## Context\n\nDifferent Plan.\n",
            );
            assert(replacement.attrs.planId !== target.attrs.planId);
            assertEquals((await runtime.reopenPlanReview(sessionId)).kind, "identity_mismatch");
            assertEquals((await checkoutPlanDocuments.open(root).load("target"))?.attrs.status, "draft");
        } finally {
            await runtime.closeAllSessionsWhenIdle();
            store.close();
            await fsRm(root, { recursive: true });
        }
    });
});

for (const status of ["archived", "verified"] as const) {
    test(`a reviewed Plan in ${status} status cannot reopen or reset its lifecycle`, async () => {
        await withRuntimeCommandFixture(`reopen-${status}-`, async ({ homeDir, setModelResponseFactory }) => {
            const root = await gitFixture.checkout();
            const store = openOwnerCoordinationStore({ dbPath: join(homeDir, "owner.sqlite3") });
            const runtime = createSessionRuntime({ sessionStore: store, ownerProcessKind: "test" });
            try {
                const target = await createReviewPlan(root, "target");
                const { sessionId } = await runtime.createSession({ cwd: root });
                runtime.setInteractionAdapter(sessionId, { requestInteraction: () => ({ outcome: "canceled" }) });
                await runtime.requestInteraction(sessionId, {
                    type: RuntimeInteractionTypes.PLAN_REVIEW,
                    prompt: "Review target",
                    _meta: { planId: target.attrs.planId, planName: "target", planningAgentName: "planner" },
                });
                const before = await checkoutPlanDocuments.open(root).load("target");
                assert(before);
                if (status === "archived") {
                    await archivePlan(root, "target", { force: true });
                } else {
                    await seedPlanState(root, "target", { status }, before.attrs, {
                        expectedRevision: before.revision,
                    });
                }
                let turns = 0;
                setModelResponseFactory(() => {
                    turns++;
                    return fauxAssistantMessage(fauxText("Unexpected turn"));
                });
                assertEquals(
                    (await runtime.reopenPlanReview(sessionId)).kind,
                    status === "archived" ? "missing_plan" : "not_reviewable",
                );
                assertEquals(
                    (status === "archived"
                        ? await checkoutPlanDocuments.open(root).archived("target")
                        : await checkoutPlanDocuments.open(root).load("target")
                    )?.attrs.status,
                    status === "archived" ? "draft" : status,
                );
                assertEquals(turns, 0);
            } finally {
                await runtime.closeAllSessionsWhenIdle();
                store.close();
                await fsRm(root, { recursive: true });
            }
        });
    });
}

test("an unrelated active turn reports busy rather than launching the saved review", async () => {
    await withRuntimeCommandFixture("reopen-other-turn-", async ({ homeDir, setModelResponseFactory }) => {
        const root = await gitFixture.checkout();
        const store = openOwnerCoordinationStore({ dbPath: join(homeDir, "owner.sqlite3") });
        const runtime = createSessionRuntime({ sessionStore: store, ownerProcessKind: "test" });
        try {
            const target = await createReviewPlan(root, "target");
            const { sessionId } = await runtime.createSession({ cwd: root });
            runtime.setInteractionAdapter(sessionId, { requestInteraction: () => ({ outcome: "canceled" }) });
            await runtime.requestInteraction(sessionId, {
                type: RuntimeInteractionTypes.PLAN_REVIEW,
                prompt: "Review target",
                _meta: { planId: target.attrs.planId, planName: "target", planningAgentName: "planner" },
            });
            let releaseTurn: (() => void) | undefined;
            let modelStarted: (() => void) | undefined;
            const started = new Promise<void>((resolve) => {
                modelStarted = resolve;
            });
            setModelResponseFactory(async () => {
                modelStarted?.();
                await new Promise<void>((resolve) => {
                    releaseTurn = resolve;
                });
                return fauxAssistantMessage(fauxText("Unrelated work finished."));
            });
            const pending = runtime.promptUserTurn(sessionId, { initialRequest: "Explain this project." });
            try {
                await Promise.race([
                    started,
                    new Promise<never>((_, reject) =>
                        setTimeout(() => reject(new Error("Agent turn did not start")), 5_000),
                    ),
                ]);
                const result = await runtime.reopenPlanReview(sessionId);
                assertEquals(result.kind, "busy", result.message);
                assertStringIncludes(result.message, "busy");
            } finally {
                releaseTurn?.();
                await pending;
            }
            assertEquals((await checkoutPlanDocuments.open(root).load("target"))?.attrs.status, "draft");
        } finally {
            await runtime.closeAllSessionsWhenIdle();
            store.close();
            await fsRm(root, { recursive: true });
        }
    });
});
