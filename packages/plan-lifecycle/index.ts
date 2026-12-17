import { approvalHash } from "./approval-hash.ts";

export { approvalHash };

export type PlanStatus =
    | "draft"
    | "approved"
    | "ready_for_work"
    | "ready_for_decomposition"
    | "in_progress"
    | "implemented"
    | "reviewed"
    | "verified"
    | "user_verified"
    | "closed_without_verification"
    | "on_hold"
    | "failed";

export type PlanValidation = { status: "pending" } | { status: "passed" } | { status: "failed"; reason: string };

export type PlanPublication =
    | { status: "pending" }
    | { status: "failed"; reason: string }
    | { status: "published"; landingBranch: string; commit: string; remote?: { name: string; ref: string } }
    | { status: "in_place" };

export type PlanCompletion = { kind: "runwield"; at: string } | { kind: "user"; at: string; note: string };

export interface PlanDeviation {
    previousHash: string;
    acceptedHash: string;
    reason: string;
}

export interface PlanDependency {
    name?: string;
    id: string;
    status: PlanStatus | null;
}

export type PlanExecution =
    | { mode: "non_git_in_place" }
    | {
          mode: "worktree";
          baselineTree: string;
          baseBranch: string;
          baseCommit: string;
          landingBranch?: string;
          implementationCommit?: string;
      };

export interface PlanState {
    status: PlanStatus;
    progress: string | null;
    approvedHash: string | null;
    deviations: PlanDeviation[];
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
    | { type: "begin_execution_reset"; executionId: string }
    | { type: "finish_execution_reset" }
    | { type: "return_to_planning" }
    | { type: "progress"; description: string }
    | { type: "approve"; body: string; reviewedHash: string }
    | { type: "accept_deviation"; body: string; reviewedHash: string; reason: string }
    | { type: "decline_deviation"; body: string; reviewedHash: string }
    | { type: "set_status"; status: PlanStatus; reason?: string; at?: string; heldWorktree?: HeldWorktree }
    | {
          type: "start";
          executionId?: string;
          execution?: PlanExecution;
          body: string;
          dependencies: readonly PlanDependency[];
      }
    | { type: "implement"; commit?: string }
    | { type: "review_epic"; commit: string }
    | { type: "validation"; outcome: PlanValidation }
    | { type: "publication"; outcome: PlanPublication }
    | { type: "verify"; at: string }
    | { type: "user_verify"; at: string; note: string };

export function initialState(): PlanState {
    return {
        status: "draft",
        approvedHash: null,
        progress: null,
        deviations: [],
        validation: { status: "pending" },
        publication: { status: "pending" },
        completion: null,
        heldFromStatus: null,
    };
}

export function isComplete(status: PlanStatus): boolean {
    return status === "verified" || status === "user_verified";
}

export function blockingDependencies(dependencies: readonly PlanDependency[]): PlanDependency[] {
    return dependencies.filter(({ status }) => status === null || !isComplete(status));
}

const nextStatuses: Readonly<Record<PlanStatus, readonly PlanStatus[]>> = {
    draft: [],
    approved: ["ready_for_work", "ready_for_decomposition"],
    ready_for_work: [],
    ready_for_decomposition: ["ready_for_work"],
    in_progress: ["implemented", "failed"],
    implemented: ["reviewed"],
    reviewed: ["implemented"],
    verified: [],
    user_verified: [],
    closed_without_verification: ["draft"],
    on_hold: ["draft"],
    failed: ["draft"],
};

function isClosed(status: PlanStatus): boolean {
    return isComplete(status) || status === "closed_without_verification";
}

function setStatus(state: PlanState, status: PlanStatus): PlanState {
    if (state.status === status) return state;
    if (state.executionResetPending && status !== "closed_without_verification")
        throw new Error("Confirm the unfinished worktree reset before resuming execution.");
    if (!isClosed(state.status)) {
        if (status === "on_hold") return { ...state, status, heldFromStatus: state.status };
        if (status === "closed_without_verification") return { ...state, status, heldFromStatus: null };
    }
    if (state.status === "on_hold" && status === state.heldFromStatus && status !== "in_progress") {
        return { ...state, status, heldFromStatus: null };
    }
    if (!nextStatuses[state.status].includes(status)) {
        throw new Error(`Cannot change Plan status from ${state.status} to ${status}.`);
    }
    if (status === "draft") {
        return { ...initialState(), deviations: state.deviations };
    }
    if (state.status === "reviewed" && status === "implemented") {
        return { ...state, status, validation: { status: "pending" }, publication: { status: "pending" } };
    }
    return { ...state, status };
}

function confirmReviewedBody(body: string, reviewedHash: string): void {
    if (approvalHash(body) !== reviewedHash) {
        throw new Error("The Plan changed after review. Review the current body before deciding.");
    }
}

function startPlan(state: PlanState, event: Extract<PlanEvent, { type: "start" }>): PlanState {
    if (state.executionResetPending)
        throw new Error("Confirm the unfinished worktree reset before resuming execution.");
    const status = state.status === "on_hold" ? state.heldFromStatus : state.status;
    if (status !== "approved" && status !== "ready_for_work" && status !== "in_progress" && status !== "failed") {
        throw new Error(`Cannot start execution while the Plan is ${state.status}.`);
    }
    if (state.approvedHash === null) {
        throw new Error("Approve the Plan before starting execution.");
    }
    if (approvalHash(event.body) !== state.approvedHash) {
        throw new Error("The Plan changed after approval. Confirm the deviation before starting execution.");
    }
    const blockers = blockingDependencies(event.dependencies);
    if (blockers.length > 0) {
        const details = blockers.map(
            ({ id, name, status }) => (name ? name + " " : "") + `${id} (${status ?? "missing"})`,
        );
        throw new Error(`Plan dependencies are incomplete: ${details.join(", ")}.`);
    }
    return {
        ...state,
        status: "in_progress",
        heldFromStatus: null,
        holdReason: undefined,
        heldAt: undefined,
        heldWorktree: undefined,
        executionId: state.executionId ?? event.executionId,
        execution: state.execution ?? event.execution,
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
        (["in_progress", "failed", "implemented", "reviewed"].includes(state.status) ||
            (state.status === "on_hold" && state.executionResetPending)) &&
        !publicationComplete(state.publication),
    );
}

export function resetReturnsToDraft(state: PlanState) {
    const status = state.executionResetPending ? state.heldFromStatus : state.status;
    return status === "in_progress" || status === "implemented";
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
                status: state.status === "draft" ? "approved" : state.status,
                approvedHash: event.reviewedHash,
            };
        case "accept_deviation":
        case "decline_deviation": {
            confirmReviewedBody(event.body, event.reviewedHash);
            if (state.approvedHash === null) throw new Error("The Plan has no approved body to compare.");
            if (state.approvedHash === event.reviewedHash) return state;
            if (isClosed(state.status)) throw new Error("Cannot change approval for a closed Plan.");
            if (event.type === "decline_deviation") return setStatus(state, "on_hold");
            if (!event.reason.trim()) throw new Error("Record a reason for accepting the Plan deviation.");
            const deviation = {
                previousHash: state.approvedHash,
                acceptedHash: event.reviewedHash,
                reason: event.reason,
            };
            return {
                ...state,
                approvedHash: event.reviewedHash,
                deviations: [...state.deviations, deviation],
            };
        }
        case "manual_move": {
            if (
                state.status === "on_hold" ||
                !["ready_for_work", "ready_for_decomposition", "implemented"].includes(event.status)
            )
                throw new Error("Choose an available manual status.");
            return setStatus(state, event.status);
        }
        case "reset_to_draft":
            if (
                state.executionResetPending ||
                (state.status !== "on_hold" && (!resetReturnsToDraft(state) || state.execution?.mode === "worktree"))
            )
                throw new Error("This Plan cannot be reset to draft without resetting its worktree.");
            return { ...initialState(), deviations: state.deviations };
        case "begin_execution_reset": {
            const { execution, approvedHash, deviations } = state;
            if (
                execution?.mode !== "worktree" ||
                !canResetExecution(state) ||
                state.executionResetPending ||
                !event.executionId ||
                event.executionId === state.executionId
            )
                throw new Error("This Plan cannot reset its execution worktree.");
            const { implementationCommit: _implementationCommit, ...baseline } = execution;
            return {
                ...initialState(),
                status: "on_hold",
                heldFromStatus: state.status,
                holdReason: "The worktree reset is unfinished. Inspect the worktree and confirm the reset again.",
                execution: baseline,
                executionId: event.executionId,
                executionResetPending: true,
                approvedHash,
                deviations,
            };
        }
        case "finish_execution_reset": {
            if (state.status !== "on_hold" || !state.executionResetPending)
                throw new Error("This Plan has no pending worktree reset.");
            if (resetReturnsToDraft(state)) {
                const { deviations, execution, executionId } = state;
                return { ...initialState(), deviations, execution, executionId };
            }
            const { executionResetPending: _pending, holdReason: _reason, ...next } = state;
            return { ...next, status: "in_progress", heldFromStatus: null };
        }
        case "return_to_planning": {
            if (
                state.status === "implemented" &&
                state.execution?.mode === "worktree" &&
                state.executionId &&
                !publicationComplete(state.publication)
            ) {
                const { deviations, execution, executionId, progress } = state;
                return { ...initialState(), deviations, execution, executionId, progress };
            }
            if (state.status !== "ready_for_work" && state.status !== "ready_for_decomposition")
                throw new Error("Choose a ready Plan or an implemented Plan with a worktree.");
            const { deviations, execution, executionId } = state;
            return { ...initialState(), deviations, execution, executionId };
        }
        case "set_status": {
            const next = setStatus(state, event.status);
            if (state === next) return state;
            if (event.status === "on_hold")
                return { ...next, holdReason: event.reason, heldAt: event.at, heldWorktree: event.heldWorktree };
            if (event.status === "closed_without_verification")
                return {
                    ...next,
                    closedWithoutVerificationReason: event.reason,
                    closedAt: event.at,
                    holdReason: undefined,
                    heldAt: undefined,
                    heldWorktree: undefined,
                    executionResetPending: undefined,
                };
            return state.status === "on_hold"
                ? { ...next, holdReason: undefined, heldAt: undefined, heldWorktree: undefined }
                : next;
        }
        case "start":
            return startPlan(state, event);
        case "implement": {
            const execution = state.execution;
            if (
                state.status === "implemented" &&
                execution?.mode === "worktree" &&
                execution.implementationCommit !== event.commit
            )
                throw new Error("The Plan already records a different implementation commit.");
            const implemented = setStatus(state, "implemented");
            if (execution?.mode !== "worktree") return implemented;
            if (!event.commit?.trim()) throw new Error("The worktree needs an implementation commit.");
            return { ...implemented, execution: { ...execution, implementationCommit: event.commit } };
        }
        case "progress":
            if (state.status !== "in_progress") throw new Error("Start execution before recording progress.");
            return { ...state, progress: event.description };
        case "review_epic":
            if (
                state.execution?.mode !== "worktree" ||
                state.status !== "implemented" ||
                state.validation.status !== "passed" ||
                !event.commit
            )
                throw new Error("The Epic must pass integration checks before review.");
            return {
                ...state,
                status: "reviewed",
                execution: { ...state.execution, implementationCommit: event.commit },
            };
        case "validation":
            if (state.status !== "implemented" && state.status !== "reviewed") {
                throw new Error(`Cannot record validation while the Plan is ${state.status}.`);
            }
            if (publicationComplete(state.publication) && event.outcome.status !== "passed") {
                throw new Error("Cannot change the validation result after publication.");
            }
            return { ...state, validation: { ...event.outcome } };
        case "publication":
            if (state.status !== "reviewed" || state.validation.status !== "passed") {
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
            if (state.status === "verified") return state;
            if (
                state.status !== "reviewed" ||
                state.validation.status !== "passed" ||
                !publicationComplete(state.publication)
            ) {
                throw new Error("The Plan must pass validation and complete publication before verification.");
            }
            return { ...state, status: "verified", completion: { kind: "runwield", at: event.at } };
        case "user_verify":
            if (
                state.status === "user_verified" &&
                state.completion?.kind === "user" &&
                state.completion.note === event.note
            ) {
                return state;
            }
            if (isClosed(state.status) || state.status === "on_hold" || state.status === "failed") {
                throw new Error(`Cannot record User Verification while the Plan is ${state.status}.`);
            }
            if (!event.note.trim()) throw new Error("A User Verification note is required.");
            return { ...state, status: "user_verified", completion: { kind: "user", at: event.at, note: event.note } };
    }
}

/** A Session receipt identifies the reviewed content and answer without keeping old Plan bodies. */
export interface ReviewAnswerReference {
    planId: string;
    operationId: string;
    documentRevision: string;
    decisionDigest: string;
}
