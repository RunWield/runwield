import { checkoutPlanDocuments } from "@runwield/plans/checkout-plan-documents";
import {
    inspectPublishedWorkRecordSource,
    retainPublishedWorkRecordSource,
} from "@runwield/plans/published-recording-source";
import { StalePlanWriteError } from "@runwield/plans/store";
import { holdPlanFixtureLock, seedPlan } from "../../shared/testing/plan-state-fixture.ts";
import { withRetainedPlanFixture } from "../../shared/testing/retained-plan-fixture.ts";
import { assertEquals, assertRejects } from "../../testing/assertions.ts";
import { preparePublishedWorkRecordSource } from "../../plan-store/index.ts";
import { resolveProjectRuntimeLayout } from "@runwield/project-runtime/layout";
import { captureForegroundProcess } from "@runwield/resources/process";
import { existsSync } from "node:fs";
import { readFile as fsReadFile, rm as fsRm, writeFile as fsWriteFile } from "node:fs/promises";
import { test } from "node:test";
import { withRuntimeCommandFixture } from "../../cmd/testing/runtime-command-fixture.ts";

import { defineCommittedGitFixture, git } from "../../shared/git-test-fixture.ts";
import { createInteractiveSessionRuntime as createSessionRuntime } from "@runwield/session-runtime/services";
import { openOwnerCoordinationStore } from "../../shared/owner-coordination/index.ts";
import { WorkspaceSessionContinuationService } from "./server/session-continuation.ts";
import { ownerSessionPlanWorkflowApi } from "./routes/owner-session-api.ts";
import { createPublicationAttempt } from "@runwield/workflow/publication";

const repository = defineCommittedGitFixture({ ".gitignore": ".wld/internal/\n" });
for (const missing of [false, true]) {
    test(`Work Record retry resolves retained publication with ${missing ? "missing" : "stale"} primary Plan`, async () => {
        await withRuntimeCommandFixture("delivery-record-retry-", async ({ setModelResponseFactory }) => {
            const root = await repository.checkout();
            return await withRetainedPlanFixture(root, async () => {
                const store = openOwnerCoordinationStore();
                const project = store.projects.register({ root });
                const runtime = createSessionRuntime({ sessionStore: store });
                const service = new WorkspaceSessionContinuationService({ store });
                let turns = 0;
                setModelResponseFactory(() => {
                    turns++;
                    throw new Error("Ineligible Quick Fix must not invoke a model");
                });
                try {
                    await seedPlan(root, "delivered", "# Delivered\n", {
                        planId: "delivered-id",
                        classification: "QUICK_FIX",
                        status: "verified",
                    });
                    await git(root, ["add", "docs"]);
                    await git(root, ["commit", "-m", "sealed delivery"]);
                    const commit = await git(root, ["rev-parse", "HEAD"]);
                    await retainPublishedWorkRecordSource(root, {
                        ...createPublicationAttempt({
                            attemptId: "receipt",
                            planId: "delivered-id",
                            planName: "delivered",
                            targetBranch: "main",
                            executionBranch: "feature",
                            executionCwd: root,
                            publicationRoot: root,
                            validatedCommit: commit,
                            targetHeadAtSeal: commit,
                        }),
                        phase: "publication_verified",
                        artifactCommit: commit,
                        publishedCommit: commit,
                        verifiedAt: "2026-10-08T10:00:00Z",
                    });
                    const created = await runtime.createSession({ cwd: root });
                    const sessionId = runtime.getSessionSnapshot(created.sessionId)?.managed?.runwieldSessionId || "";
                    await runtime.closeAllSessionsWhenIdle();
                    const checkoutPath = `${root}/docs/plans/delivered.md`;
                    if (missing) {
                        await fsRm(checkoutPath);
                        assertEquals(
                            (await inspectPublishedWorkRecordSource(root, "delivered"))?.kind,
                            "restore-checkout",
                        );
                        await assertRejects(() => fsReadFile(checkoutPath), Error, "ENOENT");
                    } else {
                        await fsWriteFile(
                            checkoutPath,
                            "---\nplanId: delivered-id\nclassification: QUICK_FIX\nstatus: ready_for_work\n---\n# Primary edit\n",
                        );
                    }
                    const generation = store.inspectSessionActivation(sessionId).generation?.generation;
                    const response = await ownerSessionPlanWorkflowApi({
                        req: new Request("http://workspace.local/plan-workflow", {
                            method: "POST",
                            body: JSON.stringify({
                                requestId: crypto.randomUUID(),
                                action: "retry_work_record",
                                planId: "delivered-id",
                                expectedGeneration: generation,
                            }),
                        }),
                        params: { projectId: project.projectId, runwieldSessionId: sessionId },
                        state: { store, sessionContinuation: service },
                    });
                    const body = await response.json();
                    assertEquals(response.status, 202, JSON.stringify(body));
                    for (let i = 0; i < 500 && service.getOperation(body.operationId)?.status === "running"; i++) {
                        await new Promise((resolve) => setTimeout(resolve, 20));
                    }
                    assertEquals(
                        service.getOperation(body.operationId)?.status,
                        "completed",
                        JSON.stringify(service.getOperation(body.operationId)),
                    );
                    assertEquals(turns, 0);
                    assertEquals(await git(root, ["rev-parse", "HEAD"]), commit);
                    if (missing) {
                        assertEquals(
                            (await checkoutPlanDocuments.open(root).load("delivered"))?.body.trim(),
                            "# Delivered",
                        );
                        await fsRm(checkoutPath);
                        await assertCompetingPlanSurvives(root, checkoutPath);
                    } else {
                        assertEquals(
                            (await checkoutPlanDocuments.open(root).load("delivered"))?.body.trim(),
                            "# Primary edit",
                        );
                    }
                } finally {
                    await service.runtime.closeAllSessions();
                    service.close();
                    await runtime.closeAllSessionsWhenIdle();
                    store.close();
                    await fsRm(root, { recursive: true });
                }
            });
        });
    });
}

async function assertCompetingPlanSurvives(root: string, checkoutPath: string) {
    const locked = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const holder = holdPlanFixtureLock(root, "delivered", async () => {
        locked.resolve();
        await release.promise;
    });
    try {
        await Promise.race([locked.promise, holder]);
        const { planCatalogLockPath } = resolveProjectRuntimeLayout(root).selected;
        const preparation = preparePublishedWorkRecordSource(root, "delivered").catch((error: Error) => error);
        const competingPlan = "---\nplanId: competing-plan\n---\n# Concurrent edit\n";
        try {
            // The preparation asks for the catalog lock only after observing the missing Plan.
            // It cannot enter the checkout write while the Plan lock stays held.
            const deadline = Date.now() + 5000;
            while (!existsSync(planCatalogLockPath) && Date.now() < deadline) {
                await new Promise((resolve) => setTimeout(resolve, 10));
            }
            assertEquals(existsSync(planCatalogLockPath), true, "Recording preparation did not reach the writer");
            const editor = await captureForegroundProcess(process.execPath, {
                cwd: root,
                args: [
                    "-e",
                    'import { writeFileSync } from "node:fs"; writeFileSync(process.argv[1], process.argv[2], { flag: "wx" });',
                    checkoutPath,
                    competingPlan,
                ],
            });
            assertEquals(editor.code, 0, new TextDecoder().decode(editor.stderr));
        } finally {
            release.resolve();
            await holder;
        }
        assertEquals((await preparation) instanceof StalePlanWriteError, true);
        assertEquals(await fsReadFile(checkoutPath, "utf8"), competingPlan);
    } finally {
        release.resolve();
        await holder;
    }
}
