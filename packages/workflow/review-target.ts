import type { TriageMeta } from "./state.ts";
import { projectGit } from "@runwield/projects";
import { effectiveDeliveryBranch } from "./publication-receipt.ts";

type ReviewDeliveryTarget = Pick<TriageMeta, "deliveryBranch" | "targetBranch">;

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
    const branch = target || recorded.branch;
    if (target && branch !== recorded.branch) await projectGit.branchHead(projectRoot, branch);
    return branch === recorded.branch ? recorded : { branch };
}
