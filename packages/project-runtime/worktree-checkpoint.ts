import type { PlanId } from "@runwield/plan-storage-format";
import { createHash } from "node:crypto";
import { isAbsolute, posix } from "node:path";
import { checkpointExecutionPreparation, checkpointExecutionWorktree } from "./git-worktree-driver.ts";
import {
    candidateIdentity,
    captureWorktreeTree,
    diffTrees,
    isReviewedWorktreeTree,
    resolveWorktreeReviewBaseTree,
} from "./git-snapshot.ts";
import { ensureRunWieldOwnedGitignoreBlock } from "./owned-paths.ts";
import { updateEntry } from "./registry-driver.ts";
import type { WorktreeCheckpointReceipt, WorktreeRegistryEntry } from "./registry-inspection.ts";
import { git, gitResult, readBoundEntry, requireWorktreeAttachment, type WorktreeBinding } from "./worktree-binding.ts";

interface PreparationCheckpoint {
    phase: "preparation";
    planId: PlanId;
    purpose?: "planning" | "execution";
    planRelativePath?: string;
    relatedPlanPaths?: string[];
    preparationToken?: string;
    expectedHead?: string;
}

interface ImplementationCheckpoint {
    phase: "implementation";
    planId: PlanId;
    planDescription?: string;
    mergeTargetRef?: string;
}

interface CandidateCheckpoint extends Omit<ImplementationCheckpoint, "phase"> {
    phase: "candidate";
    checkpointId: string;
    targetBranch?: string;
    reviewedIdentity?: string;
}

interface PublicationCheckpoint {
    phase: "publication";
    planId: PlanId;
    publicationAttemptId: string;
    publicationPlanPaths: string[];
    additionalArtifactPaths?: string[];
    mergeTargetRef?: string;
}

export type WorktreeCheckpoint =
    PreparationCheckpoint | ImplementationCheckpoint | CandidateCheckpoint | PublicationCheckpoint;

export interface WorktreeCheckpointResult {
    outcome: "recorded" | "already_recorded";
    commit?: string;
    tree?: string;
    targetCommit?: string;
}

export async function checkpointWorktree(
    binding: WorktreeBinding,
    request: WorktreeCheckpoint,
): Promise<WorktreeCheckpointResult> {
    return await binding.mutate(async (root) => {
        let entry = await readBoundEntry(root, binding);
        if (entry.planId !== request.planId || entry.status === "abandoned")
            throw new Error("The worktree checkpoint belongs to a different execution attempt.");
        if (request.phase === "candidate" && !/^[A-Za-z0-9_-]{1,128}$/.test(request.checkpointId))
            throw new Error("The validation candidate checkpoint requires a stable identity.");

        const requestedKey = checkpointKey(entry, request);
        const reviewedIdentity = request.phase === "candidate" ? request.reviewedIdentity : undefined;
        const targetBranch = request.phase === "candidate" ? (request.targetBranch ?? entry.baseBranch) : undefined;
        const candidate =
            request.phase === "candidate" && (request.targetBranch || reviewedIdentity)
                ? await requireWorktreeAttachment(root, entry)
                : undefined;
        const reviewBaseTree =
            candidate && reviewedIdentity && targetBranch
                ? await resolveWorktreeReviewBaseTree(
                      candidate.path,
                      targetBranch,
                      targetBranch === entry.baseBranch ? entry.baseRef : undefined,
                      candidate.headCommit,
                  )
                : undefined;
        if (candidate) entry = await recordRejectedCheckpoints(root, entry, requestedKey, candidate.headCommit);
        const key =
            candidate && request.phase === "candidate" && request.targetBranch
                ? await reviewedCheckpointKey(entry, requestedKey, request, candidate, reviewBaseTree)
                : requestedKey;
        const prior = entry.checkpoints?.[key];
        if (request.phase === "implementation" && !prior) {
            if (entry.implementationCommit) {
                const observed = await gitResult(root, [
                    "rev-parse",
                    "--verify",
                    "--end-of-options",
                    `${entry.implementationCommit}^{tree}`,
                ]);
                return {
                    outcome: "already_recorded",
                    commit: entry.implementationCommit,
                    ...(observed.code === 0 ? { tree: observed.stdout.trimEnd() } : {}),
                };
            }
            if (["completed", "validated", "validation_failed"].includes(entry.status))
                return { outcome: "already_recorded" };
        }
        if (request.phase === "preparation") {
            if (prior?.commit) {
                assertMatchingRequest(prior, digest(request));
                return { outcome: "already_recorded", commit: prior.commit, tree: prior.tree };
            }
            if ((request.purpose === "planning") !== (entry.status === "planning"))
                throw new Error("The worktree purpose changed before its preparation checkpoint.");
        }

        const requestDigest = digest(request);
        if (prior) {
            assertMatchingRequest(prior, requestDigest);
            if (prior.rejectedCommit) throw new Error(candidateReviewMismatch);
            if (prior.commit && !reviewedIdentity) return { outcome: "already_recorded", ...checkpointEvidence(prior) };
        }
        const attached = candidate ?? (await requireWorktreeAttachment(root, entry));
        if (prior) {
            const commit = prior.commit ?? (await findCheckpointCommit(attached.path, attached.headCommit, prior));
            if (commit) {
                if (reviewBaseTree && reviewedIdentity)
                    await assertCandidateReview(
                        entry,
                        reviewBaseTree,
                        reviewedIdentity,
                        await readCommitTree(attached.path, commit),
                        prior,
                    );
                if (prior.commit) return { outcome: "already_recorded", ...checkpointEvidence(prior) };
                const evidence = await settleCheckpoint(root, entry, key, prior, commit);
                return { outcome: "already_recorded", ...evidence };
            }
            if (prior.before !== attached.headCommit)
                throw new Error("The checkout moved after the checkpoint began. Preserve its current edits.");
        }
        if (request.phase === "preparation" && request.expectedHead && request.expectedHead !== attached.headCommit)
            throw new Error("The planning checkout moved before its preparation checkpoint.");
        if (request.phase === "publication") validatePublicationPaths(request, entry);

        const observedTree = request.phase === "candidate" ? await captureWorktreeTree(attached.path) : undefined;
        if (
            prior?.inputTree &&
            observedTree !== prior.inputTree &&
            !(
                request.phase === "candidate" &&
                request.targetBranch &&
                observedTree &&
                (await isReviewedWorktreeTree(attached.path, prior.inputTree, observedTree, prior.before))
            )
        )
            throw new Error("The checkout files changed after the validated candidate checkpoint began.");
        if (reviewBaseTree && reviewedIdentity && observedTree)
            await assertCandidateReview(entry, reviewBaseTree, reviewedIdentity, observedTree, prior);
        const inputTree = prior?.inputTree ?? observedTree;
        const targetCommit =
            prior?.targetCommit ??
            (request.phase === "candidate" && request.mergeTargetRef
                ? (
                      await git(root, [
                          "rev-parse",
                          "--verify",
                          "--end-of-options",
                          `${request.mergeTargetRef}^{commit}`,
                      ])
                  ).trimEnd()
                : undefined);
        const pending = prior
            ? reviewBaseTree && inputTree && !prior.reviewBaseTree
                ? { ...prior, inputTree, reviewBaseTree }
                : prior
            : {
                  token: crypto.randomUUID(),
                  before: attached.headCommit,
                  requestDigest,
                  ...(inputTree ? { inputTree } : {}),
                  ...(reviewBaseTree ? { reviewBaseTree } : {}),
                  ...(targetCommit ? { targetCommit } : {}),
                  ...(request.phase === "candidate" && request.targetBranch
                      ? { targetBranch: request.targetBranch }
                      : {}),
              };
        if (pending !== prior) {
            await updateEntry(root, entry.id, { checkpoints: { ...entry.checkpoints, [key]: pending } });
        }
        if (request.phase === "candidate" && request.targetBranch)
            await ensureRunWieldOwnedGitignoreBlock(attached.path);
        const commit =
            request.phase === "preparation"
                ? (
                      await checkpointExecutionPreparation({
                          worktreePath: attached.path,
                          branch: entry.branch,
                          baseCommit: request.expectedHead ?? attached.baseCommit,
                          planName: entry.planName,
                          phase: request.purpose === "planning" ? "planning" : "preparation",
                          planRelativePath: request.planRelativePath,
                          relatedPlanPaths: request.relatedPlanPaths,
                          preparationToken: request.preparationToken,
                          checkpointToken: pending.token,
                      })
                  ).preparationCommit
                : (
                      await checkpointExecutionWorktree({
                          worktreePath: attached.path,
                          branch: entry.branch,
                          planName: entry.planName,
                          mergeTargetRef: pending.targetCommit ?? request.mergeTargetRef,
                          checkpointToken: pending.token,
                          ...(request.phase === "publication"
                              ? {
                                    publicationAttemptId: request.publicationAttemptId,
                                    publicationPlanPaths: request.publicationPlanPaths,
                                    additionalArtifactPaths: request.additionalArtifactPaths,
                                    approvedPathsOnly: true,
                                }
                              : { planDescription: request.planDescription }),
                      })
                  ).executionCommit;
        const evidence = await settleCheckpoint(root, entry, key, pending, commit);
        return { outcome: "recorded", ...evidence };
    });
}

/** A running validation generation can checkpoint a new candidate after re-review. Keep its original receipts. */
async function reviewedCheckpointKey(
    entry: WorktreeRegistryEntry,
    key: string,
    request: CandidateCheckpoint,
    attached: Awaited<ReturnType<typeof requireWorktreeAttachment>>,
    reviewBaseTree?: string,
): Promise<string> {
    const original = entry.checkpoints?.[key];
    if (!original) return key;
    const matchesTarget = (receipt: WorktreeCheckpointReceipt) =>
        (receipt.targetBranch ?? entry.baseBranch) === request.targetBranch;
    const identify = async (base: string, candidate: string) =>
        candidateIdentity(await diffTrees(attached.path, base, candidate), entry.planName);
    let tree: string | undefined;
    if (!original.commit && original.before === attached.headCommit && matchesTarget(original)) {
        if (!request.reviewedIdentity || !reviewBaseTree || !original.inputTree) return key;
        if (
            (await identify(original.reviewBaseTree ?? reviewBaseTree, original.inputTree)) === request.reviewedIdentity
        )
            return key;
        tree = await captureWorktreeTree(attached.path);
        if ((await identify(reviewBaseTree, tree)) !== request.reviewedIdentity) return key;
    }
    if (!original.rejectedCommit && original.targetBranch === undefined && request.targetBranch === entry.baseBranch) {
        const previous = original.commit ?? (await findCheckpointCommit(attached.path, attached.headCommit, original));
        if (previous === attached.headCommit) {
            if (!attached.dirty || !request.reviewedIdentity || !request.targetBranch) return key;
            const baseRef = request.targetBranch === entry.baseBranch ? entry.baseRef : undefined;
            const baseTree = await resolveWorktreeReviewBaseTree(
                attached.path,
                request.targetBranch,
                baseRef,
                previous,
            );
            tree = await captureWorktreeTree(attached.path);
            const [currentDiff, sealedDiff] = await Promise.all([
                diffTrees(attached.path, baseTree, tree),
                diffTrees(attached.path, baseTree, attached.headTree),
            ]);
            // The previous Git receipt owns ordinary retry after an interrupted write.
            // A newer review of the dirty tree can start a distinct candidate.
            if (
                candidateIdentity(currentDiff, entry.planName) !== request.reviewedIdentity ||
                candidateIdentity(sealedDiff, entry.planName) === request.reviewedIdentity
            )
                return key;
        }
    }
    const generation = Object.entries(entry.checkpoints ?? {}).filter(([storedKey]) =>
        belongsToCheckpoint(storedKey, key),
    );
    let rejectedKey: string | undefined;
    for (const [storedKey, receipt] of generation) {
        if (!matchesTarget(receipt)) continue;
        if (receipt.rejectedCommit) {
            if (receipt.rejectedCommit === attached.headCommit) rejectedKey = storedKey;
            continue;
        }
        if (
            storedKey !== key &&
            !receipt.commit &&
            receipt.before === attached.headCommit &&
            request.reviewedIdentity &&
            reviewBaseTree &&
            receipt.inputTree &&
            (await identify(receipt.reviewBaseTree ?? reviewBaseTree, receipt.inputTree)) === request.reviewedIdentity
        )
            return storedKey;
        const commit = receipt.commit ?? (await findCheckpointCommit(attached.path, attached.headCommit, receipt));
        if (!attached.dirty && commit === attached.headCommit) return storedKey;
    }
    if (!request.reviewedIdentity) {
        if (rejectedKey) return rejectedKey;
        if (generation.some(([, receipt]) => receipt.reviewBaseTree)) throw new Error(candidateReviewMismatch);
    }
    tree ??= await captureWorktreeTree(attached.path);
    const candidate = createHash("sha256")
        .update(JSON.stringify([attached.headCommit, tree, request.targetBranch, request.mergeTargetRef]))
        .digest("hex");
    return `${key}:${candidate}`;
}

function validatePublicationPaths(request: PublicationCheckpoint, entry: WorktreeRegistryEntry): void {
    if (request.publicationAttemptId !== entry.id)
        throw new Error("Publication copies belong to a different worktree attempt.");
    if (
        !request.publicationPlanPaths.length ||
        [...request.publicationPlanPaths, ...(request.additionalArtifactPaths ?? [])].some(
            (path) =>
                path === "." ||
                path === ".." ||
                isAbsolute(path) ||
                posix.normalize(path) !== path ||
                path.startsWith("../") ||
                path.startsWith(":") ||
                path.includes("\\"),
        )
    )
        throw new Error("Publication requires approved repository-relative copy paths.");
}

function checkpointKey(entry: WorktreeRegistryEntry, request: WorktreeCheckpoint) {
    if (request.phase === "publication")
        return `publication:${entry.publication?.validatedCommit ?? request.publicationAttemptId}`;
    if (request.phase === "candidate") return `candidate:${request.checkpointId}`;
    if (request.phase === "preparation" && request.purpose === "planning")
        return `planning:${request.preparationToken ?? request.expectedHead ?? entry.baseCommit}`;
    return request.phase;
}

function digest(request: WorktreeCheckpoint): string {
    const normalized =
        request.phase === "preparation"
            ? { ...request, purpose: request.purpose ?? "execution" }
            : request.phase === "candidate"
              ? { phase: request.phase, planId: request.planId, checkpointId: request.checkpointId }
              : request;
    const fields = Object.entries(normalized)
        .filter(([, value]) => value !== undefined)
        .sort(([left], [right]) => left.localeCompare(right));
    return createHash("sha256").update(JSON.stringify(fields)).digest("hex");
}

function assertMatchingRequest(receipt: WorktreeCheckpointReceipt, requestDigest: string): void {
    if (receipt.requestDigest !== requestDigest)
        throw new Error("The checkpoint request changed after it was recorded.");
}

async function readCommitTree(path: string, commit: string): Promise<string> {
    return (await git(path, ["rev-parse", "--verify", "--end-of-options", `${commit}^{tree}`])).trimEnd();
}

const candidateReviewMismatch = "The Git candidate differs from the approved review.";

async function matchesCandidateReview(
    entry: WorktreeRegistryEntry,
    baseTree: string,
    reviewedIdentity: string,
    tree: string,
    checkpoint?: WorktreeCheckpointReceipt,
): Promise<boolean> {
    const identify = async (candidate: string) =>
        candidateIdentity(await diffTrees(entry.path, baseTree, candidate), entry.planName);
    if ((await identify(tree)) === reviewedIdentity) return true;
    return Boolean(
        checkpoint?.inputTree &&
        (await identify(checkpoint.inputTree)) === reviewedIdentity &&
        (await isReviewedWorktreeTree(entry.path, checkpoint.inputTree, tree, checkpoint.before)),
    );
}

async function assertCandidateReview(
    entry: WorktreeRegistryEntry,
    baseTree: string,
    reviewedIdentity: string,
    tree: string,
    checkpoint?: WorktreeCheckpointReceipt,
): Promise<void> {
    if (!(await matchesCandidateReview(entry, baseTree, reviewedIdentity, tree, checkpoint)))
        throw new Error(candidateReviewMismatch);
}

async function checkpointReceipt(
    entry: WorktreeRegistryEntry,
    pending: WorktreeCheckpointReceipt,
    commit: string,
): Promise<WorktreeCheckpointReceipt> {
    const tree = await readCommitTree(entry.path, commit);
    if (pending.reviewBaseTree) {
        if (!pending.inputTree) throw new Error("The candidate checkpoint has no approved input tree.");
        const reviewedIdentity = candidateIdentity(
            await diffTrees(entry.path, pending.reviewBaseTree, pending.inputTree),
            entry.planName,
        );
        if (!(await matchesCandidateReview(entry, pending.reviewBaseTree, reviewedIdentity, tree, pending)))
            return { ...pending, rejectedCommit: commit };
    }
    return { ...pending, commit, tree };
}

function belongsToCheckpoint(storedKey: string, key: string): boolean {
    return storedKey === key || storedKey.startsWith(key + ":");
}

async function recordRejectedCheckpoints(
    root: string,
    entry: WorktreeRegistryEntry,
    requestedKey: string,
    head: string,
): Promise<WorktreeRegistryEntry> {
    const checkpoints = { ...entry.checkpoints };
    let changed = false;
    for (const [key, pending] of Object.entries(checkpoints)) {
        if (
            pending.commit ||
            pending.rejectedCommit ||
            !pending.reviewBaseTree ||
            !belongsToCheckpoint(key, requestedKey)
        )
            continue;
        const commit = await findCheckpointCommit(entry.path, head, pending);
        if (!commit) continue;
        const observed = await checkpointReceipt(entry, pending, commit);
        if (!observed.rejectedCommit) continue;
        checkpoints[key] = observed;
        changed = true;
    }
    if (!changed) return entry;
    await updateEntry(root, entry.id, { checkpoints });
    return { ...entry, checkpoints };
}

async function findCheckpointCommit(
    path: string,
    head: string,
    receipt: WorktreeCheckpointReceipt,
): Promise<string | undefined> {
    if (head === receipt.before) return undefined;
    const marker = `RunWield-Checkpoint: ${receipt.token}`;
    const proof = await git(path, [
        "log",
        "--first-parent",
        "--format=%H%x00%B%x00",
        "--fixed-strings",
        `--grep=${marker}`,
        `${receipt.before}..${head}`,
        "--",
    ]);
    const fields = proof.split("\0");
    const matches = [];
    for (let index = 0; index + 1 < fields.length; index += 2) {
        if (fields[index + 1].split("\n").includes(marker)) matches.push(fields[index].trim());
    }
    if (matches.length === 1) return matches[0];
    if (matches.length > 1) throw new Error("More than one commit contains the worktree checkpoint marker.");
    return undefined;
}

async function settleCheckpoint(
    root: string,
    entry: WorktreeRegistryEntry,
    key: string,
    pending: WorktreeCheckpointReceipt,
    commit: string,
) {
    const receipt = await checkpointReceipt(entry, pending, commit);
    await updateEntry(root, entry.id, {
        checkpoints: { ...entry.checkpoints, [key]: receipt },
        ...(key === "implementation" ? { implementationCommit: commit } : {}),
    });
    if (receipt.rejectedCommit) throw new Error(candidateReviewMismatch);
    return checkpointEvidence(receipt);
}

function checkpointEvidence(receipt: WorktreeCheckpointReceipt) {
    return {
        commit: receipt.commit,
        tree: receipt.tree,
        ...(receipt.targetCommit ? { targetCommit: receipt.targetCommit } : {}),
    };
}

export async function recoverCheckpoints(root: string, entry: WorktreeRegistryEntry, head: string): Promise<boolean> {
    const proofs = { ...entry.checkpoints };
    let implementationCommit = entry.implementationCommit;
    let changed = false;
    for (const [key, pending] of Object.entries(proofs)) {
        if (pending.commit || pending.rejectedCommit) continue;
        const commit = await findCheckpointCommit(entry.path, head, pending);
        if (!commit) continue;
        const receipt = await checkpointReceipt(entry, pending, commit);
        proofs[key] = receipt;
        if (key === "implementation") implementationCommit = receipt.commit;
        changed = true;
    }
    if (changed) await updateEntry(root, entry.id, { checkpoints: proofs, implementationCommit });
    return changed;
}
