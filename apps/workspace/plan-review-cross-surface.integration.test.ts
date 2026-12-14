import { checkoutPlanUpdates } from "@runwield/plans/checkout-plan-updates";
import { checkoutPlanDocuments } from "@runwield/plans/checkout-plan-documents";
import { seedPlan, seedPlanController } from "../../test-support/integration/plans/testing/plan-state-fixture.ts";
import { join } from "node:path";
import { writeFile } from "node:fs/promises";
import { Buffer } from "node:buffer";
import { fileURLToPath } from "node:url";
// @ts-nocheck: Owner-service result records have implicit types.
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
        const imagePath = join(homeDir, "workspace-approval.png");
        await writeFile(imagePath, Buffer.from(png, "base64"));
        const plan = await seedPlan(projectRoot, "saved", "# Saved\n\n## Context\n\nThe original review body.\n", {
            planId: "saved-id",
            classification: "PLANNED_CHANGE",
            status: "draft",
            affectedPaths: [],
            executionAgent: "engineer",
            collaborationRecommendation: "autonomous",
        });
        const serviceStore = fixture.openStore();
        const service = new WorkspaceSessionContinuationService({ store: serviceStore });
        const storeUrl = new URL("../../packages/owner-coordination/index.ts", import.meta.url).href;
        const runtimeUrl = import.meta.resolve("@runwield/session-runtime/services");
        const code = `
            import { openOwnerCoordinationStore } from ${JSON.stringify(storeUrl)};
            import { createInteractiveSessionRuntime as createSessionRuntime } from ${JSON.stringify(runtimeUrl)};
            const store = openOwnerCoordinationStore({ dbPath: ${JSON.stringify(fixture.dbPath)} });
            const runtime = createSessionRuntime({ sessionStore: store, ownerProcessKind: "tui" });
            const session = store.getSessionById(${JSON.stringify(fixture.session.runwieldSessionId)});
            const adopted = runtime.adoptManagedSession({ session, generation: 0 });
            runtime.setInteractionAdapter(adopted.sessionId, {
                supportsInteraction: () => true,
                requestInteraction: (_request, signal) => new Promise(resolve => {
                    signal.addEventListener("abort", () => resolve({ outcome: "canceled" }), { once: true });
                }),
            });
            try {
                const answer = await runtime.requestInteraction(adopted.sessionId, {
                    type: "plan_review", prompt: "Review saved Plan",
                    _meta: { planId: "saved-id", planName: "saved", planPath: ${JSON.stringify(plan)},
                        planningAgentName: "planner", triageMeta: { planId: "saved-id", classification: "PLANNED_CHANGE" } },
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
            let operation;
            for (let index = 0; index < 400; index++) {
                operation = (await service.liveSession(fixture.project.projectId, fixture.session.runwieldSessionId))
                    .operation;
                if (operation?.liveInteraction?.request?.reviewUrl) break;
                await new Promise((resolve) => setTimeout(resolve, 25));
            }
            assert(operation?.liveInteraction?.request?.reviewUrl, "The live TUI review must appear in Workspace");
            assertEquals(operation.remote, true);
            const reference = {
                projectId: fixture.project.projectId,
                runwieldSessionId: fixture.session.runwieldSessionId,
                operationId: operation.operationId,
                interactionId: operation.liveInteraction.interactionId,
            };
            const readReview = () => service.getLivePlanReview({ ...reference, planId: "saved-id" });
            const original = (await readReview())?.request.planReview;
            assert(original?.documentRevision);
            await changePlan(projectRoot);
            const answer = (documentRevision = original.documentRevision, requestId = "review-decision") =>
                service.answerInteraction({
                    ...reference,
                    requestId,
                    response: {
                        outcome: "accepted",
                        _meta: {
                            approved: true,
                            approvalAction: "later",
                            executionAgent: "engineer",
                            collaborationRecommendation: "autonomous",
                            documentRevision,
                            globalAttachments: [{ name: "Workspace image", path: imagePath }],
                        },
                    },
                });
            await expectDecision(answer, projectRoot, readReview);
            const output = await outputPromise;
            finished = true;
            assertEquals(output.code, 0, new TextDecoder().decode(output.stderr));
            const response = JSON.parse(new TextDecoder().decode(output.stdout).trim());
            assertEquals(response.outcome, "accepted");
            const saved = serviceStore.getLastPlanReview(fixture.session.runwieldSessionId, fixture.project.projectId);
            assert(saved?.submission);
            assertEquals(response._meta?.committedPlanReview, saved.submission);
            assertEquals(saved.submission.planId, "saved-id");
            assertEquals(saved.approvalImages?.attachments[0]?.name, "Workspace image");
            assertEquals(response._meta?.images, [{ name: "Workspace image", mimeType: "image/png", base64: png }]);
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
    await withRemoteReview(unchanged, async (answer, root) => {
        assertEquals((await answer()).status, "accepted");
        assertEquals((await checkoutPlanDocuments.open(root).load("saved"))?.attrs.status, "approved");
    });
});

test("Workspace rejects a stale tab and approves its refreshed Plan for a live TUI review", async () => {
    await withRemoteReview(
        async (root) => {
            const current = await checkoutPlanDocuments.open(root).load("saved");
            await seedPlan(root, "saved", "# Saved\n\n## Context\n\nChanged after review opened.\n", current.attrs, {
                expectedRevision: current.revision,
            });
        },
        async (answer, root, readReview) => {
            let error;
            try {
                await answer();
            } catch (cause) {
                error = cause;
            }
            assert(error, "The changed Plan must not be approved");
            assertEquals((await checkoutPlanDocuments.open(root).load("saved"))?.attrs.status, "draft");
            const refreshed = (await readReview())?.request.planReview;
            assert(refreshed?.documentRevision);
            assertStringIncludes(refreshed.plan, "Changed after review opened.");
            assertEquals((await answer(refreshed.documentRevision, "refreshed-review")).status, "accepted");
            assertEquals((await checkoutPlanDocuments.open(root).load("saved"))?.attrs.status, "approved");
            assertStringIncludes(
                (await checkoutPlanDocuments.open(root).load("saved")).body,
                "Changed after review opened.",
            );
        },
    );
});

test("ordinary Core browser review rejects a concurrent package edit and reloads the admitted input", async () => {
    const { packageFixture, create, read } =
        await import("../../test-support/integration/plans/testing/plan-package-fixture.ts");
    const { checkoutPlanAccess } = await import("@runwield/plans/checkout-access");
    const { submitPlanForReview } = await import("@runwield/browser-review/plan-review");
    const { equal } = await import("node:assert/strict");
    const f = await packageFixture();
    const abort = new AbortController();
    let completion;
    try {
        const parent = await create(f.identity, {
            planId: "plan-parent",
            name: "parent",
            definition: { classification: "PROJECT", status: "draft" },
        });
        const plan = await create(f.identity, {
            parentPlanId: parent.metadata.planId,
            definition: {
                classification: "PLANNED_CHANGE",
                status: "draft",
                executionAgent: "engineer",
                collaborationRecommendation: "pair",
            },
        });
        let opened;
        const ready = new Promise((resolve) => {
            opened = resolve;
        });
        completion = checkoutPlanAccess.withAccess(f.root, (await checkoutPlanAccess.select(f.root, "plan-one"))!, () =>
            submitPlanForReview({
                cwd: f.root,
                planName: "one",
                planPath: join(plan.path, "context.md"),
                signal: abort.signal,
                browser: { open: () => Promise.resolve(false) },
                onSurfaceReady: opened,
            }),
        );
        const surface = await ready;
        const original = await readReviewPagePayload(surface.url);
        const updateController = async (
            planId: string,
            planName: string,
            updates: Parameters<typeof seedPlanController>[2],
        ) =>
            checkoutPlanAccess.withAccess(f.root, (await checkoutPlanAccess.select(f.root, planId))!, () =>
                seedPlanController(f.root, { planName }, updates),
            );
        await updateController("plan-one", "one", { updatedAt: "2026-11-01T00:00:00.000Z" });
        await updateController("plan-parent", "parent", { updatedAt: "2026-11-01T00:00:00.000Z" });
        equal((await readReviewPagePayload(surface.url)).documentRevision, original.documentRevision);
        const fileUrl = new URL(surface.url);
        fileUrl.pathname = "/api/file-content";
        fileUrl.searchParams.set("path", "../../README.md");
        fileUrl.searchParams.set("base", "docs/plans");
        const repositoryReadme = await fetch(fileUrl);
        equal(repositoryReadme.status, 200);
        assert((await repositoryReadme.json()).contents.includes("package fixture"));
        fileUrl.searchParams.set("path", "../../../outside.md");
        equal((await fetch(fileUrl)).status, 403);
        const first = await checkoutPlanAccess.withAccess(
            f.root,
            (await checkoutPlanAccess.select(f.root, "plan-one"))!,
            async () => (await checkoutPlanDocuments.open(f.root).load("one"))!,
        );
        await checkoutPlanAccess.withAccess(f.root, (await checkoutPlanAccess.select(f.root, "plan-one"))!, () =>
            checkoutPlanUpdates.savePackageDocument(
                "plan-one",
                "validation.md",
                first.revision,
                "# Changed validation\n",
            ),
        );
        const url = new URL(surface.url);
        url.pathname = "/api/review/decision";
        const decide = (revision) =>
            fetch(url, {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({ approved: true, approvalAction: "later", documentRevision: revision }),
            });
        equal((await decide(original.documentRevision)).status, 409);
        equal((await read(f.identity)).metadata.definition.status, "draft");
        const current = await readReviewPagePayload(surface.url);
        assert(current.documentRevision !== original.documentRevision);
        assertStringIncludes(current.linkedFiles?.["validation.md"] || "", "Changed validation");
        await updateController("plan-parent", "parent", { failureReason: "The parent needs a new review." });
        equal((await decide(current.documentRevision)).status, 409);
        const refreshed = await readReviewPagePayload(surface.url);
        assert(refreshed.documentRevision !== current.documentRevision);
        await updateController("plan-one", "one", { updatedAt: "2026-11-02T00:00:00.000Z" });
        equal((await readReviewPagePayload(surface.url)).documentRevision, refreshed.documentRevision);
        equal((await decide(original.documentRevision)).status, 409);
        equal((await decide(current.documentRevision)).status, 409);
        equal((await decide(refreshed.documentRevision)).status, 200);
        const result = await completion;
        assert(result.approved, JSON.stringify(result));
    } finally {
        abort.abort();
        await completion;
        await f.cleanup();
    }
});
