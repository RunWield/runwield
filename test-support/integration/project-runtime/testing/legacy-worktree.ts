import type { WorktreeRegistryEntry } from "@runwield/project-runtime/registry-inspection";
import {
    createWorktreeGitArtifacts as createGitWorktree,
    settleWorktreeAttempt as settleGitWorktree,
} from "@runwield/project-runtime/test-fixtures";
import { checkoutPlanAccess } from "@runwield/plans/checkout-access";

/** Select the reservation policy for the retained checkout's Plan store. */
export function createWorktreeGitArtifacts(options: Parameters<typeof createGitWorktree>[0]) {
    return createGitWorktree({ ...options, canonicalReservation: checkoutPlanAccess.hasCanonicalAccess() });
}

export function settleWorktreeAttempt(projectRoot: string, entry: WorktreeRegistryEntry) {
    return settleGitWorktree(projectRoot, entry, checkoutPlanAccess.hasCanonicalAccess());
}
