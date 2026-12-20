import { projects } from "@runwield/projects";
import { approvalHash, openPlanStore } from "@runwield/plan-store";
import { planTriage } from "@runwield/workflow/state";
import { assertEquals } from "../../assertions.ts";
import { test } from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { withRuntimeCommandFixture } from "../../../apps/cli/cmd/testing/runtime-command-fixture.ts";
import { HostedSession, recordExecutionWorkflowSnapshot } from "@runwield/session-runtime/host";
import { restoreExecutionWorkflow } from "@runwield/session-runtime/workflow-recovery";
import type { ActiveExecutionWorkflow } from "@runwield/workflow/state";

type SnapshotCase = "active" | "paused" | "stopped" | "cleared";
for (const state of ["active", "paused", "stopped", "cleared"] as SnapshotCase[]) {
    test(`execution snapshot restores ${state} state after branch compaction`, async () => {
        await withRuntimeCommandFixture("workflow-snapshot-", async ({ projectRoot }) => {
            const project = await projects.open(projectRoot);
            const { plans } = openPlanStore(project);
            const draft = await plans.write({ name: "snapshot-plan", body: "# Session snapshot" });
            await plans.approve(draft.id, approvalHash(draft.body));
            const writer = await plans.lock(draft.id, "test execution");
            const plan = await plans.start(writer, undefined, { mode: "non_git_in_place" });
            await plans.unlock(writer);
            const manager = SessionManager.inMemory(projectRoot);
            const session = new HostedSession({ cwd: projectRoot, sessionManager: manager });
            const workflow: ActiveExecutionWorkflow = {
                planName: plan.name,
                project,
                executionId: plan.state.executionId,
                executionAgent: "engineer",
                triageMeta: planTriage(plan),
                executionStarted: true,
                projectRoot,
                executionCwd: projectRoot,
                ...(state === "paused" ? { pairPauseReason: "canceled" } : {}),
                ...(state === "stopped" ? { pairPauseReason: "stop", pairStopRequested: true } : {}),
            };
            session.setActiveExecutionWorkflow(workflow);
            if (state === "cleared") session.clearActiveExecutionWorkflow();
            const resumed = new HostedSession({ cwd: projectRoot, sessionManager: manager });
            await restoreExecutionWorkflow(resumed);
            assertEquals(resumed.getActiveExecutionWorkflow(), state === "cleared" ? null : workflow);
            // The snapshot hook writes the current state into a new compacted branch.
            const compacted = SessionManager.inMemory(projectRoot);
            session.setRootSessionManager(compacted);
            recordExecutionWorkflowSnapshot(session);
            const restored = new HostedSession({ cwd: projectRoot, sessionManager: compacted });
            await restoreExecutionWorkflow(restored);
            assertEquals(restored.getActiveExecutionWorkflow(), state === "cleared" ? null : workflow);
            const size = compacted.getEntries().length;
            await restoreExecutionWorkflow(restored);
            assertEquals(compacted.getEntries().length, size);
        });
    });
}
