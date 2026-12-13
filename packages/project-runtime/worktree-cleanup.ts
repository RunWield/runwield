import {
    parseRetainedPlanDocument,
    readRetainedPlanDocument,
    readRetainedControllerBinding,
} from "@runwield/plan-storage-format/retained-execution";
import { projects } from "@runwield/projects";
import { lstat } from "node:fs/promises";
import {
    deleteMergedWorktreeBranch,
    deleteRemotelyPublishedWorktreeBranch,
    discardWorktreeGitArtifacts,
    isCommitAncestorOfBranch,
    isSameFilesystemPath,
    removeWorktreeGitArtifacts,
    runGitResult,
    validateWorktreeDiscard,
} from "./git-worktree-driver.ts";
import { activeRegistryLayout, findById, pruneEntry, removeEntry } from "./registry-driver.ts";
import type { WorktreeRegistryEntry } from "./registry-inspection.ts";
import { inspectEntryGit, type WorktreeBinding } from "./worktree-binding.ts";
import { existingPublicationSavedFiles, preserveUnregisteredPublicationFiles } from "./worktree-leftover-files.ts";

interface ConfirmedWorktree {
    path: string;
    branch: string;
    baseCommit: string;
    checkoutId?: string;
}

export type WorktreeCleanupDecision =
    | { kind: "abandonment"; planId: string; expected?: ConfirmedWorktree; canonicalPlan?: boolean }
    | {
          kind: "user_verified";
          planId: string;
          acceptedRevision: string;
          expected?: ConfirmedWorktree;
          canonicalPlan?: boolean;
      }
    | { kind: "preparation_failed"; planId: string; ownedPreparationCommit?: string }
    | { kind: "publication"; planId: string; publishedCommit: string; targetBranch: string; canonicalPlan?: boolean };

type CleanupDisposition = "removed" | "retained" | "blocked";

export interface WorktreeCleanupResult {
    worktree: CleanupDisposition;
    branch: CleanupDisposition;
    details: string[];
    preservedFiles?: string;
}

export async function worktreePathExists(path: string): Promise<boolean> {
    try {
        await lstat(path);
        return true;
    } catch (error) {
        if (error instanceof Error && "code" in error && error.code === "ENOENT") return false;
        throw error;
    }
}

function blocked(error: Error | string): WorktreeCleanupResult {
    return {
        worktree: "blocked",
        branch: "blocked",
        details: [error instanceof Error ? error.message : String(error)],
    };
}

async function proveDirtyRetainedCheckout(
    projectRoot: string,
    path: string,
    headCommit: string,
    entry: WorktreeRegistryEntry,
): Promise<boolean> {
    if (!entry.planId) return false;
    const plan = await readRetainedPlanDocument(path, entry.planName);
    if (
        !plan ||
        plan.planId !== entry.planId ||
        (plan.worktreeId && plan.worktreeId !== entry.id) ||
        (plan.worktreeBranch && plan.worktreeBranch !== entry.branch) ||
        (plan.worktreeBaseCommit && plan.worktreeBaseCommit !== entry.baseCommit)
    )
        return false;
    if (plan.worktreeId === entry.id) return true;

    // Older Plan documents can omit attempt fields. Require a Plan in Git's
    // attached checkout and an independent binding from the canonical owner.
    const layout = activeRegistryLayout(projectRoot);
    if (!layout) return false;
    const saved = await runGitResult(path, ["show", `${headCommit}:docs/plans/${entry.planName}.md`]);
    if (saved.code !== 0 || parseRetainedPlanDocument(saved.stdout)?.planId !== entry.planId) return false;
    const controller = await readRetainedControllerBinding(
        layout.primary.controllerPlansDir,
        entry.planId,
        entry.planName,
    );
    if (
        (controller?.documentWorktreeId && controller.documentWorktreeId !== entry.id) ||
        (controller?.worktreeId && controller.worktreeId !== entry.id) ||
        (controller?.worktreeBranch && controller.worktreeBranch !== entry.branch) ||
        (controller?.worktreeBaseCommit && controller.worktreeBaseCommit !== entry.baseCommit)
    )
        return false;
    if (controller?.documentWorktreeId === entry.id || controller?.worktreeId === entry.id) return true;

    const primary = await readRetainedPlanDocument(layout.primary.checkoutRoot, entry.planName);
    if (primary?.planId !== entry.planId || (primary.worktreeId && primary.worktreeId !== entry.id)) return false;
    if (primary.worktreeId === entry.id) return true;
    // User Verification detaches the controller after carrying the accepted
    // bytes home. The matching settled copy remains usable on a later Archive.
    return Boolean(
        entry.userVerifiedRevision &&
        primary.status === "user_verified" &&
        plan.status === "user_verified" &&
        primary.body.trimEnd() === plan.body.trimEnd(),
    );
}

export async function assertDiscardableWorktree(
    projectRoot: string,
    entry: WorktreeRegistryEntry,
    canonicalPlan = false,
): Promise<void> {
    await validateWorktreeDiscard({ projectRoot, ...entry });
    if (await worktreePathExists(entry.path)) {
        const git = await inspectEntryGit(projectRoot, entry);
        if (git.kind !== "attached") throw new Error("The recorded Git worktree attachment could not be proven.");
        if (!entry.checkoutId) {
            const checkout = projects.checkout.inspect(git.path);
            if (checkout.kind !== "existing" || projects.checkout.hasOtherRegistration(checkout.identity))
                throw new Error(
                    "The older registry cannot distinguish this checkout from another registration at the same path.",
                );
            const allStatus = await runGitResult(git.path, [
                "status",
                "--porcelain",
                "-z",
                "--ignored=matching",
                "--untracked-files=all",
            ]);
            if (allStatus.code !== 0) throw new Error("Git could not inspect the older checkout for edits.");
            if (git.dirty || allStatus.stdout) {
                if (canonicalPlan)
                    throw new Error("The older execution checkout has files to keep and no recorded checkout ID.");
                if (!(await proveDirtyRetainedCheckout(projectRoot, git.path, git.headCommit, entry)))
                    throw new Error(
                        "The dirty older checkout does not prove that it belongs to the recorded Plan attempt.",
                    );
            }
        }
    }
}

interface ConfirmedDiscardOptions {
    recordPathRemoval?: () => Promise<void>;
    noWorkBase?: string | null;
    canonicalPlan?: boolean;
}

/** Physical discard keeps the registry intact until the caller settles its runtime operation. */
export async function discardConfirmedWorktree(
    projectRoot: string,
    entry: WorktreeRegistryEntry,
    { recordPathRemoval, noWorkBase = entry.baseCommit, canonicalPlan }: ConfirmedDiscardOptions = {},
): Promise<WorktreeCleanupResult> {
    await assertDiscardableWorktree(projectRoot, entry, canonicalPlan);
    for await (const effect of discardWorktreeGitArtifacts({
        projectRoot,
        ...entry,
        baseCommit: noWorkBase || undefined,
    })) {
        if (effect.status === "path_removed") {
            await recordPathRemoval?.();
            continue;
        }
        if (effect.status === "blocked")
            return {
                worktree: effect.pathRemoved ? "removed" : "blocked",
                branch: "blocked",
                details: [effect.message],
            };
        return {
            worktree: "removed",
            branch: effect.status === "retained" ? "retained" : "removed",
            details: [effect.message],
        };
    }
    throw new Error("Worktree cleanup did not return a disposition.");
}

async function cleanupPublished(
    projectRoot: string,
    entry: WorktreeRegistryEntry,
    decision: Extract<WorktreeCleanupDecision, { kind: "publication" }>,
): Promise<WorktreeCleanupResult> {
    const publication = entry.publication;
    if (
        !publication ||
        entry.reattachment ||
        !["publication_verified", "cleanup_complete"].includes(publication.phase) ||
        publication.publishedCommit !== decision.publishedCommit ||
        publication.targetBranch !== decision.targetBranch ||
        !(await isSameFilesystemPath(publication.executionCwd, entry.path)) ||
        publication.executionBranch !== entry.branch
    )
        return blocked("The recorded publication does not authorize removing this worktree.");
    const remote = publication.publicationMode === "remote";
    if (!remote && !(await isCommitAncestorOfBranch(projectRoot, decision.publishedCommit, decision.targetBranch)))
        return blocked(`Could not confirm that ${decision.targetBranch} still contains the published commits.`);

    let preservedFiles = await existingPublicationSavedFiles(entry.path);
    if (await worktreePathExists(entry.path)) {
        try {
            const git = await inspectEntryGit(projectRoot, entry);
            let removalFailure: Error | undefined;
            if (git.kind === "attached") {
                await assertDiscardableWorktree(projectRoot, entry, decision.canonicalPlan);
                try {
                    await removeWorktreeGitArtifacts({ projectRoot, path: entry.path });
                } catch (error) {
                    removalFailure = error instanceof Error ? error : new Error(String(error));
                }
            }
            // Git may detach the checkout and still leave files at its path.
            // Recheck the actual attachment before treating removal as failed.
            if (await worktreePathExists(entry.path)) {
                const saved = await preserveUnregisteredPublicationFiles(
                    projectRoot,
                    entry.path,
                    decision.canonicalPlan,
                );
                if (!saved) {
                    if (removalFailure) throw removalFailure;
                    return blocked("The recorded execution path has a different Git attachment.");
                }
                preservedFiles = saved;
            } else if (removalFailure) {
                throw removalFailure;
            }
        } catch (error) {
            return {
                worktree: "retained",
                branch: "retained",
                details: [`Git kept worktree ${entry.path}: ${error instanceof Error ? error.message : String(error)}`],
                preservedFiles,
            };
        }
    }
    await validateWorktreeDiscard({ projectRoot, ...entry });
    const exists = await runGitResult(projectRoot, ["show-ref", "--verify", "--quiet", `refs/heads/${entry.branch}`]);
    if (exists.code === 1) return { worktree: "removed", branch: "removed", details: [], preservedFiles };
    if (exists.code !== 0) return { worktree: "removed", branch: "blocked", details: [exists.stderr], preservedFiles };
    if (remote && (!publication.upstreamRemote || !publication.upstreamBranch))
        return {
            worktree: "removed",
            branch: "blocked",
            details: ["The recorded upstream is missing."],
            preservedFiles,
        };
    try {
        const deletion = remote
            ? await deleteRemotelyPublishedWorktreeBranch({
                  projectRoot,
                  branch: entry.branch,
                  remote: publication.upstreamRemote!,
                  upstreamBranch: publication.upstreamBranch!,
                  publicationCommit: decision.publishedCommit,
                  artifactCommit: publication.artifactCommit,
              })
            : await deleteMergedWorktreeBranch({
                  projectRoot,
                  branch: entry.branch,
                  targetBranch: decision.targetBranch,
              });
        return {
            worktree: "removed",
            branch: deletion.deleted ? "removed" : "retained",
            details: deletion.deleted ? [] : [deletion.reason],
            preservedFiles,
        };
    } catch (error) {
        return {
            worktree: "removed",
            branch: "blocked",
            details: [`Git kept branch ${entry.branch}: ${error instanceof Error ? error.message : String(error)}`],
            preservedFiles,
        };
    }
}

export async function cleanup(
    bound: WorktreeBinding,
    decision: WorktreeCleanupDecision,
): Promise<WorktreeCleanupResult> {
    return await bound.mutate(async (projectRoot) => {
        const entry = await findById(projectRoot, bound.attemptId);
        if (!entry) {
            if ("canonicalPlan" in decision && decision.canonicalPlan)
                return blocked("The recorded worktree is unavailable.");
            if (decision.kind === "publication") return blocked("The publication worktree record is unavailable.");
            if ("expected" in decision && decision.expected) {
                if (await worktreePathExists(decision.expected.path))
                    return blocked("The worktree record disappeared before cleanup.");
                const branch = await runGitResult(projectRoot, [
                    "show-ref",
                    "--verify",
                    "--quiet",
                    `refs/heads/${decision.expected.branch}`,
                ]);
                if (branch.code !== 0 && branch.code !== 1)
                    return { worktree: "removed", branch: "blocked", details: [branch.stderr.trim()] };
                return {
                    worktree: "removed",
                    branch: branch.code === 0 ? "retained" : "removed",
                    details: [],
                };
            }
            if (decision.kind === "user_verified")
                return blocked("The removed worktree's original branch is needed to verify cleanup.");
            return { worktree: "removed", branch: "removed", details: [] };
        }
        if (
            "expected" in decision &&
            decision.expected &&
            (decision.expected.path !== entry.path ||
                decision.expected.branch !== entry.branch ||
                decision.expected.baseCommit !== entry.baseCommit ||
                (decision.canonicalPlan && decision.expected.checkoutId !== entry.checkoutId))
        )
            return blocked("The confirmed worktree reservation changed before cleanup.");
        if (!entry.planId || entry.planId !== decision.planId)
            return blocked("The worktree reservation belongs to a different or unconfirmed Plan.");
        try {
            if (decision.kind === "publication") return await cleanupPublished(projectRoot, entry, decision);
            if (
                decision.kind === "user_verified" &&
                (entry.status !== "abandoned" ||
                    !decision.acceptedRevision ||
                    entry.userVerifiedRevision !== decision.acceptedRevision)
            )
                return blocked("User Verified cleanup requires the matching saved Plan revision.");
            if (entry.publication && entry.publication.phase !== "cleanup_complete")
                return blocked("The worktree still has a publication in progress.");
            if (decision.kind === "preparation_failed") {
                if (!["planning", "active", "abandoned"].includes(entry.status) || entry.implementationCommit)
                    return blocked("The worktree has already started implementation.");
                await assertDiscardableWorktree(projectRoot, entry);
                if (await worktreePathExists(entry.path)) {
                    await removeWorktreeGitArtifacts({
                        projectRoot,
                        path: entry.path,
                        force: true,
                    });
                }
                if (entry.status === "planning") {
                    await removeEntry(projectRoot, entry.id);
                    return { worktree: "removed", branch: "retained", details: [] };
                }
                const branch = await runGitResult(projectRoot, [
                    "show-ref",
                    "--verify",
                    "--quiet",
                    `refs/heads/${entry.branch}`,
                ]);
                const deletion =
                    branch.code === 1
                        ? undefined
                        : await deleteMergedWorktreeBranch({
                              projectRoot,
                              branch: entry.branch,
                              baseCommit: entry.baseCommit,
                              ownedPreparationCommit: decision.ownedPreparationCommit,
                          });
                await pruneEntry(projectRoot, entry.id);
                return {
                    worktree: "removed",
                    branch: deletion && !deletion.deleted ? "retained" : "removed",
                    details: deletion && !deletion.deleted ? [deletion.reason] : [],
                };
            }
            const result = await discardConfirmedWorktree(projectRoot, entry, {
                canonicalPlan: decision.canonicalPlan,
            });
            if (result.worktree === "removed" && result.branch !== "blocked") {
                if (decision.kind === "user_verified") await pruneEntry(projectRoot, entry.id);
                else await removeEntry(projectRoot, entry.id);
            }
            return result;
        } catch (error) {
            return blocked(error instanceof Error ? error : String(error));
        }
    });
}
