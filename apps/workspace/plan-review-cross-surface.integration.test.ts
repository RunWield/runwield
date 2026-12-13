// @ts-nocheck: Owner-service result records have implicit types.
import { openPlanStore } from "@runwield/plan-store";
import { projects } from "@runwield/projects";
import { capturePlanReview, reviewRequest } from "@runwield/session-runtime/plan-review";
import { submitPlanForReview } from "@runwield/browser-review/plan-review";
import { join } from "node:path";
import { writeFile } from "node:fs/promises";
import { Buffer } from "node:buffer";
import { fileURLToPath } from "node:url";
import { collectProcessOutput } from "../../test-support/subprocess-output.ts";
import { runtimeSourceArgs } from "../../test-support/runtime-source-args.ts";
import { spawnNativeProcess } from "@runwield/resources/process";
import { test } from "node:test";
import process from "node:process";
import { ok as assert } from "node:assert/strict";
import { assertEquals, assertStringIncludes } from "../../test-support/assertions.ts";

import { makeManagedSessionFixture } from "../../test-support/integration/session-runtime/testing/managed-session-fixture.ts";
import { withRuntimeCommandFixture } from "../cli/cmd/testing/runtime-command-fixture.ts";
import { WorkspaceSessionContinuationService } from "./server/session-continuation.ts";
import { readReviewPagePayload } from "../../test-support/browser-review/scripted-review-browser.ts";

function stopChild(child) {
    try {
        child.kill("SIGTERM");
    } catch (error) {
        if (!(error instanceof TypeError && error.message === "Child process has already terminated")) {
            throw error;
        }
    }
}

async function withRemoteReview(changePlan, expectDecision) {
    await withRuntimeCommandFixture("workspace-cross-review-", async ({ homeDir, projectRoot }) => {
        const fixture = await makeManagedSessionFixture({ home: homeDir, projectRoot });
        const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
        const imagePath = join(projectRoot, "workspace-approval.png");
        await writeFile(imagePath, Buffer.from(png, "base64"));
        const project = await projects.open(projectRoot);
        const { plans } = openPlanStore(project);
        const plan = await plans.write({
            name: "saved",
            body: "# Saved\n\n## Context\n\nThe original review body.\n",
            initialSettings: { executionAgent: "engineer", collaborationRecommendation: "autonomous" },
        });
        const readPlan = () => plans.get(plan.id);
        const serviceStore = fixture.openStore();
        const service = new WorkspaceSessionContinuationService({ store: serviceStore });
        const storeUrl = new URL("../../packages/owner-coordination/index.ts", import.meta.url).href;
        const runtimeUrl = import.meta.resolve("@runwield/session-runtime/services");
        const directReviewUrl = import.meta.resolve("@runwield/session-runtime/saved-plan-review");
        const reviewInteractionUrl = import.meta.resolve("@runwield/session-runtime/plan-review");
        const planStoreUrl = import.meta.resolve("@runwield/plan-store");
        const projectsUrl = import.meta.resolve("@runwield/projects");
        const code = `
            import { reviewLoadedPlanDirectly } from ${JSON.stringify(directReviewUrl)};
            import { requestSessionPlanReview } from ${JSON.stringify(reviewInteractionUrl)};
            import { openPlanStore } from ${JSON.stringify(planStoreUrl)};
            import { projects } from ${JSON.stringify(projectsUrl)};
            import { openOwnerCoordinationStore } from ${JSON.stringify(storeUrl)};
            import { createInteractiveSessionRuntime as createSessionRuntime } from ${JSON.stringify(runtimeUrl)};
            const store = openOwnerCoordinationStore({ dbPath: ${JSON.stringify(fixture.dbPath)} });
            const runtime = createSessionRuntime({ sessionStore: store, ownerProcessKind: "tui" });
            const session = store.getSessionById(${JSON.stringify(fixture.session.runwieldSessionId)});
            const adopted = runtime.adoptManagedSession({ session });
            runtime.setInteractionAdapter(adopted.sessionId, {
                supportsInteraction: () => true,
                requestInteraction: (_request, signal) => new Promise(resolve => {
                    signal.addEventListener("abort", () => resolve({ outcome: "canceled" }), { once: true });
                }),
            });
            try {
                const root = ${JSON.stringify(projectRoot)};
                const { plans } = openPlanStore(await projects.open(root));
                let answer;
                await reviewLoadedPlanDirectly({
                    projectRoot: root,
                    plan: await plans.get(${JSON.stringify(plan.id)}),
                    agentName: "planner",
                    uiAPI: { appendSystemMessage() {}, promptSelect: async () => null },
                    session: {
                        managedRunwieldSessionId: session.runwieldSessionId,
                        switchAgent: async () => {},
                        reviewPlan: async (request) => {
                            answer = await requestSessionPlanReview(runtime, adopted.sessionId, root, request);
                            return answer;
                        },
                    },
                });
                console.log(JSON.stringify(answer));
            } finally {
                await runtime.closeAllSessionsWhenIdle();
                store.close();
            }
        `;
        const child = spawnNativeProcess(process.execPath, {
            args: runtimeSourceArgs([
                "eval",
                "--config",
                fileURLToPath(new URL("../../deno.json", import.meta.url)),
                code,
            ]),
            cwd: projectRoot,
            stdout: "piped",
            stderr: "piped",
            stdin: "null",
        });
        const outputPromise = collectProcessOutput(child);
        let finished = false;
        try {
            const waitForReview = async (previousInteraction?: string) => {
                for (let index = 0; index < 400; index++) {
                    const { projectId } = fixture.project;
                    const { runwieldSessionId } = fixture.session;
                    const { targets } = await service.discoverSessionOperations(projectId, runwieldSessionId);
                    const target = targets[0];
                    const operation =
                        target &&
                        (service.getOperation(target.operationId).status === "unknown"
                            ? await service.attachSessionOperation(projectId, runwieldSessionId, target)
                            : service.getOperation(target.operationId));
                    if (
                        operation?.liveInteraction?.request?.reviewUrl &&
                        operation.liveInteraction.interactionId !== previousInteraction
                    ) {
                        assertEquals(operation.remote, true);
                        return {
                            projectId: fixture.project.projectId,
                            runwieldSessionId: fixture.session.runwieldSessionId,
                            operationId: operation.operationId,
                            interactionId: operation.liveInteraction.interactionId,
                        };
                    }
                    await new Promise((resolve) => setTimeout(resolve, 25));
                }
                throw new Error("The live TUI review must appear in Workspace");
            };
            let reference = await waitForReview();
            const readReview = () => service.getLivePlanReview({ ...reference, planId: plan.id });
            const original = (await readReview())?.request.planReview;
            assert(original?.documentRevision);
            await changePlan(project, plan);
            const answer = (documentRevision = original.documentRevision, requestId = "review-decision") =>
                service.answerInteraction({
                    ...reference,
                    requestId,
                    response: {
                        outcome: "accepted",
                        _meta: {
                            approved: true,
                            approvalAction: "save",
                            documentRevision,
                            globalAttachments: [{ name: "Workspace image", path: imagePath }],
                        },
                    },
                });
            const refreshReview = async () => {
                reference = await waitForReview(reference.interactionId);
                return (await readReview())?.request.planReview;
            };
            await expectDecision(answer, readPlan, refreshReview);
            const output = await outputPromise;
            finished = true;
            assertEquals(output.code, 0, new TextDecoder().decode(output.stderr));
            const response = JSON.parse(new TextDecoder().decode(output.stdout).trim());
            assertEquals(response.approved, true);
            assertEquals((await readPlan()).state.status, "approved");
            const saved = serviceStore.getLastPlanReview(fixture.session.runwieldSessionId, fixture.project.projectId);
            assertEquals(saved?.planId, plan.id);
            assertEquals(response.images, [{ name: "Workspace image", mimeType: "image/png", base64: png }]);
        } finally {
            if (!finished) {
                stopChild(child);
                await outputPromise.catch(() => {});
            }
            service.close();
            serviceStore.close();
            await fixture.cleanup();
        }
    });
}

async function unchanged() {}

test("Workspace approves the original Plan from a live TUI review", async () => {
    await withRemoteReview(unchanged, async (answer) => {
        assertEquals((await answer()).status, "accepted");
    });
});

test("Workspace rejects a stale tab and approves its refreshed Plan for a live TUI review", async () => {
    await withRemoteReview(
        async (project, plan) => {
            await writeFile(
                join(project.path, "plans", plan.name, "body.md"),
                "# Saved\n\n## Context\n\nChanged after review opened.\n",
            );
        },
        async (answer, readPlan, refreshReview) => {
            assertEquals((await answer()).status, "review_changed");
            assertEquals((await readPlan()).state.status, "draft");
            const refreshed = await refreshReview();
            assert(refreshed?.documentRevision);
            assertStringIncludes(refreshed.plan, "Changed after review opened.");
            assertEquals((await answer(refreshed.documentRevision, "refreshed-review")).status, "accepted");
            assertStringIncludes((await readPlan()).body, "Changed after review opened.");
        },
    );
});

test("Core browser review rejects stale Sequence and child revisions", async () => {
    await withRuntimeCommandFixture("workspace-sequence-cross-review-", async ({ projectRoot }) => {
        const project = await projects.open(projectRoot);
        const { plans } = openPlanStore(project);
        const sequence = await plans.write({
            name: "parent",
            type: "sequence",
            body: "# Sequence\n\n[Repository context](README.md).\n",
        });
        const child = await plans.write({
            name: "one",
            parentId: sequence.id,
            body: "# Implement the first step\n\n## Verification\n\nRun the checks.\n",
        });
        await writeFile(join(projectRoot, "README.md"), "Sequence repository context\n");
        const read = async () => reviewRequest(await capturePlanReview(plans, sequence.id), "planner", projectRoot);
        const request = await read();
        const abort = new AbortController();
        const ready = Promise.withResolvers();
        const completion = submitPlanForReview({
            ...request,
            cwd: projectRoot,
            browser: { open: () => Promise.resolve(false) },
            onSurfaceReady: ready.resolve,
            refreshPlanReview: read,
            signal: abort.signal,
        });
        try {
            const surface = await Promise.race([
                ready.promise,
                completion.then(() => {
                    throw new Error("Review closed");
                }),
            ]);
            const original = await readReviewPagePayload(surface.url);
            const fileUrl = new URL(surface.url);
            fileUrl.pathname = "/api/file-content";
            fileUrl.searchParams.set("path", "README.md");
            const repositoryReadme = await fetch(fileUrl);
            assertEquals(repositoryReadme.status, 200);
            assertStringIncludes((await repositoryReadme.json()).contents, "Sequence repository context");
            fileUrl.searchParams.set("path", "../outside.md");
            assertEquals((await fetch(fileUrl)).status, 403);

            await plans.write({ id: child.id, body: "# Changed verification", expectedBody: child.body });
            const url = new URL(surface.url);
            url.pathname = "/api/review/decision";
            const decide = (revision) =>
                fetch(url, {
                    method: "POST",
                    headers: { "content-type": "application/json" },
                    body: JSON.stringify({
                        approved: true,
                        approvalAction: "save",
                        documentRevision: revision,
                        documents: [{ planId: sequence.id }, { planId: child.id }],
                    }),
                });
            assertEquals((await decide(original.documentRevision)).status, 409);
            assertEquals((await plans.get(child.id)).state.status, "draft");
            const current = await readReviewPagePayload(surface.url);
            assert(current.documentRevision !== original.documentRevision);
            assertStringIncludes(JSON.stringify(current.sequenceDocuments), "Changed verification");

            await plans.write({ id: sequence.id, body: "# Sequence revised", expectedBody: sequence.body });
            assertEquals((await decide(current.documentRevision)).status, 409);
            const refreshed = await readReviewPagePayload(surface.url);
            assert(refreshed.documentRevision !== current.documentRevision);
            assertEquals((await decide(original.documentRevision)).status, 409);
            assertEquals((await decide(current.documentRevision)).status, 409);
            assertEquals((await decide(refreshed.documentRevision)).status, 200);
            assert((await completion).approved);
        } finally {
            abort.abort();
            await completion;
        }
    });
});
