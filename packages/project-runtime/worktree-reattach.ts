import { parseRetainedPlanDocument } from "@runwield/plan-storage-format/retained-execution";
import { projects, type ProjectIdentity } from "@runwield/projects";
import { lstat, readFile } from "node:fs/promises";
import { join } from "node:path";
import { bindReattachedCheckout, updateEntry } from "./registry-driver.ts";
import type { WorktreeRegistryEntry } from "./registry-inspection.ts";
import {
    bindWorktree,
    git,
    gitResult,
    listGitWorktreeLocations,
    readBoundEntry,
    requireWorktreeAttachment,
    snapshot,
} from "./worktree-binding.ts";

export interface ReattachWorktree {
    attemptId: string;
    planId: string;
    planName: string;
    path: string;
    branch: string;
    baseCommit: string;
    sourceCommit: string;
    sourceRef: string;
    sourceKind: "recorded" | "rescue";
}

export interface RecordedWorktreeReattachment {
    token: string;
    sourceCommit: string;
    sourceRef: string;
    sourceKind: ReattachWorktree["sourceKind"];
    checkoutId?: string;
}

const executionStatuses = new Set(["in_progress", "failed", "implemented", "validated_ci", "reviewed", "validated"]);
const commitPattern = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;

/** The retained host found the rescue source; Runtime verifies it and owns the reattachment. */
export async function recoverDetachedCheckout(checkout: ProjectIdentity, request: ReattachWorktree) {
    const binding = bindWorktree(checkout, request.attemptId);
    return await binding.mutate(async (root) => {
        let entry = await readBoundEntry(root, binding);
        if (
            entry.planId !== request.planId ||
            entry.planName !== request.planName ||
            entry.path !== request.path ||
            entry.branch !== request.branch ||
            entry.baseCommit !== request.baseCommit ||
            entry.creationContext ||
            entry.publication ||
            entry.integration ||
            entry.replacement ||
            entry.status === "abandoned"
        )
            throw new Error("The worktree attempt changed before reattachment.");
        if (!entry.reattachment) {
            if (await pathExists(entry.path)) throw new Error("The original worktree path already exists.");
            const { sourceCommit, sourceRef, sourceKind } = request;
            await verifyRescueSource(root, entry, { sourceCommit, sourceKind });
            if (
                !/^refs\/(?:heads|remotes)\//.test(sourceRef) ||
                (await git(root, ["rev-parse", "--verify", "--end-of-options", `${sourceRef}^{commit}`])).trimEnd() !==
                    sourceCommit
            )
                throw new Error("The rescue branch changed before reattachment.");
            if (sourceKind === "recorded" && sourceRef !== `refs/heads/${entry.branch}`)
                throw new Error("The recovered commit does not belong to the recorded worktree branch.");
            entry = (await updateEntry(root, entry.id, {
                reattachment: { token: crypto.randomUUID(), sourceCommit, sourceRef, sourceKind },
            }))!;
        } else if (entry.reattachment.sourceCommit !== request.sourceCommit) {
            throw new Error("A different worktree reattachment is already in progress.");
        }
        return snapshot(await finishWorktreeReattachment(root, entry));
    });
}

export async function finishWorktreeReattachment(root: string, entry: WorktreeRegistryEntry) {
    const operation = entry.reattachment;
    if (!operation) throw new Error("The worktree reattachment reservation is missing.");
    await verifyRescueSource(root, entry, operation);
    const reason = `RunWield reattach ${operation.token}`;
    if (!(await pathExists(entry.path))) {
        if (operation.checkoutId) throw new Error("The already recovered checkout has disappeared.");
        const ref = `refs/heads/${entry.branch}`;
        const attached = (await listGitWorktreeLocations(root)).filter(({ branch }) => branch === entry.branch);
        if (attached.some(({ path }) => path !== entry.path))
            throw new Error("Git has attached the execution branch to another checkout.");
        const observed = await gitResult(root, ["rev-parse", "--verify", "--end-of-options", ref]);
        if (observed.code && operation.sourceKind === "rescue") {
            await git(root, ["branch", "--", entry.branch, operation.sourceCommit]);
        } else if (observed.code || observed.stdout.trimEnd() !== operation.sourceCommit) {
            throw new Error("The recorded worktree branch changed before reattachment.");
        }
        await git(root, [
            "worktree",
            "add",
            ...(attached.length ? ["--force"] : []),
            "--lock",
            "--reason",
            reason,
            entry.path,
            entry.branch,
        ]);
    }

    const attached = await requireWorktreeAttachment(root, { ...entry, checkoutId: operation.checkoutId }, reason);
    if (!operation.checkoutId && attached.headCommit !== operation.sourceCommit)
        throw new Error("The recovered worktree no longer has the saved execution commit.");
    const gitDirectory = (await git(attached.path, ["rev-parse", "--absolute-git-dir"])).trimEnd();
    const lockReason = await readFile(join(gitDirectory, "locked"), "utf8").catch((error) => {
        if (error instanceof Error && "code" in error && error.code === "ENOENT") return "";
        throw error;
    });
    if (!operation.checkoutId) {
        if (lockReason.trimEnd() !== reason)
            throw new Error("The restored checkout does not carry this reattachment reservation.");
        const admission = await projects.checkout.admit(attached.path);
        if (admission.kind !== "existing") throw new Error("The restored worktree checkout could not be admitted.");
        entry = await bindReattachedCheckout(root, entry, admission.identity.checkoutId);
    }
    if (lockReason.trimEnd() === reason) await git(root, ["worktree", "unlock", attached.path]);
    return (await updateEntry(root, entry.id, { reattachment: undefined }))!;
}

async function verifyRescueSource(
    root: string,
    entry: WorktreeRegistryEntry,
    source: Pick<RecordedWorktreeReattachment, "sourceCommit" | "sourceKind">,
) {
    if (
        !entry.planId ||
        !commitPattern.test(source.sourceCommit) ||
        !commitPattern.test(entry.baseCommit) ||
        entry.planName
            .split("/")
            .some((part) => !part || part === "." || part === ".." || part.includes("\\") || part.includes("\0"))
    )
        throw new Error("Reattachment requires the saved Plan and Git commit identities.");
    const relativePath = `docs/plans/${entry.planName}.md`;
    const mode = await git(root, ["--literal-pathspecs", "ls-tree", source.sourceCommit, "--", relativePath]);
    if (!/^100[0-7]{3} blob /.test(mode))
        throw new Error("The rescue commit does not contain a regular Plan document.");
    const saved = parseRetainedPlanDocument(await git(root, ["show", `${source.sourceCommit}:${relativePath}`]));
    if (
        saved?.planId !== entry.planId ||
        (saved.worktreeId && saved.worktreeId !== entry.id) ||
        (saved.worktreeBranch && saved.worktreeBranch !== entry.branch) ||
        (saved.worktreeBaseCommit && saved.worktreeBaseCommit !== entry.baseCommit) ||
        (source.sourceKind === "rescue" && !executionStatuses.has(saved.status ?? "")) ||
        (await gitResult(root, ["merge-base", "--is-ancestor", entry.baseCommit, source.sourceCommit])).code
    )
        throw new Error("The rescue commit does not prove this Plan attempt and its recorded base.");
}

async function pathExists(path: string) {
    try {
        await lstat(path);
        return true;
    } catch (error) {
        if (error instanceof Error && "code" in error && error.code === "ENOENT") return false;
        throw error;
    }
}
