import { checkoutPlanAccess } from "@runwield/plans/checkout-access";
import { checkoutPlanDocuments } from "@runwield/plans/checkout-plan-documents";
import { SAVED_APPROVAL_CHANGED, checkoutPlanApproval } from "@runwield/plans/checkout-plan-review";
import type { PlanActionEvidence } from "@runwield/plans/workflow-observations";

/**
 * Present and run the next Epic child in a live Session.
 */

import type { LoadedPlan } from "@runwield/plans/project-plan-catalog";

import { agentRegistry } from "@runwield/agents";
import { checkoutPlanLifecycle } from "@runwield/plans/project-lifecycle";
import { executePlan } from "./interactive-execution.ts";
import { runPlanningAgent } from "./interactive-planning.ts";
import { decidePostExecution, decidePostPlanning } from "@runwield/workflow/decisions";
import { workflowPrompts } from "@runwield/workflow/prompts";
import { SYSTEM_SEMANTIC_REVIEW_PORT } from "@runwield/session-runtime/validation-reviewer";
import { continueWorkflowValidation } from "./interactive-validation.ts";
import { emitSystemStatus, type HostedSession } from "@runwield/session-runtime/host";
import { buildPlanSummary } from "@runwield/workflow/plan-summary";
import type { PlanFrontMatter } from "@runwield/plans";
import type { SessionManager } from "@earendil-works/pi-coding-agent";
import type { EpicContinuationResolution, WorkflowValidationResult } from "@runwield/workflow/host-contract";
import { createGitPort } from "@runwield/project-runtime/git-port";
import { sessionMechanicalValidation } from "@runwield/session-runtime/mechanical-validation";
import { SYSTEM_WORK_RECORD_MNEMOTECA_PORT } from "@runwield/plans/work-record-mnemoteca";
import { checkoutPlanning } from "@runwield/plans/checkout-planning";

const { primary: primaryAgentIds } = agentRegistry.ids;

/** What `runEpicChildContinuation` needs to run the child it was given. */
export interface RunEpicChildContinuationOptions {
    hostedSession: HostedSession;
    resolution: EpicContinuationResolution;
    sessionManager?: SessionManager;
}

/** The prompt handed to the Planner when a child Plan is resumed. */
function buildResumeRequest(planName: string, attrs: PlanFrontMatter): string {
    return [
        `## Resuming Epic Child Plan: ${planName}`,
        "",
        `RunWield selected this Plan from its parent Epic. Status: ${attrs.status}.`,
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
): Promise<LoadedPlan | null> {
    emitSystemStatus(hostedSession, `Loading Plan: ${planName}`, { header: "RunWield" });
    const plan = await checkoutPlanDocuments.open(cwd).load(planName);
    if (!plan) {
        emitSystemStatus(hostedSession, `Epic continuation stopped: child Plan not found: ${planName}`, {
            level: "warning",
            header: "RunWield",
        });
        return null;
    }
    emitSystemStatus(hostedSession, buildPlanSummary(plan), { header: "Plan" });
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
    const projectRoot = hostedSession.cwd;
    const access = await checkoutPlanAccess.select(projectRoot, planName, resolution.childAttrs?.planId);
    return access
        ? await checkoutPlanAccess.withAccess(projectRoot, access, () => runEpicChild(options, planName), planName)
        : await runEpicChild(options, planName);
}

async function runEpicChild(
    { hostedSession, resolution, sessionManager }: RunEpicChildContinuationOptions,
    planName: string,
): Promise<WorkflowValidationResult | null> {
    const { documentRoot: planRoot } = await checkoutPlanning.prepareSession({
        projectRoot: hostedSession.cwd,
        planName,
    });
    const plan = await presentEpicChildPlan(hostedSession, planName, planRoot);
    if (!plan) return null;

    let approvalEvidence: PlanActionEvidence | undefined;
    if (resolution.kind === "plan") {
        const outcome = await runPlanningAgent({
            agentName: primaryAgentIds.PLANNER,
            initialRequest: buildResumeRequest(planName, plan.attrs),
            intent: "resume",
            triageMeta: plan.attrs,
            sessionManager,
            hostedSession,
            planName,
            cwd: planRoot,
        });
        const decision = decidePostPlanning(outcome, {
            planningAgentName: primaryAgentIds.PLANNER,
            fallbackTriageMeta: plan.attrs,
        });
        if (decision.kind !== "execute_plan") return null;
        if (decision.payload.approval) {
            approvalEvidence = await checkoutPlanApproval.readExecutionEvidence(
                planRoot,
                planName,
                decision.payload.approval,
            );
            if (!approvalEvidence) {
                emitSystemStatus(hostedSession, SAVED_APPROVAL_CHANGED, { header: "RunWield" });
                return null;
            }
        }
    }

    if (resolution.kind === "readiness_execute") {
        await checkoutPlanLifecycle.applyWorkflowEvent({
            cwd: planRoot,
            planName,
            event: "readiness_passed",
            currentStatus: "approved",
            details: { triageMeta: plan.attrs },
        });
        plan.attrs.status = "ready_for_work";
    }

    const executionResult = await executePlan({
        planName,
        triageMeta: plan.attrs,
        approvalEvidence,
        sessionManager,
        hostedSession,
    });
    const executionDecision = decidePostExecution(executionResult, {
        planName,
        triageMeta: plan.attrs,
        executionAgentName: hostedSession.getActiveExecutionWorkflow?.()?.executionAgent || primaryAgentIds.ENGINEER,
    });
    if (executionDecision.kind !== "run_validation") return null;
    const latestPlan = await checkoutPlanDocuments.open(planRoot).load(planName);
    return await continueWorkflowValidation({
        hostedSession,
        planName,
        planContent: latestPlan?.markdown || plan.markdown || plan.body || "",
        triageMeta: latestPlan?.attrs || plan.attrs,
        sessionManager,
        finalAgentName: primaryAgentIds.ROUTER,
        executionContext: executionResult.executionContext,
        git: createGitPort(),
        localCI: sessionMechanicalValidation,
        workRecordMnemotecaPort: SYSTEM_WORK_RECORD_MNEMOTECA_PORT,
        semanticReviewPort: SYSTEM_SEMANTIC_REVIEW_PORT,
    });
}
