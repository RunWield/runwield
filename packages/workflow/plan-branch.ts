import { workflowExecutionPreferences } from "./execution-preferences.ts";
import type { TriageMeta } from "./state.ts";
import { executionGit } from "./execution-git.ts";
export const PLAN_BRANCH_PREFIX = "plan/";

/** Use the same full-name slug as execution worktrees. */
export function defaultPlanBranchName(planName: string): string {
    return `${PLAN_BRANCH_PREFIX}${
        planName
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, "-")
            .slice(0, 48)
            .replace(/^-|-$/g, "") || "change"
    }`;
}

interface PlanBranchOptions {
    projectRoot: string;
    planName: string;
    sourceBranch?: string;
}

/** Keep existing branches intact; create missing branches without touching a checkout. */
export async function ensurePlanBranch({ projectRoot, planName, sourceBranch }: PlanBranchOptions) {
    const branch = defaultPlanBranchName(planName);
    const git = (...args: string[]) => executionGit(projectRoot, ...args);
    if (await git("show-ref", "--verify", "refs/heads/" + branch).catch(() => "")) return { branch, created: false };
    const origin = await git("remote", "get-url", "origin").catch(() => "");
    let source = sourceBranch?.trim();
    if (!source && origin) {
        const refs = await git("ls-remote", "--symref", "origin", "HEAD");
        const remoteDefault = refs.match(/^ref: refs\/heads\/(.+)\tHEAD/m)?.[1];
        if (remoteDefault) source = "origin/" + remoteDefault;
    }
    source ||= "main";
    if (source.startsWith("origin/")) {
        const ref = source.slice(7);
        await git("check-ref-format", "refs/heads/" + ref);
        await git("fetch", "--no-tags", "origin", "refs/heads/" + ref + ":refs/remotes/origin/" + ref);
    }
    const commit = await git("rev-parse", "--verify", "--end-of-options", source + "^{commit}").catch(() => undefined);
    if (!commit) throw new Error("Source branch does not exist: " + source);
    await git("branch", branch, commit);
    return { branch, created: true };
}

export function isStandalonePlannedChange(attrs: Partial<TriageMeta>): boolean {
    return attrs.classification === "PLANNED_CHANGE" && !attrs.parentPlan?.trim();
}

/** Epic children, recorded attempts, and authored Plan Branches keep their landing. */
export function shouldAdoptPlanBranch(projectRoot: string, attrs: Partial<TriageMeta>): boolean {
    return (
        isStandalonePlannedChange(attrs) &&
        !attrs.deliveryBranch?.trim() &&
        !attrs.targetBranch?.trim().startsWith(PLAN_BRANCH_PREFIX) &&
        !workflowExecutionPreferences.read(projectRoot).autoMergePlansIntoTargetBranch
    );
}
