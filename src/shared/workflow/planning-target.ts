import { TargetBranchSnapshotUnavailableError } from "@runwield/plans";
import { captureForegroundProcess } from "@runwield/resources/process";
import { resolvePublicationUpstream } from "@runwield/project-runtime/git-upstream";
import { effectiveDeliveryBranch } from "@runwield/workflow/publication";
import { resolveExistingTargetSnapshot } from "@runwield/plans/project-plan-catalog";

export interface PlanningPlanAttributes {
    planId?: string;
    targetBranch?: string;
    deliveryBranch?: string;
}

export function targetBranchForPlan(attrs: PlanningPlanAttributes): string {
    const targetBranch = effectiveDeliveryBranch(attrs) || "";
    if (!targetBranch) throw new Error("Epic child planning requires a targetBranch.");
    return targetBranch;
}

/** Observe whether this planning branch is already present without contacting a remote. */
export async function hasLocalPlanningBranch(projectRoot: string, branch: string): Promise<boolean> {
    const ref = `refs/heads/${branch}`;
    const result = await captureForegroundProcess("git", {
        cwd: projectRoot,
        env: { GIT_NO_LAZY_FETCH: "1" },
        args: ["rev-parse", "--verify", "--quiet", ref],
    });
    if (result.success) return true;
    if (result.code === 1) return false;
    throw new TargetBranchSnapshotUnavailableError(ref);
}

async function readLocalPlanningTarget(projectRoot: string, branch: string, targetBranch: string) {
    if (!(await hasLocalPlanningBranch(projectRoot, branch)))
        throw new TargetBranchSnapshotUnavailableError(targetBranch, "missing_ref");
    const targetRef = `refs/heads/${branch}`;
    const commitRef = `${targetRef}^{commit}`;
    const result = await captureForegroundProcess("git", {
        cwd: projectRoot,
        env: { GIT_NO_LAZY_FETCH: "1" },
        args: ["rev-parse", commitRef],
    });
    if (!result.success) throw new TargetBranchSnapshotUnavailableError(commitRef);
    return { baseRef: new TextDecoder().decode(result.stdout).trim(), baseBranch: branch, targetRef };
}

/** Explicit workflow preparation owns remote refresh. */
export async function prepareExistingTargetSnapshot(projectRoot: string, targetBranch: string) {
    const branch = targetBranch.trim().replace(/^origin\//, "");
    if (!branch || branch === "HEAD" || branch.startsWith("refs/")) {
        throw new Error(`Invalid target branch name: ${targetBranch}`);
    }
    const upstream = await resolvePublicationUpstream(projectRoot, branch);
    if (upstream) {
        const fetched = await captureForegroundProcess("git", {
            cwd: projectRoot,
            args: ["fetch", upstream.remote, `+refs/heads/${branch}:refs/remotes/${upstream.remote}/${branch}`],
        });
        if (!fetched.success && !new TextDecoder().decode(fetched.stderr).includes("couldn't find remote ref")) {
            throw new Error(
                `Could not refresh target branch ${upstream.remote}/${branch}. Planning was stopped before Planner starts.`,
            );
        }
        if (!fetched.success) {
            // A removed remote branch must not leave a stale remote-tracking ref authoritative.
            return await readLocalPlanningTarget(projectRoot, branch, targetBranch);
        }
        return await resolveExistingTargetSnapshot(projectRoot, targetBranch);
    }
    return await readLocalPlanningTarget(projectRoot, branch, targetBranch);
}
