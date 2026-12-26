import { ok as assert, equal } from "node:assert/strict";
import { fauxAssistantMessage, fauxToolCall, type AssistantMessage } from "@earendil-works/pi-ai";
import { approvalHash, openPlanStore } from "@runwield/plan-store";
import { setExactProjectCustomSetting } from "@runwield/pi-ai/settings";
import { projects } from "@runwield/projects";
import { HostedSession } from "@runwield/session-runtime/host";
import { runValidationLoop } from "@runwield/session-runtime/host/validation";
import { ensureRootAgentSession } from "@runwield/session-runtime/host/native-session";
import { sessionMechanicalValidation } from "@runwield/session-runtime/mechanical-validation";
import type { InteractiveSessionRuntime as SessionRuntime } from "@runwield/session-runtime/services";
import { workflowExecutionPreferences } from "@runwield/workflow/execution-preferences";
import { openCheckoutWorkflow } from "@runwield/workflow/checkout";
import { executePlanAction, loadPlanActionEvidence } from "@runwield/workflow/plan-actions";
import { projectGit } from "@runwield/projects";
import { planTriage } from "@runwield/workflow/state";
import type { makePublicationOutcomeFixture } from "./publication-outcome-fixture.ts";

/** Fail verification, repair through tools and confirm Git delivery through the live Session. */
export async function runJourneyPublication(
    root: string,
    publication: Awaited<ReturnType<typeof makePublicationOutcomeFixture>>,
    respond: (...messages: AssistantMessage[]) => void,
) {
    const hostedSession = new HostedSession({ id: crypto.randomUUID(), cwd: root });
    try {
        const { plans, planId } = publication;
        const writer = await plans.lock(planId, "validation");
        const plan = await plans.get(planId);
        hostedSession.setActiveExecutionWorkflow({ ...publication.state, writer });
        await ensureRootAgentSession({ hostedSession, agentName: "engineer", cwd: publication.executionCwd });
        setExactProjectCustomSetting("verification_command", "test -f repair-done", publication.executionCwd);
        setExactProjectCustomSetting("codereview", "none", root);
        setExactProjectCustomSetting("generateManualQaChecklist", true, root);
        await workflowExecutionPreferences.update(root, "project", { key: "autoGenerateWorkRecords", enabled: false });
        respond(
            fauxAssistantMessage(fauxToolCall("bash", { command: "touch repair-done" })),
            fauxAssistantMessage(fauxToolCall("task_completed", { message: "Fixed the failed check." })),
            fauxAssistantMessage(fauxToolCall("review_diff", { command: "show", path: "feature.txt" })),
            fauxAssistantMessage(fauxToolCall("review_complete", { approved: true })),
            fauxAssistantMessage(fauxToolCall("manual_qa_completed", { checklistMarkdown: "- [ ] Read feature.txt." })),
        );
        const result = await runValidationLoop({
            hostedSession,
            planName: plan.name,
            planContent: plan.body,
            triageMeta: planTriage(plan),
            git: projectGit,
            localCI: sessionMechanicalValidation,
        });
        assert(result.kind === "verified", JSON.stringify(result));
        equal((await plans.get(planId)).state.publication.status, "published");
    } finally {
        await hostedSession.dispose();
    }
}

/** Interrupt live implementation and separately close an explicitly abandoned Plan. */
export async function runJourneyRecovery(
    _home: string,
    root: string,
    runtime: SessionRuntime,
    interruptNext: (cancel: () => void) => void,
) {
    const project = await projects.open(root);
    const { plans } = openPlanStore(project);
    const plan = await plans.write({ name: "ongoing", body: "# Ongoing implementation" });
    await plans.approve(plan.id, approvalHash(plan.body));
    const created = await runtime.createSession({ cwd: root });
    let interrupted = false;
    try {
        interruptNext(() => {
            interrupted = runtime.cancelSession(created.sessionId).aborted;
        });
        await runtime.executePlan(created.sessionId, {
            planName: plan.name,
            triageMeta: planTriage(await plans.get(plan.id)),
        });
        assert(interrupted, "Execution must reach the model and be canceled");
        equal((await plans.get(plan.id)).state.status, "in_progress");
    } finally {
        await runtime.closeSessionWhenIdle(created.sessionId);
    }

    const abandoned = await plans.write({ name: "abandon", body: "# Canceled work" });
    await plans.approve(abandoned.id, approvalHash(abandoned.body));
    const workflow = await openCheckoutWorkflow({ cwd: root, planName: abandoned.name, planId: abandoned.id });
    const attempt = await workflow.startOrResume();
    await attempt.release();
    const proof = await loadPlanActionEvidence(root, abandoned.id);
    equal(proof.kind, "success");
    const result = await executePlanAction(root, {
        planId: abandoned.id,
        expectedRevision: proof.evidence.revision,
        expectedStatus: proof.evidence.status,
        expectedWorktree: proof.evidence.worktree,
        action: "close_without_verification",
        closedWithoutVerificationReason: "The user confirmed ending the work.",
    });
    equal(result.kind, "success", JSON.stringify(result));
    return { ongoingPlanId: plan.id, abandonedPlanId: abandoned.id };
}
