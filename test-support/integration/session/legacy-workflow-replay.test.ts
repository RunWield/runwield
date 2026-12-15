import { recordPlanEvent, seedPlanController, seedPlan } from "../plans/testing/plan-state-fixture.ts";
import { withRetainedPlanFixture } from "../plans/testing/retained-plan-fixture.ts";
import { test } from "node:test";
import { assertEquals, assertExists } from "../../assertions.ts";
import { withRuntimeCommandFixture } from "../../../apps/cli/cmd/testing/runtime-command-fixture.ts";

import {
    makeManagedSessionFixture,
    readTranscriptEvidence,
} from "../session-runtime/testing/managed-session-fixture.ts";
import { tuiSessionSidebarProjection } from "../../../apps/tui/session-sidebar.ts";

for (const planState of ["matching-proof", "verified", "implemented", "missing", "different-id"] as const) {
    test(`legacy sidebar reconciles completion only from the saved attempt: ${planState}`, async () => {
        await withRuntimeCommandFixture("legacy-sidebar-", async ({ homeDir, projectRoot }) => {
            await withRetainedPlanFixture(projectRoot, async () => {
                const confirmed = planState === "matching-proof";
                const attemptId = "completed-in-place";
                const fixture = await makeManagedSessionFixture({
                    home: homeDir,
                    projectRoot,
                    assistantMessages: ["Saved legacy reply."],
                    executionWorkflow: confirmed
                        ? {
                              planName: "sample",
                              triageMeta: { planId: "sample-id", classification: "PLANNED_CHANGE" },
                              executionAgent: "engineer",
                              executionStarted: true,
                              projectRoot,
                              executionCwd: projectRoot,
                              executionMode: "non_git_in_place",
                              inPlaceAttemptId: attemptId,
                          }
                        : undefined,
                    workflowContext: {
                        planId: "sample-id",
                        planName: "sample",
                        status: "ready_for_work",
                        routingIntent: "PLANNED_CHANGE",
                        complexity: "MEDIUM",
                    },
                });
                const handle = fixture.openRuntime("tui", "legacy-reader");
                try {
                    if (planState !== "missing") {
                        await seedPlan(projectRoot, "sample", "# Sample\n", {
                            planId: planState === "different-id" ? "other-id" : "sample-id",
                            classification: "PLANNED_CHANGE",
                            status: planState === "implemented" ? "implemented" : "verified",
                        });
                        if (confirmed) {
                            await seedPlanController(
                                projectRoot,
                                { planId: "sample-id", planName: "sample" },
                                {
                                    executionMode: "non_git_in_place",
                                    inPlaceAttemptId: attemptId,
                                    deliveryEvidence: { version: 1, mode: "non_git_in_place" },
                                },
                            );
                        }
                    }
                    const before = await readTranscriptEvidence(fixture.transcriptPath);
                    const synced = await handle.runtime.synchronizeManagedSession(handle.adoptedSessionId, {
                        replayFromStart: true,
                    });
                    assertEquals(synced.ok, true);
                    assertEquals(
                        handle.runtime.getSessionSnapshot(handle.adoptedSessionId)?.workflowContext?.status,
                        confirmed ? "verified" : "ready_for_work",
                    );
                    // TUI startup refreshes project context through a metadata-only activation.
                    await handle.runtime.setProjectStateContext(handle.adoptedSessionId, "");
                    const snapshot = handle.runtime.getSessionSnapshot(handle.adoptedSessionId);
                    assertEquals(snapshot?.workflowContext?.status, confirmed ? "verified" : "ready_for_work");
                    assertExists(snapshot);
                    const sidebar = tuiSessionSidebarProjection(snapshot).workflow;
                    assertEquals(
                        sidebar?.stages.find((stage) => stage.id === "completion")?.state,
                        confirmed ? "completed" : "upcoming",
                    );
                    assertEquals(await readTranscriptEvidence(fixture.transcriptPath), before);
                    if (confirmed) {
                        await recordPlanEvent({
                            cwd: projectRoot,
                            planName: "sample",
                            event: "review_reopened",
                            currentStatus: "verified",
                        });
                        await handle.runtime.synchronizeManagedSession(handle.adoptedSessionId, {
                            replayFromStart: true,
                        });
                        assertEquals(
                            handle.runtime.getSessionSnapshot(handle.adoptedSessionId)?.workflowContext?.status,
                            "ready_for_work",
                        );
                        assertEquals(await readTranscriptEvidence(fixture.transcriptPath), before);
                    }
                } finally {
                    await handle.close();
                    await fixture.cleanup();
                }
            });
        });
    });
}
