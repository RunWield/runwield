// @ts-nocheck: Owner-service result records have implicit types.
import { openPlanStore } from "@runwield/plan-store";
import { projects } from "@runwield/projects";
import { writeFile as fsWriteFile } from "node:fs/promises";
import { test } from "node:test";
import { ok as assert } from "node:assert/strict";
import { assertEquals, assertStringIncludes } from "../../test-support/assertions.ts";
import { join } from "node:path";

import { makeManagedSessionFixture } from "../../test-support/integration/session-runtime/testing/managed-session-fixture.ts";
import { withRuntimeCommandFixture } from "../cli/cmd/testing/runtime-command-fixture.ts";
import { createOwnerWorkspaceApp } from "./server.ts";

async function withOpenReview(run) {
    await withRuntimeCommandFixture(
        "workspace-review-decision-",
        async ({ homeDir, projectRoot, setModelResponseFactory }) => {
            const fixture = await makeManagedSessionFixture({ home: homeDir, projectRoot });
            setModelResponseFactory(fixture.recordedModelResponse("Review feedback received."));
            const store = fixture.openStore();
            let app;
            let operationId;
            try {
                const project = await projects.open(projectRoot);
                const { plans } = openPlanStore(project);
                const plan = await plans.write({
                    name: "saved",
                    body: "# Saved\n\n## Context\n\nReview this plan.",
                });
                const activation = store.inspectSessionActivation(fixture.session.runwieldSessionId);
                const proof = store.acquireSessionActivation({
                    runwieldSessionId: fixture.session.runwieldSessionId,
                    projectId: fixture.project.projectId,
                    ownerInstanceId: "review-setup",
                    ownerProcessKind: "test",
                    expectedGeneration: activation.generation.generation,
                    expectedCurrentSegmentId: activation.generation.currentSegmentId,
                });
                store.recordLastPlanReview(proof, {
                    planId: plan.id,
                    planName: "saved",
                    planningAgentName: "planner",
                });
                store.releaseUnchangedActivation(proof);
                const pairing = store.createPairingRequest({
                    codeFactory: () => "REV123",
                    proofFactory: () => "review-proof",
                });
                store.approvePairingRequest(pairing.code);
                const device = store.claimPairingRequest(pairing.proof, {
                    credentialFactory: () => "review-credential",
                    csrfFactory: () => "review-csrf",
                });
                app = createOwnerWorkspaceApp({ mode: "owner", publicOrigin: "http://127.0.0.1:8787", store });
                const base = `http://127.0.0.1:8787/api/owner/projects/${fixture.project.projectId}`;
                const cookie = `rw_owner_device=${device.credential}; rw_owner_csrf=review-csrf`;
                const headers = { origin: "http://127.0.0.1:8787", cookie, "x-runwield-csrf": "review-csrf" };
                const sessionBase = `${base}/sessions/${fixture.session.runwieldSessionId}`;
                const opened = await app.handler()(
                    new Request(`${sessionBase}/plan-review`, {
                        method: "POST",
                        headers,
                        body: JSON.stringify({ requestId: "open-saved", expectedGeneration: 0 }),
                    }),
                );
                assertEquals(opened.status, 202, await opened.clone().text());
                ({ operationId } = await opened.json());
                const waitForReview = async (previousId) => {
                    const openingDeadline = performance.now() + 15_000;
                    while (performance.now() < openingDeadline) {
                        const live = await (
                            await app.handler()(new Request(`${sessionBase}/live`, { headers: { cookie } }))
                        ).json();
                        const review = live.operation?.liveInteraction?.request;
                        if (review?.reviewUrl && review.id !== previousId) return review;
                        if (live.operation?.status === "failed") throw new Error(live.operation.error);
                        await new Promise((resolve) => setTimeout(resolve, 10));
                    }
                    throw new Error(
                        `Plan review did not open: ${JSON.stringify(app.sessionContinuation.getOperation(operationId))}`,
                    );
                };
                const review = await waitForReview();
                const answer = (requestId, response, target = review) =>
                    app.handler()(
                        new Request(`${base}/session-operations/${operationId}/interactions/${target.id}/answer`, {
                            method: "POST",
                            headers,
                            body: JSON.stringify({
                                runwieldSessionId: fixture.session.runwieldSessionId,
                                requestId,
                                response: response._meta
                                    ? {
                                          ...response,
                                          _meta: {
                                              documentRevision: target.planReview.documentRevision,
                                              ...response._meta,
                                          },
                                      }
                                    : { documentRevision: target.planReview.documentRevision, ...response },
                            }),
                        }),
                    );
                let failure;
                try {
                    await run({ fixture, review, operationId, app, answer, plan, plans, project, waitForReview });
                } catch (error) {
                    failure = error;
                }
                let answeredRetry = false;
                const settlementDeadline = performance.now() + 15_000;
                while (performance.now() < settlementDeadline) {
                    const operation = app.sessionContinuation.getOperation(operationId);
                    if (operation.status !== "running") break;
                    const retry = operation.liveInteraction?.request;
                    if (!answeredRetry && retry?.type === "select") {
                        answeredRetry = true;
                        await app.handler()(
                            new Request(`${base}/session-operations/${operationId}/interactions/${retry.id}/answer`, {
                                method: "POST",
                                headers,
                                body: JSON.stringify({
                                    runwieldSessionId: fixture.session.runwieldSessionId,
                                    requestId: "decline-retry",
                                    response: { outcome: "selected", value: "no" },
                                }),
                            }),
                        );
                    }
                    await new Promise((resolve) => setTimeout(resolve, 10));
                }
                assert(app.sessionContinuation.getOperation(operationId).status !== "running", "Review did not settle");
                if (failure) throw failure;
            } finally {
                if (operationId && app?.sessionContinuation.getOperation(operationId).status === "running") {
                    await app.sessionContinuation.cancelOperation({ operationId });
                }
                await app?.close();
                store.close();
                await fixture.cleanup();
            }
        },
    );
}

test("Workspace rejects an approval if the reviewed Plan body changes while the review is open", async () => {
    await withOpenReview(async ({ fixture, answer, review, plan, plans, project, waitForReview }) => {
        const before = await plans.get(plan.id);
        await fsWriteFile(
            join(project.path, "plans", before.name, "body.md"),
            "# Saved\n\n## Context\n\nNew content not reviewed.",
        );
        const response = await answer("stale-approval", {
            approved: true,
            approvalAction: "save",
            executionAgent: "engineer",
            collaborationRecommendation: "autonomous",
        });
        assert(response.status >= 400, await response.clone().text());
        assertStringIncludes((await plans.get(plan.id)).body, "New content not reviewed.");
        assertEquals(fixture.modelRequests.length, 0);
        const latest = await waitForReview(review.id);
        assertStringIncludes(latest.planReview.plan, "New content not reviewed.");
        const refreshed = await answer("refreshed-approval", { approved: true, approvalAction: "save" }, latest);
        assertEquals(refreshed.status, 202, await refreshed.clone().text());
    });
});

for (const includeApproved of [true, false]) {
    test(`Workspace sends review feedback images to the resumed planning Agent (explicit false: ${includeApproved})`, async () => {
        await withOpenReview(async ({ fixture, answer, app, operationId }) => {
            const imagePath = join(fixture.projectRoot, "review.png");
            const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
            await fsWriteFile(
                imagePath,
                Uint8Array.from(atob(png), (char) => char.charCodeAt(0)),
            );
            const response = await answer("image-feedback", {
                ...(includeApproved ? { approved: false } : {}),
                feedback: "Please use this screenshot.",
                images: [{ path: imagePath, name: "review.png" }],
            });
            assertEquals(response.status, 202, await response.clone().text());
            const deadline = performance.now() + 15_000;
            while (!fixture.modelRequests.length && performance.now() < deadline) {
                const operation = app.sessionContinuation.getOperation(operationId);
                if (operation.status !== "running") break;
                await new Promise((resolve) => setTimeout(resolve, 25));
            }
            assert(
                fixture.modelRequests.length > 0,
                `Planning Agent did not receive the feedback: ${JSON.stringify(app.sessionContinuation.getOperation(operationId))}`,
            );
            assertStringIncludes(fixture.modelRequests[0].messages, "Please use this screenshot.");
            assertStringIncludes(fixture.modelRequests[0].messages, "image/png");
        });
    });
}

for (const approved of ["false", "true", 1, {}, [], null]) {
    test(`Workspace rejects malformed Plan approval ${JSON.stringify(approved)} without consuming the review`, async () => {
        await withOpenReview(async ({ fixture, answer, app, operationId, review, plan, plans }) => {
            const before = await plans.get(plan.id);
            const response = await answer("malformed-approval", { approved, approvalAction: "run" });
            const nested = await answer("malformed-nested-approval", {
                outcome: "accepted",
                _meta: { approved, approvalAction: "run" },
            });
            const after = await plans.get(plan.id);
            assertEquals(
                response.status,
                409,
                JSON.stringify({
                    approved,
                    response: await response.clone().text(),
                    beforeStatus: before.state.status,
                    afterStatus: after.state.status,
                    modelRequests: fixture.modelRequests.length,
                }),
            );
            assertEquals(nested.status, 409, await nested.clone().text());
            assertStringIncludes(await response.text(), "approved must be a boolean");
            assertEquals(after, before);
            assertEquals(fixture.modelRequests.length, 0);
            assertEquals(app.sessionContinuation.getOperation(operationId).liveInteraction.request.id, review.id);
            const valid = await answer("valid-approval", {
                approved: true,
                approvalAction: "save",
                executionAgent: "engineer",
                collaborationRecommendation: "autonomous",
            });
            assertEquals(valid.status, 202, await valid.clone().text());
        });
    });
}
