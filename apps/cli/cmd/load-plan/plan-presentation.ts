/**
 * @module cmd/load-plan/plan-presentation
 * How a Plan is shown to the user, and the prompts handed to planning agents.
 *
 * Pure formatting: every function here takes Plan data and returns text. Nothing
 * in this module reads or writes the Plan store, so it needs no fixture to test.
 */

import { workflowPrompts } from "@runwield/workflow/prompts";
import { agentRegistry } from "@runwield/agents";
import type { PlanFrontMatter } from "@runwield/plans";

/**
 * Build the resume request handed to the planning agent.
 */
export function buildResumeRequest(planName: string, attrs: Partial<PlanFrontMatter>): string {
    return [
        `## Resuming Plan: ${planName}`,
        "",
        `The user re-opened docs/plans/${planName}.md, last saved with status: ${attrs.status}.`,
        "",
        workflowPrompts.triageReport(attrs),
    ].join("\n");
}

/**
 * Build the prompt that sends a ready Plan back to the planning agent for
 * direct re-review without first opening the local review UI.
 */
export function buildPlanningReReviewRequest(planName: string, agentName: string): string {
    const reviewPurpose =
        agentName === agentRegistry.ids.primary.ARCHITECT
            ? "Architect re-review before decomposition"
            : "Planner re-review before execution";
    return [
        `## Plan Re-review Requested: ${planName}`,
        "",
        `The user wants docs/plans/${planName}.md to go back through ${reviewPurpose}, without opening the`,
        "local review UI first. No feedback was submitted with the request.",
    ].join("\n");
}
