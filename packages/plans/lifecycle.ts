import type { PlanId } from "@runwield/plan-storage-format";
import type { ProjectId } from "@runwield/projects";
import type { DeliveryEvidence, ExecutionMode, PlanFrontMatter, PlanFrontMatterInput } from "./document.ts";

import { isPlannedChangeClassification } from "./classification.ts";
import {
    isPlanDependencySatisfiedStatus,
    isRunWieldVerifiedStatus,
    isUserVerifiedStatus,
    normalizeDeliveryEvidence,
    normalizeExecutionMode,
} from "./format.ts";
import { isEpicPlan, isProjectPlan } from "./project-plan.ts";

declare const reviewVersion: unique symbol;

/** A reference to the retained content displayed in a Plan review. */
export interface PlanReviewVersion {
    readonly [reviewVersion]: true;
    readonly planId: PlanId;
    readonly revision: string;
}

/** Identifies one displayed source and answer without carrying any of its content. */
export interface ReviewAnswerReference {
    planId: string;
    operationId: string;
    documentRevision: string;
    decisionDigest: string;
}

export type PlanApprovalAction = "run" | "decompose" | "later";

/** An explicit answer submitted with the Plan review. */
export interface PlanQuestionAnswer {
    id: string;
    value: boolean | string;
}

/** An image attached to a review, identified by its path or display name. */
export interface ReviewImageInput {
    path?: string;
    name?: string;
}

/** Images attached to a single review annotation. */
export interface ReviewAnnotationInput {
    images?: ReviewImageInput[];
}

/** The answers, edits, feedback, and execution choices submitted for one Plan. */
export interface PlanReviewContent {
    questionAnswers?: PlanQuestionAnswer[];
    feedback?: string;
    plan?: string;
    executionAgent?: "engineer" | "frontend-engineer";
    collaborationRecommendation?: "autonomous" | "pair";
}

/** Attachments submitted with a review or with its document and code annotations. */
export interface ReviewImageDecision {
    images?: ReviewImageInput[];
    globalAttachments?: ReviewImageInput[];
    annotations?: ReviewAnnotationInput[];
    codeAnnotations?: ReviewAnnotationInput[];
}

/** Visible document content and controls for one tab of a grouped Sequence review. */
export interface SequenceReviewPresentation {
    body: string;
    planId: string;
    planName: string;
    planPath: string;
    plan: string;
    revision: string;
    reviewRevision?: string;
    frontmatter: PlanFrontMatter;
    executionAgent?: "engineer" | "frontend-engineer";
    collaborationRecommendation?: "autonomous" | "pair";
    planVersions?: Array<{ plan: string; timestamp: string }>;
}

/** The edited text and review choices for one Plan in a Sequence. */
export interface PlanSequenceDocumentDecision extends PlanReviewContent, ReviewImageDecision {
    planId: string;
    plan: string;
}

/** The reviewer's edits, feedback, or approval choices. */
export interface PlanReviewDecisionInput extends PlanReviewContent {
    approvalAction?: PlanApprovalAction;
    documents?: PlanSequenceDocumentDecision[];
}

/** Apply the reviewer's decision against the source displayed to them. */
export interface ApplyProjectPlanReviewEvent extends PlanReviewDecisionInput {
    event: "review_approved" | "review_feedback";
    displayedVersion: PlanReviewVersion;
}

/** Saved approval fields used to choose and prepare the next Workflow step. */
export interface PlanReviewApproval {
    status: "approved";
    classification: "PROJECT" | "PLANNED_CHANGE";
    type?: "epic" | "sequence";
    workKind?: PlanFrontMatter["workKind"];
    executionAgent?: PlanReviewContent["executionAgent"];
    collaborationRecommendation?: PlanReviewContent["collaborationRecommendation"];
    frontend?: boolean;
}

/** The committed revision and decision, or the information needed to refresh or recover the review. */
export interface ProjectPlanReviewEventResult {
    approved: boolean;
    conversationTurn?: boolean;
    feedback?: string;
    planId?: PlanId;
    revision?: string;
    planAttrs?: PlanReviewApproval;
    approvalAction?: PlanApprovalAction;
    cancellationReason?: "stale_plan_review" | "sequence_handoff_failed";
    recoveryRequired?: { message: string };
}

/** The observed revision and options for archiving a Plan. */
export interface ArchiveProjectPlan {
    expectedRevision: string;
    reason?: string;
    force?: boolean;
}

export type BasicPlanEvent = Exclude<PlanEvent, "review_approved" | "review_feedback">;

/** A lifecycle event and its evidence for one observed Plan revision. */
export interface ApplyBasicProjectPlanEvent {
    event: BasicPlanEvent;
    expectedRevision: string;
    details?: Omit<PlanEventDetails, "triageMeta" | "now">;
}

/** The Plan generation committed by a lifecycle action. */
export interface ProjectPlanLifecycleResult {
    readonly planId: PlanId;
    readonly revision: string;
}

/** Transitions for the Plans of one admitted Project. */
export interface ProjectPlanLifecycle {
    readonly projectId: ProjectId;
    /** Apply a named transition against the observed saved revision. */
    applyEvent(planId: PlanId, request: ApplyBasicProjectPlanEvent): Promise<ProjectPlanLifecycleResult>;
    /** Commit a decision about the displayed Plan or complete Sequence. */
    applyEvent(planId: PlanId, request: ApplyProjectPlanReviewEvent): Promise<ProjectPlanReviewEventResult>;
    /** Move a saved Plan to the archived catalog. */
    archive(planId: PlanId, options: ArchiveProjectPlan): Promise<ProjectPlanLifecycleResult>;
    /** Return the archived Plan to the active catalog under the same Plan ID. */
    restore(planId: PlanId, expectedRevision: string): Promise<ProjectPlanLifecycleResult>;
}

export type PlanWorktreeExpectation =
    | { kind: "none" }
    | {
          kind: "attempt";
          id: string;
          planId: string;
          status: string;
          branch: string;
          baseBranch: string;
          baseRef: string;
          baseCommit: string;
      };

/** Compare the recorded attempt and base generation independent of wire field order. */
export function samePlanWorktreeExpectation(left: PlanWorktreeExpectation, right: PlanWorktreeExpectation): boolean {
    if (left.kind === "none" || right.kind === "none") return left.kind === right.kind;
    return (
        left.id === right.id &&
        left.planId === right.planId &&
        left.status === right.status &&
        left.branch === right.branch &&
        left.baseBranch === right.baseBranch &&
        left.baseRef === right.baseRef &&
        left.baseCommit === right.baseCommit
    );
}

export type PlanStatus = PlanFrontMatter["status"];

export type PlanEvent =
    | "review_feedback"
    | "review_approved"
    | "readiness_passed"
    | "epic_readiness_passed"
    | "decomposition_finalized"
    | "execution_started"
    | "execution_failed"
    | "implementation_finished"
    | "mechanical_validation_failed"
    | "mechanical_validation_passed"
    | "semantic_review_feedback"
    | "semantic_review_passed"
    | "validation_invalidated"
    | "validation_failed"
    | "validation_passed"
    | "recovery_continue"
    | "recovery_reset"
    | "review_reopened"
    | "epic_done_enough"
    | "epic_children_delivered"
    | "epic_integration_passed"
    | "epic_integration_failed"
    | "epic_integration_stale"
    | "epic_publication_confirmed"
    | "manual_status_change"
    | "manual_closed_without_verification"
    | "manual_user_verified"
    | "plan_held"
    | "hold_resumed"
    | "hold_reset_to_draft";

export interface PlanEventDetails {
    triageMeta?: Partial<PlanFrontMatter>;
    epicDeliveryTargetBranch?: string;
    pendingPublication?: boolean;
    failureReason?: string;
    executionBaselineTree?: string;
    worktreeId?: string;
    worktreePath?: string;
    worktreeBranch?: string;
    worktreeBaseBranch?: string;
    worktreeStatus?: PlanFrontMatter["worktreeStatus"];
    nonGitInPlace?: boolean;
    inPlaceAttemptId?: string;
    cleanupMergedWorktrees?: boolean;
    executionReport?: string;
    humanReviewMode?: PlanFrontMatter["humanReviewMode"];
    humanReviewDecision?: PlanFrontMatter["humanReviewDecision"];
    humanReviewedAt?: string | null;
    validationCiAttempts?: number;
    validationSemanticRounds?: number;
    mechanicalFailureKind?: "ci";
    validationCheckpoint?: PlanFrontMatter["validationCheckpoint"];
    epicDoneEnoughSummary?: string;
    integrationCommit?: string;
    integrationReport?: string | null;
    executionMode?: ExecutionMode;
    deliveryEvidence?: DeliveryEvidence;
    manualTargetStatus?: PlanStatus;
    holdReason?: string;
    closedWithoutVerificationReason?: string;
    closedWithoutVerificationAt?: string;
    userVerificationNote?: string;
    holdStalenessBaseline?: string;
    heldFromStatus?: PlanStatus;
    now?: () => Date;
}

interface PlanStatusList extends Array<PlanStatus> {
    includes(status: string | null | undefined, fromIndex?: number): boolean;
}

export type PlanLifecycleBlockedReasons = Record<string, string>;

export interface PlanLifecycleActionMetadata {
    canCloseWithoutVerification: boolean;
    canUserVerify: boolean;
    canPutOnHold: boolean;
    canResumeFromHold: boolean;
    canResetToDraft: boolean;
    allowedManualTargetStatuses: PlanStatus[];
    blockedReasons: PlanLifecycleBlockedReasons;
}

/** @type {Record<PlanStatus, string>} */
const PLAN_STATUS_HELP_TEXT: Record<PlanStatus, string> = {
    draft: "it is still a draft",
    approved: "it is approved",
    ready_for_decomposition: "it is ready to split into smaller work",
    ready_for_work: "it is ready for work",
    in_progress: "work has started",
    failed: "it failed",
    implemented: "the work is done",
    validated_ci: "the checks passed",
    reviewed: "code review passed",
    validated: "legacy validation completed",
    verified: "it was delivered",
    user_verified: "you approved it",
    closed_without_verification: "it was closed without validation",
    on_hold: "it is on hold",
};

/**
 * @param {PlanStatus} status
 * @returns {string}
 */
function describePlanStatus(status: PlanStatus) {
    return PLAN_STATUS_HELP_TEXT[status] || status;
}

/**
 * @param {string} planName
 * @param {PlanStatus} currentStatus
 * @param {PlanStatus} canonicalStatus
 * @returns {string}
 */
export function buildStalePlanStatusMessage(planName: string, currentStatus: PlanStatus, canonicalStatus: PlanStatus) {
    return [
        `RunWield had old status data for Plan ${planName}.`,
        `It thought the Plan was at ${currentStatus} (${describePlanStatus(
            currentStatus,
        )}), but the saved Plan is at ${canonicalStatus} (${describePlanStatus(canonicalStatus)}).`,
        "What to do: run validation again for this Plan. RunWield will read the saved Plan and keep going.",
        "Do not reset your worktree.",
    ].join(" ");
}

/** @type {PlanStatus[]} */
const MANUAL_BOARD_STATUSES: PlanStatusList = ["draft", "approved", "ready_for_work"];

/** @type {PlanStatus[]} */
const MANUAL_BOARD_SOURCE_STATUSES: PlanStatusList = [...MANUAL_BOARD_STATUSES, "in_progress", "implemented"];

/** @type {PlanStatus[]} */
export const PLAN_STATUSES: PlanStatusList = [
    "draft",
    "approved",
    "ready_for_decomposition",
    "ready_for_work",
    "in_progress",
    "failed",
    "implemented",
    "reviewed",
    "verified",
    "user_verified",
    "closed_without_verification",
    "on_hold",
];

/** @type {PlanStatus[]} */
export const ACTIVE_PLAN_STATUSES: PlanStatusList = [
    "draft",
    "approved",
    "ready_for_decomposition",
    "ready_for_work",
    "in_progress",
    "failed",
    "implemented",
    "reviewed",
];

/** @type {PlanStatus[]} */
export const VALIDATION_PLAN_STATUSES: PlanStatusList = ["implemented", "validated_ci", "reviewed", "validated"];

/** @param {string | undefined | null} status */
export function isInValidation(status: string | null | undefined) {
    return VALIDATION_PLAN_STATUSES.includes(status);
}

/** @type {PlanStatus[]} */
export const CLOSED_PLAN_STATUSES: PlanStatusList = ["verified", "user_verified", "closed_without_verification"];

/** @type {PlanStatus[]} */
export const ON_HOLD_PLAN_STATUSES: PlanStatusList = ["on_hold"];

/** @param {string | undefined | null} status */
export function isTerminalPlanStatus(status: string | null | undefined) {
    return CLOSED_PLAN_STATUSES.includes(status);
}

/** @param {string | undefined | null} status */
export function isArchiveEligiblePlanStatus(status: string | null | undefined) {
    return isTerminalPlanStatus(status);
}

export {
    isPlanDependencySatisfiedStatus as isDependencySatisfiedPlanStatus,
    isRunWieldVerifiedStatus as isRunWieldVerifiedPlanStatus,
    isUserVerifiedStatus as isUserVerifiedPlanStatus,
};

const ALL_KNOWN_STATUSES: PlanStatusList = [...PLAN_STATUSES, "validated_ci", "validated"];

/** @type {Record<PlanEvent, PlanStatus[]>} */
const ALLOWED_FROM: Record<PlanEvent, PlanStatusList> = {
    review_feedback: ["draft", "approved"],
    review_approved: ["draft", "approved"],
    readiness_passed: ["approved"],
    epic_readiness_passed: ["approved"],
    decomposition_finalized: ["approved", "ready_for_decomposition"],
    execution_started: ["ready_for_work"],
    execution_failed: ["in_progress"],
    implementation_finished: ["in_progress"],
    mechanical_validation_failed: ["implemented"],
    mechanical_validation_passed: ["implemented"],
    semantic_review_feedback: ["implemented", "validated_ci"],
    semantic_review_passed: ["implemented", "validated_ci"],
    validation_failed: ["implemented", "validated_ci", "reviewed"],
    validation_passed: ["reviewed"],
    recovery_continue: ["in_progress", "failed"],
    validation_invalidated: ["implemented", "validated_ci", "reviewed", "validated"],
    recovery_reset: ["in_progress", "failed", "implemented"],
    review_reopened: [
        "approved",
        "ready_for_decomposition",
        "ready_for_work",
        "in_progress",
        "failed",
        "implemented",
        "reviewed",
        "validated",
        "verified",
        "user_verified",
    ],
    epic_done_enough: ["ready_for_work", "implemented", "reviewed", "validated", "verified"],
    epic_children_delivered: ["ready_for_work"],
    epic_integration_passed: ["implemented"],
    epic_integration_failed: ["implemented"],
    epic_integration_stale: ["reviewed", "validated"],
    epic_publication_confirmed: ["reviewed"],
    manual_status_change: ALL_KNOWN_STATUSES,
    manual_closed_without_verification: ALL_KNOWN_STATUSES,
    manual_user_verified: ALL_KNOWN_STATUSES,
    plan_held: ALL_KNOWN_STATUSES,
    hold_resumed: ["on_hold"],
    hold_reset_to_draft: ["on_hold"],
};

/** Events that describe an Epic as a whole and never apply to an executable Plan. */
const EPIC_ONLY_EVENTS = new Set([
    "epic_done_enough",
    "epic_children_delivered",
    "epic_integration_passed",
    "epic_integration_failed",
    "epic_integration_stale",
    "epic_publication_confirmed",
]);

/** @type {Record<PlanEvent, PlanStatus>} */
const EVENT_STATUS: Record<PlanEvent, PlanStatus> = {
    review_feedback: "draft",
    review_approved: "approved",
    readiness_passed: "ready_for_work",
    epic_readiness_passed: "ready_for_decomposition",
    decomposition_finalized: "ready_for_work",
    execution_started: "in_progress",
    execution_failed: "failed",
    implementation_finished: "implemented",
    mechanical_validation_failed: "implemented",
    mechanical_validation_passed: "implemented",
    semantic_review_feedback: "implemented",
    semantic_review_passed: "reviewed",
    validation_failed: "implemented",
    validation_passed: "verified",
    recovery_continue: "ready_for_work",
    validation_invalidated: "implemented",
    recovery_reset: "ready_for_work",
    review_reopened: "draft",
    epic_done_enough: "closed_without_verification",
    epic_children_delivered: "implemented",
    epic_integration_passed: "reviewed",
    epic_integration_failed: "implemented",
    epic_integration_stale: "implemented",
    epic_publication_confirmed: "verified",
    manual_status_change: "draft",
    manual_closed_without_verification: "closed_without_verification",
    manual_user_verified: "user_verified",
    plan_held: "on_hold",
    hold_resumed: "draft",
    hold_reset_to_draft: "draft",
};

/**
 * @param {Date} date
 * @returns {string}
 */
function iso(date: Date) {
    return date.toISOString();
}

/**
 * @param {string} status
 * @returns {status is PlanStatus}
 */
function isKnownPlanStatus(status: string): status is PlanStatus {
    return ALL_KNOWN_STATUSES.includes(status);
}

/**
 * @param {PlanStatus} status
 * @param {import('./document.ts').PlanFrontMatterInput | undefined} attrs
 * @returns {boolean}
 */
function isManualBoardStatus(status: PlanStatus, attrs: PlanFrontMatterInput | undefined) {
    return MANUAL_BOARD_SOURCE_STATUSES.includes(status) || (status === "ready_for_decomposition" && isEpicPlan(attrs));
}

/**
 * User attestation may close an ordinary board Plan or an already-partially-
 * validated Plan. It never converts RunWield validation history into proof:
 * `manual_user_verified` keeps that history and does not synthesize Delivery
 * Evidence or `verifiedAt`.
 *
 * @param {PlanStatus} status
 * @param {import('./document.ts').PlanFrontMatterInput | undefined} attrs
 * @returns {boolean}
 */
function isManualUserVerificationStatus(status: PlanStatus, attrs: PlanFrontMatterInput | undefined) {
    return isManualBoardStatus(status, attrs) || status === "validated_ci" || status === "reviewed";
}

/**
 * @param {PlanStatus} status
 * @param {import('./document.ts').PlanFrontMatterInput | undefined} attrs
 * @returns {boolean}
 */
function isManualBoardTargetStatus(status: PlanStatus, attrs: PlanFrontMatterInput | undefined) {
    return MANUAL_BOARD_STATUSES.includes(status) || (status === "ready_for_decomposition" && isEpicPlan(attrs));
}

/**
 * @param {PlanStatus} event
 */
function assertKnownHoldResumeStatus(event: PlanStatus) {
    if (
        event === "on_hold" ||
        event === "verified" ||
        event === "user_verified" ||
        event === "closed_without_verification"
    ) {
        throw new Error(
            `Invalid Plan Lifecycle transition: hold_resumed cannot restore terminal/protected status "${event}".`,
        );
    }
}

/** Check a saved lifecycle event name against the Plan transition table. */
export function isPlanEvent(value: string): value is PlanEvent {
    return Object.hasOwn(ALLOWED_FROM, value);
}

/**
 * @param {PlanEvent} event
 * @param {PlanStatus} currentStatus
 */
function assertAllowedTransition(event: PlanEvent, currentStatus: PlanStatus) {
    const allowed = ALLOWED_FROM[event];
    if (!allowed.includes(currentStatus)) {
        throw new Error(
            `Invalid Plan Lifecycle transition: ${event} cannot apply to status "${currentStatus}". ` +
                `Allowed from: ${allowed.join(", ")}.`,
        );
    }
}

/**
 * @param {PlanStatus} currentStatus
 * @param {Partial<import('./document.ts').PlanFrontMatter> | undefined} attrs
 * @returns {PlanStatus[]}
 */
export function getAllowedManualPlanStatuses(
    currentStatus: PlanStatus,
    attrs: Partial<PlanFrontMatter> = {},
): PlanStatus[] {
    if (!isManualBoardStatus(currentStatus, attrs)) return [];
    return isEpicPlan(attrs) ? [...MANUAL_BOARD_STATUSES, "ready_for_decomposition"] : [...MANUAL_BOARD_STATUSES];
}

/**
 * @param {PlanStatus} currentStatus
 * @param {PlanStatus} targetStatus
 * @param {Partial<import('./document.ts').PlanFrontMatter> | undefined} attrs
 * @returns {boolean}
 */
export function isManualBoardStatusChangeAllowed(
    currentStatus: PlanStatus,
    targetStatus: PlanStatus,
    attrs: Partial<PlanFrontMatter> = {},
) {
    return isManualBoardStatus(currentStatus, attrs) && isManualBoardTargetStatus(targetStatus, attrs);
}

/**
 * @param {PlanStatus} currentStatus
 * @param {Partial<import('./document.ts').PlanFrontMatter> | undefined} attrs
 * @returns {{ canCloseWithoutVerification: boolean, canUserVerify: boolean, canPutOnHold: boolean, canResumeFromHold: boolean, canResetToDraft: boolean, allowedManualTargetStatuses: PlanStatus[], blockedReasons: Record<string, string> }}
 */
export function getPlanLifecycleActionMetadata(
    currentStatus: PlanStatus,
    attrs: Partial<PlanFrontMatter> = {},
): PlanLifecycleActionMetadata {
    const blockedReasons: PlanLifecycleBlockedReasons = {};
    const allowedManualTargetStatuses = getAllowedManualPlanStatuses(currentStatus, attrs).filter(
        (status) => status !== currentStatus,
    );
    const canCloseWithoutVerification = isManualBoardStatus(currentStatus, attrs);
    const canUserVerify = isManualUserVerificationStatus(currentStatus, attrs);
    const canPutOnHold =
        currentStatus !== "verified" &&
        currentStatus !== "user_verified" &&
        currentStatus !== "closed_without_verification" &&
        currentStatus !== "on_hold";
    const canResumeFromHold = currentStatus === "on_hold" && Boolean(attrs?.heldFromStatus);
    const canResetToDraft = currentStatus === "on_hold";

    if (!allowedManualTargetStatuses.length) {
        blockedReasons.move_status =
            currentStatus === "failed"
                ? "Failed Plans leave recovery through dedicated recovery workflow actions, not manual board movement."
                : "This status cannot be moved through generic board controls.";
    }
    if (!canCloseWithoutVerification) {
        blockedReasons.close_without_verification =
            "Only active manual board statuses can be closed without Workflow Validation.";
    }
    if (!canUserVerify) {
        blockedReasons.user_verify = "Only active or partially validated Plans can be marked User Verified.";
    }
    if (!canPutOnHold) {
        blockedReasons.put_on_hold = "Verified, closed, and already held Plans cannot be put on hold.";
    }
    if (currentStatus === "on_hold" && !attrs?.heldFromStatus) {
        blockedReasons.resume_from_hold = "This held Plan is missing heldFromStatus metadata.";
    } else if (!canResumeFromHold) {
        blockedReasons.resume_from_hold = "Only held Plans can be resumed.";
    }
    if (!canResetToDraft) blockedReasons.reset_to_draft = "Only held Plans can be reset to draft.";

    return {
        allowedManualTargetStatuses,
        canCloseWithoutVerification,
        canUserVerify,
        canPutOnHold,
        canResumeFromHold,
        canResetToDraft,
        blockedReasons,
    };
}

/**
 * @param {PlanStatus} currentStatus
 * @param {PlanEventDetails} details
 * @returns {PlanStatus}
 */
function getManualTargetStatus(currentStatus: PlanStatus, details: PlanEventDetails): PlanStatus {
    const target = details.manualTargetStatus;
    if (!target) {
        throw new Error("Invalid Plan Lifecycle transition: manual_status_change requires manualTargetStatus.");
    }
    if (!isKnownPlanStatus(target)) {
        throw new Error(`Invalid Plan Lifecycle transition: unknown manual target status "${target}".`);
    }
    if (!isManualBoardStatusChangeAllowed(currentStatus, target, details.triageMeta)) {
        throw new Error(
            `Invalid Plan Lifecycle transition: manual_status_change cannot move from "${currentStatus}" to "${target}".`,
        );
    }
    return target;
}

/**
 * @param {PlanEvent} event
 * @param {PlanStatus} currentStatus
 * @param {PlanEventDetails} details
 * @returns {Partial<import('./document.ts').PlanFrontMatter>}
 */
export function buildPlanEventUpdates(
    event: PlanEvent,
    currentStatus: PlanStatus,
    details: PlanEventDetails = {},
): Partial<PlanFrontMatter> {
    assertAllowedTransition(event, currentStatus);
    if (EPIC_ONLY_EVENTS.has(event) && !isProjectPlan(details.triageMeta)) {
        throw new Error(`Invalid Plan Lifecycle transition: ${event} can only apply to PROJECT Epic plans.`);
    }
    if (event === "epic_integration_passed" && !details.integrationCommit) {
        throw new Error("Invalid Plan Lifecycle transition: epic_integration_passed requires integrationCommit.");
    }

    const now = iso(details.now ? details.now() : new Date());
    const targetStatus =
        event === "manual_status_change" ? getManualTargetStatus(currentStatus, details) : EVENT_STATUS[event];
    /** @type {Partial<import('./document.ts').PlanFrontMatter>} */
    const updates: Partial<PlanFrontMatter> = {
        ...(details.triageMeta || {}),
        status: targetStatus,
        updatedAt: now,
    };
    const clearsValidationCheckpoint =
        (event === "validation_passed" && !details.pendingPublication) ||
        (targetStatus === "implemented" && event !== "mechanical_validation_passed") ||
        event === "execution_started" ||
        event === "recovery_reset" ||
        event === "recovery_continue" ||
        event === "review_reopened" ||
        event === "hold_reset_to_draft" ||
        event === "manual_user_verified" ||
        event === "manual_closed_without_verification" ||
        event === "epic_done_enough" ||
        (event === "manual_status_change" && isTerminalPlanStatus(targetStatus));
    if (clearsValidationCheckpoint) {
        updates.validationCheckpoint = null;
    }

    if (
        targetStatus === "implemented" &&
        event !== "mechanical_validation_failed" &&
        event !== "mechanical_validation_passed" &&
        event !== "semantic_review_feedback"
    ) {
        updates.validationCiAttempts = 0;
        updates.validationSemanticRounds = 0;
    }

    if (event === "mechanical_validation_failed") {
        const currentAttempts =
            typeof details.triageMeta?.validationCiAttempts === "number" ? details.triageMeta.validationCiAttempts : 0;
        updates.validationCiAttempts = currentAttempts + 1;
        updates.validationSemanticRounds = 0;
        updates.failureReason = details.failureReason || "Mechanical Validation failed.";
        if (details.validationCheckpoint !== undefined) {
            updates.validationCheckpoint = details.validationCheckpoint;
        }
    }

    if (event === "mechanical_validation_passed") {
        updates.validationCiAttempts = 0;
        updates.failureReason = null;
        updates.failedAt = null;
    }

    if (event === "semantic_review_feedback") {
        const currentRounds =
            typeof details.triageMeta?.validationSemanticRounds === "number"
                ? details.triageMeta.validationSemanticRounds
                : 0;
        updates.validationSemanticRounds = currentRounds + 1;
        updates.validationCiAttempts = 0;
        updates.failureReason = details.failureReason || "Semantic Review requested changes.";
        // The open Review Issues and repair identity must commit with the status
        // move back to implemented. A later Session projection cannot fill this
        // in safely after the fact: the process may stop between these writes.
        if (details.validationCheckpoint !== undefined) {
            updates.validationCheckpoint = details.validationCheckpoint;
        }
    }

    if (
        [
            "execution_started",
            "implementation_finished",
            "semantic_review_feedback",
            "validation_failed",
            "recovery_reset",
            "review_reopened",
            "hold_reset_to_draft",
        ].includes(event)
    ) {
        updates.validationPhase = "mechanical";
        updates.validatedAt = null;
    }
    if (event === "mechanical_validation_passed") updates.validationPhase = "semantic";
    if (
        ["semantic_review_passed", "semantic_review_feedback"].includes(event) &&
        currentStatus === "implemented" &&
        details.triageMeta?.validationPhase !== "semantic"
    ) {
        throw new Error(
            `Invalid Plan Lifecycle transition: ${event} cannot apply to status "implemented" before CI passes.`,
        );
    }
    if (event === "semantic_review_passed") {
        updates.validationPhase = "delivery";
        updates.failureReason = null;
        updates.failedAt = null;
        updates.validationCheckpoint = details.validationCheckpoint ?? null;
    }

    if (event === "manual_closed_without_verification") {
        if (!isManualBoardStatus(currentStatus, details.triageMeta)) {
            throw new Error(
                `Invalid Plan Lifecycle transition: manual_closed_without_verification cannot apply to status "${currentStatus}".`,
            );
        }
        const reason =
            typeof details.closedWithoutVerificationReason === "string"
                ? details.closedWithoutVerificationReason.trim()
                : "";
        if (!reason) {
            throw new Error(
                "Invalid Plan Lifecycle transition: manual_closed_without_verification requires closedWithoutVerificationReason.",
            );
        }
        updates.status = "closed_without_verification";
        updates.closedWithoutVerificationReason = reason;
        updates.closedWithoutVerificationAt = details.triageMeta?.closedWithoutVerificationAt || now;
    }

    if (event === "manual_user_verified") {
        if (!isManualUserVerificationStatus(currentStatus, details.triageMeta)) {
            throw new Error(
                `Invalid Plan Lifecycle transition: manual_user_verified cannot apply to status "${currentStatus}".`,
            );
        }
        const note = typeof details.userVerificationNote === "string" ? details.userVerificationNote.trim() : "";
        if (!note) {
            throw new Error("Invalid Plan Lifecycle transition: manual_user_verified requires userVerificationNote.");
        }
        updates.status = "user_verified";
        updates.userVerifiedAt = details.triageMeta?.userVerifiedAt || now;
        updates.userVerificationNote = note;
    }

    if (event === "plan_held") {
        if (
            currentStatus === "validated" ||
            currentStatus === "verified" ||
            currentStatus === "user_verified" ||
            currentStatus === "closed_without_verification" ||
            currentStatus === "on_hold"
        ) {
            throw new Error(`Invalid Plan Lifecycle transition: plan_held cannot apply to status "${currentStatus}".`);
        }
        updates.heldFromStatus = currentStatus;
        updates.heldAt = now;
        updates.holdReason = details.holdReason;
        updates.holdStalenessBaseline = details.holdStalenessBaseline;
    }

    if (event === "hold_resumed") {
        const heldFromStatus = details.heldFromStatus;
        if (!heldFromStatus) {
            throw new Error("Invalid Plan Lifecycle transition: hold_resumed requires heldFromStatus.");
        }
        if (!isKnownPlanStatus(heldFromStatus)) {
            throw new Error(`Invalid Plan Lifecycle transition: unknown heldFromStatus "${heldFromStatus}".`);
        }
        assertKnownHoldResumeStatus(heldFromStatus);
        updates.status = heldFromStatus;
        updates.heldFromStatus = null;
        updates.heldAt = null;
        updates.holdReason = null;
        updates.holdStalenessBaseline = null;
    }

    if (event === "hold_reset_to_draft") {
        updates.documentWorktreeId = null;
        updates.heldFromStatus = null;
        updates.heldAt = null;
        updates.holdReason = null;
        updates.holdStalenessBaseline = null;
        updates.executionMode = null;
        updates.deliveryEvidence = null;
        updates.executionBaselineTree = null;
        updates.worktreeId = null;
        updates.worktreePath = null;
        updates.worktreeBranch = null;
        updates.worktreeBaseBranch = null;
        updates.worktreeStatus = null;
        updates.failureReason = null;
        updates.failedAt = null;
        updates.implementedAt = null;
        updates.validatedAt = null;
        updates.verifiedAt = null;
        updates.userVerifiedAt = null;
        updates.userVerificationNote = null;
        updates.closedWithoutVerificationReason = null;
        updates.closedWithoutVerificationAt = null;
        updates.humanReviewMode = null;
        updates.humanReviewDecision = null;
        updates.humanReviewedAt = null;
    }

    if (event === "manual_status_change") {
        if (targetStatus !== "implemented") {
            updates.implementedAt = null;
            updates.validatedAt = null;
            updates.verifiedAt = null;
            updates.userVerifiedAt = null;
            updates.userVerificationNote = null;
            updates.closedWithoutVerificationReason = null;
            updates.closedWithoutVerificationAt = null;
            updates.deliveryEvidence = null;
            updates.humanReviewMode = null;
            updates.humanReviewDecision = null;
            updates.humanReviewedAt = null;
        }

        if (targetStatus === "draft" || targetStatus === "approved" || targetStatus === "ready_for_decomposition") {
            updates.failureReason = null;
            updates.failedAt = null;
        }
    }

    if (event === "review_feedback") {
        updates.failureReason = null;
    }
    if (targetStatus === "draft" && updates.retainedReviewApprovalId) updates.retainedReviewApprovalId = undefined;
    if (targetStatus === "draft" && updates.inPlaceAttemptId) updates.inPlaceAttemptId = null;
    if (targetStatus === "draft" && updates.retainedReviewExecution) updates.retainedReviewExecution = null;

    if (event === "review_approved") {
        updates.failureReason = null;
        updates.failedAt = null;
    }

    if (event === "readiness_passed" || event === "epic_readiness_passed" || event === "decomposition_finalized") {
        updates.failureReason = null;
        updates.failedAt = null;
        updates.verifiedAt = null;
        updates.userVerifiedAt = null;
        updates.userVerificationNote = null;
        updates.closedWithoutVerificationReason = null;
        updates.closedWithoutVerificationAt = null;
        if (updates.retainedReviewExecution) updates.retainedReviewExecution = null;
        if (updates.inPlaceAttemptId) updates.inPlaceAttemptId = null;
    }

    if (event === "execution_started") {
        if (updates.retainedReviewExecution) updates.retainedReviewExecution = null;
        updates.executionMode = details.nonGitInPlace ? "non_git_in_place" : "worktree";
        if (details.inPlaceAttemptId || updates.inPlaceAttemptId)
            updates.inPlaceAttemptId = details.nonGitInPlace ? (details.inPlaceAttemptId ?? null) : null;
        updates.deliveryEvidence = null;
        if (details.nonGitInPlace) {
            updates.executionBaselineTree = null;
            updates.worktreeId = null;
            updates.worktreePath = null;
            updates.worktreeBranch = null;
            updates.worktreeBaseBranch = null;
            updates.worktreeStatus = null;
        } else {
            if (details.triageMeta?.deliveryBranch) updates.deliveryBranch = details.worktreeBaseBranch;
            else updates.targetBranch = details.worktreeBaseBranch;
            updates.documentWorktreeId = details.worktreeId;
            updates.executionBaselineTree = details.executionBaselineTree;
            updates.worktreeId = details.worktreeId;
            updates.worktreePath = details.worktreePath;
            updates.worktreeBranch = details.worktreeBranch;
            updates.worktreeBaseBranch = details.worktreeBaseBranch;
            updates.worktreeStatus = details.worktreeStatus || "active";
        }
        updates.failureReason = null;
        updates.failedAt = null;
        updates.implementedAt = null;
        updates.validatedAt = null;
        updates.verifiedAt = null;
        updates.userVerifiedAt = null;
        updates.userVerificationNote = null;
        updates.closedWithoutVerificationReason = null;
        updates.closedWithoutVerificationAt = null;
        updates.executionReport = null;
        updates.humanReviewMode = null;
        updates.humanReviewDecision = null;
        updates.humanReviewedAt = null;
    }

    if (event === "execution_failed") {
        updates.worktreeStatus = "execution_failed";
        updates.failureReason = details.failureReason || "Execution failed before implementation finished.";
        updates.failedAt = now;
    }

    if (event === "implementation_finished") {
        updates.executionMode = details.nonGitInPlace ? "non_git_in_place" : details.executionMode || "worktree";
        if (!details.nonGitInPlace) {
            updates.executionBaselineTree = details.executionBaselineTree || updates.executionBaselineTree;
            updates.worktreeId = details.worktreeId || updates.worktreeId;
            updates.worktreePath = details.worktreePath || updates.worktreePath;
            updates.worktreeBranch = details.worktreeBranch || updates.worktreeBranch;
            updates.worktreeBaseBranch = details.worktreeBaseBranch || updates.worktreeBaseBranch;
            updates.worktreeStatus = "completed";
        }
        updates.implementedAt = now;
        updates.failedAt = null;
        updates.executionReport =
            typeof details.executionReport === "string" && details.executionReport.trim()
                ? details.executionReport.trim()
                : undefined;
    }

    if (event === "validation_failed") {
        // Validation state belongs to the Plan status/checkpoint. The worktree
        // registry separately owns attempt state and remains `completed` while a
        // finished implementation is repaired and revalidated. Do not duplicate
        // that mutable state in Plan front matter.
        updates.failureReason = details.failureReason || "Workflow Validation failed.";
        if (details.validationCheckpoint !== undefined) updates.validationCheckpoint = details.validationCheckpoint;
    }

    if (event === "epic_done_enough") {
        const completedAt = details.triageMeta?.epicDoneEnoughAt || now;
        updates.validatedAt = details.triageMeta?.validatedAt || completedAt;
        updates.userVerifiedAt = null;
        updates.userVerificationNote = null;
        updates.epicCompletionMode = "done_enough";
        updates.epicDoneEnoughAt = completedAt;
        updates.epicDoneEnoughSummary = details.epicDoneEnoughSummary || "Epic marked done enough for now.";
        updates.failureReason = null;
        updates.failedAt = null;
    }

    if (event === "epic_children_delivered") {
        updates.implementedAt = now;
        updates.failureReason = null;
        updates.failedAt = null;
    }

    if (event === "epic_integration_passed") {
        // The checked commit is the proof: a later Epic branch commit makes it stale.
        updates.validatedCommit = details.integrationCommit;
        updates.epicDeliveryTargetBranch =
            details.epicDeliveryTargetBranch ?? details.triageMeta?.epicDeliveryTargetBranch;
        updates.validatedAt = now;
        updates.epicIntegrationReport = null;
        updates.userVerifiedAt = null;
        updates.userVerificationNote = null;
        if (Object.hasOwn(details, "humanReviewMode")) updates.humanReviewMode = details.humanReviewMode;
        if (Object.hasOwn(details, "humanReviewDecision")) updates.humanReviewDecision = details.humanReviewDecision;
        if (Object.hasOwn(details, "humanReviewedAt")) updates.humanReviewedAt = details.humanReviewedAt ?? null;
        updates.failureReason = null;
        updates.failedAt = null;
    }

    if (event === "epic_publication_confirmed") {
        updates.verifiedAt = now;
    }

    if (event === "epic_integration_failed") {
        updates.failureReason = details.failureReason || "The Epic integration gate found problems.";
        updates.failedAt = now;
        updates.epicIntegrationReport = details.integrationReport ?? null;
        updates.validatedCommit = null;
    }

    if (event === "epic_integration_stale") {
        updates.validatedAt = null;
        updates.validatedCommit = null;
        updates.humanReviewMode = null;
        updates.humanReviewDecision = null;
        updates.humanReviewedAt = null;
    }

    if (event === "validation_passed") {
        if (details.pendingPublication) updates.status = "reviewed";
        const executionMode = normalizeExecutionMode(details.executionMode ?? updates.executionMode);
        const deliveryEvidence = normalizeDeliveryEvidence(details.deliveryEvidence);
        if (isPlannedChangeClassification(updates.classification)) {
            if (!executionMode) {
                throw new Error(
                    "Invalid Plan Lifecycle transition: planned change validation_passed requires executionMode.",
                );
            }
            if (!deliveryEvidence) {
                throw new Error(
                    "Invalid Plan Lifecycle transition: planned change validation_passed requires deliveryEvidence.",
                );
            }
            if (executionMode === "worktree" && deliveryEvidence.mode !== "worktree_merge") {
                throw new Error(
                    "Invalid Plan Lifecycle transition: worktree validation requires worktree Delivery Evidence.",
                );
            }
            if (executionMode === "non_git_in_place" && deliveryEvidence.mode !== "non_git_in_place") {
                throw new Error(
                    "Invalid Plan Lifecycle transition: non-Git validation requires non-Git Delivery Evidence.",
                );
            }
        }
        updates.executionMode = executionMode;
        updates.deliveryEvidence = deliveryEvidence;
        updates.validatedCommit = deliveryEvidence?.mode === "worktree_merge" ? deliveryEvidence.executionCommit : null;
        if (deliveryEvidence?.mode === "worktree_merge") {
            if (details.triageMeta?.deliveryBranch) updates.deliveryBranch = deliveryEvidence.targetBranch;
            else updates.targetBranch = deliveryEvidence.targetBranch;
        }
        // The registry remains the publication/recovery authority until the push is
        // confirmed. The validated Plan is immutable and must not retain a pointer
        // that would require another front-matter rewrite after publication.
        updates.executionBaselineTree = null;
        updates.worktreeId = null;
        updates.worktreePath = null;
        updates.worktreeBranch = null;
        updates.worktreeBaseBranch = null;
        updates.worktreeStatus = null;
        updates.validatedAt = now;
        updates.userVerifiedAt = null;
        updates.userVerificationNote = null;
        if (Object.hasOwn(details, "humanReviewMode")) updates.humanReviewMode = details.humanReviewMode;
        if (Object.hasOwn(details, "humanReviewDecision")) updates.humanReviewDecision = details.humanReviewDecision;
        if (Object.hasOwn(details, "humanReviewedAt")) updates.humanReviewedAt = details.humanReviewedAt ?? null;
        updates.failureReason = null;
        updates.failedAt = null;
    }

    if (event === "validation_invalidated") {
        updates.validationPhase = "mechanical";
        updates.validatedCommit = null;
        updates.deliveryEvidence = null;
        updates.validatedAt = null;
        updates.verifiedAt = null;
        updates.failureReason = null;
        updates.failedAt = null;
        updates.validationCiAttempts = 0;
        updates.validationSemanticRounds = 0;
        updates.humanReviewDecision = null;
        updates.humanReviewedAt = null;
        updates.worktreeStatus = "active";
    }

    if (event === "recovery_reset") {
        updates.executionMode = details.nonGitInPlace ? "non_git_in_place" : (details.executionMode ?? null);
        updates.deliveryEvidence = null;
        updates.worktreeId = details.worktreeId || updates.worktreeId;
        updates.worktreePath = details.worktreePath || updates.worktreePath;
        updates.worktreeBranch = details.worktreeBranch || updates.worktreeBranch;
        updates.worktreeBaseBranch = details.worktreeBaseBranch || updates.worktreeBaseBranch;
        updates.executionBaselineTree = details.executionBaselineTree || updates.executionBaselineTree;
        updates.worktreeStatus = details.worktreeStatus || updates.worktreeStatus || "abandoned";
        updates.failureReason = null;
        updates.failedAt = null;
        updates.implementedAt = null;
        updates.validatedAt = null;
        updates.verifiedAt = null;
        updates.userVerifiedAt = null;
        updates.userVerificationNote = null;
        updates.humanReviewMode = null;
        updates.humanReviewDecision = null;
        updates.humanReviewedAt = null;
    }

    if (event === "recovery_continue") {
        updates.failureReason = null;
        updates.failedAt = null;
        updates.implementedAt = null;
        updates.verifiedAt = null;
        updates.userVerifiedAt = null;
        updates.userVerificationNote = null;
        updates.deliveryEvidence = null;
        updates.humanReviewMode = null;
        updates.humanReviewDecision = null;
        updates.humanReviewedAt = null;
    }

    if (event === "review_reopened") {
        updates.documentWorktreeId = details.triageMeta?.worktreeId || details.triageMeta?.documentWorktreeId;
        updates.failureReason = null;
        updates.failedAt = null;
        updates.implementedAt = null;
        updates.verifiedAt = null;
        updates.userVerifiedAt = null;
        updates.userVerificationNote = null;
        updates.validatedAt = null;
        updates.deliveryEvidence = null;
        updates.humanReviewMode = null;
        updates.humanReviewDecision = null;
        updates.humanReviewedAt = null;
        // Replanning invalidates review evidence, not the implementation attempt.
        // Only explicit reset/abandon actions retire the registered worktree.
    }

    // A new execution or review must not retain the previous implementation's stamp.
    if (updates.deliveryEvidence === null) updates.validatedCommit = null;
    if (updates.verifiedAt === null || updates.validationPhase === "mechanical") updates.publicationReceipt = null;
    return updates;
}

/**
 * @param {string} status
 * @returns {boolean}
 */
export function isExecutablePlanStatus(status: string) {
    return status === "ready_for_work";
}

/** A meaningful Plan edit invalidates approval before execution starts. */
export function reopensReviewOnEdit(
    status: string | undefined,
): status is "approved" | "ready_for_work" | "ready_for_decomposition" {
    return status === "approved" || status === "ready_for_work" || status === "ready_for_decomposition";
}

/**
 * Whether a review decision can be recorded from `status` as-is.
 *
 * Any other status means the Plan has already passed readiness or execution, so
 * recording a decision requires first invalidating its prior review evidence.
 * `review_reopened` preserves the implementation and its worktree. This lives
 * here, beside `ALLOWED_FROM`, because it is the same rule:
 * `review_approved` and `review_feedback` are legal only from these statuses,
 * and two modules keeping private copies of it is how the reopen came to run
 * twice, once against a stale status.
 *
 * @param {string} status
 * @returns {boolean}
 */
export function isPlanReviewableWithoutReopen(status: string) {
    return ALLOWED_FROM.review_approved.includes(status);
}

export interface PlanHumanReviewMetadata {
    humanReviewMode: PlanFrontMatter["humanReviewMode"];
    humanReviewDecision: PlanFrontMatter["humanReviewDecision"];
    humanReviewedAt: string | null;
}

export const MANAGED_LIFECYCLE_DECISIONS = [
    "manual_status_change",
    "manual_closed_without_verification",
    "manual_user_verified",
    "plan_held",
    "hold_resumed",
    "validation_invalidated",
    "recovery_continue",
    "review_reopened",
    "epic_done_enough",
    "epic_children_delivered",
    "epic_integration_passed",
    "epic_integration_failed",
    "epic_integration_stale",
] as const;

export interface ManagedLifecycleDecision {
    event: (typeof MANAGED_LIFECYCLE_DECISIONS)[number];
    details: Pick<
        PlanEventDetails,
        | "manualTargetStatus"
        | "holdReason"
        | "closedWithoutVerificationReason"
        | "closedWithoutVerificationAt"
        | "userVerificationNote"
        | "holdStalenessBaseline"
        | "heldFromStatus"
        | "epicDoneEnoughSummary"
        | "epicDeliveryTargetBranch"
        | "integrationCommit"
        | "integrationReport"
        | "failureReason"
    >;
}

export type ManagedExecutionCheckpoint = ManagedLifecycleCheckpoint | ManagedPublicationCandidateCheckpoint;

/** Owner-supplied identity for the trusted execution launcher's Git observation. */
export interface ManagedPublicationCandidateRequest {
    projectId: string;
    repositoryId: string;
    personalOwner: string;
    planId: PlanId;
    attemptId: string;
    generation: string;
    targetBranch?: string;
    reviewedIdentity?: string;
}

interface ManagedPublicationCandidateCheckpoint {
    event: "publication_candidate_staged";
    details: { validatedCommit: string; targetBranch: string };
}

interface ManagedLifecycleCheckpoint {
    event:
        | "validation_checkpoint_saved"
        | "validation_invalidated"
        | "execution_started"
        | "execution_failed"
        | "implementation_finished"
        | "mechanical_validation_failed"
        | "mechanical_validation_passed"
        | "semantic_review_feedback"
        | "semantic_review_passed"
        | "validation_passed"
        | "validation_failed";
    details: Pick<
        PlanEventDetails,
        | "failureReason"
        | "executionReport"
        | "executionBaselineTree"
        | "validationCiAttempts"
        | "validationSemanticRounds"
        | "mechanicalFailureKind"
        | "validationCheckpoint"
        | "humanReviewMode"
        | "humanReviewDecision"
        | "humanReviewedAt"
    >;
}

export interface SharedPlanReviewDecision extends PlanReviewContent {
    approved?: boolean;
    conversationTurn?: boolean;
    approvalAction?: PlanApprovalAction;
}

export interface SequenceChildInput {
    planName: string;
    executionAgent?: "engineer" | "frontend-engineer";
    collaborationRecommendation?: "autonomous" | "pair";
}

export interface SequenceReviewDecision {
    conversationTurn?: boolean;
    approved?: boolean;
    approvalAction?: PlanApprovalAction;
    feedback?: string;
    documents?: PlanSequenceDocumentDecision[];
}

export interface PlanReviewPresentation {
    planId: string;
    plan: string;
    planName: string;
    frontmatter: PlanFrontMatter;
    classification: PlanFrontMatter["classification"];
    documentRevision: string;
    linkedFiles: Record<string, string>;
}
