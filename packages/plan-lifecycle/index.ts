import { approvalHash } from "./approval-hash.ts";
import { PlanStatuses, type PlanStatus } from "./status.ts";

export { approvalHash, PlanStatuses, type PlanStatus };
export {
    evaluateProductEligibility,
    extractProductAgreement,
    isRunningPlanStatus,
    normalizePrototypeRefs,
    productAgreementHash,
    validateProductHistory,
    type EvaluateProductEligibilityInput,
    type PlanProductHistory,
    type ProductAcceptanceEvidence,
    type ProductAgreementExtraction,
    type ProductEligibilityAction,
    type ProductEligibilityReason,
    type ProductEligibilityResult,
    type ProductFeasibilityFinding,
    type ProductPlanningPhase,
    type ProductQueuedFeedbackItem,
    type ProductRevisionRef,
    type ProductSubmissionRecord,
    type ProductTechnicalDestination,
    type ProductPrototypeRefInput,
} from "./product.ts";

export type PlanValidation = { status: "pending" } | { status: "passed" } | { status: "failed"; reason: string };

export type HookAdjustmentSite =
    "implementation_checkpoint" | "source_seal" | "staging_merge" | "repair_reintegration" | "repair_seal" | "setup";

export type HookAdjustment = {
    site: HookAdjustmentSite;
    files: string[];
    expectedTree: string;
    committedTree: string;
};

export type PlanPublication =
    | { status: "pending" }
    | { status: "failed"; reason: string }
    | {
          status: "published";
          landingBranch: string;
          commit: string;
          remote?: { name: string; ref: string };
          hookAdjustments?: HookAdjustment[];
      }
    | { status: "in_place" };

export type PlanCompletion =
    | { kind: "runwield"; at: string }
    | { kind: "user"; at: string; note: string; withoutRepositoryChanges?: true }
    | { kind: "sequence"; at: string };

export interface PlanDeviation {
    previousHash: string;
    acceptedHash: string;
    reason: string;
    supersededRequirement?: string;
    replacementRequirement?: string;
}

export interface EpicFindingDecision {
    findingId: string;
    title: string;
    decision: "deferred" | "wont_fix";
    reason: string;
    decidedAt: string;
}

export interface PlanDependency {
    name?: string;
    id: string;
    status: PlanStatus | null;
}

/** The target and merge policy presented when the user approves a Plan. */
export type PlanDelivery = { kind: "in_place" } | { kind: "git"; target: string; merge: "runwield" | "user" };

export type PlanExecution =
    | { mode: "non_git_in_place" }
    | {
          mode: "worktree";
          baselineTree: string;
          baseBranch: string;
          baseCommit: string;
          /** Target commit incorporated before execution, separate from the checkout baseline. */
          targetCommit?: string;
          landingBranch?: string;
          setupHookAdjustment?: HookAdjustment;
          implementationCommit?: string;
          implementationHookAdjustment?: HookAdjustment;
      };

export interface PlanState {
    status: PlanStatus;
    progress: string | null;
    approvedHash: string | null;
    approvedDelivery?: PlanDelivery;
    deviations: PlanDeviation[];
    findingDecisions: EpicFindingDecision[];
    validation: PlanValidation;
    publication: PlanPublication;
    completion: PlanCompletion | null;
    heldFromStatus: PlanStatus | null;
    holdReason?: string;
    heldWorktree?: HeldWorktree;
    heldAt?: string;
    closedWithoutVerificationReason?: string;
    closedAt?: string;
    executionId?: string;
    execution?: PlanExecution;
    worktreeRecreationPending?: { startCommit: string };
    executionResetPending?: true;
}

export interface HeldWorktree {
    branch: string;
    head: string;
    tree: string;
}

export type PlanEvent =
    | { type: "manual_move"; status: PlanStatus }
    | { type: "reset_to_draft" }
    | { type: "restart_execution"; executionId: string; startCommit: string }
    | { type: "begin_execution_reset"; executionId: string }
    | { type: "finish_execution_reset" }
    | { type: "return_to_planning" }
    | { type: "revise_plan" }
    | { type: "progress"; description: string }
    | { type: "approve"; body: string; reviewedHash: string }
    | {
          type: "accept_deviation";
          body: string;
          reviewedHash: string;
          reason: string;
          supersededRequirement?: string;
          replacementRequirement?: string;
          requiresIntegrationReview?: true;
      }
    | { type: "decide_findings"; decisions: readonly EpicFindingDecision[] }
    | { type: "decline_deviation"; body: string; reviewedHash: string }
    | { type: "set_status"; status: PlanStatus; reason?: string; at?: string; heldWorktree?: HeldWorktree }
    | {
          type: "start";
          executionId?: string;
          execution?: PlanExecution;
          body: string;
          dependencies: readonly PlanDependency[];
      }
    | { type: "implement"; commit?: string; hookAdjustment?: HookAdjustment }
    | { type: "review_epic"; commit: string }
    | { type: "validation"; outcome: PlanValidation }
    | { type: "publication"; outcome: PlanPublication }
    | { type: "verify"; at: string }
    | { type: "user_verify"; at: string; note: string; withoutRepositoryChanges?: true };

export function initialState(): PlanState {
    return {
        status: PlanStatuses.DRAFT,
        approvedHash: null,
        progress: null,
        deviations: [],
        findingDecisions: [],
        validation: { status: "pending" },
        publication: { status: "pending" },
        completion: null,
        heldFromStatus: null,
    };
}

export function isComplete(status: PlanStatus): boolean {
    return status === PlanStatuses.VERIFIED || status === PlanStatuses.USER_VERIFIED;
}

export function isUserVerifiedWithoutChanges(state: PlanState): boolean {
    return (
        state.status === PlanStatuses.USER_VERIFIED &&
        state.completion?.kind === "user" &&
        state.completion.withoutRepositoryChanges === true
    );
}

export function blockingDependencies(dependencies: readonly PlanDependency[]): PlanDependency[] {
    return dependencies.filter(({ status }) => status === null || !isComplete(status));
}

export function incompleteDependenciesMessage(dependencies: readonly PlanDependency[]): string | undefined {
    const blockers = blockingDependencies(dependencies);
    if (!blockers.length) return;
    const details = blockers.map(({ id, name, status }) => (name ? name + " " : "") + `${id} (${status ?? "missing"})`);
    return `Plan dependencies are incomplete: ${details.join(", ")}.`;
}

const nextStatuses: Readonly<Record<PlanStatus, readonly PlanStatus[]>> = {
    [PlanStatuses.DRAFT]: [],
    [PlanStatuses.APPROVED]: [PlanStatuses.READY_FOR_WORK, PlanStatuses.READY_FOR_DECOMPOSITION],
    [PlanStatuses.READY_FOR_WORK]: [],
    [PlanStatuses.READY_FOR_DECOMPOSITION]: [PlanStatuses.READY_FOR_WORK],
    [PlanStatuses.IN_PROGRESS]: [PlanStatuses.IMPLEMENTED, PlanStatuses.FAILED],
    [PlanStatuses.IMPLEMENTED]: [PlanStatuses.REVIEWED],
    [PlanStatuses.REVIEWED]: [PlanStatuses.IMPLEMENTED],
    [PlanStatuses.VERIFIED]: [],
    [PlanStatuses.USER_VERIFIED]: [],
    [PlanStatuses.CLOSED_WITHOUT_VERIFICATION]: [PlanStatuses.DRAFT],
    [PlanStatuses.ON_HOLD]: [PlanStatuses.DRAFT],
    [PlanStatuses.FAILED]: [PlanStatuses.DRAFT],
};

/** The Plan needs no more work: it is verified, or the user closed it. */
export function isClosed(status: PlanStatus): boolean {
    return isComplete(status) || status === PlanStatuses.CLOSED_WITHOUT_VERIFICATION;
}

function setStatus(state: PlanState, status: PlanStatus): PlanState {
    if (state.status === status) return state;
    if (state.executionResetPending && status !== PlanStatuses.CLOSED_WITHOUT_VERIFICATION)
        throw new Error("Confirm the unfinished worktree reset before changing the Plan status.");
    if (!isClosed(state.status)) {
        if (status === PlanStatuses.ON_HOLD) return { ...state, status, heldFromStatus: state.status };
        if (status === PlanStatuses.CLOSED_WITHOUT_VERIFICATION) return { ...state, status, heldFromStatus: null };
    }
    if (
        state.status === PlanStatuses.ON_HOLD &&
        status === state.heldFromStatus &&
        status !== PlanStatuses.IN_PROGRESS
    ) {
        return { ...state, status, heldFromStatus: null };
    }
    if (!nextStatuses[state.status].includes(status)) {
        throw new Error(`Cannot change Plan status from ${state.status} to ${status}.`);
    }
    if (status === PlanStatuses.DRAFT) {
        return { ...initialState(), deviations: state.deviations, findingDecisions: state.findingDecisions };
    }
    if (state.status === PlanStatuses.REVIEWED && status === PlanStatuses.IMPLEMENTED) {
        return { ...state, status, validation: { status: "pending" }, publication: { status: "pending" } };
    }
    return { ...state, status };
}

function confirmReviewedBody(body: string, reviewedHash: string): void {
    if (approvalHash(body) !== reviewedHash) {
        throw new Error("The Plan changed after review. Review the current body before deciding.");
    }
}

function assertStartableStatus(state: PlanState) {
    if (state.executionResetPending)
        throw new Error("Confirm the unfinished worktree reset before resuming execution.");
    const status = state.status === PlanStatuses.ON_HOLD ? state.heldFromStatus : state.status;
    if (
        status !== PlanStatuses.APPROVED &&
        status !== PlanStatuses.READY_FOR_WORK &&
        status !== PlanStatuses.IN_PROGRESS &&
        status !== PlanStatuses.FAILED
    ) {
        throw new Error(`Cannot start execution while the Plan is ${state.status}.`);
    }
}

function startPlan(state: PlanState, event: Extract<PlanEvent, { type: "start" }>): PlanState {
    assertStartableStatus(state);
    if (state.approvedHash === null) {
        throw new Error("Approve the Plan before starting execution.");
    }
    if (approvalHash(event.body) !== state.approvedHash) {
        throw new Error("The Plan changed after approval. Confirm the deviation before starting execution.");
    }
    const dependencyBlocker = incompleteDependenciesMessage(event.dependencies);
    if (dependencyBlocker) throw new Error(dependencyBlocker);
    const { worktreeRecreationPending, ...started } = state;
    const execution =
        worktreeRecreationPending && state.execution?.mode === "worktree" && event.execution?.mode === "worktree"
            ? { ...state.execution, setupHookAdjustment: event.execution.setupHookAdjustment }
            : (state.execution ?? event.execution);
    return {
        // Resuming from hold alone does not finish execution preparation.
        ...(event.execution ? started : state),
        status: PlanStatuses.IN_PROGRESS,
        heldFromStatus: null,
        holdReason: undefined,
        heldAt: undefined,
        heldWorktree: undefined,
        executionId: state.executionId ?? event.executionId,
        execution,
    };
}

function publicationComplete(publication: PlanPublication): boolean {
    return publication.status === "published" || publication.status === "in_place";
}

export function canResetExecution(state: PlanState): boolean {
    return Boolean(
        state.execution?.mode === "worktree" &&
        state.executionId &&
        state.approvedHash &&
        (new Set<PlanStatus>([
            PlanStatuses.IN_PROGRESS,
            PlanStatuses.FAILED,
            PlanStatuses.IMPLEMENTED,
            PlanStatuses.REVIEWED,
        ]).has(state.status) ||
            (state.status === PlanStatuses.ON_HOLD && state.executionResetPending)) &&
        !publicationComplete(state.publication),
    );
}

/** Resetting active or implemented work also ends its approval. Other resets keep the Plan in progress. */
export function resetReturnsToDraft(state: PlanState) {
    const status = state.executionResetPending ? state.heldFromStatus : state.status;
    return status === PlanStatuses.IN_PROGRESS || status === PlanStatuses.IMPLEMENTED;
}

export function assertPlanningWrite(state: PlanState) {
    if (
        new Set<PlanStatus>([
            PlanStatuses.DRAFT,
            PlanStatuses.APPROVED,
            PlanStatuses.READY_FOR_WORK,
            PlanStatuses.READY_FOR_DECOMPOSITION,
        ]).has(state.status)
    )
        return;
    const next = new Set<PlanStatus>([PlanStatuses.IN_PROGRESS, PlanStatuses.IMPLEMENTED, PlanStatuses.REVIEWED]).has(
        state.status,
    )
        ? "Use a Plan Deviation or pair checkpoint to change active work."
        : "Use Reset status to draft before editing.";
    throw new Error(`Cannot edit a Plan in ${state.status}. ${next}`);
}

export function completeSequence(state: PlanState, body: string, at: string): PlanState {
    if (
        (state.status !== PlanStatuses.APPROVED && state.status !== PlanStatuses.READY_FOR_WORK) ||
        state.approvedHash !== approvalHash(body)
    )
        return state;
    return { ...state, status: PlanStatuses.VERIFIED, completion: { kind: "sequence", at } };
}

export function transition(state: PlanState, event: PlanEvent): PlanState {
    switch (event.type) {
        case "approve":
            confirmReviewedBody(event.body, event.reviewedHash);
            if (state.approvedHash === event.reviewedHash) return state;
            if (isClosed(state.status)) throw new Error("Cannot approve a closed Plan.");
            if (state.approvedHash !== null) throw new Error("Confirm the Plan deviation to change approval.");
            return {
                ...state,
                status: state.status === PlanStatuses.DRAFT ? PlanStatuses.APPROVED : state.status,
                approvedHash: event.reviewedHash,
            };
        case "accept_deviation":
        case "decline_deviation": {
            confirmReviewedBody(event.body, event.reviewedHash);
            if (state.approvedHash === null) throw new Error("The Plan has no approved body to compare.");
            if (state.approvedHash === event.reviewedHash) return state;
            if (isClosed(state.status)) throw new Error("Cannot change approval for a closed Plan.");
            if (event.type === "decline_deviation") return setStatus(state, PlanStatuses.ON_HOLD);
            if (!event.reason.trim()) throw new Error("Record a reason for accepting the Plan deviation.");
            const deviation = {
                previousHash: state.approvedHash,
                acceptedHash: event.reviewedHash,
                reason: event.reason,
                ...(event.supersededRequirement !== undefined && {
                    supersededRequirement: event.supersededRequirement,
                }),
                ...(event.replacementRequirement !== undefined && {
                    replacementRequirement: event.replacementRequirement,
                }),
            };
            const accepted = {
                ...state,
                approvedHash: event.reviewedHash,
                deviations: [...state.deviations, deviation],
            };
            if (!event.requiresIntegrationReview) return accepted;
            if (publicationComplete(state.publication))
                throw new Error("Cannot change Epic approval after publication.");
            if (state.status === PlanStatuses.REVIEWED) return setStatus(accepted, PlanStatuses.IMPLEMENTED);
            return {
                ...accepted,
                validation: { status: "pending" },
                ...(state.heldFromStatus === PlanStatuses.REVIEWED && { heldFromStatus: PlanStatuses.IMPLEMENTED }),
            };
        }
        case "decide_findings": {
            if (isClosed(state.status)) throw new Error("Cannot decide findings on a closed Plan.");
            const decisions = new Map(state.findingDecisions.map((decision) => [decision.findingId, decision]));
            for (const decision of event.decisions) {
                if (!decision.reason.trim())
                    throw new Error(`Give a reason for the decision on finding ${decision.findingId}.`);
                decisions.set(decision.findingId, { ...decision });
            }
            return { ...state, findingDecisions: [...decisions.values()] };
        }
        case "manual_move": {
            if (
                state.status === PlanStatuses.ON_HOLD ||
                !new Set<PlanStatus>([
                    PlanStatuses.READY_FOR_WORK,
                    PlanStatuses.READY_FOR_DECOMPOSITION,
                    PlanStatuses.IMPLEMENTED,
                ]).has(event.status)
            )
                throw new Error("Choose an available manual status.");
            return setStatus(state, event.status);
        }
        case "reset_to_draft":
            if (
                state.executionResetPending ||
                (state.status !== PlanStatuses.ON_HOLD &&
                    (!resetReturnsToDraft(state) || state.execution?.mode === "worktree"))
            )
                throw new Error("This Plan cannot be reset to draft without resetting its worktree.");
            return { ...initialState(), deviations: state.deviations, findingDecisions: state.findingDecisions };
        case "restart_execution": {
            assertStartableStatus(state);
            const { execution } = state;
            if (
                state.status === PlanStatuses.ON_HOLD ||
                execution?.mode !== "worktree" ||
                !state.executionId ||
                publicationComplete(state.publication) ||
                !event.executionId ||
                event.executionId === state.executionId
            )
                throw new Error("This Plan cannot restart its worktree execution.");
            const {
                setupHookAdjustment: _setupHookAdjustment,
                implementationCommit: _implementationCommit,
                implementationHookAdjustment: _implementationHookAdjustment,
                ...baseline
            } = execution;
            return {
                ...state,
                execution: baseline,
                executionId: event.executionId,
                worktreeRecreationPending: { startCommit: event.startCommit },
                progress: null,
                validation: { status: "pending" },
                publication: { status: "pending" },
            };
        }
        case "begin_execution_reset": {
            const { execution, approvedHash, deviations, findingDecisions } = state;
            if (
                execution?.mode !== "worktree" ||
                !canResetExecution(state) ||
                state.executionResetPending ||
                !event.executionId ||
                event.executionId === state.executionId
            )
                throw new Error("This Plan cannot reset its execution worktree.");
            const {
                setupHookAdjustment: _setupHookAdjustment,
                implementationCommit: _implementationCommit,
                implementationHookAdjustment: _implementationHookAdjustment,
                ...baseline
            } = execution;
            return {
                ...initialState(),
                status: PlanStatuses.ON_HOLD,
                heldFromStatus: state.status,
                holdReason: "The worktree reset is unfinished. Inspect the worktree and confirm the reset again.",
                execution: baseline,
                executionId: event.executionId,
                executionResetPending: true,
                approvedHash,
                deviations,
                findingDecisions,
            };
        }
        case "finish_execution_reset": {
            if (state.status !== PlanStatuses.ON_HOLD || !state.executionResetPending)
                throw new Error("This Plan has no pending worktree reset.");
            if (resetReturnsToDraft(state)) {
                const { deviations, findingDecisions, execution, executionId } = state;
                return { ...initialState(), deviations, findingDecisions, execution, executionId };
            }
            const { executionResetPending: _pending, holdReason: _reason, ...next } = state;
            return { ...next, status: PlanStatuses.IN_PROGRESS, heldFromStatus: null };
        }
        case "revise_plan":
            assertPlanningWrite(state);
            return { ...initialState(), deviations: state.deviations, findingDecisions: state.findingDecisions };
        case "return_to_planning": {
            if (
                state.status === PlanStatuses.IMPLEMENTED &&
                state.execution?.mode === "worktree" &&
                state.executionId &&
                !publicationComplete(state.publication)
            ) {
                const { deviations, findingDecisions, execution, executionId, progress } = state;
                return { ...initialState(), deviations, findingDecisions, execution, executionId, progress };
            }
            if (state.status !== PlanStatuses.READY_FOR_WORK && state.status !== PlanStatuses.READY_FOR_DECOMPOSITION)
                throw new Error("Choose a ready Plan or an implemented Plan with a worktree.");
            const { deviations, findingDecisions, execution, executionId } = state;
            return { ...initialState(), deviations, findingDecisions, execution, executionId };
        }
        case "set_status": {
            const next = setStatus(state, event.status);
            if (state === next) return state;
            if (event.status === PlanStatuses.ON_HOLD)
                return { ...next, holdReason: event.reason, heldAt: event.at, heldWorktree: event.heldWorktree };
            if (event.status === PlanStatuses.CLOSED_WITHOUT_VERIFICATION)
                return {
                    ...next,
                    closedWithoutVerificationReason: event.reason,
                    closedAt: event.at,
                    holdReason: undefined,
                    heldAt: undefined,
                    heldWorktree: undefined,
                    executionResetPending: undefined,
                };
            return state.status === PlanStatuses.ON_HOLD
                ? { ...next, holdReason: undefined, heldAt: undefined, heldWorktree: undefined }
                : next;
        }
        case "start":
            return startPlan(state, event);
        case "implement": {
            const execution = state.execution;
            if (
                state.status === PlanStatuses.IMPLEMENTED &&
                execution?.mode === "worktree" &&
                execution.implementationCommit !== event.commit
            )
                throw new Error("The Plan already records a different implementation commit.");
            const implemented = setStatus(state, PlanStatuses.IMPLEMENTED);
            if (execution?.mode !== "worktree") return implemented;
            if (!event.commit?.trim()) throw new Error("The worktree needs an implementation commit.");
            const {
                implementationCommit: previousCommit,
                implementationHookAdjustment: previousAdjustment,
                ...baseline
            } = execution;
            const implementationHookAdjustment =
                event.hookAdjustment ?? (previousCommit === event.commit ? previousAdjustment : undefined);
            return {
                ...implemented,
                execution: {
                    ...baseline,
                    implementationCommit: event.commit,
                    ...(implementationHookAdjustment && { implementationHookAdjustment }),
                },
            };
        }
        case "progress":
            if (state.status !== PlanStatuses.IN_PROGRESS)
                throw new Error("Start execution before recording progress.");
            return { ...state, progress: event.description };
        case "review_epic":
            if (
                state.execution?.mode !== "worktree" ||
                state.status !== PlanStatuses.IMPLEMENTED ||
                state.validation.status !== "passed" ||
                !event.commit
            )
                throw new Error("The Epic must pass integration checks before review.");
            return {
                ...state,
                status: PlanStatuses.REVIEWED,
                execution: { ...state.execution, implementationCommit: event.commit },
            };
        case "validation":
            if (state.status !== PlanStatuses.IMPLEMENTED && state.status !== PlanStatuses.REVIEWED) {
                throw new Error(`Cannot record validation while the Plan is ${state.status}.`);
            }
            if (publicationComplete(state.publication) && event.outcome.status !== "passed") {
                throw new Error("Cannot change the validation result after publication.");
            }
            return { ...state, validation: { ...event.outcome } };
        case "publication":
            if (state.status !== PlanStatuses.REVIEWED || state.validation.status !== "passed") {
                throw new Error("The Plan must pass validation and review before recording publication.");
            }
            if (
                event.outcome.status === "published" &&
                (!event.outcome.landingBranch.trim() || !event.outcome.commit.trim())
            ) {
                throw new Error("Record the landing branch and commit for the published Plan.");
            }
            if (publicationComplete(state.publication) && !publicationComplete(event.outcome)) {
                throw new Error("The Plan has already been published.");
            }
            return { ...state, publication: { ...event.outcome } };
        case "verify":
            if (state.status === PlanStatuses.VERIFIED) return state;
            if (
                state.status !== PlanStatuses.REVIEWED ||
                state.validation.status !== "passed" ||
                !publicationComplete(state.publication)
            ) {
                throw new Error("The Plan must pass validation and complete publication before verification.");
            }
            return { ...state, status: PlanStatuses.VERIFIED, completion: { kind: "runwield", at: event.at } };
        case "user_verify":
            if (
                state.status === PlanStatuses.USER_VERIFIED &&
                state.completion?.kind === "user" &&
                state.completion.note === event.note
            ) {
                return state;
            }
            if (
                isClosed(state.status) ||
                state.status === PlanStatuses.ON_HOLD ||
                state.status === PlanStatuses.FAILED
            ) {
                throw new Error(`Cannot record User Verification while the Plan is ${state.status}.`);
            }
            if (!event.note.trim()) throw new Error("A User Verification note is required.");
            if (
                event.withoutRepositoryChanges &&
                (state.status !== PlanStatuses.IMPLEMENTED ||
                    state.execution?.mode !== "worktree" ||
                    publicationComplete(state.publication))
            ) {
                throw new Error("No-change confirmation requires an unpublished, Implemented Git Plan.");
            }
            return {
                ...state,
                status: PlanStatuses.USER_VERIFIED,
                ...(event.withoutRepositoryChanges && {
                    validation: { status: "pending" as const },
                    publication: { status: "pending" as const },
                }),
                completion: {
                    kind: "user",
                    at: event.at,
                    note: event.note,
                    ...(event.withoutRepositoryChanges && { withoutRepositoryChanges: true as const }),
                },
            };
    }
}

/** A Session receipt identifies the reviewed content and answer without keeping old Plan bodies. */
export interface ReviewAnswerReference {
    planId: string;
    operationId: string;
    documentRevision: string;
    decisionDigest: string;
}

/** Whether the lifecycle accepts this event for the Plan's current state. */
export function canTransition(state: PlanState, event: PlanEvent) {
    try {
        transition(state, event);
        return true;
    } catch {
        return false;
    }
}
