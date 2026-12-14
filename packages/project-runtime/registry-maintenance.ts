import { basename, dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { WORKTREE_REGISTRY_LOCK_FILE } from "./legacy-paths.ts";
import {
    findById,
    listEntries,
    prepareLockedWorktreeRegistry,
    pruneEntry,
    reconcileEntryIdentity,
    withWorktreeRegistryLock,
    withWorktreeRegistryLockAtPath,
} from "./registry-driver.ts";
import { isNonterminalWorktreeStatus, type WorktreeRegistryEntry } from "./registry-inspection.ts";
import { inspectEntryGit } from "./worktree-binding.ts";
import { readRetainedExecutionPlan } from "@runwield/plan-storage-format/retained-execution";
import { worktreePathExists } from "./worktree-cleanup.ts";

interface RegistryPlanEvidence {
    name: string;
    attrs: { planId?: string; worktreeId?: string | null };
}

/** Enter the writer layout before collecting evidence for old registries which still need migration. */
export function prepareRegistryForMigration(root: string) {
    return withWorktreeRegistryLock(root, async () => {
        const entries = await listEntries(root);
        if (entries.some((entry) => !entry.planId)) return { kind: "needs_plan_evidence" as const, entries };
        return { kind: "ready" as const, entries: await prepareLockedWorktreeRegistry(root, []) };
    });
}

/** Re-read the registry and verify Plan evidence against the retained checkout under the writer lock. */
export function prepareRegistryFromPlanEvidence(root: string, plans: RegistryPlanEvidence[]) {
    return withWorktreeRegistryLock(root, () => prepareLockedWorktreeRegistry(root, plans));
}

/** Repair a cached identity only while the observed row still matches the Plan owner's evidence. */
export function repairRegistryPlanIdentity(root: string, observed: WorktreeRegistryEntry, plan: RegistryPlanEvidence) {
    return withWorktreeRegistryLock(root, async () => {
        if (!plan.attrs.planId || !isDeepStrictEqual(await findById(root, observed.id), observed)) return false;
        if (observed.planId ? observed.planId !== plan.attrs.planId : plan.attrs.worktreeId !== observed.id)
            return false;
        let verifiedCheckoutId: string | undefined;
        if (!observed.planId) {
            const git = await inspectEntryGit(root, observed);
            if (git.kind !== "attached") return false;
            verifiedCheckoutId = git.checkoutId ?? undefined;
            const retained = await readRetainedExecutionPlan(git.path, plan.name);
            if (
                retained?.planId !== plan.attrs.planId ||
                retained.worktreeId !== observed.id ||
                (retained.worktreeBranch && retained.worktreeBranch !== observed.branch) ||
                (retained.worktreeBaseCommit && retained.worktreeBaseCommit !== observed.baseCommit)
            )
                return false;
        }
        if (!observed.planId && isNonterminalWorktreeStatus(observed.status)) {
            const otherOwner = (await listEntries(root)).some(
                (entry) =>
                    entry.id !== observed.id &&
                    entry.planId === plan.attrs.planId &&
                    isNonterminalWorktreeStatus(entry.status),
            );
            if (otherOwner) return false;
        }
        await reconcileEntryIdentity(root, observed.id, {
            planId: plan.attrs.planId,
            planName: plan.name,
            checkoutId: verifiedCheckoutId,
        });
        return true;
    });
}

/** Remove obsolete bookkeeping only if the settled row is unchanged and the path remains absent. */
export function pruneMissingSettledAttempt(root: string, observed: WorktreeRegistryEntry) {
    return withWorktreeRegistryLock(root, async () => {
        if (observed.status !== "abandoned" && observed.publication?.phase !== "cleanup_complete") return false;
        if (
            !isDeepStrictEqual(await findById(root, observed.id), observed) ||
            (await worktreePathExists(observed.path))
        )
            return false;
        await pruneEntry(root, observed.id);
        return true;
    });
}

/** Serialize the managed transfer with older writers of the same retained registry. */
export function withRegistryTransferSource<T>(source: string, transfer: () => Promise<T>) {
    if (basename(source) !== "worktrees.json") throw new Error("Invalid retained registry transfer source.");
    return withWorktreeRegistryLockAtPath(join(dirname(source), WORKTREE_REGISTRY_LOCK_FILE), transfer);
}
