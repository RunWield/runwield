import { TargetBranchSnapshotUnavailableError } from "./store-errors.ts";
import { captureForegroundProcess } from "@runwield/resources/process";
import { resolvePublicationUpstream } from "@runwield/project-runtime/git-upstream";
import { resolveTargetBranchName } from "@runwield/project-runtime/retained-worktree-git";
import { effectiveDeliveryBranch } from "@runwield/workflow-publication-format";
import { enterProjectRuntime } from "@runwield/project-runtime/layout";
import { projects } from "@runwield/projects";
import {
    isPrimaryTargetCheckout,
    readTargetBranchPlansByParent,
    resolveExistingTargetSnapshot,
} from "./project-plan-catalog.ts";

/** Plan identity and branch metadata used when preparing planning from a Git checkout. */
export interface PlanningPlanAttributes {
    /** Stable Plan ID when the document already has one. */
    planId?: string;
    /** Branch recorded when the Plan was created. */
    targetBranch?: string;
    /** An Epic child with independently selected delivery. */
    inheritEpicTargetBranch?: false;
    /** Updated delivery branch, which takes precedence when present. */
    deliveryBranch?: string;
}

function targetBranchForPlan(attrs: PlanningPlanAttributes): string {
    const targetBranch = effectiveDeliveryBranch(attrs) || "";
    if (!targetBranch) throw new Error("Epic child planning requires a targetBranch.");
    return targetBranch;
}

async function hasLocalPlanningBranch(projectRoot: string, branch: string): Promise<boolean> {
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

async function prepareExistingTargetSnapshot(projectRoot: string, targetBranch: string) {
    const branch = await resolveTargetBranchName(projectRoot, targetBranch);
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

async function prepareTargetBranchPlansByParent(cwd: string, targetBranch: string, parentPlanName: string) {
    const projectRoot = projects.checkout.primaryRoot(cwd);
    await enterProjectRuntime(projectRoot);
    const target = (await isPrimaryTargetCheckout(projectRoot, targetBranch))
        ? undefined
        : await prepareExistingTargetSnapshot(projectRoot, targetBranch);
    return (await readTargetBranchPlansByParent(projectRoot, targetBranch, parentPlanName, target)).plans;
}

/** Resolve checkout planning branches and prepare the target evidence used by Plan actions. */
export const checkoutPlanningTarget = {
    /** Return the effective target branch, honoring a saved delivery override. Throw if neither is recorded. */
    branchForPlan: targetBranchForPlan,
    /** Check for a local branch without contacting a remote. */
    hasLocalBranch: hasLocalPlanningBranch,
    /** Resolve the target branch, ref and commit for an action, refreshing its configured upstream when available. */
    prepareSnapshot: prepareExistingTargetSnapshot,
    /** Enter the primary checkout runtime and read an Epic's children from their authoritative target. */
    prepareChildren: prepareTargetBranchPlansByParent,
};
