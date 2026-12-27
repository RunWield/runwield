/**
 * Workspace-specific constants.
 * These are safe for both server and client environments.
 */

/** Query parameter used to preserve the active Plan Board search. */
export const PLAN_SEARCH_QUERY_PARAM = "q";

export interface PlanLifecycleActions {
    MOVE_STATUS: "move_status";
    USER_VERIFY: "user_verify";
    CLOSE_WITHOUT_VERIFICATION: "close_without_verification";
    PUT_ON_HOLD: "put_on_hold";
    RESUME_FROM_HOLD: "resume_from_hold";
    RESET_TO_DRAFT: "reset_to_draft";
}

export const PLAN_LIFECYCLE_ACTIONS: PlanLifecycleActions = {
    MOVE_STATUS: "move_status",
    USER_VERIFY: "user_verify",
    CLOSE_WITHOUT_VERIFICATION: "close_without_verification",
    PUT_ON_HOLD: "put_on_hold",
    RESUME_FROM_HOLD: "resume_from_hold",
    RESET_TO_DRAFT: "reset_to_draft",
};

export function lifecycleActionApiPath(planId: string): string {
    return `/api/plans/${encodeURIComponent(planId)}/lifecycle-action`;
}
