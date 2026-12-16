import { openPlanStore } from "@runwield/plan-store";
import { projects } from "@runwield/projects";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { assertEquals, assertExists, assertStringIncludes } from "../../test-support/assertions.ts";
import { existsSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { withRuntimeCommandFixture } from "../cli/cmd/testing/runtime-command-fixture.ts";
import { defineCommittedGitFixture, git } from "../../test-support/git-test-fixture.ts";
import { createInteractiveSessionRuntime as createSessionRuntime } from "@runwield/session-runtime/services";
import { openOwnerCoordinationStore } from "@runwield/owner-coordination";
import { WorkspaceSessionContinuationService } from "./server/session-continuation.ts";
import { ownerSessionPlanWorkflowApi } from "./routes/owner-session-api.ts";

const repository = defineCommittedGitFixture({ "README.md": "# Delivered behavior\n" });

for (const staleCopy of [false, true]) {
    test(`Work Record retry reads the saved Plan when the checkout copy is ${staleCopy ? "stale" : "absent"}`, async () => {
        await withRuntimeCommandFixture("delivery-record-retry-", async ({ setModelResponseFactory }) => {
            const root = await repository.checkout();
            const saved = await projects.open(root);
            const { plans, workRecords } = openPlanStore(saved);
            const store = openOwnerCoordinationStore();
            const project = store.projects.register({ root });
            const runtime = createSessionRuntime({ sessionStore: store });
            const service = new WorkspaceSessionContinuationService({ store });
            let turns = 0;
            setModelResponseFactory(({ messages }) => {
                turns++;
                const prompt = JSON.stringify(messages.filter(({ role }) => role === "user"));
                assertStringIncludes(prompt, "Delivered from the Plan Store");
                assertEquals(prompt.includes("Stale checkout copy"), false);
                return fauxAssistantMessage(
                    fauxToolCall("work_record_completed", { title: "Delivered", summary: "Delivered as verified." }),
                );
            });
            try {
                const plan = await plans.write({
                    name: "delivered",
                    body: "# Delivered from the Plan Store\n",
                });
                const writer = await plans.lock(plan.id, "delivered fixture");
                try {
                    await plans.advance(writer, {
                        type: "user_verify",
                        at: new Date().toISOString(),
                        note: "Verified the delivered behavior.",
                    });
                } finally {
                    await plans.unlock(writer);
                }
                const originalCommit = await git(root, ["rev-parse", "HEAD"]);
                const copy = join(root, "docs", "plans", "delivered.md");
                if (staleCopy) {
                    await mkdir(join(root, "docs", "plans"), { recursive: true });
                    await writeFile(copy, "# Stale checkout copy\n");
                }

                const created = await runtime.createSession({ cwd: root });
                const sessionId = runtime.getSessionSnapshot(created.sessionId)?.managed?.runwieldSessionId;
                assertExists(sessionId);
                await runtime.closeAllSessionsWhenIdle();
                const retry = async () => {
                    const generation = store.inspectSessionActivation(sessionId).generation?.generation;
                    const response = await ownerSessionPlanWorkflowApi({
                        req: new Request("http://workspace.local/plan-workflow", {
                            method: "POST",
                            body: JSON.stringify({
                                requestId: crypto.randomUUID(),
                                action: "retry_work_record",
                                planId: plan.id,
                                expectedGeneration: generation,
                            }),
                        }),
                        params: { projectId: project.projectId, runwieldSessionId: sessionId },
                        state: { store, sessionContinuation: service },
                    });
                    const body: { operationId?: string } = await response.json();
                    assertEquals(response.status, 202, JSON.stringify(body));
                    assertExists(body.operationId);
                    for (let i = 0; i < 500 && service.getOperation(body.operationId)?.status === "running"; i++) {
                        await new Promise((resolve) => setTimeout(resolve, 20));
                    }
                    const operation = service.getOperation(body.operationId);
                    assertEquals(operation.status, "completed", JSON.stringify(operation));
                };

                await retry();
                await retry();
                const matching = (await workRecords.list()).filter((record) => record.planIds.includes(plan.id));
                assertEquals(matching.length, 1);
                assertStringIncludes(matching[0].body, "Verified the delivered behavior.");
                assertEquals(turns, 1);
                assertEquals(await git(root, ["rev-parse", "HEAD"]), originalCommit);
                assertEquals((await plans.get(plan.id)).body, plan.body);
                if (staleCopy) assertEquals(await readFile(copy, "utf8"), "# Stale checkout copy\n");
                else assertEquals(existsSync(copy), false);
            } finally {
                await service.runtime.closeAllSessions();
                service.close();
                await runtime.closeAllSessionsWhenIdle();
                store.close();
                await rm(root, { recursive: true, force: true });
            }
        });
    });
}
