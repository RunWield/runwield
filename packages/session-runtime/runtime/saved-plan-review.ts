import { findProductAcceptanceHandoff, workflowEvents } from "@runwield/workflow/events";
import { openPlanStore, type Plan } from "@runwield/plan-store";
import { projects } from "@runwield/projects";
import { RuntimeInteractionTypes } from "../interactions.ts";
import type { LastPlanReviewReference } from "../persistence.ts";
import type { SessionRuntime } from "../session-runtime.ts";
import type { HostedSession } from "../host.ts";
import { emitSystemStatus } from "../event-publication.ts";
import { requestSessionPlanReview } from "../plan-review.ts";
import { getDirectPlanReviewEligibility, reviewLoadedPlanDirectly } from "../direct-plan-review.ts";
import type { DirectPlanReviewResult, DirectReviewPresentation, DirectReviewIntent } from "../direct-plan-review.ts";

interface SavedPlanReviewResult {
    kind: "complete" | "unanswered" | "missing_plan" | "identity_mismatch" | "not_reviewable";
    message: string;
    executionToStart?: DirectPlanReviewResult["executionToStart"];
}

export type ReopenPlanReviewResult = {
    kind: SavedPlanReviewResult["kind"] | "busy" | "no_reference" | "live" | "starting";
    message: string;
    url?: string;
};

/** Start execution after the review operation settles in this agent. */
export async function startReopenedPlanExecution(
    runtime: SessionRuntime,
    session: HostedSession,
    execution: NonNullable<DirectPlanReviewResult["executionToStart"]>,
): Promise<void> {
    await runtime.executeApprovedPlan(session.id, execution.options);
}

interface SavedPlanReviewLocation {
    kind: "found";
    plan: Plan;
}

/** Check the saved identity before preparing a planning checkout or reopening its review. */
export async function resolveSavedPlanReview(
    projectRoot: string,
    reference: Pick<LastPlanReviewReference, "planName" | "planId">,
): Promise<SavedPlanReviewLocation | SavedPlanReviewResult> {
    try {
        const project = projects.inspect(projectRoot);
        if (!project) return { kind: "missing_plan", message: "The Session's Project is unavailable." };
        const saved = await openPlanStore(project).plans.get(reference.planId);
        if (saved.id !== reference.planId) {
            return {
                kind: "identity_mismatch",
                message: `Plan ${reference.planName} no longer has the reviewed identity.`,
            };
        }
        return { kind: "found", plan: saved };
    } catch (error) {
        return {
            kind: "missing_plan",
            message: error instanceof Error ? error.message : `Plan ${reference.planName} is unavailable.`,
        };
    }
}

export interface SavedDraftAction {
    intent: Extract<DirectReviewIntent, "resume" | "review">;
    expectedDraftRevision: string;
    onPlanningReady?: () => void;
}

/** Review the current saved document under the runtime's managed operation. */
export async function reopenSavedPlanReview(
    runtime: SessionRuntime,
    session: HostedSession,
    reference: Pick<LastPlanReviewReference, "planName" | "planId" | "planningAgentName">,
    draftAction?: SavedDraftAction,
): Promise<SavedPlanReviewResult> {
    const projectRoot = runtime.getSessionProjectRoot(session.id);
    if (!projectRoot) return { kind: "missing_plan", message: "This Session's project is unavailable." };
    const resolved = await resolveSavedPlanReview(projectRoot, reference);
    if (resolved.kind !== "found") return resolved;
    const saved = resolved.plan;
    const eligibility = getDirectPlanReviewEligibility(saved);
    if (!eligibility.eligible) {
        return {
            kind: "not_reviewable",
            message: eligibility.message || `Plan ${reference.planName} cannot be reviewed in its current status.`,
        };
    }
    const stopSignal = session.operationStopSignal;
    const uiAPI: DirectReviewPresentation = {
        appendSystemMessage: (message, isError, header) =>
            emitSystemStatus(session, message, { header, level: isError ? "error" : "info" }),
        promptSelect: async (prompt, options) => {
            if (stopSignal.aborted) return null;
            const response = await runtime.requestInteraction(session.id, {
                type: RuntimeInteractionTypes.SELECT,
                prompt,
                options,
            });
            return response.outcome === "selected" ? String(response.value) : null;
        },
    };
    const outcome = await reviewLoadedPlanDirectly({
        ...draftAction,
        projectRoot,
        plan: saved,
        agentName: reference.planningAgentName,
        activatePlanningAgent: draftAction?.intent === "review",
        deferExecution: true,
        uiAPI,
        session: bindPlanWorkflow(runtime, session),
    });
    if (draftAction?.intent === "resume")
        return {
            kind: "complete",
            message: `Planning Session opened for ${saved.name}.`,
            executionToStart: outcome.executionToStart,
        };
    return outcome.reviewUnanswered
        ? { kind: "unanswered", message: `Plan review ended without an answer. Use /plan-review to try again.` }
        : {
              kind: "complete",
              message: `Review finished for ${reference.planName}.`,
              executionToStart: outcome.executionToStart,
          };
}

function bindPlanWorkflow(runtime: SessionRuntime, session: HostedSession) {
    const { id, cwd } = session;
    let activated = false;
    return {
        cwd,
        managedRunwieldSessionId: session.getManagedMetadata()?.runwieldSessionId,
        getDraftWriter: (projectId: string, planId: string) => session.getPlanningWriter(projectId, planId),
        leaveDraft: () => session.leaveDraft(),
        switchAgent: async (agentName: string) => {
            await runtime.switchAgent(id, { agentName });
        },
        executePlan: (options: Parameters<SessionRuntime["executePlan"]>[1]) => runtime.executePlan(id, options),
        runPlanningAgent: (options: Parameters<SessionRuntime["runPlanningAgent"]>[1]) =>
            runtime.runPlanningAgent(id, options),
        runValidation: (options: Parameters<SessionRuntime["runValidation"]>[1]) => runtime.runValidation(id, options),
        runSlicerAgent: (options: Parameters<SessionRuntime["runSlicerAgent"]>[1]) =>
            runtime.runSlicerAgent(id, options),
        setActiveExecutionWorkflow: async (workflow: Parameters<SessionRuntime["setActiveExecutionWorkflow"]>[1]) => {
            await runtime.setActiveExecutionWorkflow(id, workflow);
        },
        clearActiveExecutionWorkflow: async () => {
            await runtime.clearActiveExecutionWorkflow(id);
        },
        reviewPlan: (request: Parameters<typeof requestSessionPlanReview>[3]) =>
            requestSessionPlanReview(runtime, id, cwd, request),
        readProductAcceptanceHandoff: (planId: string, acceptedRevisionId: string) =>
            findProductAcceptanceHandoff(session, planId, acceptedRevisionId),
        recordProductAcceptanceHandoff: (outcome: import("@runwield/workflow/events").PlanReviewEventPayload) => {
            const queue = workflowEvents(session);
            const event = queue.publish({ toolCallId: crypto.randomUUID(), kind: "plan_review", payload: outcome });
            queue.settle(event);
        },
        activateForPlan: async (title: string) => {
            if (activated) return;
            activated = true;
            const result = await runtime.renameSession(id, title);
            if (!result.ok) throw new Error(`Could not name the Session: ${result.error}`);
        },
    };
}
