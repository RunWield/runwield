import type { WorktreeRegistryEntry } from "@runwield/project-runtime/registry-inspection";
import {
    createWorktreeGitArtifacts as createGitWorktree,
    settleWorktreeAttempt as settleGitWorktree,
} from "@runwield/project-runtime/test-fixtures";
import { hasCanonicalPlanAccess } from "../../plan-store/index.ts";

/** Select the reservation policy for the retained checkout's Plan store. */
export function createWorktreeGitArtifacts(options: Parameters<typeof createGitWorktree>[0]) {
    return createGitWorktree({ ...options, canonicalReservation: hasCanonicalPlanAccess() });
}

export function settleWorktreeAttempt(projectRoot: string, entry: WorktreeRegistryEntry) {
    return settleGitWorktree(projectRoot, entry, hasCanonicalPlanAccess());
}
