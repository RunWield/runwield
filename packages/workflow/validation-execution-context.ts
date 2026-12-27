/** Resolve validation from saved execution facts and the Project's current checkout. */
import { PlanStatuses } from "@runwield/plan-lifecycle";
import { approvalHash } from "@runwield/plan-store";
import { isSameFilesystemPath, projectGit, projects, type Project } from "@runwield/projects";
import { executionLocation, readWorkflowSource } from "./workflow-source.ts";
import type { ValidationRecoveryNotice } from "./decisions.ts";
import type { TriageMeta } from "./state.ts";

export type ValidationContextSource = "explicit" | "active_session" | "durable_recovery";

export interface ExecutionContextCandidate {
    planName?: string;
    triageMeta?: { planId?: string };
    executionId?: string;
    executionMode?: "worktree" | "non_git_in_place" | null;
    executionCwd?: string | null;
    baselineTree?: string | null;
    worktreeId?: string | null;
    worktreeBranch?: string | null;
    worktreeBaseBranch?: string | null;
    worktreeBaseRef?: string | null;
    worktreeBaseCommit?: string | null;
    nonGitInPlace?: boolean;
    baseCommit?: string;
    baseRef?: string;
}

interface ValidationCheckoutContext {
    planName: string;
    projectRoot: string;
    executionCwd: string;
    source: ValidationContextSource;
    executionId?: string;
}

export interface ResolvedWorktreeValidationContext extends ValidationCheckoutContext {
    executionMode: "worktree";
    baselineTree?: string;
    worktreeId?: string;
    worktreeBranch?: string;
    worktreeBaseBranch?: string;
    worktreeBaseRef?: string;
    worktreeBaseCommit?: string;
    worktreeBaseTree?: string;
}

export interface ResolvedNonGitValidationContext extends ValidationCheckoutContext {
    executionMode: "non_git_in_place";
}

export type ResolvedValidationContext = ResolvedWorktreeValidationContext | ResolvedNonGitValidationContext;

export type ValidationContextBlockReason =
    | "missing_plan"
    | "plan_not_implemented"
    | "plan_name_mismatch"
    | "approval_changed"
    | "attempt_changed"
    | "worktree_recovery_blocked"
    | "missing_target_branch"
    | "worktree_path_mismatch";

export interface BlockedValidationContext {
    kind: "blocked";
    reason: ValidationContextBlockReason;
    message: string;
}

export interface ValidationContextResolutionOk {
    kind: "ok";
    context: ResolvedValidationContext;
    restoredPlanFile?: { relativePath: string };
    selfHealNotices?: ValidationRecoveryNotice[];
}

export type ValidationContextResolution = ValidationContextResolutionOk | BlockedValidationContext;

export interface ResolveValidationExecutionContextOptions {
    projectRoot: string;
    project?: Project;
    planName: string;
    triageMeta?: TriageMeta;
    explicitContext?: ExecutionContextCandidate;
    activeWorkflow?: ExecutionContextCandidate | null;
}

function blocked(reason: ValidationContextBlockReason, message: string): BlockedValidationContext {
    return { kind: "blocked", reason, message };
}

async function resolveValidationExecutionContext(
    options: ResolveValidationExecutionContextOptions,
): Promise<ValidationContextResolution> {
    const { planName, explicitContext, activeWorkflow, triageMeta } = options;
    const project = options.project ?? projects.inspect(options.projectRoot);
    if (!triageMeta?.planId && triageMeta?.classification === "QUICK_FIX") {
        const cwd = project?.root ?? projects.primaryRoot(options.projectRoot);
        return {
            kind: "ok",
            context: {
                executionMode: "non_git_in_place",
                executionCwd: cwd,
                projectRoot: cwd,
                planName,
                source: "durable_recovery",
            },
        };
    }
    const candidate = explicitContext ?? (activeWorkflow?.planName === planName ? activeWorkflow : undefined);
    const planId = triageMeta?.planId ?? candidate?.triageMeta?.planId;
    const source = project && (await readWorkflowSource(project, planId ?? planName));
    if (!source || (planId && source.plan.id !== planId))
        return blocked("missing_plan", `Plan not found: ${planId ?? planName}.`);
    const { plan, attemptId } = source;
    if (candidate?.triageMeta?.planId && candidate.triageMeta.planId !== plan.id)
        return blocked("plan_name_mismatch", "The saved execution belongs to a different Plan.");
    if (candidate?.executionId && candidate.executionId !== attemptId)
        return blocked("attempt_changed", "The recorded execution attempt changed.");
    if (
        plan.archived ||
        (plan.state.status !== PlanStatuses.IMPLEMENTED && plan.state.status !== PlanStatuses.REVIEWED)
    )
        return blocked("plan_not_implemented", `Plan ${plan.name} must be active and implemented before validation.`);
    if (plan.state.approvedHash !== approvalHash(plan.body))
        return blocked("approval_changed", "Confirm the changed Plan before continuing validation.");
    let location;
    try {
        location = await executionLocation(source.project, plan);
    } catch (error) {
        return blocked("worktree_recovery_blocked", error instanceof Error ? error.message : String(error));
    }
    if (candidate?.executionCwd && !(await isSameFilesystemPath(candidate.executionCwd, location.executionCwd)))
        return blocked("worktree_path_mismatch", "The execution checkout differs from the saved Plan's checkout.");
    if (location.executionMode === "worktree") {
        try {
            await projectGit.branchHead(source.project.root, location.worktreeBaseBranch);
        } catch {
            return blocked("missing_target_branch", `Target branch ${location.worktreeBaseBranch} is unavailable.`);
        }
        if (location.missingPlanningBranch) {
            try {
                await projectGit.recoverWorktreeBranch(
                    source.project,
                    plan.id,
                    location.executionCwd,
                    location.worktreeBranch,
                );
            } catch (error) {
                return blocked("worktree_recovery_blocked", error instanceof Error ? error.message : String(error));
            }
        }
    }
    return {
        kind: "ok",
        context: {
            ...location,
            planName: plan.name,
            projectRoot: source.project.root,
            executionId: attemptId,
            source: explicitContext ? "explicit" : candidate ? "active_session" : "durable_recovery",
        },
    };
}

export const workflowValidationContext = { resolve: resolveValidationExecutionContext };
