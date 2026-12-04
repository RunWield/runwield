import { PlanningNotStartedError } from "@runwield/plans/retained-plan-location";
import { preparePlanWorkflow } from "../../plan-store/index.ts";
import { withProjectRuntimeReadScope } from "@runwield/project-runtime/layout";
/** Shared Plan action evidence and lifecycle executor. */

import { type PlanFrontMatter } from "@runwield/plans";
import { StalePlanWriteError } from "@runwield/plans/store";
import { getPlanRevisionForText } from "@runwield/plans/format";
import { planDocumentsForCheckout } from "../../plan-store/index.ts";
import { retainedApprovalControllerEvidence } from "../../plan-store/index.ts";
import { prepareWorktreeRegistry } from "../../plan-store/index.ts";
import { readPlanActionWorktreeEvidence } from "@runwield/project-runtime/retained-registry";
import { WorktreeRegistryAmbiguityError } from "@runwield/project-runtime/registry-inspection";
import { RegisteredPlanDocumentUnavailableError } from "@runwield/plans/store-errors";
import {
    getPlanLifecycleActionMetadata,
    type BasicPlanEvent,
    type PlanEventDetails,
    type ProjectPlanLifecycleResult,
    type PlanStatus,
    type PlanWorktreeExpectation,
} from "@runwield/plans/lifecycle";
import { applyObservedPlanEvent } from "../../plan-store/index.ts";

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

export type PlanActionEvidence = {
    planId: string;
    planName: string;
    revision: string;
    status: string;
    worktree: PlanWorktreeExpectation;
    reviewOperationId?: string;
    controllerEvidence?: string;
};

export type PlanActionResult =
    | { kind: "success"; message: string; evidence: PlanActionEvidence }
    | { kind: "refresh_required"; message: string; evidence: PlanActionEvidence }
    | { kind: "recovery_required"; message: string; entryIds: string[] }
    | { kind: "invalid_action"; message: string }
    | { kind: "activation_unavailable"; message: string };

type WorktreeEntry = {
    id: string;
    planId?: string;
    status: string;
    branch: string;
    baseBranch: string;
    baseRef: string;
    baseCommit: string;
};

const SETTLED_WORKTREE_STATUSES = new Set(["abandoned", "none"]);
type WorktreeEvidenceResult = Awaited<ReturnType<typeof readPlanActionWorktreeEvidence>>;
type WorktreeEvidenceOk = Extract<WorktreeEvidenceResult, { kind: "ok" }>;

type PlanActionAuthority = {
    cwd: string;
    planId: string;
    planName: string;
    attrs: PlanFrontMatter;
    markdown: string;
    revision?: string;
};

type PlanActionAuthorityResult =
    | { kind: "ok"; plan: PlanActionAuthority; registry: WorktreeEvidenceOk }
    | Extract<PlanActionResult, { kind: "recovery_required" | "invalid_action" }>;

function sanitizeMessage(message: string): string {
    if (message.includes("remote-canonical") || message.includes("wld plans pull")) return message;
    if (/[/\\]|[A-Za-z]:/.test(message)) return "Plan action evidence check failed.";
    return message;
}

function toAttemptExpectation(entry: WorktreeEntry): PlanWorktreeExpectation {
    return {
        kind: "attempt",
        id: entry.id,
        planId: entry.planId || "",
        status: entry.status,
        branch: entry.branch,
        baseBranch: entry.baseBranch,
        baseRef: entry.baseRef,
        baseCommit: entry.baseCommit,
    };
}

function sameAttempt(expected: Extract<PlanWorktreeExpectation, { kind: "attempt" }>, current: WorktreeEntry): boolean {
    return (
        expected.id === current.id &&
        expected.planId === (current.planId || "") &&
        expected.status === current.status &&
        expected.branch === current.branch &&
        expected.baseBranch === current.baseBranch &&
        expected.baseRef === current.baseRef &&
        expected.baseCommit === current.baseCommit
    );
}

function currentStatus(attrs: PlanFrontMatter): PlanStatus {
    return String(attrs.status || "draft") as PlanStatus;
}

async function resolvePlanActionAuthority(projectRoot: string, planId: string): Promise<PlanActionAuthorityResult> {
    return await withProjectRuntimeReadScope<PlanActionAuthorityResult>(async () => {
        try {
            const registry = await readPlanActionWorktreeEvidence(projectRoot, planId);
            if (registry.kind !== "ok") {
                return {
                    kind: "recovery_required",
                    message: sanitizeMessage(registry.message),
                    entryIds: registry.entryIds,
                };
            }
            const primaryPlan = await planDocumentsForCheckout(projectRoot)
                .evidenceById(planId)
                .catch((error) => {
                    if (registry.live) return null;
                    throw error;
                });
            if (primaryPlan?.readAvailability?.kind === "pending") {
                return {
                    kind: "invalid_action",
                    message:
                        primaryPlan.readAvailability.message ||
                        "Workflow details pending. Load this Plan to prepare its workflow.",
                };
            }
            if (!primaryPlan) {
                return {
                    kind: "recovery_required",
                    message:
                        "The execution Plan could not be read. Restore its file from Git history or a backup, then try again. Your files are unchanged.",
                    entryIds: registry.live ? [registry.live.id] : [],
                };
            }
            const executionPlan = registry.live?.path
                ? await planDocumentsForCheckout(registry.live.path)
                      .load(primaryPlan.planName)
                      .catch(() => null)
                : null;
            if (executionPlan?.readAvailability?.kind === "pending") {
                return {
                    kind: "invalid_action",
                    message:
                        executionPlan.readAvailability.message ||
                        "Workflow details pending. Load this Plan to prepare its workflow.",
                };
            }
            if (registry.live && (!executionPlan || executionPlan.attrs.planId !== primaryPlan.planId)) {
                return {
                    kind: "recovery_required",
                    message: "RunWield could not confirm the saved implementation. Your work is unchanged.",
                    entryIds: [registry.live.id],
                };
            }
            const plan: PlanActionAuthority = executionPlan
                ? {
                      cwd: registry.live?.path || projectRoot,
                      planId: primaryPlan.planId,
                      planName: primaryPlan.planName,
                      attrs: executionPlan.attrs,
                      markdown: executionPlan.markdown,
                      revision: executionPlan.revision,
                  }
                : {
                      cwd: projectRoot,
                      planId: primaryPlan.planId,
                      planName: primaryPlan.planName,
                      attrs: primaryPlan.attrs,
                      markdown: primaryPlan.markdown,
                      revision: primaryPlan.revision,
                  };
            return { kind: "ok", plan, registry };
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            return { kind: "invalid_action", message: sanitizeMessage(message) };
        }
    });
}

export async function loadPlanActionEvidence(projectRoot: string, planId: string): Promise<PlanActionResult> {
    const resolved = await resolvePlanActionAuthority(projectRoot, planId);
    if (resolved.kind !== "ok") return resolved;
    const { plan, registry } = resolved;
    const revision = plan.revision || (await getPlanRevisionForText(plan.markdown));
    return {
        kind: "success",
        message: "Plan action evidence loaded.",
        evidence: {
            planId: plan.planId,
            planName: plan.planName,
            revision,
            status: currentStatus(plan.attrs),
            worktree: registry.live ? toAttemptExpectation(registry.live) : { kind: "none" },
            ...((plan.attrs.retainedReviewApprovalId || plan.attrs.retainedReviewExecution) && {
                controllerEvidence: retainedApprovalControllerEvidence(plan.attrs),
            }),
        },
    };
}

export const SAVED_APPROVAL_CHANGED =
    "Plan approval was saved. Its reviewed revision is unavailable. Open the saved Plan to continue.";

export async function readApprovedExecutionEvidence(
    cwd: string,
    planName: string,
    approved: ProjectPlanLifecycleResult & {
        reviewOperationId?: string;
        worktree?: PlanWorktreeExpectation;
        controllerEvidence?: string;
    },
): Promise<PlanActionEvidence | undefined> {
    const result = await loadPlanActionEvidence(cwd, approved.planId).catch(() => null);
    if (!result || result.kind !== "success") return undefined;
    const { evidence } = result;
    if (
        evidence.planId === approved.planId &&
        evidence.planName === planName &&
        evidence.revision === approved.revision &&
        (!approved.worktree || JSON.stringify(evidence.worktree) === JSON.stringify(approved.worktree)) &&
        (!approved.controllerEvidence || evidence.controllerEvidence === approved.controllerEvidence) &&
        evidence.status === "ready_for_work"
    )
        return { ...evidence, ...(approved.reviewOperationId && { reviewOperationId: approved.reviewOperationId }) };
}

function validateRequest(request: PlanActionRequest): string | null {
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

function eventForRequest(
    request: PlanActionRequest,
    attrs: PlanFrontMatter,
):
    | { event: BasicPlanEvent; details: PlanEventDetails; message: string }
    | {
          error: string;
      } {
    const status = currentStatus(attrs);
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

export async function executePlanAction(projectRoot: string, request: PlanActionRequest): Promise<PlanActionResult> {
    const invalid = validateRequest(request);
    if (invalid) return { kind: "invalid_action", message: invalid };
    try {
        await prepareWorktreeRegistry(projectRoot);
        const registry = await readPlanActionWorktreeEvidence(projectRoot, request.planId);
        if (registry.kind !== "ok") {
            return {
                kind: "recovery_required",
                message: sanitizeMessage(registry.message),
                entryIds: registry.entryIds,
            };
        }
        if (
            request.expectedWorktree.kind === "attempt" &&
            (!registry.live || !sameAttempt(request.expectedWorktree, registry.live))
        ) {
            return {
                kind: "recovery_required",
                message:
                    "The worktree attempt changed after this action loaded. Review recovery before mutating the Plan.",
                entryIds: [request.expectedWorktree.id, ...(registry.live ? [registry.live.id] : [])],
            };
        }
        const selected = await planDocumentsForCheckout(projectRoot).evidenceById(request.planId);
        if (!selected) return { kind: "invalid_action", message: "Plan not found." };
        await preparePlanWorkflow(projectRoot, selected.planName);
    } catch (error) {
        let registry;
        try {
            registry = await readPlanActionWorktreeEvidence(projectRoot, request.planId);
        } catch {
            return {
                kind: "invalid_action",
                message: sanitizeMessage(error instanceof Error ? error.message : String(error)),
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
                message: sanitizeMessage(error instanceof Error ? error.message : String(error)),
                entryIds:
                    error instanceof WorktreeRegistryAmbiguityError
                        ? error.entryIds
                        : registry.kind !== "ok"
                          ? registry.entryIds
                          : registry.live
                            ? [registry.live.id]
                            : [],
            };
        }
        return {
            kind: "invalid_action",
            message: sanitizeMessage(error instanceof Error ? error.message : String(error)),
        };
    }
    const resolved = await resolvePlanActionAuthority(projectRoot, request.planId);
    if (resolved.kind !== "ok") return resolved;
    const { plan, registry } = resolved;
    const revision = plan.revision || (await getPlanRevisionForText(plan.markdown));
    const status = currentStatus(plan.attrs);
    const currentEvidence: PlanActionEvidence = {
        planId: plan.planId,
        planName: plan.planName,
        revision,
        status,
        worktree: { kind: "none" },
    };
    if (revision !== request.expectedRevision || status !== request.expectedStatus) {
        return {
            kind: "refresh_required",
            message: "Plan changed after this action loaded. Refresh the Plan and retry.",
            evidence: currentEvidence,
        };
    }
    const live = registry.live;
    currentEvidence.worktree = live ? toAttemptExpectation(live) : { kind: "none" };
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
        if (!sameAttempt(request.expectedWorktree, live)) {
            return {
                kind: "recovery_required",
                message:
                    "The worktree attempt changed after this action loaded. Review recovery before mutating the Plan.",
                entryIds: [live.id, request.expectedWorktree.id],
            };
        }
    }
    const dispatch = eventForRequest(request, plan.attrs);
    if ("error" in dispatch) return { kind: "invalid_action", message: dispatch.error };
    try {
        await applyObservedPlanEvent(
            plan.cwd,
            { planId: plan.planId, planName: plan.planName, status, revision },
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
            message: error instanceof PlanningNotStartedError ? error.message : sanitizeMessage(message),
        };
    }
    const next = await loadPlanActionEvidence(projectRoot, plan.planId);
    if (next.kind !== "success") return next;
    return { kind: "success", message: dispatch.message, evidence: next.evidence };
}
