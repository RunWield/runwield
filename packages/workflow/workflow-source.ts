import type { HookAdjustment } from "@runwield/plan-lifecycle";
import { openPlanStore, type Plan } from "@runwield/plan-store";
import { projectGit, projects, type Project } from "@runwield/projects";
import { executionGit } from "./execution-git.ts";

export interface WorkflowLocation {
    cwd: string;
    planName: string;
    planId?: string;
    projectId?: string;
}

export interface WorkflowSource {
    project: Project;
    plan: Plan;
    location: WorkflowLocation;
    attemptId?: string;
}

interface WorktreeLocation {
    executionMode: "worktree";
    executionCwd: string;
    baselineTree: string;
    worktreeId: string;
    worktreeBranch: string;
    missingPlanningBranch?: string;
    worktreeBaseBranch: string;
    worktreeBaseRef: string;
    initialTargetCommit?: string;
    worktreeBaseCommit: string;
    landingBranch?: string;
    setupHookAdjustment?: HookAdjustment;
}

interface InPlaceLocation {
    executionMode: "non_git_in_place";
    executionCwd: string;
    nonGitInPlace: true;
}

export async function executionLocation(project: Project, plan: Plan): Promise<WorktreeLocation | InPlaceLocation> {
    const facts = plan.state.execution;
    if (!facts || !plan.state.executionId) throw new Error(`Plan ${plan.name} has no recorded execution.`);
    if (facts.mode === "non_git_in_place") {
        return { executionMode: facts.mode, executionCwd: project.root, nonGitInPlace: true };
    }
    let worktree;
    try {
        worktree = await projectGit.worktree(project, plan.id);
    } catch (error) {
        throw new Error(`The saved worktree for ${plan.name} is unavailable. Execution files are preserved.`, {
            cause: error,
        });
    }
    if (!worktree) throw new Error(`The saved worktree for ${plan.name} is unavailable.`);
    if (worktree.branch !== worktree.ownedBranch)
        throw new Error(`The saved worktree is on ${worktree.branch}. Restore ${worktree.ownedBranch} to continue.`);
    if (
        (await executionGit(
            worktree.path,
            "rev-parse",
            "--verify",
            "--end-of-options",
            `${facts.baselineTree}^{tree}`,
        )) !== facts.baselineTree
    )
        throw new Error(`The saved review baseline for ${plan.name} is unavailable.`);
    return {
        executionMode: facts.mode,
        executionCwd: worktree.path,
        baselineTree: facts.baselineTree,
        worktreeId: worktree.id,
        worktreeBranch: worktree.branch,
        ...(worktree.missingPlanningBranch && { missingPlanningBranch: worktree.missingPlanningBranch }),
        worktreeBaseBranch: facts.baseBranch,
        worktreeBaseRef: `refs/heads/${facts.baseBranch}`,
        initialTargetCommit: facts.targetCommit,
        worktreeBaseCommit: facts.baseCommit,
        landingBranch: facts.landingBranch,
        setupHookAdjustment: facts.setupHookAdjustment,
    };
}

export async function readWorkflowSource(project: Project, ref: string): Promise<WorkflowSource | undefined> {
    const { plans } = openPlanStore(project);
    try {
        const plan = await plans.get(ref);
        return {
            project,
            plan,
            location: { cwd: project.root, planName: plan.name, planId: plan.id, projectId: project.id },
            attemptId: plan.state.executionId,
        };
    } catch (error) {
        if (!(error instanceof Error && error.message === `Document not found: ${ref}`)) throw error;
        return undefined;
    }
}

export function workflowProject(location: WorkflowLocation) {
    const project = projects.inspect(location.cwd);
    if (location.projectId && project?.id !== location.projectId)
        throw new Error("The checkout belongs to a different Project.");
    return project;
}
