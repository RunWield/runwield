import { createRunningPlanFixture } from "./testing-plan.ts";
import { test } from "node:test";
import { assertEquals, assertExists } from "../../assertions.ts";
import { withRuntimeCommandFixture } from "../../../apps/cli/cmd/testing/runtime-command-fixture.ts";

import {
    makeManagedSessionFixture,
    readTranscriptEvidence,
} from "../session-runtime/testing/managed-session-fixture.ts";
import { tuiSessionSidebarProjection } from "../../../apps/tui/session-sidebar.ts";

for (const planState of ["verified", "implemented", "missing", "different-id"] as const) {
    test(`legacy sidebar reconciles completion only from the same Plan: ${planState}`, async () => {
        await withRuntimeCommandFixture("legacy-sidebar-", async ({ homeDir, projectRoot }) => {
            const saved =
                planState === "missing"
                    ? undefined
                    : await createRunningPlanFixture(projectRoot, {
                          name: "sample",
                          status: planState === "implemented" ? "implemented" : "verified",
                      });
            const planId = planState === "different-id" ? crypto.randomUUID() : (saved?.plan.id ?? crypto.randomUUID());
            const fixture = await makeManagedSessionFixture({
                home: homeDir,
                projectRoot,
                assistantMessages: ["Saved legacy reply."],
                workflowContext: {
                    planId,
                    planName: "sample",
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
                assertEquals(
                    snapshot?.workflowContext?.status,
                    planState === "verified" ? "verified" : "ready_for_work",
                );
                assertExists(snapshot);
                const sidebar = tuiSessionSidebarProjection(snapshot).workflow;
                assertEquals(
                    sidebar?.stages.find((stage) => stage.id === "completion")?.state,
                    planState === "verified" ? "completed" : "upcoming",
                );
                assertEquals(await readTranscriptEvidence(fixture.transcriptPath), before);
            } finally {
                await handle.close();
                await fixture.cleanup();
            }
        });
    });
}
