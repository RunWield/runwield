import type { PlanId } from "@runwield/plan-storage-format";
import { createHash } from "node:crypto";
import { isAbsolute, posix } from "node:path";
import { checkpointExecutionPreparation, checkpointExecutionWorktree } from "./git-worktree-driver.ts";
import { captureWorktreeTree } from "./git-snapshot.ts";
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
        const entry = await readBoundEntry(root, binding);
        if (entry.planId !== request.planId || entry.status === "abandoned")
            throw new Error("The worktree checkpoint belongs to a different execution attempt.");
        if (request.phase === "candidate" && !/^[A-Za-z0-9_-]{1,128}$/.test(request.checkpointId))
            throw new Error("The validation candidate checkpoint requires a stable identity.");

        const key = checkpointKey(entry, request);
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
            if (prior.commit) return { outcome: "already_recorded", ...checkpointEvidence(prior) };
        }
        const attached = await requireWorktreeAttachment(root, entry);
        if (prior) {
            const commit = await findCheckpointCommit(attached.path, attached.headCommit, prior);
            if (commit) {
                const evidence = await settleCheckpoint(root, entry, key, prior, commit);
                return { outcome: "already_recorded", ...evidence };
            }
            if (prior.before !== attached.headCommit)
                throw new Error("The checkout moved after the checkpoint began. Preserve its current edits.");
        }
        if (request.phase === "preparation" && request.expectedHead && request.expectedHead !== attached.headCommit)
            throw new Error("The planning checkout moved before its preparation checkpoint.");
        if (request.phase === "publication") validatePublicationPaths(request, entry);

        const inputTree = request.phase === "candidate" ? await captureWorktreeTree(attached.path) : undefined;
        if (prior?.inputTree && inputTree !== prior.inputTree)
            throw new Error("The checkout files changed after the validated candidate checkpoint began.");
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
        const pending = prior ?? {
            token: crypto.randomUUID(),
            before: attached.headCommit,
            requestDigest,
            ...(inputTree ? { inputTree } : {}),
            ...(targetCommit ? { targetCommit } : {}),
        };
        if (!prior) {
            await updateEntry(root, entry.id, { checkpoints: { ...entry.checkpoints, [key]: pending } });
        }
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
    const tree = await readCommitTree(root, commit);
    const receipt = { ...pending, commit, tree };
    await updateEntry(root, entry.id, {
        checkpoints: { ...entry.checkpoints, [key]: receipt },
        ...(key === "implementation" ? { implementationCommit: commit } : {}),
    });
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
        if (pending.commit) continue;
        const commit = await findCheckpointCommit(entry.path, head, pending);
        if (!commit) continue;
        proofs[key] = { ...pending, commit, tree: await readCommitTree(root, commit) };
        if (key === "implementation") implementationCommit = commit;
        changed = true;
    }
    if (changed) await updateEntry(root, entry.id, { checkpoints: proofs, implementationCommit });
    return changed;
}
