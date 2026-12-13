import { dirname, join } from "node:path";
import { projects } from "@runwield/projects";
import { createWorktreeGitArtifacts, validateWorktreeRecreation, runGitResult } from "./git-worktree-driver.ts";
import { discardConfirmedWorktree, assertDiscardableWorktree, worktreePathExists } from "./worktree-cleanup.ts";
import { findById, updateEntry } from "./registry-driver.ts";
import type { WorktreeRegistryEntry } from "./registry-inspection.ts";
import {
    requireWorktreeAttachment,
    snapshot,
    type WorktreeBinding,
    type WorktreeSnapshot,
} from "./worktree-binding.ts";

export interface WorktreeReplacement {
    planId: string;
    planName: string;
    originalPath: string;
    originalBranch: string;
    originalBaseCommit: string;
    originalCheckoutId?: string;
    canonicalPlan?: boolean;
    replacementAttemptId: string;
    baseCommit: string;
    baseBranch?: string;
}

export interface RecordedWorktreeReplacement {
    attemptId: string;
    baseCommit: string;
    baseBranch: string;
    retiredBranch?: "removed" | "retained";
    pathRemoved?: true;
}

/** Identity and baseline shared by a planned replacement and its saved registry record. */
export type WorktreeReplacementIdentity = Pick<RecordedWorktreeReplacement, "attemptId" | "baseCommit" | "baseBranch">;

export function assertRecordedReplacementIdentity(
    recorded: RecordedWorktreeReplacement,
    expected: WorktreeReplacementIdentity,
): void {
    if (
        recorded.attemptId !== expected.attemptId ||
        recorded.baseCommit !== expected.baseCommit ||
        recorded.baseBranch !== expected.baseBranch
    )
        throw new Error("Another replacement already belongs to this execution attempt.");
}

async function assertRetired(
    projectRoot: string,
    original: WorktreeRegistryEntry,
    branch: "removed" | "retained",
    canonicalPlan?: boolean,
): Promise<void> {
    await assertDiscardableWorktree(projectRoot, original, canonicalPlan);
    if (await worktreePathExists(original.path)) throw new Error("The discarded execution path has reappeared.");
    const exists = await runGitResult(projectRoot, [
        "show-ref",
        "--verify",
        "--quiet",
        `refs/heads/${original.branch}`,
    ]);
    if (exists.code !== (branch === "retained" ? 0 : 1))
        throw new Error("The discarded execution branch changed after cleanup.");
}

function assertReplacement(
    replacement: WorktreeRegistryEntry,
    original: WorktreeRegistryEntry,
    operation: RecordedWorktreeReplacement,
) {
    if (
        replacement.status !== "active" ||
        replacement.planId !== original.planId ||
        replacement.planName !== original.planName ||
        replacement.branch === original.branch ||
        replacement.path === original.path ||
        replacement.baseBranch !== operation.baseBranch ||
        replacement.baseCommit !== operation.baseCommit
    )
        throw new Error("The replacement reservation has different execution evidence.");
}

export async function recreate(bound: WorktreeBinding, request: WorktreeReplacement): Promise<WorktreeSnapshot> {
    return await bound.mutate(async (selectedRoot) => {
        const projectRoot = projects.checkout.primaryRoot(selectedRoot);
        if (
            !/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(request.replacementAttemptId) ||
            request.replacementAttemptId === bound.attemptId
        )
            throw new Error("A distinct replacement attempt ID is required.");
        const original = await findById(projectRoot, bound.attemptId);
        if (
            !original ||
            original.planId !== request.planId ||
            original.planName !== request.planName ||
            original.path !== request.originalPath ||
            original.branch !== request.originalBranch ||
            original.baseCommit !== request.originalBaseCommit ||
            (request.canonicalPlan && original.checkoutId !== request.originalCheckoutId) ||
            original.creationContext ||
            original.publication
        )
            throw new Error("The confirmed worktree reservation changed before recreation.");

        if (
            request.baseCommit !== original.baseCommit ||
            (request.baseBranch && request.baseBranch !== original.baseBranch)
        )
            throw new Error("Recreation requires the original recorded base commit and branch.");

        const baseCommit = await validateWorktreeRecreation({
            projectRoot,
            planName: request.planName,
            planId: request.planId,
            baseRef: request.baseCommit,
        });
        if (baseCommit !== request.baseCommit) throw new Error("Recreation requires the recorded base commit ID.");
        const baseBranch = request.baseBranch || original.baseBranch;
        let operation = original.replacement;
        let replacement = await findById(projectRoot, request.replacementAttemptId);
        if (operation) {
            assertRecordedReplacementIdentity(operation, {
                attemptId: request.replacementAttemptId,
                baseCommit,
                baseBranch,
            });
        } else {
            if (replacement && original.status !== "abandoned")
                throw new Error("The replacement reservation already belongs to another execution.");
            await assertDiscardableWorktree(projectRoot, original, request.canonicalPlan);
            operation = { attemptId: request.replacementAttemptId, baseCommit, baseBranch };
            if (replacement) assertReplacement(replacement, original, operation);
            await updateEntry(projectRoot, original.id, { replacement: operation });
        }
        if (replacement) assertReplacement(replacement, original, operation);
        if (!operation.retiredBranch) {
            if ((replacement || operation.pathRemoved) && (await worktreePathExists(original.path)))
                throw new Error("The original checkout reappeared after its replacement began.");
            const prepared = operation;
            const cleanup = await discardConfirmedWorktree(projectRoot, original, {
                canonicalPlan: request.canonicalPlan,
                recordPathRemoval: async () => {
                    if (!prepared.pathRemoved) {
                        await updateEntry(projectRoot, original.id, {
                            replacement: { ...prepared, pathRemoved: true },
                        });
                    }
                },
            });
            if (cleanup.worktree !== "removed" || cleanup.branch === "blocked")
                throw new Error(cleanup.details.join("\n"));
            await assertRetired(projectRoot, original, cleanup.branch, request.canonicalPlan);
            operation = { ...operation, pathRemoved: true, retiredBranch: cleanup.branch };
            await updateEntry(projectRoot, original.id, { status: "abandoned", replacement: operation });
        }
        await assertRetired(projectRoot, original, operation.retiredBranch!, request.canonicalPlan);
        if (!replacement || replacement.creationContext) {
            const worktreeRoot = replacement
                ? dirname(replacement.path)
                : join(
                      bound.checkout.executionAccountHome,
                      ".wld",
                      "worktrees",
                      projects.directory.sessionKey(projectRoot),
                  );
            await createWorktreeGitArtifacts({
                projectRoot,
                planId: request.planId,
                planName: request.planName,
                attemptId: request.replacementAttemptId,
                baseRef: baseCommit,
                baseBranch,
                reserveCreationBeforeGit: true,
                worktreeRoot,
            });
            replacement = await findById(projectRoot, request.replacementAttemptId);
        }
        if (!replacement) throw new Error("The replacement worktree registration was not saved.");
        assertReplacement(replacement, original, operation);
        const attachment = await requireWorktreeAttachment(projectRoot, replacement);
        if (attachment.headCommit !== baseCommit)
            throw new Error("The replacement checkout has moved from its recorded base.");
        return { ...snapshot(replacement), retiredBranch: operation.retiredBranch! };
    });
}
