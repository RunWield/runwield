/**
 * Workspace-specific constants.
 * These are safe for both server and client environments.
 */

/** Query parameter used to preserve the active Plan Board search. */
export const PLAN_SEARCH_QUERY_PARAM = "q";

export { PLAN_LIFECYCLE_ACTIONS, type PlanLifecycleActions } from "@runwield/owner-coordination/plan-presentation-actions";

export function lifecycleActionApiPath(planId: string): string {
    return `/api/plans/${encodeURIComponent(planId)}/lifecycle-action`;
}
