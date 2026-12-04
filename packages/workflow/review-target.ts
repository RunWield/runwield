import type { PlanFrontMatter } from "@runwield/plans";
import { resolveTargetBranchName } from "@runwield/project-runtime/retained-worktree-git";
import { effectiveDeliveryBranch } from "./publication-receipt.ts";

type ReviewDeliveryTarget = Pick<PlanFrontMatter, "deliveryBranch" | "targetBranch">;

export interface ReviewTarget {
    branch: string;
    baseRef?: string;
}

/** Recorded ref evidence only applies to the branch it was recorded against. */
export async function resolveReviewTarget(
    projectRoot: string,
    plan: ReviewDeliveryTarget,
    recorded: ReviewTarget,
): Promise<ReviewTarget> {
    const target = effectiveDeliveryBranch(plan);
    const branch = target ? await resolveTargetBranchName(projectRoot, target) : recorded.branch;
    return branch === recorded.branch ? recorded : { branch };
}
