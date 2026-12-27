import { test } from "node:test";
import { ok as assert, strictEqual } from "node:assert/strict";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { HostedSession } from "@runwield/session-runtime/host";
import { appendExecutionWorkflowSnapshot } from "@runwield/session-runtime/transcript";
import { restoreExecutionWorkflow } from "@runwield/session-runtime/workflow-recovery";
import { hasFinalPairAssent } from "@runwield/session-runtime/pair-checkpoints";
import { planTriage, type ActiveExecutionWorkflow } from "@runwield/workflow/state";
import { withRuntimeCommandFixture } from "../../../apps/cli/cmd/testing/runtime-command-fixture.ts";
import { createRunningPlanFixture } from "./testing-plan.ts";

test("Session recovery uses the current Plan name and requires the same Project, Plan, and execution ID", async () => {
    await withRuntimeCommandFixture("workflow-recovery-", async ({ projectRoot }) => {
        const { project, store, plan } = await createRunningPlanFixture(projectRoot, { name: "saved-plan" });
        const workflow: ActiveExecutionWorkflow = {
            project,
            planName: plan.name,
            triageMeta: planTriage(plan),
            executionAgent: "engineer",
            executionStarted: true,
            executionMode: "non_git_in_place",
            executionId: plan.state.executionId,
            projectRoot,
            executionCwd: projectRoot,
        };
        await store.plans.rename(plan.id, "renamed-plan");
        await store.plans.write({ name: "saved-plan", body: "# Different Plan" });
        const alternatives = [
            { ...workflow, executionId: crypto.randomUUID() },
            { ...workflow, project: { ...project, id: crypto.randomUUID() } },
            { ...workflow, triageMeta: { ...workflow.triageMeta, planId: crypto.randomUUID() } },
            { ...workflow, executionId: undefined },
            null,
        ];
        for (const snapshot of [workflow, ...alternatives]) {
            const manager = SessionManager.inMemory(projectRoot);
            appendExecutionWorkflowSnapshot(manager, snapshot);
            const session = new HostedSession({ cwd: projectRoot, sessionManager: manager });
            try {
                const entries = manager.getEntries();
                await restoreExecutionWorkflow(session);
                strictEqual(
                    session.getActiveExecutionWorkflow()?.planName,
                    snapshot === workflow ? "renamed-plan" : undefined,
                );
                strictEqual(manager.getEntries().length, entries.length);
            } finally {
                session.dispose();
            }
        }
    });
});

test("restored Pair assent belongs to the saved Plan and execution attempt", async () => {
    await withRuntimeCommandFixture("workflow-pair-recovery-", async ({ projectRoot }) => {
        const { project, plan } = await createRunningPlanFixture(projectRoot, { name: "pair-plan" });
        assert(plan.state.executionId);
        const workflow: ActiveExecutionWorkflow = {
            project,
            planName: plan.name,
            triageMeta: planTriage(plan),
            executionAgent: "engineer",
            executionStarted: true,
            executionMode: "non_git_in_place",
            executionId: plan.state.executionId,
            inPlaceAttemptId: plan.state.executionId,
            collaborationStyle: "pair",
            projectRoot,
            executionCwd: projectRoot,
        };
        const manager = SessionManager.inMemory(projectRoot);
        const checkpointId = crypto.randomUUID();
        const common = {
            version: 1,
            checkpointId,
            timestampMs: Date.now(),
            workflowAttemptKey: `in-place:${plan.state.executionId}`,
            workflow,
        };
        manager.appendCustomEntry("runwield.pair_checkpoint", {
            ...common,
            state: "reported",
            checkpointNumber: 1,
            report: { final: true, summary: "Implementation is ready for verification." },
            source: { runtimeTurnId: "report", requestId: "report", attemptId: "report" },
        });
        manager.appendCustomEntry("runwield.pair_checkpoint", {
            ...common,
            state: "resolved",
            decision: "continue",
            userTurn: { runtimeTurnId: "decision", requestId: "decision", attemptId: "decision" },
        });
        appendExecutionWorkflowSnapshot(manager, workflow);
        const session = new HostedSession({ cwd: projectRoot, sessionManager: manager });
        try {
            await restoreExecutionWorkflow(session);
            strictEqual(hasFinalPairAssent(session, workflow), true);
            strictEqual(
                hasFinalPairAssent(session, { ...workflow, triageMeta: { planId: crypto.randomUUID() } }),
                false,
            );
            strictEqual(hasFinalPairAssent(session, { ...workflow, inPlaceAttemptId: crypto.randomUUID() }), false);
            strictEqual(hasFinalPairAssent(session, { ...workflow, executionCwd: project.path }), false);
        } finally {
            session.dispose();
        }
    });
});
