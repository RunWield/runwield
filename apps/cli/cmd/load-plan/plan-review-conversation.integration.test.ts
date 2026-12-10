import { ensurePlanIdentity } from "@runwield/plans/checkout-plan-identity";
import { checkoutPlanDocuments } from "@runwield/plans/checkout-plan-documents";
import { seedPlanState, seedPlan } from "../../../../test-support/integration/plans/testing/plan-state-fixture.ts";
import { test } from "node:test";
import { ok as assert, rejects } from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { fauxAssistantMessage, fauxText, fauxToolCall, type TranscriptContext } from "@earendil-works/pi-ai";
import { assertEquals, assertStringIncludes } from "../../../../test-support/assertions.ts";

import { parsePlanFrontMatter, planDocumentMarkdown } from "@runwield/plans/format";

import type { SequenceReviewPresentation as SequenceReviewDocument } from "@runwield/plans/lifecycle";
import { createInteractiveSessionRuntime as createSessionRuntime } from "@runwield/session-runtime/services";
import { openOwnerCoordinationStore } from "@runwield/owner-coordination";
import { requestLocalReviewInteraction } from "../../session-interactions/local-review-interactions.ts";
import { withRuntimeCommandFixture } from "../testing/runtime-command-fixture.ts";
import type { ReviewConversation } from "@runwield/session-runtime/interactions";
import { readReviewPagePayload } from "../../../../test-support/browser-review/scripted-review-browser.ts";

interface ReviewAnswer {
    approved: boolean;
    conversationTurn?: boolean;
    feedback?: string;
    approvalAction?: string;
    executionAgent?: "engineer";
    collaborationRecommendation?: "autonomous";
    documents?: Array<{ planId: string; plan: string }>;
}

async function answer(url: string, body: ReviewAnswer) {
    const page = new URL(url);
    const token = page.searchParams.get("token")!;
    const html = await (await fetch(url)).text();
    const embedded = html.match(/<script[^>]*data-review-payload[^>]*>([\s\S]*?)<\/script>/)?.[1];
    assert(embedded, "Expected review revision payload.");
    const payload = JSON.parse(embedded);
    const response = await fetch(
        new URL(`/api/review/${body.approved ? "decision" : "deny"}?token=${token}`, page.origin),
        {
            method: "POST",
            headers: { "content-type": "application/json", "x-runwield-review-token": token },
            body: JSON.stringify({
                ...body,
                reviewRevision: payload.reviewRevision,
                documentRevision: payload.documentRevision,
            }),
        },
    );
    assertEquals(response.status, 200, await response.text());
}

async function waitForReview<T>(presented: Promise<void>, running: T): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
        await Promise.race([
            presented,
            Promise.resolve(running).then(() => {
                throw new Error("Review operation settled before the expected surface opened");
            }),
            new Promise<never>((_, reject) => {
                timer = setTimeout(() => reject(new Error("Review surface did not open")), 30000);
            }),
        ]);
    } finally {
        if (timer !== undefined) clearTimeout(timer);
    }
}

for (const source of ["tool", "saved", "epic"] as const) {
    for (const reply of ["text-only reply", "Agent error", "Escape cancellation", "unreviewable Plan"] as const) {
        test(`${source} review handles ${reply}`, async () => {
            await withRuntimeCommandFixture(
                "conversation-rearm-",
                async ({ homeDir, projectRoot, setModelResponseFactories }) => {
                    await seedPlan(projectRoot, "target", "# Target\n\n## Context\n\nThe delivery boundary.\n", {
                        classification: source === "epic" ? "PROJECT" : "PLANNED_CHANGE",
                        status: source === "tool" ? "draft" : "ready_for_work",
                        affectedPaths: [],
                        ...(source === "epic"
                            ? {}
                            : { executionAgent: "engineer", collaborationRecommendation: "autonomous" }),
                    });
                    const initial = await ensurePlanIdentity(projectRoot, "target");
                    const store = openOwnerCoordinationStore({ dbPath: `${homeDir}/owner.sqlite3` });
                    const runtime = createSessionRuntime({ sessionStore: store, ownerProcessKind: "test" });
                    const surfaces = Array.from({ length: 3 }, () => Promise.withResolvers<void>());
                    let presentations = 0;
                    let reviewUrl = "";
                    let rounds = 0;
                    const conversations: ReviewConversation[] = [];
                    let transcript: TranscriptContext | undefined;
                    let agentWorking = false;
                    const agentStarted = Promise.withResolvers<void>();
                    let releaseAgent!: () => void;
                    const agentGate = new Promise<void>((resolve) => {
                        releaseAgent = resolve;
                    });
                    setModelResponseFactories([
                        ...(source === "tool"
                            ? [() => fauxAssistantMessage(fauxToolCall("plan_written", { planName: "target" }))]
                            : []),
                        async (context) => {
                            transcript = context;
                            if (reply === "unreviewable Plan") {
                                const current = await checkoutPlanDocuments.open(projectRoot).load("target");
                                assert(current);
                                await seedPlanState(projectRoot, "target", { status: "implemented" }, current.attrs, {
                                    expectedRevision: current.revision,
                                });
                                throw new Error("The Agent left a Plan that cannot be reviewed.");
                            }
                            if (reply === "Agent error") throw new Error("The planning provider is unavailable.");
                            if (reply === "Escape cancellation") {
                                agentWorking = true;
                                agentStarted.resolve();
                                await agentGate;
                            }
                            return fauxAssistantMessage(
                                fauxText("The boundary is unchanged. No Plan revision is needed."),
                            );
                        },
                    ]);
                    try {
                        const { sessionId } = await runtime.createSession({ cwd: projectRoot });
                        const agent = source === "epic" ? "architect" : "planner";
                        if (source !== "tool") {
                            runtime.setInteractionAdapter(sessionId, {
                                requestInteraction: () => ({ outcome: "canceled" }),
                            });
                            await runtime.requestInteraction(sessionId, {
                                type: "plan_review",
                                prompt: "Seed saved review",
                                _meta: {
                                    planId: initial.attrs.planId,
                                    planName: "target",
                                    planningAgentName: agent,
                                },
                            });
                        }
                        runtime.setInteractionAdapter(sessionId, {
                            async requestInteraction(request, signal) {
                                if (request.type !== "plan_review") return { outcome: "canceled" };
                                const conversation = request._meta?.reviewConversation;
                                assert(conversation);
                                conversations.push(conversation);
                                return await requestLocalReviewInteraction(
                                    {
                                        ...request,
                                        _meta: {
                                            ...request._meta,
                                            onSurfaceReady: (surface: { url: string }) => {
                                                reviewUrl = surface.url;
                                                rounds++;
                                                surfaces[presentations++].resolve();
                                            },
                                        },
                                    },
                                    signal,
                                );
                            },
                        });
                        const running =
                            source === "tool"
                                ? runtime.runPlanningAgent(sessionId, {
                                      agentName: agent,
                                      planName: "target",
                                      triageMeta: initial.attrs,
                                      initialRequest: "Submit the saved Plan for review.",
                                  })
                                : runtime.reopenPlanReview(sessionId);
                        void running.catch(() => {});
                        await waitForReview(surfaces[0].promise, running);
                        assertEquals(rounds, 1);
                        const firstUrl = reviewUrl;
                        const before = await checkoutPlanDocuments.open(projectRoot).load("target");
                        assert(before);
                        await answer(reviewUrl, {
                            approved: false,
                            conversationTurn: true,
                            feedback: "Why this boundary?",
                        });
                        if (reply === "Escape cancellation") {
                            await waitForReview(agentStarted.promise, running);
                            assert(agentWorking, "The planning provider must be working before cancellation");
                            assertEquals(runtime.cancelSession(sessionId).aborted, true);
                            releaseAgent();
                        }
                        if (reply === "Escape cancellation") {
                            await Promise.race([
                                running,
                                new Promise((_, reject) =>
                                    setTimeout(() => reject(new Error("Canceled review reopened")), 3000),
                                ),
                            ]);
                            assertEquals(rounds, 1, "Escape during the Agent turn must not reopen review");
                            assertEquals(await readFile(before.path, "utf8"), before.markdown);
                            return;
                        }
                        if (reply === "unreviewable Plan") {
                            await rejects(
                                Promise.race([
                                    running,
                                    new Promise((_, reject) =>
                                        setTimeout(() => reject(new Error("Re-arm did not settle")), 3000),
                                    ),
                                ]),
                                /cannot be reviewed|not reviewable|status/i,
                            );
                            assertEquals(rounds, 1);
                            const statusUrl = new URL(firstUrl);
                            statusUrl.pathname = "/api/review/conversation";
                            const response = await fetch(statusUrl);
                            assertEquals(response.status, 200);
                            const status = await response.json();
                            assertStringIncludes(status.error, "review");
                            assertEquals(status.revision, conversations[0].revision);
                            return;
                        }
                        await waitForReview(surfaces[1].promise, running);
                        assertEquals(rounds, 2, "An Agent turn without plan_written must leave a live review");
                        assertEquals(reviewUrl, firstUrl);
                        assertEquals(conversations[1], conversations[0]);
                        assertEquals(await readFile(before.path, "utf8"), before.markdown);
                        assertEquals(
                            (await checkoutPlanDocuments.open(projectRoot).load("target"))?.attrs,
                            before.attrs,
                        );
                        if (reply === "Agent error")
                            assertStringIncludes(
                                conversations[1].events.map((event) => event.delta).join(""),
                                "Agent error:",
                            );
                        else if (reply === "text-only reply")
                            assertStringIncludes(
                                conversations[1].events.map((event) => event.delta).join(""),
                                "No Plan revision",
                            );
                        assert(transcript);
                        assertStringIncludes(JSON.stringify(transcript.messages), "Why this boundary?");
                        assertStringIncludes(JSON.stringify(transcript.messages), "When in doubt, revise.");
                        await answer(reviewUrl, { approved: true, approvalAction: "later" });
                        await running;
                        assertEquals(
                            (await checkoutPlanDocuments.open(projectRoot).load("target"))?.attrs.status,
                            source === "epic" ? "ready_for_decomposition" : "ready_for_work",
                        );
                    } finally {
                        releaseAgent();
                        await runtime.closeAllSessions();
                        store.close();
                    }
                },
            );
        });
    }
}

for (const status of ["approved", "ready_for_work", "ready_for_decomposition"] as const) {
    for (const meaningful of [false, true]) {
        test(`plan_written invalidates ${status} after a ${meaningful ? "meaningful" : "whitespace"} canonical byte revision`, async () => {
            await withRuntimeCommandFixture(
                "conversation-revision-",
                async ({ homeDir, projectRoot, setModelMessages }) => {
                    await seedPlan(projectRoot, "target", "# Target\n\n## Context\n\nThe delivery boundary.\n", {
                        classification: status === "ready_for_decomposition" ? "PROJECT" : "PLANNED_CHANGE",
                        status,
                        affectedPaths: [],
                        ...(status === "ready_for_decomposition"
                            ? {}
                            : { executionAgent: "engineer", collaborationRecommendation: "autonomous" }),
                    });
                    const initial = await ensurePlanIdentity(projectRoot, "target");
                    const store = openOwnerCoordinationStore({ dbPath: `${homeDir}/owner.sqlite3` });
                    const runtime = createSessionRuntime({ sessionStore: store, ownerProcessKind: "test" });
                    const surfaces = Array.from({ length: 3 }, () => Promise.withResolvers<void>());
                    let presentations = 0;
                    let reviewUrl = "";
                    try {
                        const { sessionId } = await runtime.createSession({ cwd: projectRoot });
                        const agentName = status === "ready_for_decomposition" ? "architect" : "planner";
                        runtime.setInteractionAdapter(sessionId, {
                            requestInteraction: () => ({ outcome: "canceled" }),
                        });
                        await runtime.requestInteraction(sessionId, {
                            type: "plan_review",
                            prompt: "Review base",
                            _meta: {
                                cwd: projectRoot,
                                planPath: initial.path,
                                planName: "target",
                                planId: initial.attrs.planId,
                                planningAgentName: agentName,
                                triageMeta: initial.attrs,
                            },
                        });
                        const { writeFile } = await import("node:fs/promises");
                        await writeFile(
                            initial.path,
                            initial.markdown.replace(
                                "The delivery boundary.",
                                meaningful ? "A different delivery boundary." : "The delivery\nboundary.",
                            ),
                        );
                        setModelMessages([fauxAssistantMessage(fauxToolCall("plan_written", { planName: "target" }))]);
                        runtime.setInteractionAdapter(sessionId, {
                            async requestInteraction(request, signal) {
                                return await requestLocalReviewInteraction(
                                    {
                                        ...request,
                                        _meta: {
                                            ...request._meta,
                                            onSurfaceReady: (surface: { url: string }) => {
                                                reviewUrl = surface.url;
                                                surfaces[presentations++].resolve();
                                            },
                                        },
                                    },
                                    signal,
                                );
                            },
                        });
                        const running = runtime.runPlanningAgent(sessionId, {
                            agentName,
                            planName: "target",
                            initialRequest: "Present the saved revision.",
                            triageMeta: initial.attrs,
                        });
                        void running.catch(() => {});
                        await waitForReview(surfaces[0].promise, running);
                        assert(reviewUrl);
                        assertEquals(
                            (await checkoutPlanDocuments.open(projectRoot).load("target"))?.attrs.status,
                            "draft",
                        );
                        await answer(reviewUrl, { approved: true, approvalAction: "later" });
                        await running;
                    } finally {
                        await runtime.closeAllSessions();
                        store.close();
                    }
                },
            );
        });
    }
}

test("explicit review cancellation does not run a conversation turn or re-arm", async () => {
    await withRuntimeCommandFixture(
        "conversation-cancel-",
        async ({ homeDir, projectRoot, setModelResponseFactories }) => {
            await seedPlan(projectRoot, "target", "# Target\n\nKeep the scope.\n", {
                classification: "PLANNED_CHANGE",
                status: "ready_for_work",
                executionAgent: "engineer",
                collaborationRecommendation: "autonomous",
                affectedPaths: [],
            });
            let agentTurns = 0;
            setModelResponseFactories([
                () => {
                    agentTurns++;
                    return fauxAssistantMessage(fauxToolCall("plan_written", { planName: "target" }));
                },
                () => {
                    agentTurns++;
                    return fauxAssistantMessage(fauxText("An owner cancellation must not request this reply."));
                },
            ]);
            const store = openOwnerCoordinationStore({ dbPath: `${homeDir}/owner.sqlite3` });
            const runtime = createSessionRuntime({ sessionStore: store, ownerProcessKind: "test" });
            const surfaces = Array.from({ length: 3 }, () => Promise.withResolvers<void>());
            let presentations = 0;
            let rounds = 0;
            let reviewUrl = "";
            const otherInteractions: string[] = [];
            try {
                const { sessionId } = await runtime.createSession({ cwd: projectRoot });
                runtime.setInteractionAdapter(sessionId, {
                    async requestInteraction(request, signal) {
                        if (request.type !== "plan_review") {
                            otherInteractions.push(request.type);
                            return { outcome: "canceled" };
                        }
                        return await requestLocalReviewInteraction(
                            {
                                ...request,
                                _meta: {
                                    ...request._meta,
                                    onSurfaceReady: (surface: { url: string }) => {
                                        reviewUrl = surface.url;
                                        rounds++;
                                        surfaces[presentations++].resolve();
                                    },
                                },
                            },
                            signal,
                        );
                    },
                });
                const running = runtime.runPlanningAgent(sessionId, {
                    agentName: "planner",
                    planName: "target",
                    initialRequest: "Review the Plan.",
                });
                void running.catch(() => {});
                await waitForReview(surfaces[0].promise, running);
                assert(reviewUrl);
                assertEquals(runtime.cancelSession(sessionId).aborted, true);
                const result = await running;
                assertEquals(result.outcome, "canceled");
                assertEquals(agentTurns, 1);
                assertEquals(rounds, 1);
                assertEquals(
                    otherInteractions.every((type) => type === "approval"),
                    true,
                );
                assertEquals(runtime.getSessionSnapshot(sessionId)?.livePlanReview, false);
                assertEquals(
                    (await checkoutPlanDocuments.open(projectRoot).load("target"))?.attrs.status,
                    "ready_for_work",
                );
            } finally {
                await runtime.closeAllSessions();
                store.close();
            }
        },
    );
});

test("saved Sequence conversation re-arms every tab without losing child readiness", async () => {
    await withRuntimeCommandFixture("sequence-conversation-", async ({ homeDir, projectRoot, setModelMessages }) => {
        await seedPlan(projectRoot, "target", "# Target sequence\n", {
            classification: "PROJECT",
            type: "sequence",
            status: "approved",
        });
        await seedPlan(projectRoot, "target/child", "# Child\n\n## Context\n\nKeep this boundary.\n", {
            classification: "PLANNED_CHANGE",
            parentPlan: "target",
            order: 1,
            status: "ready_for_work",
            affectedPaths: [],
            executionAgent: "engineer",
            collaborationRecommendation: "autonomous",
        });
        const initial = await ensurePlanIdentity(projectRoot, "target");
        setModelMessages([fauxAssistantMessage(fauxText("The Sequence and child boundaries are unchanged."))]);
        const store = openOwnerCoordinationStore({ dbPath: `${homeDir}/owner.sqlite3` });
        const runtime = createSessionRuntime({ sessionStore: store, ownerProcessKind: "test" });
        const surfaces = Array.from({ length: 3 }, () => Promise.withResolvers<void>());
        let presentations = 0;
        let rounds = 0;
        let reviewUrl = "";
        let documents: Array<{ planId: string; plan: string }> = [];
        try {
            const { sessionId } = await runtime.createSession({ cwd: projectRoot });
            runtime.setInteractionAdapter(sessionId, { requestInteraction: () => ({ outcome: "canceled" }) });
            await runtime.requestInteraction(sessionId, {
                type: "plan_review",
                prompt: "Saved Sequence",
                _meta: {
                    planName: "target",
                    planId: initial.attrs.planId,
                    planningAgentName: "architect",
                },
            });
            runtime.setInteractionAdapter(sessionId, {
                async requestInteraction(request, signal) {
                    documents = request._meta?.sequenceDocuments as typeof documents;
                    return await requestLocalReviewInteraction(
                        {
                            ...request,
                            _meta: {
                                ...request._meta,
                                onSurfaceReady: (surface: { url: string }) => {
                                    reviewUrl = surface.url;
                                    rounds++;
                                    surfaces[presentations++].resolve();
                                },
                            },
                        },
                        signal,
                    );
                },
            });
            const running = runtime.reopenPlanReview(sessionId);
            void running.catch(() => {});
            await waitForReview(surfaces[0].promise, running);
            assertEquals(rounds, 1);
            const firstUrl = reviewUrl;
            const before = await Promise.all(
                ["target", "target/child"].map((name) => checkoutPlanDocuments.open(projectRoot).load(name)),
            );
            await answer(reviewUrl, {
                approved: false,
                conversationTurn: true,
                feedback: "Why these boundaries?",
                documents,
            });
            await waitForReview(surfaces[1].promise, running);
            assertEquals(rounds, 2);
            assertEquals(reviewUrl, firstUrl);
            assertEquals(documents.length, 2);
            for (const plan of before) {
                assert(plan);
                assertEquals(await readFile(plan.path, "utf8"), plan.markdown);
                assertEquals(
                    (await checkoutPlanDocuments.open(projectRoot).load(plan === before[0] ? "target" : "target/child"))
                        ?.attrs.status,
                    plan.attrs.status,
                );
            }
            await answer(reviewUrl, { approved: true, approvalAction: "later", documents });
            await running;
            assertEquals(
                (await checkoutPlanDocuments.open(projectRoot).load("target/child"))?.attrs.status,
                "ready_for_work",
            );
            assertEquals(
                (await checkoutPlanDocuments.open(projectRoot).load("target"))?.attrs.status,
                "ready_for_work",
            );
        } finally {
            await runtime.closeAllSessions();
            store.close();
        }
    });
});

test("Approve and Run after a reply-only tool turn starts execution through the re-armed review", async () => {
    await withRuntimeCommandFixture("conversation-run-", async ({ homeDir, projectRoot, setModelMessages }) => {
        await seedPlan(projectRoot, "target", "# Target\n\n## Context\n\nImplement the saved scope.\n", {
            classification: "PLANNED_CHANGE",
            status: "draft",
            affectedPaths: [],
            executionAgent: "engineer",
            collaborationRecommendation: "autonomous",
        });
        setModelMessages([
            fauxAssistantMessage(fauxToolCall("plan_written", { planName: "target" })),
            fauxAssistantMessage(fauxText("The scope remains unchanged.")),
            fauxAssistantMessage(fauxToolCall("task_completed", { message: "Implementation complete." })),
        ]);
        const store = openOwnerCoordinationStore({ dbPath: `${homeDir}/owner.sqlite3` });
        const runtime = createSessionRuntime({ sessionStore: store, ownerProcessKind: "test" });
        const surfaces = Array.from({ length: 3 }, () => Promise.withResolvers<void>());
        let presentations = 0;
        let url = "";
        let rounds = 0;
        try {
            const { sessionId } = await runtime.createSession({ cwd: projectRoot });
            runtime.setInteractionAdapter(sessionId, {
                async requestInteraction(request, signal) {
                    if (request.type === "select") return { outcome: "selected", value: "proceed" };
                    if (request.type !== "plan_review") return { outcome: "canceled" };
                    return await requestLocalReviewInteraction(
                        {
                            ...request,
                            _meta: {
                                ...request._meta,
                                onSurfaceReady: (surface: { url: string }) => {
                                    url = surface.url;
                                    rounds++;
                                    surfaces[presentations++].resolve();
                                },
                            },
                        },
                        signal,
                    );
                },
            });
            const running = runtime.runPlanningAgent(sessionId, {
                agentName: "planner",
                planName: "target",
                initialRequest: "Review the Plan.",
            });
            void running.catch(() => {});
            await waitForReview(surfaces[0].promise, running);
            assertEquals(rounds, 1);
            await answer(url, { approved: false, conversationTurn: true, feedback: "Explain the scope." });
            await waitForReview(surfaces[1].promise, running);
            assertEquals(rounds, 2);
            await answer(url, {
                approved: true,
                approvalAction: "run",
                executionAgent: "engineer",
                collaborationRecommendation: "autonomous",
            });
            const outcome = await Promise.race([
                running,
                new Promise<never>((_, reject) => {
                    const timer = setTimeout(
                        () => reject(new Error("Re-armed approval did not hand off execution.")),
                        10000,
                    );
                    void running.finally(() => clearTimeout(timer)).catch(() => {});
                }),
            ]);
            assertEquals(outcome.outcome, "approved_execute");
            assertEquals(
                (await checkoutPlanDocuments.open(projectRoot).load("target"))?.attrs.status,
                "ready_for_work",
            );
            const { loadPlanActionEvidence } = await import("@runwield/plans/workflow-observations");
            const approved = await checkoutPlanDocuments.open(projectRoot).load("target");
            assert(approved?.attrs.planId);
            const evidence = await loadPlanActionEvidence(projectRoot, approved.attrs.planId);
            assertEquals(evidence.kind, "success");
            if (evidence.kind !== "success") throw new Error(evidence.message);
            await runtime.executePlan(sessionId, {
                planName: "target",
                triageMeta: outcome.triageMeta,
                approvalEvidence: evidence.evidence,
            });
            const saved = await checkoutPlanDocuments.open(projectRoot).load("target");
            assert(saved);
            assertEquals(saved.attrs.executionMode, "non_git_in_place");
            assert(["in_progress", "implemented", "failed", "ready_for_work"].includes(saved.attrs.status));
            assertEquals(saved.attrs.status !== "draft", true);
        } finally {
            await runtime.closeAllSessions();
            store.close();
        }
    });
});

test("direct conversation revision defers Approve and Run until the review writer releases", async () => {
    await withRuntimeCommandFixture(
        "direct-conversation-run-",
        async ({ homeDir, projectRoot, setModelResponseFactories }) => {
            await seedPlan(projectRoot, "target", "# Target\n\n## Context\n\nOriginal scope.\n", {
                classification: "PLANNED_CHANGE",
                status: "ready_for_work",
                affectedPaths: [],
                executionAgent: "engineer",
                collaborationRecommendation: "autonomous",
            });
            const initial = await ensurePlanIdentity(projectRoot, "target");
            setModelResponseFactories([
                async () => {
                    const { writeFile } = await import("node:fs/promises");
                    const current = await checkoutPlanDocuments.open(projectRoot).load("target");
                    assert(current);
                    await writeFile(current.path, current.markdown.replace("Original scope.", "The revised scope."));
                    return fauxAssistantMessage(fauxToolCall("plan_written", { planName: "target" }));
                },
                () => fauxAssistantMessage(fauxToolCall("task_completed", { message: "Implementation complete." })),
            ]);
            const store = openOwnerCoordinationStore({ dbPath: `${homeDir}/owner.sqlite3` });
            const runtime = createSessionRuntime({ sessionStore: store, ownerProcessKind: "test" });
            const surfaces = Array.from({ length: 3 }, () => Promise.withResolvers<void>());
            let presentations = 0;
            let url = "";
            let rounds = 0;
            try {
                const { sessionId } = await runtime.createSession({ cwd: projectRoot });
                runtime.setInteractionAdapter(sessionId, { requestInteraction: () => ({ outcome: "canceled" }) });
                await runtime.requestInteraction(sessionId, {
                    type: "plan_review",
                    prompt: "Saved review",
                    _meta: {
                        planName: "target",
                        planId: initial.attrs.planId,
                        planningAgentName: "planner",
                    },
                });
                runtime.setInteractionAdapter(sessionId, {
                    async requestInteraction(request, signal) {
                        if (request.type === "select") return { outcome: "selected", value: "proceed" };
                        if (request.type !== "plan_review") return { outcome: "canceled" };
                        return await requestLocalReviewInteraction(
                            {
                                ...request,
                                _meta: {
                                    ...request._meta,
                                    onSurfaceReady: (surface: { url: string }) => {
                                        url = surface.url;
                                        rounds++;
                                        surfaces[presentations++].resolve();
                                    },
                                },
                            },
                            signal,
                        );
                    },
                });
                const running = runtime.reopenPlanReview(sessionId);
                void running.catch(() => {});
                await waitForReview(surfaces[0].promise, running);
                assertEquals(rounds, 1);
                const firstUrl = url;
                const firstTab = await readReviewPagePayload(url);
                await answer(url, { approved: false, conversationTurn: true, feedback: "Change the scope." });
                await waitForReview(surfaces[1].promise, running);
                assertEquals(rounds, 2);
                assertEquals(url, firstUrl);
                const staleApproval = new URL(firstUrl);
                staleApproval.pathname = "/api/review/decision";
                const rejected = await fetch(staleApproval, {
                    method: "POST",
                    headers: { "content-type": "application/json" },
                    body: JSON.stringify({
                        approved: true,
                        approvalAction: "later",
                        documentRevision: firstTab.documentRevision,
                    }),
                });
                assertEquals(rejected.status, 409, await rejected.text());
                const secondTab = await readReviewPagePayload(url);
                assert(secondTab.documentRevision !== firstTab.documentRevision);
                assertStringIncludes(secondTab.plan, "The revised scope.");
                assertEquals((await checkoutPlanDocuments.open(projectRoot).load("target"))?.attrs.status, "draft");
                await answer(url, {
                    approved: true,
                    approvalAction: "run",
                    executionAgent: "engineer",
                    collaborationRecommendation: "autonomous",
                });
                const result = await running;
                assertEquals(result.kind, "complete");
                assertEquals(
                    await fetch(firstUrl).then(
                        (page) => page.ok,
                        () => false,
                    ),
                    false,
                );
                assertEquals(
                    (await checkoutPlanDocuments.open(projectRoot).load("target"))?.attrs.executionMode,
                    "non_git_in_place",
                );
            } finally {
                await runtime.closeAllSessions();
                store.close();
            }
        },
    );
});

test("a ready Sequence child revision presents one draft snapshot and accepts chat and approval", async () => {
    await withRuntimeCommandFixture(
        "sequence-revision-conversation-",
        async ({ homeDir, projectRoot, setModelResponseFactories }) => {
            await seedPlan(projectRoot, "target", "# Target sequence\n", {
                classification: "PROJECT",
                type: "sequence",
                status: "approved",
            });
            await seedPlan(projectRoot, "target/child", "# Child\n\n## Context\n\nOriginal boundary.\n", {
                classification: "PLANNED_CHANGE",
                parentPlan: "target",
                order: 1,
                status: "ready_for_work",
                affectedPaths: [],
                executionAgent: "engineer",
                collaborationRecommendation: "autonomous",
            });
            const initial = await ensurePlanIdentity(projectRoot, "target");
            setModelResponseFactories([
                async () => {
                    const child = await checkoutPlanDocuments.open(projectRoot).load("target/child");
                    assert(child);
                    await writeFile(
                        child.path,
                        child.markdown.replace("Original boundary.", "The revised delivery boundary."),
                    );
                    return fauxAssistantMessage(fauxToolCall("plan_written", { planName: "target" }));
                },
                () => fauxAssistantMessage(fauxText("The revised boundary covers the requested scope.")),
            ]);
            const store = openOwnerCoordinationStore({ dbPath: `${homeDir}/owner.sqlite3` });
            const runtime = createSessionRuntime({ sessionStore: store, ownerProcessKind: "test" });
            const surfaces = Array.from({ length: 3 }, () => Promise.withResolvers<void>());
            let presentations = 0;
            let rounds = 0;
            let reviewUrl = "";
            let documents: SequenceReviewDocument[] = [];
            try {
                const { sessionId } = await runtime.createSession({ cwd: projectRoot });
                runtime.setInteractionAdapter(sessionId, { requestInteraction: () => ({ outcome: "canceled" }) });
                await runtime.requestInteraction(sessionId, {
                    type: "plan_review",
                    prompt: "Saved Sequence",
                    _meta: { planName: "target", planId: initial.attrs.planId, planningAgentName: "architect" },
                });
                runtime.setInteractionAdapter(sessionId, {
                    async requestInteraction(request, signal) {
                        assertEquals(request.type, "plan_review");
                        documents = request._meta?.sequenceDocuments as SequenceReviewDocument[];
                        return await requestLocalReviewInteraction(
                            {
                                ...request,
                                _meta: {
                                    ...request._meta,
                                    onSurfaceReady: (surface: { url: string }) => {
                                        reviewUrl = surface.url;
                                        rounds++;
                                        surfaces[presentations++].resolve();
                                    },
                                },
                            },
                            signal,
                        );
                    },
                });
                const running = runtime.reopenPlanReview(sessionId);
                void running.catch(() => {});
                await waitForReview(surfaces[0].promise, running);
                assertEquals(rounds, 1);
                await answer(reviewUrl, {
                    approved: false,
                    conversationTurn: true,
                    feedback: "Revise the child's delivery boundary.",
                    documents,
                });
                await waitForReview(surfaces[1].promise, running);
                assertEquals(rounds, 2);
                const child = documents.find((document) => document.planName === "target/child");
                assert(child);
                const saved = await checkoutPlanDocuments.open(projectRoot).load("target/child");
                assert(saved);
                assertEquals(child.frontmatter.status, "draft");
                assertEquals(parsePlanFrontMatter(child.plan).attrs.status, "draft");
                assertEquals(child.plan, planDocumentMarkdown(saved.markdown));
                assertEquals(child.revision, saved.revision);
                assertStringIncludes(child.plan, "The revised delivery boundary.");
                assertEquals(child.planVersions?.at(-1)?.plan, child.plan);
                await answer(reviewUrl, {
                    approved: false,
                    conversationTurn: true,
                    feedback: "Does this cover the requested scope?",
                    documents,
                });
                await waitForReview(surfaces[2].promise, running);
                assertEquals(rounds, 3);
                await answer(reviewUrl, { approved: true, approvalAction: "later", documents });
                await running;
                for (const name of ["target", "target/child"]) {
                    assertEquals(
                        (await checkoutPlanDocuments.open(projectRoot).load(name))?.attrs.status,
                        "ready_for_work",
                    );
                }
            } finally {
                await runtime.closeAllSessions();
                store.close();
            }
        },
    );
});
