import { realpath } from "node:fs/promises";
import type { PlanFrontMatter } from "@runwield/plans";
import {
    checkoutPlanDocuments,
    type CheckoutPlanActionLookup,
    type CheckoutPlanActionSource,
} from "@runwield/plans/checkout-plan-documents";
import { getPlanRevisionForText } from "@runwield/plans/format";
import { readRetainedApprovalControllerEvidence } from "@runwield/plans/live-review";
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
    PlanNotFoundError,
    RegisteredPlanDocumentUnavailableError,
    RetainedPlanSearchUnavailableError,
} from "@runwield/plans/store-errors";
import { ProjectRuntimeReadPendingError, withProjectRuntimeReadScope } from "@runwield/project-runtime/layout";
import { readPlanActionWorktreeEvidence } from "@runwield/project-runtime/retained-registry";
import { projects, type ProjectIdentity } from "@runwield/projects";

/** Observe the Plan generation and worktree used for Workflow actions and handoffs. */
export type PlanActionEvidence = {
    planId: string;
    planName: string;
    revision: string;
    status: string;
    worktree: PlanWorktreeExpectation;
    reviewOperationId?: string;
    controllerEvidence?: string;
};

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

type PlanActionReadError = Extract<PlanActionResult, { kind: "recovery_required" | "invalid_action" }>;

type PlanActionCandidate =
    | {
          kind: "ok";
          source: CheckoutPlanActionSource;
          registry: WorktreeEvidenceOk;
          registryRoot: string;
          requiresOriginalCheckout: boolean;
      }
    | PlanActionReadError;

type PlanActionObservation =
    | {
          kind: "ok";
          cwd: string;
          attrs: PlanFrontMatter;
          evidence: PlanActionEvidence;
      }
    | PlanActionReadError;

export function sanitizePlanActionMessage(message: string): string {
    if (message.includes("remote-canonical") || message.includes("wld plans pull")) return message;
    if (/[/\\]|[A-Za-z]:/.test(message)) return "Plan action evidence check failed.";
    return message;
}

export function planActionAttemptExpectation(entry: WorktreeEntry): PlanWorktreeExpectation {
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

function currentStatus(attrs: PlanFrontMatter): PlanStatus {
    return String(attrs.status || "draft") as PlanStatus;
}

function recover(message: string, entryIds: string[]): PlanActionReadError {
    return { kind: "recovery_required", message: sanitizePlanActionMessage(message), entryIds };
}

function invalid(message: string): PlanActionReadError {
    return { kind: "invalid_action", message: sanitizePlanActionMessage(message) };
}

function checkoutOperation<Result>(checkout: ProjectIdentity | undefined, read: () => Promise<Result>) {
    return checkout ? projects.launch.withContext(checkout, read) : read();
}

/** Resolve the saved document and registry without preparing either. An absent Plan returns invalid_action. */
export async function readPlanActionCandidate(projectRoot: string, planId: string): Promise<PlanActionCandidate> {
    return await withProjectRuntimeReadScope(async () => {
        let lookup: CheckoutPlanActionLookup | undefined;
        let error: Error | undefined;
        try {
            lookup = await checkoutPlanDocuments.open(projectRoot).actionSourceById(planId);
        } catch (cause) {
            error = cause instanceof Error ? cause : new Error(String(cause));
        }
        const source = lookup && "plan" in lookup ? lookup : undefined;
        const reservation = lookup?.reservation;
        const registryRoot = reservation?.checkout.checkoutRoot ?? projectRoot;
        const stablePlanId = source?.plan.planId ?? planId;
        const reservedIds = reservation ? [reservation.attemptId] : [];
        if (error instanceof RegisteredPlanDocumentUnavailableError) reservedIds.push(...error.entryIds);
        let registry: WorktreeEvidenceResult;
        try {
            registry = await checkoutOperation(reservation?.checkout, () =>
                readPlanActionWorktreeEvidence(registryRoot, stablePlanId),
            );
        } catch (cause) {
            if (cause instanceof ProjectRuntimeReadPendingError) return recover(cause.message, reservedIds);
            if (!reservation) throw cause;
            return recover(UNCERTAIN_IMPLEMENTATION, [reservation.attemptId]);
        }
        if (registry.kind !== "ok")
            return recover(registry.message, [...new Set([...reservedIds, ...registry.entryIds])]);
        if (!source) {
            if (reservation)
                return recover(UNCERTAIN_IMPLEMENTATION, [
                    ...new Set([...reservedIds, ...(registry.live ? [registry.live.id] : [])]),
                ]);
            const planningIds = registry.entries.filter(({ status }) => status === "planning").map(({ id }) => id);
            if (registry.live || planningIds.length || error instanceof RegisteredPlanDocumentUnavailableError)
                return recover(
                    "The registered Plan could not be read. Restore its file from Git history or a backup, then try again. Your files are unchanged.",
                    [...new Set([...reservedIds, ...planningIds, ...(registry.live ? [registry.live.id] : [])])],
                );
            if (error instanceof ProjectRuntimeReadPendingError) return recover(error.message, []);
            if (error instanceof RetainedPlanSearchUnavailableError) return recover(error.message, []);
            if (error instanceof PlanNotFoundError) return invalid("Plan not found.");
            throw error ?? new Error("Plan action source is unavailable.");
        }
        if (source.plan.attrs.archivedAt) return invalid("This Plan is archived.");
        if (reservation && registry.live?.id !== reservation.attemptId) {
            const reserved = registry.entries.find(({ id }) => id === reservation.attemptId);
            // A settled attempt may still be referenced by the Plan during cleanup.
            if (!reserved || registry.live)
                return recover("RunWield could not confirm the saved implementation. Your work is unchanged.", [
                    reservation.attemptId,
                    ...(registry.live ? [registry.live.id] : []),
                ]);
        }
        const requestedCheckout = reservation ? projects.checkout.inspect(projectRoot) : undefined;
        const requiresOriginalCheckout =
            requestedCheckout?.kind === "existing" &&
            requestedCheckout.identity.repositoryId !== reservation?.checkout.repositoryId;
        return { kind: "ok", source, registry, registryRoot, requiresOriginalCheckout };
    });
}

const PENDING_PLAN_ACTION = "Workflow details pending. Load this Plan to prepare its workflow.";
const UNCERTAIN_IMPLEMENTATION = "RunWield could not confirm the saved implementation. Your work is unchanged.";

/** Return the exact source, status and revision a deliberate lifecycle command must use. */
export async function observePlanAction(projectRoot: string, planId: string): Promise<PlanActionObservation> {
    return await withProjectRuntimeReadScope<PlanActionObservation>(async () => {
        try {
            const candidate = await readPlanActionCandidate(projectRoot, planId);
            if (candidate.kind !== "ok") return candidate;
            const {
                source,
                registry: { live },
                registryRoot,
            } = candidate;
            const { plan: primaryPlan, reservation } = source;
            if (primaryPlan.readAvailability?.kind === "pending")
                return invalid(primaryPlan.readAvailability.message || PENDING_PLAN_ACTION);
            let plan = primaryPlan;
            if (live) {
                const execution = await checkoutOperation(reservation?.checkout, async () => {
                    if (!live.path) return null;
                    const executionRoot = projects.checkout.primaryRoot(await realpath(live.path));
                    const primaryRoot = projects.checkout.primaryRoot(await realpath(registryRoot));
                    if ((await realpath(executionRoot)) !== (await realpath(primaryRoot))) return null;
                    return await checkoutPlanDocuments.open(live.path).load(primaryPlan.planName);
                }).catch(() => null);
                if (execution?.readAvailability?.kind === "pending")
                    return invalid(execution.readAvailability.message || PENDING_PLAN_ACTION);
                if (!execution || execution.attrs.planId !== primaryPlan.planId || execution.attrs.archivedAt)
                    return recover(UNCERTAIN_IMPLEMENTATION, [live.id]);
                plan = { ...primaryPlan, ...execution };
            }
            const controllerEvidence = readRetainedApprovalControllerEvidence(plan.attrs);
            return {
                kind: "ok",
                cwd: live?.path || registryRoot,
                attrs: plan.attrs,
                evidence: {
                    planId: primaryPlan.planId,
                    planName: primaryPlan.planName,
                    revision: plan.revision || (await getPlanRevisionForText(plan.markdown)),
                    status: currentStatus(plan.attrs),
                    worktree: live ? planActionAttemptExpectation(live) : { kind: "none" },
                    ...(controllerEvidence && { controllerEvidence }),
                },
            };
        } catch (error) {
            return invalid(error instanceof Error ? error.message : String(error));
        }
    });
}

export async function loadPlanActionEvidence(projectRoot: string, planId: string) {
    const result = await observePlanAction(projectRoot, planId);
    if (result.kind !== "ok") return result;
    return { kind: "success" as const, message: "Plan action evidence loaded.", evidence: result.evidence };
}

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
