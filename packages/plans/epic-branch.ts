import { resolveTargetBranchName } from "@runwield/project-runtime/retained-worktree-git";
import { isGitRepository } from "@runwield/project-runtime/git-probe";
import { projectPlanType } from "./format.ts";
import type { PlanFrontMatter } from "./document.ts";
import { TargetBranchSnapshotUnavailableError } from "./store-errors.ts";
import { resolveExistingTargetSnapshot } from "./target-plan-read.ts";

/** Prefix for the branch RunWield names for an Epic when the author did not choose one. */
export const EPIC_BRANCH_PREFIX = "epic/";

/** The branch RunWield gives an Epic whose author did not choose one: `epic/<epic-name>`. */
export function defaultEpicBranchName(epicPlanName: string): string {
    const name = epicPlanName.trim().replace(/\.md$/, "").split("/").filter(Boolean).at(-1) || "";
    const slug = name
        .toLowerCase()
        .replace(/[^a-z0-9._-]+/g, "-")
        .replace(/^-+|-+$/g, "");
    if (!slug) throw new Error(`Cannot name an Epic branch for ${epicPlanName}.`);
    return `${EPIC_BRANCH_PREFIX}${slug}`;
}

export function epicTargetBranch(attrs: Partial<PlanFrontMatter>): string {
    return typeof attrs.targetBranch === "string" ? attrs.targetBranch.trim() : "";
}

export function isProjectEpic(attrs: Partial<PlanFrontMatter> | undefined): boolean {
    return attrs?.classification === "PROJECT";
}

export function isSequenceEpic(attrs: Partial<PlanFrontMatter>): boolean {
    try {
        return projectPlanType(attrs) === "sequence";
    } catch {
        return false;
    }
}

/** Compare actual branch names while preserving literal local branches such as origin/release. */
export async function sameEpicTarget(cwd: string, childTarget: string, epicTarget: string): Promise<boolean> {
    if (childTarget === epicTarget) return true;
    if (!childTarget.trim() || !epicTarget.trim() || !(await isGitRepository(cwd))) return false;
    const [childBranch, epicBranch] = await Promise.all([
        resolveTargetBranchName(cwd, childTarget),
        resolveTargetBranchName(cwd, epicTarget),
    ]);
    return childBranch === epicBranch;
}

/** Read the landing of a legacy Epic from saved metadata or locally available refs. */
export async function readLegacyEpicBranch(
    projectRoot: string,
    name: string,
    attrs: PlanFrontMatter | undefined,
): Promise<string> {
    if (!attrs || !isProjectEpic(attrs)) return "";
    const named = epicTargetBranch(attrs);
    if (named || isSequenceEpic(attrs) || !(await isGitRepository(projectRoot))) return named;
    const branch = defaultEpicBranchName(name);
    try {
        await resolveExistingTargetSnapshot(projectRoot, branch);
        return branch;
    } catch (error) {
        if (error instanceof TargetBranchSnapshotUnavailableError && error.reason === "missing_ref") return "";
        throw error;
    }
}
