import { createRunningPlanFixture } from "./testing-plan.ts";
import { projects } from "@runwield/projects";
import { openPlanStore, type Plan } from "@runwield/plan-store";
import { test } from "node:test";
import { assertEquals, assertExists } from "../../assertions.ts";
import { withRuntimeCommandFixture } from "../../../apps/cli/cmd/testing/runtime-command-fixture.ts";

import {
    makeManagedSessionFixture,
    readTranscriptEvidence,
} from "../session-runtime/testing/managed-session-fixture.ts";
import { tuiSessionSidebarProjection } from "../../../apps/tui/session-sidebar.ts";

for (const scenario of [
    "verified",
    "user-verified",
    "implemented",
    "missing-plan",
    "different-plan",
    "missing-attempt",
    "different-attempt",
] as const) {
    test(`legacy sidebar reconciles completion from saved evidence: ${scenario}`, async () => {
        await withRuntimeCommandFixture("legacy-sidebar-", async ({ homeDir, projectRoot }) => {
            const name = "sample";
            let plan: Plan | undefined;
            if (scenario === "user-verified") {
                const { plans } = openPlanStore(await projects.open(projectRoot));
                const draft = await plans.write({ name, body: "# Sample" });
                const writer = await plans.lock(draft.id, "test user verification");
                try {
                    plan = await plans.advance(writer, {
                        type: "user_verify",
                        note: "Checked by the user.",
                        at: new Date().toISOString(),
                    });
                } finally {
                    await plans.unlock(writer);
                }
            } else if (scenario !== "missing-plan") {
                ({ plan } = await createRunningPlanFixture(projectRoot, {
                    name,
                    status: scenario === "implemented" ? "implemented" : "verified",
                }));
            }
            const planId = scenario === "different-plan" ? crypto.randomUUID() : (plan?.id ?? crypto.randomUUID());
            const fixture = await makeManagedSessionFixture({
                home: homeDir,
                projectRoot,
                assistantMessages: ["Saved legacy reply."],
                executionWorkflow:
                    plan && scenario !== "missing-attempt" && scenario !== "user-verified"
                        ? {
                              planName: plan.name,
                              triageMeta: { planId: plan.id },
                              executionAgent: "engineer",
                              executionId:
                                  scenario === "different-attempt" ? crypto.randomUUID() : plan.state.executionId,
                          }
                        : undefined,
                workflowContext: {
                    planId,
                    planName: name,
                    status: "ready_for_work",
                    routingIntent: "PLANNED_CHANGE",
                    complexity: "MEDIUM",
                },
            });
            const handle = fixture.openRuntime("tui", "legacy-reader");
            try {
                const before = await readTranscriptEvidence(fixture.transcriptPath);
                const synced = await handle.runtime.synchronizeManagedSession(handle.adoptedSessionId, {
                    replayFromStart: true,
                });
                assertEquals(synced.ok, true);
                // TUI startup refreshes project context through a metadata-only activation.
                await handle.runtime.setProjectStateContext(handle.adoptedSessionId, "");
                const snapshot = handle.runtime.getSessionSnapshot(handle.adoptedSessionId);
                const completed = scenario === "verified" || scenario === "user-verified";
                const expectedStatus = completed || scenario === "implemented" ? plan?.state.status : "ready_for_work";
                assertEquals(snapshot?.workflowContext?.status, expectedStatus);
                assertExists(snapshot);
                const sidebar = tuiSessionSidebarProjection(snapshot).workflow;
                assertEquals(
                    sidebar?.stages.find((stage) => stage.id === "completion")?.state,
                    completed ? "completed" : "upcoming",
                );
                assertEquals(await readTranscriptEvidence(fixture.transcriptPath), before);
            } finally {
                await handle.close();
                await fixture.cleanup();
            }
        });
    });
}
