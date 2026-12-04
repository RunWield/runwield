import { workflowExecutionPreferences } from "@runwield/workflow/execution-preferences";
import { isPlannedChangeClassification } from "@runwield/plans/format";
import type { PlanFrontMatter } from "@runwield/plans";
import { ensureTargetBranchRef, slugify } from "@runwield/project-runtime/retained-worktree-git";

export const PLAN_BRANCH_PREFIX = "plan/";

/** Use the same full-name slug as execution worktrees. */
export function defaultPlanBranchName(planName: string): string {
    return `${PLAN_BRANCH_PREFIX}${slugify(planName)}`;
}

interface PlanBranchOptions {
    projectRoot: string;
    planName: string;
    sourceBranch?: string;
}

/** Keep existing branches intact; create missing branches without touching a checkout. */
export async function ensurePlanBranch({ projectRoot, planName, sourceBranch }: PlanBranchOptions) {
    return await ensureTargetBranchRef(projectRoot, defaultPlanBranchName(planName), sourceBranch?.trim());
}

export function isStandalonePlannedChange(attrs: Partial<PlanFrontMatter>): boolean {
    return isPlannedChangeClassification(attrs.classification) && !attrs.parentPlan?.trim();
}

/** Epic children, recorded attempts, and authored Plan Branches keep their landing. */
export function shouldAdoptPlanBranch(projectRoot: string, attrs: Partial<PlanFrontMatter>): boolean {
    return (
        isStandalonePlannedChange(attrs) &&
        !attrs.deliveryBranch?.trim() &&
        !attrs.targetBranch?.trim().startsWith(PLAN_BRANCH_PREFIX) &&
        !workflowExecutionPreferences.read(projectRoot).autoMergePlansIntoTargetBranch
    );
}
