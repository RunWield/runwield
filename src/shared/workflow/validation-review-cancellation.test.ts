import { checkoutPlanDocuments } from "@runwield/plans/checkout-plan-documents";
import { openCheckoutWorkflow } from "@runwield/workflow/checkout";
import { recordPlanEvent, seedPlanState, seedPlan } from "../testing/plan-state-fixture.ts";
import { checkoutPlanAccess } from "@runwield/plans/checkout-access";

import { startActiveExecutionWorkflow, createExecutionStartPorts } from "./execution-start.ts";
import { test } from "node:test";
import { assertEquals, assertExists, assertStringIncludes } from "../../testing/assertions.ts";

import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai";
import { defineGitFixture } from "../git-test-fixture.ts";
import { createGitPort } from "@runwield/project-runtime/git-port";
import { SessionHost } from "@runwield/session-runtime/host";
import { InteractiveSessionRuntime as SessionRuntime } from "@runwield/session-runtime/services";
import { executeWorkflowTestTools } from "../../testing/workflow-agent-tools.ts";
import type { RuntimeValidationProgress } from "@runwield/session-runtime/events";
import { createTuiInteractionAdapter } from "../../ui/tui/runtime-interaction-adapter.ts";
import { readDeliveryEvidence } from "@runwield/workflow/delivery-evidence";
import {
    attachRecorder,
    git,
    runValidationLoop,
    makeUi,
    makeValidationProjectRoot,
    NO_ISOLATED_AGENT_PORT,
    runValidationPhase,
} from "./validation-test-helpers.ts";

interface ReviewProgressObservation {
    type: string;
    validationProgress?: RuntimeValidationProgress;
}

for (const response of [
    { outcome: "canceled", message: "Interaction canceled." },
    {
        outcome: "selected",
        _meta: {
            canceled: true,
            approved: true,
            feedback: "Unsubmitted draft",
            images: [{ base64: "ZHJhZnQ=", mimeType: "image/png" }],
            conversationTurn: true,
        },
    },
    { outcome: "selected", _meta: { exit: true, feedback: "Unsubmitted draft", annotations: [{ text: "draft" }] } },
] as const) {
    test(`Code Review cancellation preserves pending work despite stale decision data: ${JSON.stringify(response)}`, async () => {
        const projectRoot = await makeValidationProjectRoot("p", {
            classification: "QUICK_FIX",
            status: "reviewed",
            humanReviewMode: "always",
            humanReviewDecision: null,
        });
        const host = new SessionHost();
        const session = attachRecorder(host.createSession({ cwd: projectRoot }), makeUi());
        try {
            const plan = await checkoutPlanDocuments.open(projectRoot).load("p");
            assertExists(plan);
            session.setActiveExecutionWorkflow({
                planName: "p",
                triageMeta: plan.attrs,
                executionAgent: "engineer",
                projectRoot,
                executionCwd: projectRoot,
                nonGitInPlace: true,
            });
            session.setInteractionAdapter({
                requestInteraction: (request) =>
                    Promise.resolve(
                        request.type === "code_review" ? response : { outcome: "selected" as const, value: "stop" },
                    ),
            });
            const result = await runValidationPhase({
                hostedSession: session,
                planName: "p",
                planContent: plan.body,
                triageMeta: plan.attrs,
                semanticReviewPort: NO_ISOLATED_AGENT_PORT,
            });
            assertEquals(result.kind, "paused");
            const saved = await checkoutPlanDocuments.open(projectRoot).load("p");
            assertEquals(saved?.attrs.status, "reviewed");
            assertEquals(saved?.attrs.humanReviewDecision, null);
            const evidence = await readDeliveryEvidence(projectRoot, "p", "in-place");
            assertEquals(
                evidence.filter((entry) => entry.kind === "human" || entry.kind === "human-revision"),
                [],
            );
        } finally {
            session.dispose();
        }
    });
}

test("real broker cancellation twice preserves review for a fresh Session and HTTP approval", async () => {
    const projectRoot = await makeValidationProjectRoot("p", {
        classification: "QUICK_FIX",
        status: "reviewed",
        humanReviewMode: "always",
        humanReviewDecision: null,
    });
    const urls: string[] = [];
    for (let round = 0; round < 3; round++) {
        const ui = makeUi();
        const host = new SessionHost();
        const session = attachRecorder(host.createSession({ cwd: projectRoot }), ui);
        const runtime = new SessionRuntime({
            sessionHost: host,
            sessionStore: null,
            ownerProcessKind: "test",
            ownerInstanceId: crypto.randomUUID(),
        });
        const plan = await checkoutPlanDocuments.open(projectRoot).load("p");
        assertExists(plan);
        session.setActiveExecutionWorkflow({
            planName: "p",
            triageMeta: plan.attrs,
            executionAgent: "engineer",
            projectRoot,
            executionCwd: projectRoot,
            nonGitInPlace: true,
        });
        const events: Array<{ type: string; outcome?: string; message?: string }> = [];
        const unsubscribe = session.subscribeRuntimeEvents((event) => {
            events.push({
                type: event.type,
                message: "message" in event && typeof event.message === "string" ? event.message : undefined,
            });
        });
        const opened = Promise.withResolvers<string>();
        const adapter = createTuiInteractionAdapter(ui, {
            browser: {
                open: (url) => {
                    opened.resolve(url);
                    return Promise.resolve(false);
                },
            },
        });
        session.setInteractionAdapter(adapter);
        const phase = runValidationPhase({
            hostedSession: session,
            planName: "p",
            planContent: plan.body,
            triageMeta: plan.attrs,
            semanticReviewPort: NO_ISOLATED_AGENT_PORT,
        });
        const url = await opened.promise;
        urls.push(url);
        const parsed = new URL(url);
        const token = parsed.searchParams.get("token") || "";
        const live = await fetch(new URL(`/api/review/conversation?token=${token}`, parsed.origin));
        assertEquals(live.status, 200, "the reopened link must serve the real review surface");
        const { reviewRevision } = await live.json();
        assertEquals(runtime.getSessionSnapshot(session.id)?.workflowContext?.liveReviewUrl, url);
        assertStringIncludes(ui.toolOutputs.join("\n"), `Review Code: \x1b]8;;${url}`);
        if (round < 2) {
            assertEquals(session.cancelActiveInteractions(), true);
            assertEquals(runtime.getSessionSnapshot(session.id)?.workflowContext?.liveReviewUrl, undefined);
        } else {
            const approved = await fetch(new URL(`/api/review/decision?token=${token}`, parsed.origin), {
                method: "POST",
                headers: { "content-type": "application/json", "x-runwield-review-token": token },
                body: JSON.stringify({ approved: true, reviewRevision }),
            });
            assertEquals(approved.ok, true);
            await approved.text();
        }
        const result = await phase;
        assertEquals(runtime.getSessionSnapshot(session.id)?.workflowContext?.liveReviewUrl, undefined);
        assertEquals(runtime.getSessionSnapshot(session.id)?.workflowContext?.liveCodeReview, false);
        unsubscribe();
        await runtime.closeSession(session.id);
        const saved = await checkoutPlanDocuments.open(projectRoot).load("p");
        assertExists(saved);
        assertEquals(saved.attrs.status, "reviewed");
        const evidence = await readDeliveryEvidence(projectRoot, "p", "in-place");
        assertEquals(evidence.filter((entry) => entry.kind === "human-revision").length, 0);
        if (round < 2) {
            assertEquals(saved.attrs.humanReviewDecision, null);
            assertEquals(evidence.filter((entry) => entry.kind === "human").length, 0);
            assertEquals(
                events.some(
                    (event) => event.type === "interaction_canceled" && event.message === "Interaction canceled.",
                ),
                true,
            );
            assertStringIncludes(result.reason || "", "pending");
        } else {
            assertEquals(saved.attrs.humanReviewDecision, "approved");
            assertEquals(
                evidence.filter((entry) => entry.kind === "human").map((entry) => entry.outcome),
                ["Approved"],
            );
        }
    }
    assertEquals(new Set(urls).size, 3, "resume must present each current live URL");
});

const reopenFixture = defineGitFixture(async (root) => {
    await writeFile(join(root, "label.ts"), "export const label = 'base';\n");
    await git(root, ["add", "."]);
    await git(root, ["commit", "-m", "review reopen fixture"]);
});

// Bound each observable handoff, rather than charging Git setup, conversation,
// validation and publication against one shared deadline. A timeout names the stalled step.
async function awaitReviewStep<T>(name: string, pending: Promise<T>, timeoutMs = 10_000): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
        return await Promise.race([
            pending,
            new Promise<never>((_, reject) => {
                timer = setTimeout(
                    () => reject(new Error(`Code Review stalled at ${name} after ${timeoutMs}ms`)),
                    timeoutMs,
                );
            }),
        ]);
    } finally {
        clearTimeout(timer);
    }
}

for (const revise of [false, true]) {
    test(
        `Code Review reopen projects the same live URL through ${revise ? "revision and CI" : "conversation"} until approval`,
        { timeout: 120_000 },
        async () => {
            const projectRoot = await awaitReviewStep("fixture checkout", reopenFixture.checkout());
            await seedPlan(projectRoot, "p", "# Review reopen\n\nKeep the exported label.", {
                classification: "PLANNED_CHANGE",
                status: "draft",
            });
            const execution = await checkoutPlanAccess.withWorkflow(projectRoot, "p", async () => {
                await recordPlanEvent({
                    cwd: projectRoot,
                    planName: "p",
                    event: "review_approved",
                    currentStatus: "draft",
                });
                await recordPlanEvent({
                    cwd: projectRoot,
                    planName: "p",
                    event: "readiness_passed",
                    currentStatus: "approved",
                });
                const ready = await checkoutPlanDocuments.open(projectRoot).load("p");
                assertExists(ready);
                const active = await startActiveExecutionWorkflow({
                    cwd: projectRoot,
                    planName: "p",
                    currentStatus: "ready_for_work",
                    triageMeta: ready.attrs,
                    ports: createExecutionStartPorts(),
                });
                assertExists(active.executionCwd);
                await writeFile(join(active.executionCwd, "label.ts"), "export const label = 'first';\n");
                await (
                    await (
                        await openCheckoutWorkflow({ cwd: projectRoot, planName: "p" })
                    ).resumeAttempt({
                        attemptId: active.packageAttemptId || active.worktreeId,
                    })
                ).acceptCompletion({});
                await recordPlanEvent({
                    cwd: projectRoot,
                    planName: "p",
                    event: "mechanical_validation_passed",
                    currentStatus: "implemented",
                });
                await recordPlanEvent({
                    cwd: projectRoot,
                    planName: "p",
                    event: "semantic_review_passed",
                    currentStatus: "implemented",
                });
                await seedPlanState(projectRoot, "p", { humanReviewMode: "always", humanReviewDecision: null });
                return active;
            });
            assertExists(execution.executionCwd);
            const plan = await checkoutPlanDocuments.open(projectRoot).load("p");
            assertExists(plan);
            const host = new SessionHost();
            const session = attachRecorder(host.createSession({ cwd: projectRoot }), makeUi());
            const runtime = new SessionRuntime({
                sessionHost: host,
                sessionStore: null,
                ownerProcessKind: "test",
                ownerInstanceId: crypto.randomUUID(),
            });
            session.setActiveExecutionWorkflow({ ...execution, triageMeta: plan.attrs });
            const opened = [Promise.withResolvers<string>(), Promise.withResolvers<string>()];
            const agentStarted = Promise.withResolvers<void>();
            const revisionCiRequested = Promise.withResolvers<void>();
            const revisionCiPassed = Promise.withResolvers<void>();
            const releaseAgent = Promise.withResolvers<void>();
            let rounds = 0;
            let ciRuns = 0;
            const ui = makeUi();
            let browserUrl = "";
            const unsubscribe = session.subscribeRuntimeEvents((event: ReviewProgressObservation) => {
                if (
                    ciRuns > 0 &&
                    event.type === "system_status" &&
                    event.validationProgress?.stage === "cycle" &&
                    event.validationProgress.checks.ci === "passed"
                ) {
                    revisionCiPassed.resolve();
                }
                if (
                    event.type === "system_status" &&
                    event.validationProgress?.stage === "human_review" &&
                    event.validationProgress.checks.humanReview === "running" &&
                    browserUrl
                ) {
                    opened[rounds++]?.resolve(browserUrl);
                }
            });
            session.setInteractionAdapter(
                createTuiInteractionAdapter(ui, {
                    browser: {
                        open: (url) => {
                            browserUrl = url;
                            return Promise.resolve(false);
                        },
                    },
                }),
            );
            const snapshot = () => runtime.getSessionSnapshot(session.id)?.workflowContext;
            const running = runValidationLoop({
                hostedSession: session,
                planName: "p",
                planContent: plan.body,
                triageMeta: plan.attrs,
                git: createGitPort(),
                localCI: {
                    run: () => {
                        ciRuns++;
                        revisionCiRequested.resolve();
                        assertEquals(snapshot()?.liveReviewUrl, firstUrl, "CI must retain the review link");
                        return Promise.resolve({ kind: "completed" as const, exitCode: 0, output: "ok" });
                    },
                },
                semanticReviewPort: {
                    runIsolatedAgentSession: async (options) => {
                        agentStarted.resolve();
                        await releaseAgent.promise;
                        if (revise) {
                            await writeFile(
                                join(execution.executionCwd!, "label.ts"),
                                "export const label = 'revised';\n",
                            );
                            await executeWorkflowTestTools(options, [
                                { name: "task_completed", arguments: { message: "Updated the label." } },
                            ]);
                            return [];
                        }
                        return [fauxAssistantMessage(fauxText("The label identifies this fixture."))];
                    },
                },
            });
            let firstUrl = "";
            try {
                firstUrl = await awaitReviewStep("initial review ready", opened[0]!.promise);
                assertEquals(snapshot()?.liveReviewUrl, firstUrl, "Open Code Review must have the real ready URL");
                assertEquals(snapshot()?.liveCodeReview, true);
                const parsed = new URL(firstUrl);
                const token = parsed.searchParams.get("token")!;
                const respond = async (approved: boolean) => {
                    const statusResponse = await fetch(
                        new URL(`/api/review/conversation?token=${token}`, parsed.origin),
                    );
                    assertEquals(statusResponse.status, 200);
                    const { reviewRevision } = await statusResponse.json();
                    const response = await fetch(
                        new URL(`/api/review/${approved ? "decision" : "deny"}?token=${token}`, parsed.origin),
                        {
                            method: "POST",
                            headers: { "content-type": "application/json", "x-runwield-review-token": token },
                            body: JSON.stringify(
                                approved
                                    ? { approved: true, reviewRevision }
                                    : {
                                          approved: false,
                                          reviewRevision,
                                          conversationTurn: true,
                                          feedback: revise ? "Change the label." : "Why this label?",
                                      },
                            ),
                        },
                    );
                    assertEquals(response.status, 200, await response.text());
                };
                await awaitReviewStep("conversation request", respond(false));
                await awaitReviewStep("conversation agent", agentStarted.promise);
                assertEquals(session.getActiveInteractions().size, 0, "the Agent turn runs between review requests");
                assertEquals(snapshot()?.liveReviewUrl, firstUrl, "the conversation must retain the reopen URL");
                assertEquals(snapshot()?.liveCodeReview, true);
                releaseAgent.resolve();
                if (revise) {
                    await awaitReviewStep("revision CI requested", revisionCiRequested.promise);
                    await awaitReviewStep("revision CI passed", revisionCiPassed.promise);
                }
                assertEquals(
                    await awaitReviewStep("review reopened", opened[1]!.promise, 30_000),
                    firstUrl,
                    "the real browser surface must reuse its URL",
                );
                assertEquals(snapshot()?.liveReviewUrl, firstUrl, "the revised review must still be reopenable");
                await awaitReviewStep("approval", respond(true));
                const result = await awaitReviewStep("verified publication", running, 30_000);
                assertEquals(result.kind, "verified", JSON.stringify(result));
                assertEquals(ciRuns, revise ? 1 : 0);
                assertEquals(snapshot()?.liveReviewUrl, undefined, "approval must remove the live URL");
                assertEquals(snapshot()?.liveCodeReview, false);
            } finally {
                // A failed assertion must also cancel any review that the gated Agent has yet to rearm.
                session.setInteractionAdapter({ requestInteraction: () => ({ outcome: "canceled" }) });
                releaseAgent.resolve();
                session.cancelActiveInteractions();
                await awaitReviewStep("canceled workflow cleanup", running, 30_000);
                unsubscribe();
                await runtime.closeSession(session.id);
            }
        },
    );
}
