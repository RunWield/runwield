import { lstat, realpath } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { projects } from "@runwield/projects";
import {
    assertPreMergeCandidateUnchanged,
    findCheckoutPathForBranch,
    getBranchHead,
    inspectExecutionWorktreeMergeRisk,
    isSameFilesystemPath,
    mergeExecutionWorktreeIntoCurrentCheckout,
    runGit,
    runGitResult,
    type MergeRepairError,
} from "./git-worktree-driver.ts";
import {
    assertNoRuntimePathsInNewHistory,
    assertNoTrackedOrIndexedRuntimePaths,
    stageGitChangesExcludingRuntime,
} from "./git-runtime-safety.ts";
import { findById, updateEntry } from "./registry-driver.ts";
import type { WorktreeRegistryEntry } from "./registry-inspection.ts";
import { inspectEntryGit, type WorktreeBinding } from "./worktree-binding.ts";

export interface WorktreeIntegrationInspectionCandidate {
    targetBranch?: string;
    sealedCommit?: string;
    targetCommit?: string;
    allowedDirtyPaths?: string[];
}

export interface WorktreeIntegrationCandidate extends WorktreeIntegrationInspectionCandidate {
    targetBranch: string;
    sealedCommit: string;
    targetCommit: string;
    integrationId?: string;
    preservePlanPaths?: string[];
}

export interface WorktreeIntegrationRisk {
    ok: boolean;
    warnings: string[];
    failures: string[];
    integrationId?: string;
    repairDirectory?: string;
}

export interface RetainedPublicationIntegrationRisk extends WorktreeIntegrationRisk {
    targetBefore?: string;
}

export interface IntegratedWorktree {
    kind: "integrated";
    integrationId: string;
    targetBranch: string;
    targetBefore: string;
    targetAfter: string;
    updatedPrimaryCheckout: boolean;
}

export type WorktreeIntegrationResult =
    | IntegratedWorktree
    | { kind: "repair"; integrationId: string; repairDirectory: string; detached: boolean; message: string }
    | { kind: "blocked"; reason: string; message: string; blockingPaths?: string[] }
    | { kind: "changed"; reason: "target_branch_advanced" | "execution_candidate_changed"; message: string };

export interface RecordedWorktreeIntegration {
    id: string;
    sealedCommit: string;
    targetBranch: string;
    targetCommit: string;
    detachedPath?: string;
    gitDirectory?: string;
    integratedCommit?: string;
}

const commitPattern = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;

export async function inspectIntegration(
    bound: WorktreeBinding,
    candidate: WorktreeIntegrationInspectionCandidate,
    context?: "retained-publication",
): Promise<RetainedPublicationIntegrationRisk> {
    const entry = await bound.readEntry();
    const projectRoot = projects.checkout.primaryRoot(bound.checkout.checkoutRoot);
    const inspection = await inspectEntryGit(projectRoot, entry);
    if (!entry || inspection.kind !== "attached") {
        return {
            ok: false,
            warnings: [],
            failures: [inspection.kind === "unattached" ? inspection.reason : "The worktree attempt is missing."],
        };
    }
    const risk = await inspectExecutionWorktreeMergeRisk({
        projectRoot,
        branch: entry.branch,
        targetBranch: candidate.targetBranch,
        allowedDirtyPaths: candidate.allowedDirtyPaths,
    });
    if (candidate.sealedCommit && candidate.sealedCommit !== inspection.headCommit)
        risk.failures.push("The execution branch changed after validation.");
    if (candidate.targetBranch && candidate.targetCommit) {
        const target = await runGitResult(projectRoot, [
            "rev-parse",
            "--verify",
            `refs/heads/${candidate.targetBranch}`,
        ]);
        if (target.code !== 0 || target.stdout.trim() !== candidate.targetCommit)
            risk.failures.push("The target branch changed after validation.");
    }
    const operation = entry.integration;
    const matchingOperation =
        operation &&
        (!candidate.sealedCommit || candidate.sealedCommit === operation.sealedCommit) &&
        (!candidate.targetCommit || candidate.targetCommit === operation.targetCommit) &&
        (!candidate.targetBranch || candidate.targetBranch === operation.targetBranch)
            ? operation
            : undefined;
    let repairDirectory: string | undefined;
    if (matchingOperation?.detachedPath) {
        try {
            const path = matchingOperation.detachedPath;
            if (path !== detachedPath(entry, matchingOperation))
                throw new Error("The saved merge checkout location changed.");
            if (await existingPath(path)) {
                await detachedGitDirectory(projectRoot, matchingOperation, path);
                repairDirectory = path;
            } else if (matchingOperation.gitDirectory && !matchingOperation.integratedCommit) {
                throw new Error("The saved merge checkout is missing.");
            }
        } catch (error) {
            risk.failures.push(error instanceof Error ? error.message : String(error));
        }
    } else if (candidate.sealedCommit && candidate.targetBranch) {
        const checkedOut = await findCheckoutPathForBranch(projectRoot, candidate.targetBranch);
        if (checkedOut && (await isSameFilesystemPath(checkedOut, projectRoot))) {
            const mergeHead = await runGitResult(projectRoot, ["rev-parse", "--verify", "MERGE_HEAD"]);
            if (mergeHead.code === 0 && mergeHead.stdout.trim() === candidate.sealedCommit)
                repairDirectory = projectRoot;
            if (matchingOperation && candidate.targetCommit) {
                const head = await getBranchHead(projectRoot, candidate.targetBranch);
                if (
                    head !== candidate.targetCommit &&
                    matchesParents(await gitParents(projectRoot, head), matchingOperation)
                )
                    repairDirectory = projectRoot;
            }
        }
    }
    return {
        ...risk,
        ok: risk.failures.length === 0,
        integrationId: matchingOperation?.id,
        ...(context === "retained-publication" ? { targetBefore: matchingOperation?.targetCommit } : {}),
        repairDirectory,
    };
}

function changed(
    reason: "target_branch_advanced" | "execution_candidate_changed",
    message: string,
): WorktreeIntegrationResult {
    return { kind: "changed", reason, message };
}

async function gitParents(cwd: string, commit: string): Promise<string[]> {
    return (await runGit(cwd, ["rev-list", "--parents", "-n", "1", commit])).trim().split(" ").slice(1);
}

function matchesParents(parents: string[], integration: RecordedWorktreeIntegration): boolean {
    return parents.length === 2 && parents[0] === integration.targetCommit && parents[1] === integration.sealedCommit;
}

function detachedPath(entry: WorktreeRegistryEntry, operation: RecordedWorktreeIntegration): string {
    return join(dirname(entry.path), `${basename(entry.path)}-merge-${operation.id}`);
}

async function existingPath(path: string) {
    try {
        return await lstat(path);
    } catch (error) {
        if (error instanceof Error && "code" in error && error.code === "ENOENT") return null;
        throw error;
    }
}

function detachedLockReason(operation: RecordedWorktreeIntegration): string {
    return `RunWield merge ${operation.id}`;
}

/** Git records the reason atomically with creation. The operation ID is saved before either exists. */
async function detachedGitDirectory(
    projectRoot: string,
    operation: RecordedWorktreeIntegration,
    path: string,
): Promise<string> {
    if (!(await existingPath(path))?.isDirectory()) throw new Error("The saved merge checkout is missing or replaced.");
    const canonical = await realpath(path);
    const records = (await runGit(projectRoot, ["worktree", "list", "--porcelain", "-z"]))
        .split("\0\0")
        .map((record) => record.split("\0"));
    const registration = records.find((record) => record.includes(`worktree ${canonical}`));
    if (!registration?.includes("detached") || !registration.includes(`locked ${detachedLockReason(operation)}`))
        throw new Error("The saved merge checkout no longer has its original Git registration.");
    const [gitDirectory, commonDirectory, repository, checkoutRoot] = await Promise.all([
        runGit(path, ["rev-parse", "--absolute-git-dir"]),
        runGit(path, ["rev-parse", "--path-format=absolute", "--git-common-dir"]),
        runGit(projectRoot, ["rev-parse", "--path-format=absolute", "--git-common-dir"]),
        runGit(path, ["rev-parse", "--show-toplevel"]),
    ]);
    if (
        canonical !== (await realpath(checkoutRoot.trim())) ||
        !(await isSameFilesystemPath(commonDirectory.trim(), repository.trim())) ||
        (operation.gitDirectory && !(await isSameFilesystemPath(gitDirectory.trim(), operation.gitDirectory)))
    )
        throw new Error("The saved merge checkout belongs to a different Git registration.");
    return await realpath(gitDirectory.trim());
}

async function verifyMergeResolutions(
    path: string,
    operation: RecordedWorktreeIntegration,
    detached: boolean,
): Promise<void> {
    const unmerged = await runGit(path, ["diff", "--name-only", "--diff-filter=U"]);
    if (unmerged.trim()) throw new Error(`The saved merge checkout still has unresolved files:\n${unmerged.trim()}`);
    await assertNoTrackedOrIndexedRuntimePaths(path);
    await assertNoRuntimePathsInNewHistory(path, operation.targetCommit, operation.sealedCommit);
    if (detached) await stageGitChangesExcludingRuntime(path);
    await assertNoTrackedOrIndexedRuntimePaths(path);
    await runGit(path, [
        "-c",
        "core.whitespace=-blank-at-eol,-blank-at-eof,-space-before-tab",
        "diff",
        "--cached",
        "--check",
    ]);
}

async function retireDetached(
    projectRoot: string,
    entry: WorktreeRegistryEntry,
    operation: RecordedWorktreeIntegration,
): Promise<void> {
    const path = operation.detachedPath;
    if (!path || !(await existingPath(path))) return;
    if (path !== detachedPath(entry, operation)) throw new Error("The saved merge checkout location changed.");
    await detachedGitDirectory(projectRoot, operation, path);
    if ((await runGit(path, ["rev-parse", "HEAD"])).trim() !== operation.integratedCommit)
        throw new Error("The saved merge checkout has changed since integration.");
    const status = await runGit(path, [
        "status",
        "--porcelain",
        "--untracked-files=all",
        "--ignored=matching",
        "--ignore-submodules=none",
    ]);
    if (status.trim()) throw new Error("The saved merge checkout has files that must be kept.");
    await detachedGitDirectory(projectRoot, operation, path);
    // Git requires two force flags to retire a locked worktree. Keep the lock
    // until its registration and clean contents have been checked.
    await runGit(projectRoot, ["worktree", "remove", "--force", "--force", path]);
}

async function finish(
    projectRoot: string,
    entry: WorktreeRegistryEntry,
    operation: RecordedWorktreeIntegration,
    updatedPrimaryCheckout: boolean,
): Promise<IntegratedWorktree> {
    if (!operation.integratedCommit) throw new Error("The integration commit was not recorded.");
    await retireDetached(projectRoot, entry, operation);
    return {
        kind: "integrated",
        integrationId: operation.id,
        targetBranch: operation.targetBranch,
        targetBefore: operation.targetCommit,
        targetAfter: operation.integratedCommit,
        updatedPrimaryCheckout,
    };
}

export async function integrate(
    bound: WorktreeBinding,
    candidate: WorktreeIntegrationCandidate,
    conflictPolicy?: "restore-primary",
): Promise<WorktreeIntegrationResult> {
    return await bound.mutate(async (selectedRoot) => {
        const projectRoot = projects.checkout.primaryRoot(selectedRoot);
        const entry = await findById(projectRoot, bound.attemptId);
        if (!entry || entry.status === "abandoned" || entry.creationContext)
            throw new Error("Integration requires the reserved execution worktree.");
        const execution = await inspectEntryGit(projectRoot, entry);
        if (execution.kind !== "attached") throw new Error("The execution worktree attachment could not be proven.");
        if (!commitPattern.test(candidate.sealedCommit) || !commitPattern.test(candidate.targetCommit))
            throw new Error("Integration requires exact Git commit IDs.");
        if (execution.headCommit !== candidate.sealedCommit)
            return changed("execution_candidate_changed", "The execution branch changed after validation.");
        await assertPreMergeCandidateUnchanged({
            worktreePath: entry.path,
            sealedExecutionCommit: candidate.sealedCommit,
            allowedPlanPaths: [],
        });
        if (entry.branch === candidate.targetBranch) throw new Error("The execution branch is the integration target.");
        await runGit(projectRoot, ["check-ref-format", `refs/heads/${candidate.targetBranch}`]);
        const currentTarget = await getBranchHead(projectRoot, candidate.targetBranch);
        const checkedOut = await findCheckoutPathForBranch(projectRoot, candidate.targetBranch);
        const updatedPrimaryCheckout = checkedOut !== null && (await isSameFilesystemPath(checkedOut, projectRoot));
        if (checkedOut && !updatedPrimaryCheckout)
            return {
                kind: "blocked",
                reason: "target_checked_out",
                message: `Target branch ${candidate.targetBranch} is checked out at ${checkedOut}.`,
            };

        let operation = entry.integration;
        if (candidate.integrationId && operation?.id !== candidate.integrationId)
            return changed("execution_candidate_changed", "The saved integration identity changed.");
        if (
            operation?.integratedCommit &&
            operation.targetCommit === candidate.targetCommit &&
            operation.sealedCommit === candidate.sealedCommit &&
            operation.targetBranch === candidate.targetBranch &&
            (operation.integratedCommit === currentTarget ||
                (!operation.detachedPath &&
                    matchesParents(await gitParents(projectRoot, operation.integratedCommit), operation) &&
                    (
                        await runGitResult(projectRoot, [
                            "merge-base",
                            "--is-ancestor",
                            operation.integratedCommit,
                            currentTarget,
                        ])
                    ).code === 0))
        )
            return await finish(projectRoot, entry, operation, updatedPrimaryCheckout);
        if (
            operation &&
            (operation.sealedCommit !== candidate.sealedCommit ||
                operation.targetCommit !== candidate.targetCommit ||
                operation.targetBranch !== candidate.targetBranch)
        ) {
            if (candidate.integrationId || (!operation.integratedCommit && operation.detachedPath)) {
                const targetChanged =
                    operation.targetCommit !== candidate.targetCommit ||
                    operation.targetBranch !== candidate.targetBranch;
                return changed(
                    targetChanged ? "target_branch_advanced" : "execution_candidate_changed",
                    "The sealed candidate or target differs from the saved integration.",
                );
            }
            operation = undefined;
        }
        if (currentTarget !== candidate.targetCommit) {
            if (
                operation &&
                !operation.detachedPath &&
                matchesParents(await gitParents(projectRoot, currentTarget), operation)
            ) {
                operation = { ...operation, integratedCommit: currentTarget };
                await updateEntry(projectRoot, entry.id, { integration: operation });
                return await finish(projectRoot, entry, operation, updatedPrimaryCheckout);
            }
            return changed(
                "target_branch_advanced",
                `Target branch ${candidate.targetBranch} advanced before publication; rerun Workflow Validation.`,
            );
        }

        if (!operation) {
            const id = crypto.randomUUID();
            operation = {
                id,
                sealedCommit: candidate.sealedCommit,
                targetBranch: candidate.targetBranch,
                targetCommit: candidate.targetCommit,
            };
            if (!updatedPrimaryCheckout) operation.detachedPath = detachedPath(entry, operation);
            await updateEntry(projectRoot, entry.id, { integration: operation });
        }
        const path = operation.detachedPath;
        if (!path && !updatedPrimaryCheckout)
            return changed("target_branch_advanced", "The target checkout changed while integration was pending.");
        const mergeDirectory = path || projectRoot;
        if (path) {
            if (path !== detachedPath(entry, operation)) throw new Error("The saved merge checkout location changed.");
            if (!(await existingPath(path))) {
                if (operation.gitDirectory) throw new Error("The saved merge checkout is missing.");
                await runGit(projectRoot, [
                    "worktree",
                    "add",
                    "--detach",
                    "--lock",
                    "--reason",
                    detachedLockReason(operation),
                    path,
                    candidate.targetCommit,
                ]);
            }
            const gitDirectory = await detachedGitDirectory(projectRoot, operation, path);
            if (!operation.gitDirectory) {
                operation = { ...operation, gitDirectory };
                await updateEntry(projectRoot, entry.id, { integration: operation });
            }
        }
        const mergeHead = await runGitResult(mergeDirectory, ["rev-parse", "--verify", "MERGE_HEAD"]);
        const head = (await runGit(mergeDirectory, ["rev-parse", "HEAD"])).trim();
        if (
            mergeHead.code === 0 &&
            (mergeHead.stdout.trim() !== candidate.sealedCommit || head !== candidate.targetCommit)
        )
            return changed(
                "execution_candidate_changed",
                "The saved merge no longer matches the sealed candidate and target.",
            );
        const alreadyMerged = head !== candidate.targetCommit;
        if (alreadyMerged && !matchesParents(await gitParents(mergeDirectory, head), operation))
            return changed(
                "execution_candidate_changed",
                "The repaired merge does not have the recorded candidate and target parents.",
            );
        if (!alreadyMerged) {
            try {
                if (mergeHead.code === 0) await verifyMergeResolutions(mergeDirectory, operation, Boolean(path));
                await mergeExecutionWorktreeIntoCurrentCheckout({
                    projectRoot: mergeDirectory,
                    branch: candidate.sealedCommit,
                    allowedDirtyPaths: candidate.allowedDirtyPaths,
                    preservePlanPaths: candidate.preservePlanPaths,
                });
            } catch (error) {
                const detail = error as MergeRepairError;
                const merging = await runGitResult(mergeDirectory, ["rev-parse", "--verify", "MERGE_HEAD"]);
                if (merging.code === 0 && merging.stdout.trim() === candidate.sealedCommit) {
                    const message = error instanceof Error ? error.message : String(error);
                    if (!path && conflictPolicy === "restore-primary" && mergeHead.code !== 0) {
                        const currentBranch = await runGitResult(projectRoot, ["branch", "--show-current"]);
                        const currentHead = await runGitResult(projectRoot, ["rev-parse", "--verify", "HEAD"]);
                        if (
                            currentBranch.stdout.trim() === candidate.targetBranch &&
                            currentHead.stdout.trim() === candidate.targetCommit
                        ) {
                            await runGit(projectRoot, ["merge", "--abort"]);
                            return { kind: "blocked", reason: "local_publication_conflict", message };
                        }
                    }
                    return {
                        kind: "repair",
                        integrationId: operation.id,
                        repairDirectory: mergeDirectory,
                        detached: Boolean(path),
                        message,
                    };
                }
                return {
                    kind: "blocked",
                    reason: detail.mergeFailureKind || "integration_blocked",
                    blockingPaths: detail.blockingPaths,
                    message: error instanceof Error ? error.message : String(error),
                };
            }
        }

        const integratedCommit = (await runGit(mergeDirectory, ["rev-parse", "HEAD"])).trim();
        if (
            integratedCommit !== candidate.targetCommit &&
            !matchesParents(await gitParents(mergeDirectory, integratedCommit), operation)
        )
            throw new Error("The integration commit does not have the recorded candidate and target parents.");
        await assertNoTrackedOrIndexedRuntimePaths(mergeDirectory);
        await assertNoRuntimePathsInNewHistory(mergeDirectory, candidate.targetCommit, integratedCommit);
        if (path && (await runGit(path, ["status", "--porcelain", "--ignore-submodules=none"])).trim())
            return {
                kind: "repair",
                integrationId: operation.id,
                repairDirectory: path,
                detached: true,
                message: "The saved merge checkout still has uncommitted changes.",
            };
        operation = { ...operation, integratedCommit };
        await updateEntry(projectRoot, entry.id, { integration: operation });
        if (path) {
            await detachedGitDirectory(projectRoot, operation, path);
            const targetCheckout = await findCheckoutPathForBranch(projectRoot, candidate.targetBranch);
            if (targetCheckout) {
                if (!(await isSameFilesystemPath(targetCheckout, projectRoot)))
                    return {
                        kind: "blocked",
                        reason: "target_checked_out",
                        message: `Target branch ${candidate.targetBranch} is checked out at ${targetCheckout}.`,
                    };
                if ((await getBranchHead(projectRoot, candidate.targetBranch)) !== candidate.targetCommit)
                    return changed(
                        "target_branch_advanced",
                        "The integration target advanced before the repaired merge could be applied.",
                    );
                await runGit(projectRoot, ["merge", "--ff-only", integratedCommit]);
            } else {
                const result = await runGitResult(projectRoot, [
                    "update-ref",
                    `refs/heads/${candidate.targetBranch}`,
                    integratedCommit,
                    candidate.targetCommit,
                ]);
                if (result.code !== 0) {
                    if ((await getBranchHead(projectRoot, candidate.targetBranch)) !== candidate.targetCommit)
                        return changed(
                            "target_branch_advanced",
                            "The integration target advanced before the repaired merge could be applied.",
                        );
                    throw new Error(result.stderr.trim() || "Could not save the integration target.");
                }
            }
        }
        return await finish(projectRoot, entry, operation, updatedPrimaryCheckout);
    }, "integration");
}
