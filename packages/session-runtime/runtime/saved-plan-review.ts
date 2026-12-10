import { checkoutPlanLocations, type CheckoutPlanLocation } from "@runwield/plans/checkout-plan-locations";
import { agentRegistry } from "@runwield/agents";
import { resolvePlanExecutionPolicy } from "@runwield/plans/format";
import { decidePostExecution } from "@runwield/workflow/decisions";
import { validatePostExecutionDecision, type PlanWorkflowPresentation } from "../plan-execution.ts";
import { RuntimeInteractionTypes } from "../interactions.ts";
import type { LastPlanReviewReference } from "../persistence.ts";
import type { SessionRuntime } from "../session-runtime.ts";
import type { HostedSession } from "../host.ts";
import { emitSystemStatus } from "../event-publication.ts";
import { requestSessionPlanReview } from "../plan-review.ts";
import { getDirectPlanReviewEligibility, reviewLoadedPlanDirectly } from "../direct-plan-review.ts";
import type { DirectPlanReviewResult } from "../direct-plan-review.ts";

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

/** Start execution only after the review's managed operation releases its Session writer. */
export async function startReopenedPlanExecution(
    runtime: SessionRuntime,
    session: HostedSession,
    execution: NonNullable<DirectPlanReviewResult["executionToStart"]>,
): Promise<void> {
    const { options, fallbackPlanContent } = execution;
    const result = await runtime.executePlan(session.id, options);
    const executionResult = {
        ...result,
        repairRequired: false,
        executionComplete: result.executionComplete === true,
    };
    const policy = resolvePlanExecutionPolicy(options.triageMeta || {});
    const decision = decidePostExecution(executionResult, {
        planName: options.planName,
        triageMeta: options.triageMeta || {},
        executionAgentName: policy.ok ? policy.policy.executionAgent : agentRegistry.ids.primary.ENGINEER,
    });
    const workflowSession = bindPlanWorkflow(runtime, session);
    await validatePostExecutionDecision({
        executionDecision: decision,
        executionResult,
        fallbackPlanContent,
        session: workflowSession,
    });
}

interface SavedPlanReviewLocation {
    kind: "found";
    location: CheckoutPlanLocation;
}

/** Check the saved identity before preparing a planning checkout or reopening its review. */
export async function resolveSavedPlanReview(
    projectRoot: string,
    reference: Pick<LastPlanReviewReference, "planName" | "planId">,
): Promise<SavedPlanReviewLocation | SavedPlanReviewResult> {
    let location: CheckoutPlanLocation;
    try {
        location = await checkoutPlanLocations.inspect(projectRoot, reference.planName);
    } catch (error) {
        return {
            kind: "missing_plan",
            message: error instanceof Error ? error.message : `Plan ${reference.planName} is unavailable.`,
        };
    }
    const saved = location.plan;
    if (!saved) return { kind: "missing_plan", message: `Plan ${reference.planName} is no longer available.` };
    if (saved.attrs.planId !== reference.planId) {
        return {
            kind: "identity_mismatch",
            message: `Plan ${reference.planName} no longer has the reviewed identity.`,
        };
    }
    return { kind: "found", location };
}

/** Review the current saved document under the runtime's managed operation. */
export async function reopenSavedPlanReview(
    runtime: SessionRuntime,
    session: HostedSession,
    reference: Pick<LastPlanReviewReference, "planName" | "planId" | "planningAgentName">,
): Promise<SavedPlanReviewResult> {
    const projectRoot = runtime.getSessionProjectRoot(session.id);
    if (!projectRoot) return { kind: "missing_plan", message: "This Session's project is unavailable." };
    const resolved = await resolveSavedPlanReview(projectRoot, reference);
    if (resolved.kind !== "found") return resolved;
    const saved = resolved.location.plan!;
    const eligibility = getDirectPlanReviewEligibility(saved);
    if (!eligibility.eligible) {
        return {
            kind: "not_reviewable",
            message: eligibility.message || `Plan ${reference.planName} cannot be reviewed in its current status.`,
        };
    }
    const uiAPI: PlanWorkflowPresentation = {
        appendSystemMessage: (message, isError, header) =>
            emitSystemStatus(session, message, { header, level: isError ? "error" : "info" }),
        promptSelect: async (prompt, options) => {
            const response = await runtime.requestInteraction(session.id, {
                type: RuntimeInteractionTypes.SELECT,
                prompt,
                options,
            });
            return response.outcome === "selected" ? String(response.value) : null;
        },
    };
    const outcome = await reviewLoadedPlanDirectly({
        projectRoot,
        plan: { ...saved, planName: reference.planName },
        agentName: reference.planningAgentName,
        activatePlanningAgent: false,
        deferExecution: true,
        uiAPI,
        session: bindPlanWorkflow(runtime, session),
    });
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
        activateForPlan: async (planName: string) => {
            if (activated) return;
            activated = true;
            await runtime.renameSession(id, planName);
        },
    };
}
