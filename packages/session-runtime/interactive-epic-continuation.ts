import { openPlanStore, type Plan } from "@runwield/plan-store";
import { projects } from "@runwield/projects";
import { planTriage, type TriageMeta } from "@runwield/workflow/state";
import type { PlanActionEvidence } from "@runwield/workflow/plan-actions";

/**
 * Present and run the next Epic child in a live Session.
 */

import { agentRegistry } from "@runwield/agents";
import { executePlan } from "./interactive-execution.ts";
import { runPlanningAgent } from "./interactive-planning.ts";
import { decidePostExecution, decidePostPlanning } from "@runwield/workflow/decisions";
import { workflowPrompts } from "@runwield/workflow/prompts";
import { SYSTEM_SEMANTIC_REVIEW_PORT } from "@runwield/session-runtime/validation-reviewer";
import { continueWorkflowValidation } from "./interactive-validation.ts";
import { emitSystemStatus, type HostedSession } from "@runwield/session-runtime/host";
import { buildPlanSummary } from "@runwield/workflow/plan-summary";
import type { SessionManager } from "@earendil-works/pi-coding-agent";
import type { EpicContinuationResolution, WorkflowValidationResult } from "@runwield/workflow/host-contract";
import { projectGit } from "@runwield/projects";
import { sessionMechanicalValidation } from "@runwield/session-runtime/mechanical-validation";

const { primary: primaryAgentIds } = agentRegistry.ids;

/** What `runEpicChildContinuation` needs to run the child it was given. */
export interface RunEpicChildContinuationOptions {
    hostedSession: HostedSession;
    resolution: EpicContinuationResolution;
    sessionManager?: SessionManager;
}

/** The prompt handed to the Planner when a child Plan is resumed. */
function buildResumeRequest(plan: Plan, attrs: TriageMeta): string {
    return [
        `## Resuming Epic Child Plan: ${plan.name}`,
        "",
        `RunWield selected this Plan from its parent Epic. Status: ${attrs.status}.`,
        `Read the selected Plan using \`read_plan\` with \`id\` set to \`${plan.id}\`.`,
        "",
        workflowPrompts.triageReport(attrs),
    ].join("\n");
}

/**
 * Show the next child Plan the same way the manual load flow does: a loading
 * notice followed by the Plan details summary. Returns the loaded Plan, or null
 * when the child Plan is missing.
 */
export async function presentEpicChildPlan(
    hostedSession: HostedSession,
    planName: string,
    cwd = hostedSession.cwd,
): Promise<Plan | null> {
    emitSystemStatus(hostedSession, `Loading Plan: ${planName}`, { header: "RunWield" });
    const plan = await openPlanStore(await projects.open(cwd)).plans.get(planName);
    if (!plan) {
        emitSystemStatus(hostedSession, `Epic continuation stopped: child Plan not found: ${planName}`, {
            level: "warning",
            header: "RunWield",
        });
        return null;
    }
    emitSystemStatus(hostedSession, buildPlanSummary({ body: plan.body, attrs: planTriage(plan) }), { header: "Plan" });
    return plan;
}

/**
 * Execute the resolved child workflow inside the supplied fresh HostedSession.
 */
export async function runEpicChildContinuation(
    options: RunEpicChildContinuationOptions,
): Promise<WorkflowValidationResult | null> {
    const { hostedSession, resolution } = options;
    const planName = resolution.childPlanName;
    if (!["plan", "readiness_execute", "execute"].includes(resolution.kind) || !planName) return null;
    const planRoot = hostedSession.cwd;
    const { sessionManager } = options;
    const plan = await presentEpicChildPlan(hostedSession, resolution.childAttrs?.planId ?? planName, planRoot);
    if (!plan || plan.archived || plan.name !== planName) return null;

    let approvalEvidence: PlanActionEvidence | undefined;
    if (resolution.kind === "plan") {
        const triageMeta = planTriage(plan);
        const outcome = await runPlanningAgent({
            agentName: primaryAgentIds.PLANNER,
            initialRequest: buildResumeRequest(plan, triageMeta),
            intent: "resume",
            triageMeta,
            sessionManager,
            hostedSession,
            planName,
            cwd: planRoot,
        });
        const decision = decidePostPlanning(outcome, {
            planningAgentName: primaryAgentIds.PLANNER,
            fallbackTriageMeta: triageMeta,
        });
        if (decision.kind !== "execute_plan") return null;
        approvalEvidence = decision.payload.approval;
    }
    const executionResult = await executePlan({
        planName,
        triageMeta: planTriage(plan),
        approvalEvidence,
        sessionManager,
        hostedSession,
    });
    const executionDecision = decidePostExecution(executionResult, {
        planName,
        triageMeta: planTriage(plan),
        executionAgentName: hostedSession.getActiveExecutionWorkflow?.()?.executionAgent || primaryAgentIds.ENGINEER,
    });
    if (executionDecision.kind !== "run_validation") return null;
    const latestPlan = await openPlanStore(await projects.open(planRoot)).plans.get(plan.id);
    return await continueWorkflowValidation({
        hostedSession,
        planName,
        planContent: latestPlan.body,
        triageMeta: planTriage(latestPlan),
        sessionManager,
        finalAgentName: primaryAgentIds.ROUTER,
        executionContext: executionResult.executionContext,
        git: projectGit,
        localCI: sessionMechanicalValidation,
        semanticReviewPort: SYSTEM_SEMANTIC_REVIEW_PORT,
    });
}
