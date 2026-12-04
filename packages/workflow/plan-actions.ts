import type { PlanFrontMatter } from "@runwield/plans";
import {
    getPlanLifecycleActionMetadata,
    samePlanWorktreeExpectation,
    type BasicPlanEvent,
    type PlanEventDetails,
    type PlanStatus,
    type PlanWorktreeExpectation,
    type ProjectPlanLifecycleResult,
} from "@runwield/plans/lifecycle";
import {
    planActionStatus,
    loadPlanActionEvidence,
    type PlanActionEvidence,
    type PlanActionRecovery,
} from "@runwield/plans/workflow-observations";

export type PlanActionName =
    | "move_status"
    | "user_verify"
    | "close_without_verification"
    | "put_on_hold"
    | "resume_from_hold"
    | "reset_to_draft";

export type PlanActionRequest = {
    planId: string;
    expectedRevision: string;
    expectedStatus: string;
    expectedWorktree: PlanWorktreeExpectation;
    action: PlanActionName;
    targetStatus?: string;
    holdReason?: string;
    acceptResumeWarnings?: boolean;
    userVerificationNote?: string;
    closedWithoutVerificationReason?: string;
};

export type PlanActionResult =
    | { kind: "success"; message: string; evidence: PlanActionEvidence }
    | { kind: "refresh_required"; message: string; evidence: PlanActionEvidence }
    | PlanActionRecovery
    | { kind: "invalid_action"; message: string }
    | { kind: "activation_unavailable"; message: string };

const SETTLED_WORKTREE_STATUSES = new Set(["abandoned", "none"]);

export const SAVED_APPROVAL_CHANGED =
    "Plan approval was saved. Its reviewed revision is unavailable. Open the saved Plan to continue.";

type ExpectedPlanActionEvidence = Pick<PlanActionEvidence, "planId" | "planName" | "revision" | "status"> &
    Partial<Pick<PlanActionEvidence, "worktree" | "controllerEvidence">>;

export type PlanActionEvidenceMismatch = "identity" | "revision" | "status" | "worktree" | "controller";

/** Compare a fresh observation to accepted evidence. Older approvals can omit optional guards. */
export function planActionEvidenceMismatch(
    current: PlanActionEvidence,
    expected: ExpectedPlanActionEvidence,
): PlanActionEvidenceMismatch | undefined {
    if (current.planId !== expected.planId || current.planName !== expected.planName) return "identity";
    if (current.revision !== expected.revision) return "revision";
    if (current.status !== expected.status) return "status";
    if (expected.worktree && !samePlanWorktreeExpectation(current.worktree, expected.worktree)) return "worktree";
    if (expected.controllerEvidence && current.controllerEvidence !== expected.controllerEvidence) return "controller";
}

/** Return only the still-current execution generation of an accepted approval. */
export async function readApprovedExecutionEvidence(
    cwd: string,
    planName: string,
    approved: ProjectPlanLifecycleResult &
        Partial<Pick<PlanActionEvidence, "reviewOperationId" | "worktree" | "controllerEvidence">>,
): Promise<PlanActionEvidence | undefined> {
    const result = await loadPlanActionEvidence(cwd, approved.planId);
    if (result.kind !== "success") return;
    const expected = { ...approved, planName, status: "ready_for_work" };
    if (!planActionEvidenceMismatch(result.evidence, expected))
        return {
            ...result.evidence,
            ...(approved.reviewOperationId && { reviewOperationId: approved.reviewOperationId }),
        };
}

export function validatePlanActionRequest(request: PlanActionRequest): string | null {
    if (!request.planId || !request.expectedRevision || !request.expectedStatus) {
        return "Plan action requires current Plan evidence.";
    }
    if (!request.expectedWorktree) return "Plan action requires explicit worktree evidence.";
    if (request.action === "move_status" && !request.targetStatus) return "Manual status move requires targetStatus.";
    if (request.action === "user_verify" && !request.userVerificationNote?.trim()) {
        return "A User Verification note is required.";
    }
    if (request.action === "close_without_verification" && !request.closedWithoutVerificationReason?.trim()) {
        return "A close-without-verification reason is required.";
    }
    return null;
}

export function planActionEvent(
    request: PlanActionRequest,
    attrs: PlanFrontMatter,
):
    | { event: BasicPlanEvent; details: PlanEventDetails; message: string }
    | {
          error: string;
      } {
    const status = planActionStatus(attrs);
    const metadata = getPlanLifecycleActionMetadata(status, attrs);
    const details: PlanEventDetails = { triageMeta: attrs };
    if (request.action === "move_status") {
        const targetStatus = String(request.targetStatus || "");
        if (!metadata.allowedManualTargetStatuses.includes(targetStatus as PlanStatus)) {
            return { error: metadata.blockedReasons.move_status || `Manual move to ${targetStatus} is blocked.` };
        }
        details.manualTargetStatus = targetStatus as PlanStatus;
        return { event: "manual_status_change", details, message: `Plan moved to ${targetStatus}.` };
    }
    if (request.action === "user_verify") {
        if (!metadata.canUserVerify) return { error: metadata.blockedReasons.user_verify };
        details.userVerificationNote = request.userVerificationNote?.trim();
        return {
            event: "manual_user_verified",
            details,
            message: "Plan marked User Verified. RunWield Workflow Validation was not claimed.",
        };
    }
    if (request.action === "close_without_verification") {
        if (!metadata.canCloseWithoutVerification) return { error: metadata.blockedReasons.close_without_verification };
        details.closedWithoutVerificationReason = request.closedWithoutVerificationReason?.trim();
        return {
            event: "manual_closed_without_verification",
            details,
            message: "Plan closed without Workflow Validation.",
        };
    }
    if (request.action === "put_on_hold") {
        if (!metadata.canPutOnHold) return { error: metadata.blockedReasons.put_on_hold };
        details.holdReason = request.holdReason;
        details.heldFromStatus = status;
        details.holdStalenessBaseline =
            typeof attrs.executionBaselineTree === "string" ? attrs.executionBaselineTree : undefined;
        return {
            event: "plan_held",
            details,
            message:
                attrs.classification === "PROJECT"
                    ? "Epic put on hold. Child Plan statuses were not changed."
                    : "Plan put on hold.",
        };
    }
    if (request.action === "resume_from_hold") {
        if (!metadata.canResumeFromHold) return { error: metadata.blockedReasons.resume_from_hold };
        details.heldFromStatus = typeof attrs.heldFromStatus === "string" ? attrs.heldFromStatus : undefined;
        return { event: "hold_resumed", details, message: `Plan resumed to ${details.heldFromStatus}.` };
    }
    if (request.action === "reset_to_draft") {
        if (!metadata.canResetToDraft) return { error: metadata.blockedReasons.reset_to_draft };
        const worktreeStatus = typeof attrs.worktreeStatus === "string" ? attrs.worktreeStatus : "none";
        if (!SETTLED_WORKTREE_STATUSES.has(worktreeStatus)) {
            return { error: "Reset to draft is blocked until the recorded worktree attempt is abandoned or settled." };
        }
        return {
            event: "hold_reset_to_draft",
            details,
            message: "Held Plan reset to draft after worktree attempt resolution.",
        };
    }
    return { error: "Unknown lifecycle action." };
}
