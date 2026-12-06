import type { PlanFrontMatter } from "@runwield/plans";
import { checkoutWorkflowPreparation } from "@runwield/plans/checkout-workflow-preparation";
import { prepareWorktreeRegistry } from "@runwield/plans/checkout-worktree-registry";
import {
    getPlanLifecycleActionMetadata,
    samePlanWorktreeExpectation,
    type BasicPlanEvent,
    type PlanEventDetails,
    type PlanStatus,
    type PlanWorktreeExpectation,
} from "@runwield/plans/lifecycle";
import { checkoutPlanLifecycle } from "@runwield/plans/project-lifecycle";
import { PlanningNotStartedError } from "@runwield/plans/retained-plan-location";
import { StalePlanWriteError } from "@runwield/plans/store";
import { RegisteredPlanDocumentUnavailableError } from "@runwield/plans/store-errors";
import {
    loadPlanActionEvidence,
    observePlanAction,
    planActionAttemptExpectation,
    planActionStatus,
    readPlanActionCandidate,
    sanitizePlanActionMessage,
    type PlanActionEvidence,
    type PlanActionRecovery,
} from "@runwield/plans/workflow-observations";
import { WorktreeRegistryAmbiguityError } from "@runwield/project-runtime/registry-inspection";
import { readPlanActionWorktreeEvidence } from "@runwield/project-runtime/retained-registry";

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

/** Prepare the journal and commit the Workflow's action through the public lifecycle. */
export async function executePlanAction(projectRoot: string, request: PlanActionRequest): Promise<PlanActionResult> {
    const invalid = validatePlanActionRequest(request);
    if (invalid) return { kind: "invalid_action", message: invalid };
    try {
        await prepareWorktreeRegistry(projectRoot);
        const candidate = await readPlanActionCandidate(projectRoot, request.planId);
        if (candidate.kind !== "ok") return candidate;
        const { registry, requiresOriginalCheckout, source } = candidate;
        if (requiresOriginalCheckout && registry.live)
            return {
                kind: "recovery_required",
                message: "Open the original execution checkout before applying this Plan action.",
                entryIds: [registry.live.id],
            };
        if (
            request.expectedWorktree.kind === "attempt" &&
            (!registry.live ||
                !samePlanWorktreeExpectation(request.expectedWorktree, planActionAttemptExpectation(registry.live)))
        ) {
            return {
                kind: "recovery_required",
                message:
                    "The worktree attempt changed after this action loaded. Review recovery before mutating the Plan.",
                entryIds: [request.expectedWorktree.id, ...(registry.live ? [registry.live.id] : [])],
            };
        }
        await checkoutWorkflowPreparation.prepareWorkflow(projectRoot, source.plan.planName);
    } catch (error) {
        let registry;
        try {
            registry = await readPlanActionWorktreeEvidence(projectRoot, request.planId);
        } catch {
            return {
                kind: "invalid_action",
                message: sanitizePlanActionMessage(error instanceof Error ? error.message : String(error)),
            };
        }
        if (
            error instanceof WorktreeRegistryAmbiguityError ||
            error instanceof RegisteredPlanDocumentUnavailableError ||
            registry.kind !== "ok" ||
            registry.live
        ) {
            return {
                kind: "recovery_required",
                message: sanitizePlanActionMessage(
                    registry.kind !== "ok"
                        ? registry.message
                        : error instanceof WorktreeRegistryAmbiguityError
                          ? "Worktree registry evidence changed. Review recovery before continuing."
                          : error instanceof Error
                            ? error.message
                            : String(error),
                ),
                entryIds: registry.kind !== "ok" ? registry.entryIds : registry.live ? [registry.live.id] : [],
            };
        }
        return {
            kind: "invalid_action",
            message: sanitizePlanActionMessage(error instanceof Error ? error.message : String(error)),
        };
    }
    const resolved = await observePlanAction(projectRoot, request.planId);
    if (resolved.kind !== "ok") return resolved;
    const { cwd, attrs, evidence: currentEvidence } = resolved;
    const { planId, planName, status, revision, worktree } = currentEvidence;
    if (revision !== request.expectedRevision || status !== request.expectedStatus) {
        return {
            kind: "refresh_required",
            message: "Plan changed after this action loaded. Refresh the Plan and retry.",
            evidence: currentEvidence,
        };
    }
    const live = worktree.kind === "attempt" ? worktree : null;
    if (request.expectedWorktree.kind === "none" && live) {
        return {
            kind: "recovery_required",
            message: "A worktree attempt appeared after this action loaded. Review recovery before mutating the Plan.",
            entryIds: [live.id],
        };
    }
    if (request.expectedWorktree.kind === "attempt") {
        if (!live) {
            return {
                kind: "recovery_required",
                message: "The expected worktree attempt is no longer active. Review recovery before mutating the Plan.",
                entryIds: [request.expectedWorktree.id],
            };
        }
        if (!samePlanWorktreeExpectation(request.expectedWorktree, live)) {
            return {
                kind: "recovery_required",
                message:
                    "The worktree attempt changed after this action loaded. Review recovery before mutating the Plan.",
                entryIds: [live.id, request.expectedWorktree.id],
            };
        }
    }
    const dispatch = planActionEvent(request, attrs);
    if ("error" in dispatch) return { kind: "invalid_action", message: dispatch.error };
    try {
        await checkoutPlanLifecycle.applyObservedEvent(
            cwd,
            { planId, planName, status: attrs.status || "draft", revision },
            dispatch.event,
            dispatch.details,
        );
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (error instanceof StalePlanWriteError || message.includes("changed on disk")) {
            return {
                kind: "refresh_required",
                message: "Plan changed before the lifecycle mutation committed. Refresh the Plan and retry.",
                evidence: currentEvidence,
            };
        }
        return {
            kind: "invalid_action",
            message: error instanceof PlanningNotStartedError ? error.message : sanitizePlanActionMessage(message),
        };
    }
    const next = await loadPlanActionEvidence(projectRoot, planId);
    if (next.kind !== "success") return next;
    return { kind: "success", message: dispatch.message, evidence: next.evidence };
}
