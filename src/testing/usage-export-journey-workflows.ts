import { checkoutPlanDocuments } from "@runwield/plans/checkout-plan-documents";
import type { UiAPI } from "../../apps/tui/api.ts";
import { seedPlanState, seedPlan } from "../shared/testing/plan-state-fixture.ts";
import { loadPlanActionEvidence } from "@runwield/plans/workflow-observations";
import { join } from "node:path";
import { ok as assert } from "node:assert/strict";
import { fauxAssistantMessage, fauxToolCall, type AssistantMessage } from "@earendil-works/pi-ai";
import { assertEquals } from "./assertions.ts";

import { createGitPort } from "@runwield/project-runtime/git-port";
import { git } from "../shared/git-test-fixture.ts";
import { setExactProjectCustomSetting } from "@runwield/pi-ai/settings";
import { HostedSession } from "@runwield/session-runtime/host";
import { ensureRootAgentSession } from "@runwield/session-runtime/host/native-session";
import type { InteractiveSessionRuntime as SessionRuntime } from "@runwield/session-runtime/services";
import { findById } from "@runwield/project-runtime/test-fixtures";
import { createTestWorktreeAttempt } from "../shared/worktree-test-helpers.ts";
import { openPublication } from "@runwield/workflow/publication-runtime";
import { buildPlanEventUpdates, type PlanEvent, type PlanEventDetails } from "@runwield/plans/lifecycle";
import { runPlanLifecycleEventTransition } from "@runwield/plans/testing/checkout-transitions";
import { makePublicationOutcomeFixture } from "../../test-support/integration/workflow/testing/publication-outcome-fixture.ts";
import { runValidationPhase } from "@runwield/session-runtime/host/validation";
import { sessionMechanicalValidation } from "@runwield/session-runtime/mechanical-validation";
import {
    attachRecorder,
    makeUi,
    UNEXPECTED_VALIDATION_PORTS,
} from "../../test-support/integration/workflow/validation-test-helpers.ts";
import { handlePlanRecovery, SYSTEM_RECOVERY_FLOW_PORTS } from "../../apps/cli/cmd/load-plan/plan-recovery-flow.ts";
import { createPlanSessionSurface } from "../../apps/cli/cmd/load-plan/plan-session-surface.ts";

/** Real failed CI, Agent repair using real tools, rerun, publication and idempotent cleanup. */
export async function runJourneyPublication(
    root: string,
    publication: Awaited<ReturnType<typeof makePublicationOutcomeFixture>>,
    respond: (...messages: AssistantMessage[]) => void,
) {
    const session = attachRecorder(new HostedSession({ id: crypto.randomUUID(), cwd: root }), makeUi());
    try {
        await ensureRootAgentSession({ hostedSession: session, agentName: "engineer", cwd: publication.executionCwd });
        setExactProjectCustomSetting("verification_command", "test -f repair-done", publication.executionCwd);
        const plan = await checkoutPlanDocuments.open(publication.executionCwd).load("demo");
        assert(plan);
        session.setActiveExecutionWorkflow({
            planName: "demo",
            triageMeta: plan.attrs,
            executionAgent: "engineer",
            projectRoot: root,
            executionCwd: publication.executionCwd,
            executionMode: "worktree",
            worktreeId: "attempt-demo",
            worktreeBranch: "worktree/demo",
            worktreeBaseBranch: "main",
            baselineTree: await git(publication.executionCwd, ["rev-parse", "HEAD^{tree}"]),
            validationContinuation: true,
        });
        respond(
            fauxAssistantMessage(fauxToolCall("bash", { command: "touch repair-done" })),
            fauxAssistantMessage(fauxToolCall("task_completed", { message: "- Fixed the failed check." })),
        );
        const result = await runValidationPhase({
            hostedSession: session,
            planName: "demo",
            planContent: plan.markdown,
            triageMeta: plan.attrs,
            git: createGitPort(),
            localCI: { run: (args) => sessionMechanicalValidation.run({ ...args, settingsPolicy: "exact-project" }) },
            workRecordMnemotecaPort: UNEXPECTED_VALIDATION_PORTS.workRecordMnemotecaPort,
        });
        assertEquals(result.kind, "paused");
        assert("continueValidation" in result && result.continueValidation);
        const cleanup = await openPublication(root)
            .resume(await publication.confirm())
            .cleanup();
        assert(cleanup.complete, cleanup.details.join("\n"));
        assert((await openPublication(root).resume(cleanup.attempt).cleanup()).complete);
    } finally {
        session.dispose();
    }
}

/** Commit actual lifecycle events in the execution checkout, with their actual attempt identity. */
async function lifecycle(root: string, name: string, attemptId: string, event: PlanEvent, details: PlanEventDetails) {
    const result = await runPlanLifecycleEventTransition({
        projectRoot: root,
        planName: name,
        worktreeId: attemptId,
        event,
        record: async ({ beforePlan }) => {
            assert(beforePlan);
            return await seedPlanState(
                root,
                name,
                buildPlanEventUpdates(event, beforePlan.attrs.status, { ...details, triageMeta: beforePlan.attrs }),
                beforePlan.attrs,
                { expectedRevision: beforePlan.revision },
            );
        },
    });
    assertEquals(result.status, "committed", JSON.stringify(result));
}

/** One interrupted execution and one separately confirmed recovery abandonment, with no repair rounds. */
export async function runJourneyRecovery(
    home: string,
    root: string,
    runtime: SessionRuntime,
    interruptNext: (cancel: () => void) => void,
) {
    for (const name of ["ongoing", "abandon"]) {
        await seedPlan(root, name, `# ${name}\n`, {
            planId: `plan-${name}`,
            classification: "PLANNED_CHANGE",
            status: "ready_for_work",
            executionAgent: "engineer",
            humanReviewMode: "none",
        });
    }
    await git(root, ["add", "docs/plans/ongoing.md", "docs/plans/abandon.md"]);
    await git(root, ["commit", "-m", "Journey recovery Plans"]);
    for (const name of ["ongoing", "abandon"]) {
        if (name === "ongoing") {
            const created = await runtime.createSession({ cwd: root });
            let interrupted = false;
            interruptNext(() => {
                interrupted = runtime.cancelSession(created.sessionId).aborted;
            });
            const plan = await checkoutPlanDocuments.open(root).load(name);
            assert(plan);
            const evidence = await loadPlanActionEvidence(root, `plan-${name}`);
            assert(evidence.kind === "success");
            await runtime.executePlan(created.sessionId, {
                planName: name,
                triageMeta: {
                    ...plan.attrs,
                    revision: evidence.evidence.revision,
                    status: evidence.evidence.status,
                    worktree: evidence.evidence.worktree,
                },
            });
            assert(interrupted, "Execution must reach the model and be canceled");
            const workflow = runtime.getRuntimeActiveExecutionWorkflow(created.sessionId);
            assert(workflow?.executionCwd);
            const ongoing = await checkoutPlanDocuments.open(workflow.executionCwd).load(name);
            assertEquals(ongoing?.attrs.status, "in_progress");
            await runtime.closeSessionWhenIdle(created.sessionId);
            continue;
        }
        const entry = await createTestWorktreeAttempt({
            projectRoot: root,
            planName: name,
            planId: `plan-${name}`,
            attemptId: `attempt-${name}`,
            baseBranch: "main",
            baseRef: "main",
            worktreeRoot: join(home, "journey-worktrees"),
        });
        await lifecycle(entry.path, name, entry.id, "execution_started", {
            worktreeId: entry.id,
            worktreePath: entry.path,
            worktreeBranch: entry.branch,
            worktreeBaseBranch: entry.baseBranch,
            executionBaselineTree: await git(entry.path, ["rev-parse", "HEAD^{tree}"]),
        });
        const created = await runtime.createSession({ cwd: root });
        const surface = createPlanSessionSurface(runtime, created.sessionId, {
            executePlan: (options) => runtime.executePlan(created.sessionId, options),
            runPlanningAgent: (options) => runtime.runPlanningAgent(created.sessionId, options),
            runValidation: (options) => runtime.runValidation(created.sessionId, options),
            runSlicerAgent: (options) => runtime.runSlicerAgent(created.sessionId, options),
        });
        const ui = makeUi();
        const answers = ["abandon", "confirm", "cancel"];
        ui.promptSelect = () => Promise.resolve(answers.shift() || "cancel");
        // This journey only uses these recorder methods from the legacy TUI interface.
        const recoveryUi: Pick<UiAPI, "appendSystemMessage" | "promptSelect" | "promptText"> = ui;
        const plan = await checkoutPlanDocuments.open(entry.path).load(name);
        assert(plan);
        await handlePlanRecovery({
            projectRoot: root,
            plan: { ...plan, planName: name },
            agentName: "engineer",
            uiAPI: recoveryUi as UiAPI,
            session: surface,
            recordedAttempt: entry,
            ports: SYSTEM_RECOVERY_FLOW_PORTS,
        });
        assertEquals((await findById(root, entry.id))?.status, "abandoned");
        await runtime.closeSessionWhenIdle(created.sessionId);
    }
}
