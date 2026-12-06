import { reviewLoadedPlanDirectly as openDirectReview, type DirectReviewOptions } from "./direct-plan-review.ts";

export { getDirectPlanReviewEligibility, type DirectPlanReviewEligibility } from "./direct-plan-review.ts";

/** Inputs for opening a Plan directly from the load-plan command. */
export type LoadedPlanReviewOptions = Omit<DirectReviewOptions, "activatePlanningAgent" | "deferExecution">;

/** Direct review tells the command whether to restore the previous Agent. */
export interface LoadedPlanReviewResult {
    keepPlanAgentActive: boolean;
}

/** Present a selected saved Plan and follow the review decision. */
export async function reviewLoadedPlanDirectly({
    projectRoot,
    plan,
    agentName,
    uiAPI,
    session,
}: LoadedPlanReviewOptions): Promise<LoadedPlanReviewResult> {
    const { keepPlanAgentActive } = await openDirectReview({ projectRoot, plan, agentName, uiAPI, session });
    return { keepPlanAgentActive };
}
