/** Directory-based adapters for existing hosts and retained pre-admission registries. */
import { lstat } from "node:fs/promises";
import { openCheckoutWorktrees, type CheckoutWorktree } from "./worktrees.ts";
import { isSameFilesystemPath } from "./git-worktree-driver.ts";
import { bindWorktree, findInspectedEntry, inspectAttachedWorktreeHead } from "./worktree-binding.ts";
import {
    inspectIntegration,
    integrate,
    type RetainedPublicationIntegrationRisk,
    type WorktreeIntegrationCandidate,
    type WorktreeIntegrationInspectionCandidate,
    type WorktreeIntegrationResult,
} from "./worktree-integration.ts";
import { normalizePlanId } from "@runwield/plan-storage-format";
import { projects, ProjectIdentityEntryRequired } from "@runwield/projects";
import {
    readInspectedWorktreeRegistry,
    selectRecordedActiveWorktree,
    type WorktreeRegistryInspection,
} from "./registry-inspection.ts";
import { findById, findByPlanId, inspectWorktreeRegistry } from "./registry-driver.ts";

export function inspectCheckoutWorktrees(cwd: string) {
    const checkout = projects.checkout.inspect(cwd);
    return checkout.kind === "existing" ? openCheckoutWorktrees(checkout.identity) : undefined;
}

/** Admit the checkout only when the host is about to change a worktree. */
export async function openHostCheckoutWorktrees(cwd: string) {
    const checkout = await projects.checkout.admit(cwd);
    if (checkout.kind !== "existing") throw new ProjectIdentityEntryRequired(checkout);
    return openCheckoutWorktrees(checkout.identity);
}

export function requireWorktreePlanId(value: string | undefined) {
    const planId = normalizePlanId(value);
    if (!planId) throw new Error("The worktree attempt has no stable Plan identity.");
    return planId;
}

/** Retained, pre-admission attempts can be read through the old checkout layout. */
export function readCheckoutWorktree(cwd: string, attemptId: string) {
    const worktrees = inspectCheckoutWorktrees(cwd);
    return worktrees ? worktrees.forAttempt(attemptId).read() : findById(cwd, attemptId);
}

/** Verify the exact Git registration for one attempt without preparing or repairing it. */
export async function readAttachedCheckoutWorktree(cwd: string, attemptId: string) {
    const entry = findInspectedEntry(await inspectCheckoutWorktreeRegistry(cwd), attemptId);
    if (!entry) return null;
    const head = await inspectAttachedWorktreeHead(cwd, entry);
    return head.kind === "attached" ? { ...entry, path: head.path } : null;
}

export async function readCheckoutWorktreeForPlan(cwd: string, id: string) {
    const worktrees = inspectCheckoutWorktrees(cwd);
    const planId = normalizePlanId(id);
    return worktrees && planId ? ((await worktrees.activity([planId])).get(planId) ?? null) : findByPlanId(cwd, id);
}

export async function readCheckoutWorktrees(cwd: string) {
    return readInspectedWorktreeRegistry(await inspectCheckoutWorktreeRegistry(cwd));
}

export async function readLegacyActiveCheckoutWorktree(cwd: string, planName: string) {
    return selectRecordedActiveWorktree(await readCheckoutWorktrees(cwd), planName);
}

export function inspectCheckoutWorktreeRegistry(cwd: string): Promise<WorktreeRegistryInspection> {
    const worktrees = inspectCheckoutWorktrees(cwd);
    return worktrees ? worktrees.inspect() : inspectWorktreeRegistry(cwd);
}

interface ReusableCheckoutRequest {
    projectRoot: string;
    planId: string;
    planName: string;
    worktreeId?: string;
}

export async function findReusableCheckoutWorktree(request: ReusableCheckoutRequest) {
    const worktrees = inspectCheckoutWorktrees(request.projectRoot);
    if (!worktrees) return null;
    const planId = requireWorktreePlanId(request.planId);
    const worktree = (await worktrees.activity([planId])).get(planId);
    if (
        !worktree ||
        worktree.planName !== request.planName ||
        (request.worktreeId && worktree.id !== request.worktreeId)
    )
        return null;
    const inspected = await worktrees.forAttempt(worktree.id).inspectGit();
    return inspected.kind === "attached" ? worktree : null;
}

interface PublicationCheckoutReference {
    projectRoot: string;
    executionAttemptId?: string;
    executionCwd: string;
    executionBranch: string;
    planName: string;
}

export interface PublicationCheckoutWorktree extends CheckoutWorktree {
    inspectIntegration(candidate: WorktreeIntegrationInspectionCandidate): Promise<RetainedPublicationIntegrationRisk>;
    integrate(
        candidate: WorktreeIntegrationCandidate,
        conflictPolicy?: "restore-primary",
    ): Promise<WorktreeIntegrationResult>;
}

/** An omitted attempt ID cannot bypass an existing execution reservation. */
export async function checkoutWorktreeForPublication(
    request: PublicationCheckoutReference,
): Promise<PublicationCheckoutWorktree | undefined> {
    const entries = await readCheckoutWorktrees(request.projectRoot);
    const matching = [];
    for (const entry of entries) {
        if (
            entry.id === request.executionAttemptId ||
            entry.branch === request.executionBranch ||
            (await isSameFilesystemPath(entry.path, request.executionCwd))
        )
            matching.push(entry);
    }
    if (!matching.length && !request.executionAttemptId) return undefined;
    const [entry] = matching;
    if (
        matching.length !== 1 ||
        (request.executionAttemptId && entry.id !== request.executionAttemptId) ||
        entry.branch !== request.executionBranch ||
        entry.planName !== request.planName ||
        !(await isSameFilesystemPath(entry.path, request.executionCwd))
    )
        throw new Error("The publication source does not match one registered execution worktree.");
    const checkout = await projects.checkout.admit(request.projectRoot);
    if (checkout.kind !== "existing") throw new ProjectIdentityEntryRequired(checkout);
    const attempt = openCheckoutWorktrees(checkout.identity).forAttempt(entry.id);
    const git = await attempt.inspectGit();
    if (git.kind !== "attached")
        throw new Error("The publication source is no longer attached to the registered worktree.");
    const binding = bindWorktree(checkout.identity, entry.id);
    return {
        ...attempt,
        inspectIntegration: (candidate) => inspectIntegration(binding, candidate, "retained-publication"),
        integrate: (candidate, conflictPolicy) => integrate(binding, candidate, conflictPolicy),
    };
}

export { recoverDetachedCheckout, recoverRecordedCheckout, type ReattachWorktree } from "./worktree-reattach.ts";
export { isSameFilesystemPath };

export async function executionWorktreePathExists(path: string): Promise<boolean> {
    try {
        await lstat(path);
        return true;
    } catch (error) {
        if (error instanceof Error && "code" in error && error.code === "ENOENT") return false;
        throw error;
    }
}
