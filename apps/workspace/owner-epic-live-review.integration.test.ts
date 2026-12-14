// @ts-nocheck: Owner-service result records have implicit types.
import { checkoutPlanDocuments } from "@runwield/plans/checkout-plan-documents";
import { seedPlan } from "../../test-support/integration/plans/testing/plan-state-fixture.ts";
import { test } from "node:test";
import { ok as assert } from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { assertEquals, assertExists, assertStringIncludes } from "../../test-support/assertions.ts";
import { fauxAssistantMessage, fauxText, fauxToolCall, type Message } from "@earendil-works/pi-ai";
import { withRuntimeCommandFixture } from "../cli/cmd/testing/runtime-command-fixture.ts";

import { openOwnerCoordinationStore } from "@runwield/owner-coordination";
import { createInteractiveSessionRuntime as createSessionRuntime } from "@runwield/session-runtime/services";
import { createOwnerWorkspaceApp } from "./server.ts";

const origin = "http://127.0.0.1:8787";

test("owner Workspace approves an Architect’s live revised Epic and sends its image to Slicer", async () => {
    await withRuntimeCommandFixture("owner-epic-live-review-", async ({ projectRoot, setModelResponseFactories }) => {
        const store = openOwnerCoordinationStore();
        const project = store.projects.register({ root: projectRoot, displayName: "Epic Project" });
        const runtime = createSessionRuntime({ sessionStore: store });
        let ownerApp;
        let operationId;
        try {
            await seedPlan(projectRoot, "epic-review", "# Epic review\n\nFirst architecture proposal.\n", {
                planId: "epic-review-id",
                classification: "PROJECT",
                type: "epic",
                complexity: "HIGH",
                summary: "Epic architecture",
                status: "ready_for_work",
                humanReviewMode: "ask",
            });
            const { sessionId } = await runtime.createSession({ cwd: projectRoot, agentName: "architect" });
            await runtime.recordPlanAssociation(sessionId, {
                planId: "epic-review-id",
                planName: "epic-review",
                purpose: "planning",
            });
            const managed = runtime.getSessionSnapshot(sessionId)?.managed;
            assertExists(managed);
            await runtime.closeAllSessionsWhenIdle();

            const pairing = store.createPairingRequest({ codeFactory: () => "EPI123", proofFactory: () => "proof" });
            store.approvePairingRequest(pairing.code);
            const device = store.claimPairingRequest(pairing.proof, {
                credentialFactory: () => "epic-device-secret",
                csrfFactory: () => "epic-csrf-secret",
            });
            ownerApp = createOwnerWorkspaceApp({ mode: "owner", publicOrigin: origin, store });
            const app = ownerApp.handler();
            const cookie = `rw_owner_device=${encodeURIComponent(device.credential)}; rw_owner_csrf=epic-csrf-secret`;
            const headers = {
                origin,
                cookie,
                "x-runwield-csrf": "epic-csrf-secret",
                "content-type": "application/json",
            };
            const sessionBase = `${origin}/api/owner/projects/${project.projectId}/sessions/${managed.runwieldSessionId}`;
            const post = (url, body) => app(new Request(url, { method: "POST", headers, body: JSON.stringify(body) }));
            const live = () => app(new Request(`${sessionBase}/live`, { headers: { cookie } }));
            const readReviewPageRevision = async (review, text: string) => {
                const reference = JSON.stringify(review.request.planReview);
                for (const privateField of ["reviewedSource", "displayedVersion", "packageInput"]) {
                    assert(!reference.includes(`"${privateField}"`));
                }
                const response = await app(
                    new Request(`${origin}${review.request.reviewUrl}`, { headers: { cookie } }),
                );
                assertEquals(response.status, 200);
                const html = await response.text();
                assertStringIncludes(html, text);
                assertStringIncludes(html, "interactionAnswerUrl");
                const revision = html
                    .replaceAll("&quot;", '"')
                    .match(/"documentRevision"\s*:\s*(?:\[0,\s*)?"([a-f0-9]{64})"/)?.[1];
                assertExists(revision);
                return revision;
            };

            const generation = store.inspectSessionActivation(managed.runwieldSessionId).generation?.generation;
            let modelTurns = 0;
            let feedbackToolText = "";
            const reviseArchitecture = async () => {
                modelTurns++;
                const current = await checkoutPlanDocuments.open(projectRoot).load("epic-review");
                assertExists(current);
                await seedPlan(
                    projectRoot,
                    "epic-review",
                    "# Epic review\n\nRevised architecture proposal.\n",
                    current.attrs,
                    {
                        expectedRevision: current.revision,
                    },
                );
                return fauxAssistantMessage(fauxToolCall("plan_written", { planName: "epic-review" }));
            };
            const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
            const imagePath = join(projectRoot, "decomposition-review.png");
            await writeFile(imagePath, Buffer.from(png, "base64"));
            const slicerTurns: Extract<Message, { role: "user" }>[] = [];
            setModelResponseFactories([
                reviseArchitecture,
                async ({ messages }) => {
                    modelTurns++;
                    const reply = messages.findLast(
                        (message) => message.role === "toolResult" && message.toolName === "plan_written",
                    );
                    assertExists(reply);
                    feedbackToolText = reply.content.map((part) => (part.type === "text" ? part.text : "")).join("\n");
                    const expectedRevision = feedbackToolText.match(/`expectedRevision: "([a-f0-9]{64})"`/)?.[1];
                    const current = await checkoutPlanDocuments.open(projectRoot).load("epic-review");
                    assertExists(current);
                    assertStringIncludes(current.markdown, "Keep this browser edit.");
                    return fauxAssistantMessage(
                        fauxToolCall("plan_written", {
                            planName: "epic-review",
                            contextMarkdown: current.markdown.replace(
                                "Revised architecture proposal.",
                                "Revised architecture proposal round 2.",
                            ),
                            expectedRevision,
                        }),
                    );
                },
                ({ messages }) => {
                    const turn = messages.findLast((message) => message.role === "user");
                    if (turn) slicerTurns.push(turn);
                    return fauxAssistantMessage(fauxText("Reviewed the Epic evidence."));
                },
            ]);
            // Start the route while observing its live review. The route waits for the review URL.
            const opening = post(`${sessionBase}/plan-workflow`, {
                action: "review_plan",
                planId: "epic-review-id",
                requestId: crypto.randomUUID(),
                expectedGeneration: generation,
            });
            let firstLiveResponse;
            for (let i = 0; i < 500; i++) {
                firstLiveResponse = await live();
                const projected = await firstLiveResponse.clone().json();
                if (projected.operation?.liveInteraction?.request.type === "plan_review") break;
                await new Promise((resolve) => setTimeout(resolve, 20));
            }
            assertExists(firstLiveResponse);
            assertEquals(firstLiveResponse.status, 200);
            const firstLive = await firstLiveResponse.json();
            const firstReview = firstLive.operation?.liveInteraction;
            assertExists(firstReview);
            assertEquals(firstReview.request.type, "plan_review");
            assertEquals(firstReview.request.planReview.classification, "PROJECT");
            assertEquals(firstReview.request.planReview.planId, "epic-review-id");
            assertEquals(firstReview.request.planReview.agentLabel, "Architect");
            assertEquals(
                store.getLastPlanReview(managed.runwieldSessionId, project.projectId)?.planId,
                "epic-review-id",
            );
            const firstRevision = await readReviewPageRevision(firstReview, "First architecture proposal.");
            operationId = firstLive.operation.operationId;
            assertStringIncludes(firstReview.request.reviewUrl, `operation=${operationId}`);
            assertStringIncludes(firstReview.request.reviewUrl, `interaction=${firstReview.interactionId}`);
            const originalRevision = firstReview.request.planReview.expectedRevision;
            assertExists(originalRevision);

            // Opening review did not call the model.
            assertEquals(modelTurns, 0);
            const answer = await post(
                `${origin}/api/owner/projects/${project.projectId}/session-operations/${operationId}/interactions/${firstReview.interactionId}/answer`,
                {
                    runwieldSessionId: managed.runwieldSessionId,
                    requestId: crypto.randomUUID(),
                    response: {
                        approved: false,
                        documentRevision: firstRevision,
                        feedback: "Clarify the architecture boundaries.",
                        conversationTurn: true,
                    },
                },
            );
            assertEquals(answer.status, 202, await answer.text());
            let secondLive;
            for (let i = 0; i < 500; i++) {
                const response = await live();
                assertEquals(response.status, 200);
                secondLive = await response.json();
                if (
                    secondLive.operation?.liveInteraction?.interactionId !== firstReview.interactionId &&
                    secondLive.operation?.liveInteraction?.request.type === "plan_review"
                )
                    break;
                await new Promise((resolve) => setTimeout(resolve, 20));
            }
            const secondReview = secondLive?.operation?.liveInteraction;
            assertExists(secondReview, JSON.stringify(secondLive));
            assertEquals(modelTurns, 1);
            assertEquals(secondReview.request.type, "plan_review");
            assert(secondReview.interactionId !== firstReview.interactionId);
            assert(secondReview.request.planReview.expectedRevision !== originalRevision);
            assertEquals(secondReview.request.planReview.agentLabel, "Architect");
            const secondRevision = await readReviewPageRevision(secondReview, "Revised architecture proposal.");
            assertStringIncludes(secondReview.request.reviewUrl, `interaction=${secondReview.interactionId}`);
            assertStringIncludes(secondReview.request.reviewUrl, `operation=${operationId}`);
            assertStringIncludes(
                (await checkoutPlanDocuments.open(projectRoot).load("epic-review")).markdown,
                "Revised architecture proposal.",
            );
            const secondAnswer = await post(
                `${origin}/api/owner/projects/${project.projectId}/session-operations/${operationId}/interactions/${secondReview.interactionId}/answer`,
                {
                    runwieldSessionId: managed.runwieldSessionId,
                    requestId: crypto.randomUUID(),
                    response: {
                        approved: false,
                        documentRevision: secondRevision,
                        plan: "# Epic review\n\nRevised architecture proposal.\n\nKeep this browser edit.\n",
                        feedback: "Clarify the revised architecture boundaries.",
                        conversationTurn: true,
                    },
                },
            );
            assertEquals(secondAnswer.status, 202, await secondAnswer.text());
            let thirdLive;
            for (let i = 0; i < 500; i++) {
                const response = await live();
                assertEquals(response.status, 200);
                thirdLive = await response.json();
                if (
                    thirdLive.operation?.liveInteraction?.interactionId !== secondReview.interactionId &&
                    thirdLive.operation?.liveInteraction?.request.type === "plan_review"
                )
                    break;
                await new Promise((resolve) => setTimeout(resolve, 20));
            }
            const thirdReview = thirdLive?.operation?.liveInteraction;
            assertExists(thirdReview, JSON.stringify(thirdLive));
            assertEquals(modelTurns, 2);
            assertEquals(thirdReview.request.type, "plan_review");
            assert(thirdReview.interactionId !== secondReview.interactionId);
            assert(thirdReview.interactionId !== firstReview.interactionId);
            assertEquals(thirdReview.request.planReview.agentLabel, "Architect");
            assertStringIncludes(feedbackToolText, "expectedRevision:", "Review feedback omitted the Plan revision.");
            const finalRevision = await readReviewPageRevision(thirdReview, "Revised architecture proposal round 2.");
            assertStringIncludes(thirdReview.request.reviewUrl, `interaction=${thirdReview.interactionId}`);
            assertStringIncludes(thirdReview.request.reviewUrl, `operation=${operationId}`);
            const revised = await checkoutPlanDocuments.open(projectRoot).load("epic-review");
            assertExists(revised);
            assertStringIncludes(feedbackToolText, revised.path);
            assertStringIncludes(revised.markdown, "Revised architecture proposal round 2.\n\nKeep this browser edit.");
            const opened = await opening;
            assertEquals(opened.status, 202);
            assertEquals((await opened.json()).reviewUrl, firstReview.request.reviewUrl);
            const approval = await post(
                `${origin}/api/owner/projects/${project.projectId}/session-operations/${operationId}/interactions/${thirdReview.interactionId}/answer`,
                {
                    runwieldSessionId: managed.runwieldSessionId,
                    requestId: crypto.randomUUID(),
                    response: {
                        approved: true,
                        approvalAction: "decompose",
                        documentRevision: finalRevision,
                        feedback: "Use the review image in the decomposition.",
                        annotations: [{ images: [{ path: imagePath, name: "Epic review image" }] }],
                    },
                },
            );
            assertEquals(approval.status, 202, await approval.text());
            for (let i = 0; i < 500; i++) {
                const operation = ownerApp.sessionContinuation.getOperation(operationId);
                if (["completed", "failed", "interrupted", "canceled"].includes(operation.status)) break;
                await new Promise((resolve) => setTimeout(resolve, 20));
            }
            const finalReview = store.getLastPlanReview(managed.runwieldSessionId, project.projectId);
            assertExists(finalReview?.submission);
            assertEquals(finalReview.handledOperationId, finalReview.submission.operationId);
            assertEquals(slicerTurns.length, 1);
            assertExists(slicerTurns[0]?.content);
            assertStringIncludes(JSON.stringify(slicerTurns[0].content), "Use the review image in the decomposition.");
            assertEquals(
                slicerTurns[0].content.find((block) => block.type === "image"),
                {
                    type: "image",
                    mimeType: "image/png",
                    data: png,
                },
            );
        } finally {
            if (operationId) {
                const operation = ownerApp?.sessionContinuation.getOperation(operationId);
                if (operation?.liveInteraction) await ownerApp.sessionContinuation.cancelOperation({ operationId });
            }
            await ownerApp?.close();
            await runtime.closeAllSessionsWhenIdle();
            store.close();
        }
    });
});
