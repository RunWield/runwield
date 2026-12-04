import { isPlanId, type PlanId } from "@runwield/plan-storage-format";
import { projects } from "@runwield/projects";
import { dirname, join, resolve } from "node:path";
import { createWorktreeGitArtifacts, prepareTargetBranchRef, resolveTargetBranchName } from "./git-worktree-driver.ts";
import { findById, refreshPlanningWorktreeBase, renamePlanningWorktreePlan, updateEntry } from "./registry-driver.ts";
import type { WorktreeRegistryEntry } from "./registry-inspection.ts";
import {
    git,
    gitResult,
    readBoundEntry,
    requireWorktreeAttachment,
    snapshot,
    type WorktreeBinding,
} from "./worktree-binding.ts";

import { applyPlanningRefresh, type RefreshPlanningCheckout } from "./worktree-planning-refresh.ts";

export interface PrepareWorktree {
    planId: PlanId;
    planName: string;
    purpose: "planning" | "execution";
    targetBranch: string;
    targetRef?: string;
    baseRef?: string;
    worktreeRoot?: string;
    executionBaselineTree?: string;
}

interface RenamePlanningWorktree {
    kind: "rename";
    planId: PlanId;
    expectedName: string;
    nextName: string;
}
interface RefreshPlanningWorktree {
    kind: "base";
    planId: PlanId;
    expectedBaseCommit: string;
    baseRef: string;
    baseCommit: string;
    baseTree: string;
}
export type PlanningWorktreeChange = RenamePlanningWorktree | RefreshPlanningWorktree | RefreshPlanningCheckout;

interface AcceptedWorktreeOutcome {
    planId: PlanId;
    status: Exclude<WorktreeRegistryEntry["status"], "planning">;
    expectedStatus?: WorktreeRegistryEntry["status"];
    userVerifiedRevision?: string;
    executionBaselineTree?: string;
    expectedExecutionBaselineTree?: string;
    implementationCommit?: string;
}
interface RolledBackWorktreePromotion {
    planId: PlanId;
    status: "planning";
    expectedStatus: "active";
    expectedExecutionBaselineTree: string;
}
export type WorktreeOutcome = AcceptedWorktreeOutcome | RolledBackWorktreePromotion;

export async function prepareWorktree(binding: WorktreeBinding, request: PrepareWorktree) {
    if (!isPlanId(request.planId) || !request.planName.trim() || !request.targetBranch.trim())
        throw new Error("Worktree preparation requires a stable Plan ID, name, and target branch.");
    return await binding.mutate(async (root) => {
        const existing = await findById(root, binding.attemptId);
        if (existing) {
            if (existing.planId !== request.planId || existing.status === "abandoned")
                throw new Error("The worktree reservation belongs to a different or abandoned Plan attempt.");
            if (request.purpose === "planning" && existing.status !== "planning" && !existing.creationContext) {
                await requireWorktreeAttachment(root, existing);
                return snapshot(existing);
            }
            const targetBranch =
                request.targetBranch === "HEAD" ? "HEAD" : await resolveTargetBranchName(root, request.targetBranch);
            if (existing.planName !== request.planName || existing.baseBranch !== targetBranch)
                throw new Error("The worktree reservation has a different Plan name or target branch.");
            if (request.worktreeRoot && resolve(request.worktreeRoot) !== dirname(existing.path))
                throw new Error("The worktree reservation has a different checkout directory.");
            const entry = existing.creationContext ? await finishReservedCreation(root, existing) : existing;
            await requireWorktreeAttachment(root, entry);
            if (request.purpose !== "execution" || entry.status !== "planning") return snapshot(entry);
            const baselineTree = request.executionBaselineTree;
            if (baselineTree && (await git(root, ["cat-file", "-t", baselineTree])).trimEnd() !== "tree")
                throw new Error("The execution baseline must identify a Git tree.");
            return snapshot(
                (await updateEntry(root, entry.id, {
                    status: "active",
                    promotedFromPlanning: true,
                    ...(baselineTree ? { executionBaselineTree: baselineTree } : {}),
                }))!,
            );
        }

        const target =
            request.targetBranch === "HEAD"
                ? { baseBranch: "HEAD", baseRef: "HEAD" }
                : request.baseRef
                  ? { baseBranch: await resolveTargetBranchName(root, request.targetBranch), baseRef: request.baseRef }
                  : await prepareTargetBranchRef(root, request.targetBranch);
        const baseCommit = await resolveCommit(root, request.baseRef ?? target.baseRef);
        const worktreeRoot = request.worktreeRoot
            ? resolve(request.worktreeRoot)
            : join(binding.checkout.executionAccountHome, ".wld", "worktrees", projects.directory.sessionKey(root));
        const entry = await createWorktreeGitArtifacts({
            projectRoot: root,
            attemptId: binding.attemptId,
            planName: request.planName,
            planId: request.planId,
            baseRef: request.targetRef ?? target.baseRef,
            baseBranch: target.baseBranch,
            worktreeRoot,
            reservationPurpose: request.purpose,
            pinBaseCommit: baseCommit,
        });
        await requireWorktreeAttachment(root, entry);
        return snapshot(entry);
    });
}

export async function finishReservedCreation(
    root: string,
    entry: WorktreeRegistryEntry,
): Promise<WorktreeRegistryEntry> {
    if (!entry.planId) throw new Error("An interrupted worktree creation is missing its Plan ID.");
    return await createWorktreeGitArtifacts({
        projectRoot: root,
        attemptId: entry.id,
        planName: entry.planName,
        planId: entry.planId,
        baseRef: entry.baseRef,
        baseBranch: entry.baseBranch,
        worktreeRoot: dirname(entry.path),
        reservationPurpose: entry.status === "planning" ? "planning" : "execution",
        pinBaseCommit: entry.baseCommit,
    });
}

export async function syncPlanningWorktree(binding: WorktreeBinding, change: PlanningWorktreeChange) {
    return await binding.mutate(async (root) => {
        const entry = await readBoundEntry(root, binding);
        assertPlan(entry, change.planId);
        if (entry.status !== "planning") return snapshot(entry);
        if (change.kind === "rename") {
            await requireWorktreeAttachment(root, entry);
            if (!change.nextName.trim()) throw new Error("A planning worktree needs a Plan name.");
            if (entry.planName === change.nextName) return snapshot(entry);
            return snapshot(await renamePlanningWorktreePlan(root, entry.id, change.expectedName, change.nextName));
        }
        if (change.kind === "refresh") {
            const baseTree = await applyPlanningRefresh(root, entry, change);
            if (!baseTree) return snapshot(entry);
            await requireWorktreeAttachment(root, { ...entry, baseCommit: change.baseCommit, baseTree });
            return snapshot(
                await refreshPlanningWorktreeBase(root, entry.id, change.expectedBaseCommit, {
                    baseRef: change.baseRef,
                    baseCommit: change.baseCommit,
                    baseTree,
                }),
            );
        }
        if (
            entry.baseCommit === change.baseCommit &&
            entry.baseTree === change.baseTree &&
            entry.baseRef === change.baseRef
        )
            return snapshot(entry);
        await requireWorktreeAttachment(root, { ...entry, baseCommit: change.baseCommit, baseTree: change.baseTree });
        return snapshot(
            await refreshPlanningWorktreeBase(root, entry.id, change.expectedBaseCommit, {
                baseRef: change.baseRef,
                baseCommit: change.baseCommit,
                baseTree: change.baseTree,
            }),
        );
    });
}

export async function recordWorktreeOutcome(binding: WorktreeBinding, outcome: WorktreeOutcome) {
    return await binding.mutate(async (root) => {
        const entry = await readBoundEntry(root, binding);
        assertPlan(entry, outcome.planId);
        if (outcome.status === "planning") {
            if (entry.status === "planning") return snapshot(entry);
            if (
                entry.status !== outcome.expectedStatus ||
                !entry.promotedFromPlanning ||
                entry.publication ||
                entry.implementationCommit ||
                entry.executionBaselineTree !== outcome.expectedExecutionBaselineTree
            )
                throw new Error("The execution preparation changed before the promotion could be rolled back.");
            const checkpoints = { ...entry.checkpoints };
            delete checkpoints.preparation;
            return snapshot(
                (await updateEntry(root, entry.id, {
                    status: "planning",
                    executionBaselineTree: undefined,
                    promotedFromPlanning: undefined,
                    checkpoints,
                }))!,
            );
        }

        if (outcome.userVerifiedRevision !== undefined) {
            if (outcome.status !== "abandoned" || !outcome.userVerifiedRevision)
                throw new Error("User Verified authorization requires the saved revision and matching attempt.");
            if (entry.status === "abandoned" && entry.userVerifiedRevision === outcome.userVerifiedRevision)
                return snapshot(entry);
            if (outcome.expectedStatus && entry.status !== outcome.expectedStatus)
                throw new Error("The worktree attempt changed before User Verified authorization.");
            return snapshot(
                (await updateEntry(root, entry.id, {
                    status: "abandoned",
                    userVerifiedRevision: outcome.userVerifiedRevision,
                }))!,
            );
        }

        if (
            entry.status === outcome.status &&
            (!outcome.executionBaselineTree || outcome.executionBaselineTree === entry.executionBaselineTree) &&
            (!outcome.implementationCommit || outcome.implementationCommit === entry.implementationCommit)
        )
            return snapshot(entry);
        if (
            entry.status === "abandoned" ||
            (outcome.expectedStatus && entry.status !== outcome.expectedStatus) ||
            (entry.status === "planning" && outcome.status !== "abandoned")
        )
            throw new Error("The worktree attempt changed before the outcome could be recorded.");
        if (
            entry.executionBaselineTree &&
            outcome.executionBaselineTree &&
            entry.executionBaselineTree !== outcome.executionBaselineTree &&
            (outcome.expectedExecutionBaselineTree !== entry.executionBaselineTree ||
                outcome.executionBaselineTree !== entry.baseTree ||
                entry.status !== outcome.status ||
                entry.publication)
        )
            throw new Error("The worktree execution baseline is already pinned.");
        if (
            entry.implementationCommit &&
            outcome.implementationCommit &&
            entry.implementationCommit !== outcome.implementationCommit
        )
            throw new Error("The worktree already has different implementation evidence.");
        if (outcome.executionBaselineTree) {
            const type = await git(root, ["cat-file", "-t", outcome.executionBaselineTree]);
            if (type.trimEnd() !== "tree") throw new Error("The execution baseline must identify a Git tree.");
        }
        if (outcome.implementationCommit) {
            const attached = await requireWorktreeAttachment(root, entry);
            const commit = await resolveCommit(root, outcome.implementationCommit);
            if (
                commit !== outcome.implementationCommit ||
                (await gitResult(root, ["merge-base", "--is-ancestor", commit, attached.headCommit])).code
            )
                throw new Error("The worktree does not contain the accepted implementation commit.");
        }
        return snapshot(
            (await updateEntry(root, entry.id, {
                status: outcome.status,
                ...(outcome.executionBaselineTree ? { executionBaselineTree: outcome.executionBaselineTree } : {}),
                ...(outcome.implementationCommit ? { implementationCommit: outcome.implementationCommit } : {}),
            }))!,
        );
    });
}

function assertPlan(entry: WorktreeRegistryEntry, planId: PlanId) {
    if (!isPlanId(planId) || entry.planId !== planId)
        throw new Error("The worktree reservation belongs to a different Plan.");
}

async function resolveCommit(root: string, ref: string) {
    return (await git(root, ["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`])).trimEnd();
}
