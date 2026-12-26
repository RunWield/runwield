/** Every saved Plan status. Use these values in place of string literals. */
export const PlanStatuses = {
    DRAFT: "draft",
    APPROVED: "approved",
    READY_FOR_WORK: "ready_for_work",
    READY_FOR_DECOMPOSITION: "ready_for_decomposition",
    IN_PROGRESS: "in_progress",
    IMPLEMENTED: "implemented",
    REVIEWED: "reviewed",
    VERIFIED: "verified",
    USER_VERIFIED: "user_verified",
    CLOSED_WITHOUT_VERIFICATION: "closed_without_verification",
    ON_HOLD: "on_hold",
    FAILED: "failed",
} as const;

export type PlanStatus = (typeof PlanStatuses)[keyof typeof PlanStatuses];
