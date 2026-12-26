import { PlanStatuses } from "@runwield/plan-lifecycle";
import { openPlanStore, PlanInUse, planRevision, type PlanStatus, type PlanWriter } from "@runwield/plan-store";
import { projects, projectGit, captureWorktreeTree, type Project } from "@runwield/projects";
import { captureWorkflowOutcome } from "./outcome-observations.ts";
import { confirmPlanWorktreeReset } from "./worktree-reset.ts";

export { preparePlanWorktreeReset } from "./worktree-reset.ts";
export { executionLocation } from "./workflow-source.ts";

export type PlanWorktreeExpectation =
    { kind: "none" } | { kind: "attempt"; id: string; planId: string; branch: string };
export interface PlanActionEvidence {
    planId: string;
    planName: string;
    revision: string;
    status: PlanStatus;
    worktree: PlanWorktreeExpectation;
    executionId?: string;
    reviewOperationId?: string;
}
interface PlanActionRecovery {
    kind: "recovery_required";
    message: string;
    entryIds: string[];
}

export type PlanActionName =
    | "move_status"
    | "user_verify"
    | "close_without_verification"
    | "put_on_hold"
    | "resume_from_hold"
    | "reset_to_draft"
    | "reset_worktree"
    | "return_to_planning";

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
    confirmedWorktreeRevision?: string;
};

export type PlanActionResult =
    | { kind: "success"; message: string; evidence: PlanActionEvidence }
    | { kind: "refresh_required"; message: string; evidence: PlanActionEvidence }
    | PlanActionRecovery
    | { kind: "invalid_action"; message: string }
    | { kind: "activation_unavailable"; message: string };

export function validatePlanActionRequest(request: PlanActionRequest): string | null {
    if (!request.planId || !request.expectedRevision || !request.expectedStatus) {
        return "Plan action requires current Plan evidence.";
    }
    if (!request.expectedWorktree) return "Plan action requires explicit worktree evidence.";
    if (request.action === "reset_worktree" && !request.confirmedWorktreeRevision)
        return "Confirm the current execution worktree before resetting it.";
    if (request.action === "move_status" && !request.targetStatus) return "Manual status move requires targetStatus.";
    if (request.action === "user_verify" && !request.userVerificationNote?.trim()) {
        return "A User Verification note is required.";
    }
    if (request.action === "close_without_verification" && !request.closedWithoutVerificationReason?.trim()) {
        return "A close-without-verification reason is required.";
    }
    return null;
}

function sameWorktree(a: PlanWorktreeExpectation, b: PlanWorktreeExpectation) {
    if (a.kind === "none" || b.kind === "none") return a.kind === b.kind;
    return a.id === b.id && a.planId === b.planId && a.branch === b.branch;
}

export function planActionEvidenceMismatch(current: PlanActionEvidence, expected: PlanActionEvidence) {
    if (current.planId !== expected.planId || current.planName !== expected.planName) return "identity";
    if (current.revision !== expected.revision) return "revision";
    if (current.status !== expected.status) return "status";
    if (!sameWorktree(current.worktree, expected.worktree) || current.executionId !== expected.executionId)
        return "worktree";
    return null;
}

type Observation =
    | { kind: "success"; evidence: PlanActionEvidence; cwd: string }
    | PlanActionRecovery
    | { kind: "invalid_action"; message: string };

export async function loadPlanActionEvidence(root: string, id: string): Promise<Observation> {
    try {
        const project = projects.inspect(root);
        if (!project) return { kind: "invalid_action", message: "No saved Project for this folder." };
        const plan = await openPlanStore(project).plans.get(id);
        if (plan.archived || plan.id !== id) return { kind: "invalid_action", message: "Select an active Plan by ID." };
        const saved = await projectGit.worktree(project, id);
        const worktree: PlanWorktreeExpectation = saved
            ? { kind: "attempt", id: saved.id, planId: id, branch: saved.branch }
            : { kind: "none" };
        const cwd = saved?.path ?? project.root;
        return {
            kind: "success",
            cwd,
            evidence: {
                planId: id,
                planName: plan.name,
                status: plan.state.status,
                revision: planRevision(plan),
                ...(plan.state.executionId && { executionId: plan.state.executionId }),
                worktree,
            },
        };
    } catch (error) {
        return {
            kind: "recovery_required",
            entryIds: [id],
            message: error instanceof Error ? error.message : String(error),
        };
    }
}

async function worktreeSnapshot(project: Project, planId: string) {
    const tree = await projectGit.worktree(project, planId);
    if (!tree) return;
    return {
        branch: tree.branch,
        head: await projectGit.branchHead(project.root, tree.branch),
        tree: await captureWorktreeTree(tree.path),
    };
}

export async function checkPlanResume(project: Project, planId: string) {
    const warnings: string[] = [];
    const failures: string[] = [];
    try {
        const { plans } = openPlanStore(project);
        const plan = await plans.get(planId);
        const { state } = plan;
        const held = state.heldWorktree;
        if (state.status !== PlanStatuses.ON_HOLD || !state.heldFromStatus) failures.push("The Plan is not on hold.");
        const resumeEligibility = await plans.productEligibility(planId, "resume");
        if (!resumeEligibility.eligible && resumeEligibility.message) failures.push(resumeEligibility.message);
        if (state.executionResetPending)
            failures.push("Confirm the unfinished worktree reset before resuming execution.");
        const current = await worktreeSnapshot(project, planId);
        if (!current && (held || state.execution?.mode === "worktree")) {
            failures.push("The saved worktree is missing. Recover the worktree before resuming.");
        } else if (
            current &&
            (!held || held.branch !== current.branch || held.head !== current.head || held.tree !== current.tree)
        ) {
            warnings.push(
                "The worktree may have changed while the Plan was on hold. Confirm the current work before resuming.",
            );
        }
    } catch (error) {
        failures.push(error instanceof Error ? error.message : String(error));
    }
    return { ok: !failures.length, warnings, failures, message: failures[0] ?? warnings[0] ?? "Resume Check passed." };
}

export async function executePlanAction(
    projectRoot: string,
    request: PlanActionRequest,
    confirmTakeover?: (owner: string) => Promise<boolean>,
    retainedWriter?: PlanWriter,
): Promise<PlanActionResult> {
    const error = validatePlanActionRequest(request);
    if (error) return { kind: "invalid_action", message: error };
    const project = projects.inspect(projectRoot);
    if (!project) return { kind: "invalid_action", message: "No saved Project for this folder." };
    const { plans } = openPlanStore(project);
    try {
        const writer = retainedWriter ?? (await plans.lock(request.planId, "Plan action", confirmTakeover));
        try {
            if (writer.id !== request.planId) throw new Error("The Plan writer does not match the selected Plan.");
            const observed = await loadPlanActionEvidence(projectRoot, request.planId);
            if (observed.kind !== "success") return observed;
            const { evidence } = observed;
            if (
                evidence.status !== request.expectedStatus ||
                evidence.revision !== request.expectedRevision ||
                !sameWorktree(evidence.worktree, request.expectedWorktree)
            )
                return {
                    kind: "refresh_required",
                    evidence,
                    message: "Plan or worktree changed. Refresh the Plan before continuing.",
                };
            const at = new Date().toISOString();
            const advance = (event: Parameters<typeof plans.advance>[1]) =>
                plans.advance(writer, event, evidence.revision);
            const update = async () => {
                switch (request.action) {
                    case "user_verify":
                        return advance({
                            type: "user_verify",
                            at,
                            note: request.userVerificationNote!.trim(),
                        });
                    case "close_without_verification":
                        return advance({
                            type: "set_status",
                            status: PlanStatuses.CLOSED_WITHOUT_VERIFICATION,
                            at,
                            reason: request.closedWithoutVerificationReason!.trim(),
                        });
                    case "put_on_hold":
                        return advance({
                            type: "set_status",
                            status: PlanStatuses.ON_HOLD,
                            at,
                            reason: request.holdReason?.trim(),
                            heldWorktree: await worktreeSnapshot(project, writer.id),
                        });
                    case "resume_from_hold": {
                        const check = await checkPlanResume(project, writer.id);
                        if (!check.ok || (check.warnings.length && !request.acceptResumeWarnings))
                            throw new Error(check.message);
                        const { state } = await plans.get(writer.id);
                        if (state.status !== PlanStatuses.ON_HOLD || !state.heldFromStatus)
                            throw new Error("The Plan is not on hold.");
                        return state.heldFromStatus === PlanStatuses.IN_PROGRESS
                            ? plans.start(writer, evidence.revision)
                            : advance({ type: "set_status", status: state.heldFromStatus });
                    }
                    case "reset_to_draft": {
                        const { type, state } = await plans.get(writer.id);
                        if (type !== "change" && state.status !== PlanStatuses.ON_HOLD)
                            throw new Error("Put this Plan on hold before resetting it to draft.");
                        // A planning checkout that execution has not used stays with the draft.
                        if (
                            evidence.worktree.kind === "attempt" &&
                            (state.execution || !(await projectGit.planningCheckoutFor(project, writer.id)))
                        )
                            throw new Error("Resolve the Plan worktree before resetting this Plan.");
                        return advance({ type: "reset_to_draft" });
                    }
                    case "return_to_planning":
                        return advance({ type: "return_to_planning" });
                    case "reset_worktree":
                        return plans.resetExecution(writer, evidence.revision, (plan) =>
                            confirmPlanWorktreeReset(project, plan, request.confirmedWorktreeRevision!),
                        );
                    case "move_status":
                        return advance({ type: "manual_move", status: request.targetStatus as PlanStatus });
                    default:
                        throw new Error("Unsupported Plan action.");
                }
            };
            const plan = await update();
            const executionId = plan.state.executionId;
            if (
                request.action === "close_without_verification" &&
                evidence.status !== PlanStatuses.CLOSED_WITHOUT_VERIFICATION &&
                plan.state.status === PlanStatuses.CLOSED_WITHOUT_VERIFICATION &&
                executionId
            ) {
                await captureWorkflowOutcome(project.root, {
                    category: "recovery",
                    event: "workflow_abandoned",
                    operationId: executionId,
                    attemptId: executionId,
                    planId: plan.id,
                    ts: at,
                    outcome: "abandoned",
                }).catch(() => {});
            }
            // A reset can end the execution, so its old ID must not carry over.
            const { executionId: _previous, ...current } = evidence;
            return {
                kind: "success",
                message:
                    request.action === "reset_worktree"
                        ? plan.state.status === PlanStatuses.DRAFT
                            ? "The worktree is back at its saved baseline. The Plan is now a draft."
                            : "The execution worktree is back at its saved baseline. Resume execution to start again."
                        : `Plan is now ${plan.state.status}.`,
                evidence: {
                    ...current,
                    revision: planRevision(plan),
                    status: plan.state.status,
                    ...(executionId && { executionId }),
                },
            };
        } finally {
            if (!retainedWriter) await plans.unlock(writer);
        }
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return error instanceof PlanInUse
            ? { kind: "activation_unavailable", message }
            : { kind: "invalid_action", message };
    }
}
