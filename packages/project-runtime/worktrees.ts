import type { PlanId } from "@runwield/plan-storage-format";
import { projects, type ProjectIdentity } from "@runwield/projects";
import {
    bindWorktree,
    inspectCheckoutRegistry,
    inspectEntryGit,
    snapshot,
    type WorktreeGitInspection,
    type WorktreeSnapshot,
} from "./worktree-binding.ts";
import { checkpointWorktree, type WorktreeCheckpoint, type WorktreeCheckpointResult } from "./worktree-checkpoint.ts";
import { cleanup, type WorktreeCleanupDecision, type WorktreeCleanupResult } from "./worktree-cleanup.ts";
import {
    inspectIntegration,
    integrate,
    type WorktreeIntegrationCandidate,
    type WorktreeIntegrationInspectionCandidate,
    type WorktreeIntegrationResult,
    type WorktreeIntegrationRisk,
} from "./worktree-integration.ts";
import {
    prepareWorktree,
    recordWorktreeOutcome,
    syncPlanningWorktree,
    type PlanningWorktreeChange,
    type PrepareWorktree,
    type WorktreeOutcome,
} from "./worktree-preparation.ts";
import { recreate, type WorktreeReplacement } from "./worktree-recreate.ts";
import { recoverWorktree, type WorktreeRecoveryResult } from "./worktree-recovery.ts";
import {
    duplicateLiveAttemptError,
    isNonterminalWorktreeStatus,
    readInspectedWorktreeRegistry,
    type WorktreeRegistryEntry,
    type WorktreeRegistryInspection,
} from "./registry-inspection.ts";

export type { WorktreeGitInspection, WorktreeSnapshot } from "./worktree-binding.ts";
export type { WorktreeCheckpoint, WorktreeCheckpointResult } from "./worktree-checkpoint.ts";
export type { WorktreeCleanupDecision, WorktreeCleanupResult } from "./worktree-cleanup.ts";
export type {
    WorktreeIntegrationCandidate,
    WorktreeIntegrationInspectionCandidate,
    WorktreeIntegrationResult,
    WorktreeIntegrationRisk,
} from "./worktree-integration.ts";
export type { PlanningWorktreeChange, PrepareWorktree, WorktreeOutcome } from "./worktree-preparation.ts";
export type { RefreshPlanningCheckout } from "./worktree-planning-refresh.ts";
export type { WorktreeReplacement } from "./worktree-recreate.ts";
export type { WorktreeRecoveryResult } from "./worktree-recovery.ts";
export type { WorktreeRegistryInspection } from "./registry-inspection.ts";

/** Worktree operations in the admitted checkout's repository and execution account. */
export interface CheckoutWorktrees {
    /** Read registry records and integrity issues without preparing Runtime. */
    inspect(): Promise<WorktreeRegistryInspection>;
    /** Read one registry snapshot for the requested Plans' current execution attempts. */
    activity(planIds: readonly PlanId[]): Promise<ReadonlyMap<PlanId, WorktreeSnapshot>>;
    /** Bind to an existing or reserved attempt ID without taking a lock. */
    forAttempt(attemptId: string): CheckoutWorktree;
}

/** Owns the relationship between an attempt reservation, its registry record, and its Git checkout. */
export interface CheckoutWorktree {
    /** Return the recorded checkout, if the attempt has a registry entry. */
    read(): Promise<WorktreeSnapshot | null>;
    /** Verify the checkout attachment, branch, and recorded base against Git. */
    inspectGit(): Promise<WorktreeGitInspection>;
    /** Create or reopen a reservation, promoting planning to execution when requested. */
    prepare(request: PrepareWorktree): Promise<WorktreeSnapshot>;
    /** Refresh an unstarted planning reservation using the observed Plan name or base. */
    syncPlanning(change: PlanningWorktreeChange): Promise<WorktreeSnapshot>;
    /** Record the accepted execution or validation outcome and its Git evidence. */
    recordOutcome(outcome: WorktreeOutcome): Promise<WorktreeSnapshot>;
    /** Save and return commit or tree evidence for the specified phase. */
    checkpoint(request: WorktreeCheckpoint): Promise<WorktreeCheckpointResult>;
    /** Observe current Git risks to integrating the proposed candidate. */
    inspectIntegration(candidate: WorktreeIntegrationInspectionCandidate): Promise<WorktreeIntegrationRisk>;
    /** Integrate the sealed candidate or reopen its saved conflict repair. */
    integrate(candidate: WorktreeIntegrationCandidate): Promise<WorktreeIntegrationResult>;
    /** Replace a confirmed attempt using the saved replacement reservation and base. */
    recreate(request: WorktreeReplacement): Promise<WorktreeSnapshot>;
    /** Reconcile a provable interrupted Git or registry write. */
    recover(): Promise<WorktreeRecoveryResult>;
    /** Apply a confirmed cleanup decision and report checkout and branch dispositions. */
    cleanup(decision: WorktreeCleanupDecision): Promise<WorktreeCleanupResult>;
}

/** Open a passive handle. Mutations recheck the admitted identity before entering Runtime. */
export function openCheckoutWorktrees(identity: ProjectIdentity): CheckoutWorktrees {
    const checkout = structuredClone(identity);
    return {
        inspect: () => inspectCheckoutRegistry(checkout),
        async activity(planIds) {
            if (!planIds.length) return new Map();
            const inspection = await inspectCheckoutRegistry(checkout);
            const entries = readInspectedWorktreeRegistry(inspection);
            const selected = new Map<string, PlanId>(planIds.map((planId) => [planId, planId]));
            const worktrees = new Map<PlanId, WorktreeRegistryEntry>();
            for (const entry of entries) {
                if (!entry || entry.status === "planning" || !isNonterminalWorktreeStatus(entry.status)) continue;
                const id = entry.planId && selected.get(entry.planId);
                if (!id) continue;
                const existing = worktrees.get(id);
                if (existing) throw duplicateLiveAttemptError(existing.planName, [existing, entry]);
                worktrees.set(id, entry);
            }
            return new Map([...worktrees].map(([id, entry]) => [id, snapshot(entry)]));
        },
        forAttempt(attemptId) {
            const binding = bindWorktree(checkout, attemptId);
            return {
                async read() {
                    const entry = await binding.readEntry();
                    return entry && snapshot(entry);
                },
                async inspectGit() {
                    return await projects.launch.withContext(checkout, async () =>
                        inspectEntryGit(checkout.checkoutRoot, await binding.readEntry()),
                    );
                },
                prepare: (request) => prepareWorktree(binding, request),
                syncPlanning: (change) => syncPlanningWorktree(binding, change),
                recordOutcome: (outcome) => recordWorktreeOutcome(binding, outcome),
                checkpoint: (request) => checkpointWorktree(binding, request),
                inspectIntegration: (candidate) =>
                    projects.launch.withContext(checkout, () => inspectIntegration(binding, candidate)),
                integrate: (candidate) => integrate(binding, candidate),
                recreate: (request) => recreate(binding, request),
                recover: () => recoverWorktree(binding),
                cleanup: (decision) => cleanup(binding, decision),
            };
        },
    };
}
