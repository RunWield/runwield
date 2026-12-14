import { realpath } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { runGitResult } from "./git-worktree-driver.ts";
import type { WorktreeRegistryEntry } from "./registry-inspection.ts";
import { inspectCheckoutWorktreeRegistry } from "./retained-worktrees.ts";
import {
    findInspectedEntry,
    git,
    inspectAttachedWorktreeHead,
    snapshot,
    type WorktreeSnapshot,
} from "./worktree-binding.ts";
import { worktreePathExists } from "./worktree-cleanup.ts";
import { assertRecordedReplacementIdentity, type WorktreeReplacementIdentity } from "./worktree-recreate.ts";

/** Recorded path and branch of the checkout removed by recovery. */
export type RecoveryCheckout = Pick<WorktreeRegistryEntry, "path" | "branch">;

/** Saved worktree ID and Git baseline for an explicitly recreated attempt. */
export interface ReplacementCheckout extends RecoveryCheckout {
    id: string;
    planId: string;
    baseCommit: string;
    baseBranch: string;
    original: RecoveryCheckout & Pick<WorktreeRegistryEntry, "planName">;
}

/** Original attempt and recorded baseline retained in the Plan's recreation journal. */
export type RecreationDiscard = Pick<WorktreeRegistryEntry, "id" | "planId" | "planName" | "path" | "branch"> &
    Partial<Pick<WorktreeRegistryEntry, "baseCommit" | "baseBranch">>;

/** Prove the retired registry row and its replacement identity wherever the host recorded them. */
async function proveRecreationDiscard(
    cwd: string,
    expected: RecreationDiscard,
    replacement: WorktreeReplacementIdentity,
    retained: boolean,
): Promise<void> {
    const original = findInspectedEntry(await inspectCheckoutWorktreeRegistry(cwd), expected.id);
    if (
        original
            ? original.planId !== expected.planId ||
              original.planName !== expected.planName ||
              original.status !== "abandoned" ||
              original.path !== expected.path ||
              original.branch !== expected.branch ||
              original.baseCommit !== expected.baseCommit ||
              (expected.baseBranch !== undefined && original.baseBranch !== expected.baseBranch)
            : retained
    )
        throw new Error("The original execution is not proven abandoned.");
    if (original?.replacement) {
        assertRecordedReplacementIdentity(original.replacement, replacement);
        if (
            original.replacement.retiredBranch !== undefined &&
            original.replacement.retiredBranch !== (retained ? "retained" : "removed")
        )
            throw new Error("The recorded replacement disagrees with the discarded execution branch.");
    }
    await proveRetiredExecution(cwd, expected, retained);
}

/** The verified registry snapshot and stable Plan ID for a settled replacement. */
export type VerifiedReplacementCheckout = Omit<WorktreeSnapshot, "publication"> & { planId: string };

async function gitWorktreeRecords(cwd: string) {
    const output = await git(cwd, ["worktree", "list", "--porcelain", "-z"]);
    return output
        .split("\0\0")
        .filter(Boolean)
        .map((record) => record.split("\0"));
}

function branchRef(entry: RecoveryCheckout): string {
    return `refs/heads/${entry.branch}`;
}

/** The old checkout is gone. A preserved rescue branch must still be reachable by its recorded ref. */
async function proveRetiredExecution(cwd: string, entry: RecoveryCheckout, retained: boolean) {
    if (await worktreePathExists(entry.path)) throw new Error("Discarded execution path still exists.");
    const ref = branchRef(entry);
    await git(cwd, ["check-ref-format", ref]);
    const refs = await git(cwd, ["for-each-ref", "--format=%(refname)", ref]);
    if (refs.split("\n").includes(ref) !== retained) throw new Error("Discarded execution branch state changed.");
    const realParent = await realpath(dirname(entry.path)).catch((error) => {
        if (error instanceof Error && "code" in error && error.code === "ENOENT") return dirname(entry.path);
        throw error;
    });
    const canonicalPath = join(realParent, basename(entry.path));
    const worktrees = await gitWorktreeRecords(cwd);
    if (
        worktrees.some(
            (record) =>
                record.includes(`worktree ${entry.path}`) ||
                record.includes(`worktree ${canonicalPath}`) ||
                record.includes(`branch ${ref}`),
        )
    )
        throw new Error("Discarded Git registration is not proven absent.");
}

/** Prove a settled registry entry is the fresh, attached checkout of this repository at the recorded base. */
async function proveRecreatedExecution(
    cwd: string,
    expected: ReplacementCheckout,
): Promise<VerifiedReplacementCheckout> {
    const { original } = expected;
    const entry = findInspectedEntry(await inspectCheckoutWorktreeRegistry(cwd), expected.id);
    if (!entry || entry.path !== expected.path || entry.branch !== expected.branch)
        throw new Error("The replacement execution differs from the host journal.");
    if (
        entry.id !== expected.id ||
        entry.planId !== expected.planId ||
        entry.planName !== original.planName ||
        entry.path === original.path ||
        entry.branch === original.branch ||
        entry.baseCommit !== expected.baseCommit ||
        entry.baseBranch !== expected.baseBranch ||
        entry.status !== "active" ||
        entry.creationContext
    )
        throw new Error("The replacement execution registry does not prove a fresh checkout.");
    const attachment = await inspectAttachedWorktreeHead(cwd, entry);
    if (attachment.kind !== "attached" || attachment.headCommit !== expected.baseCommit)
        throw new Error("The replacement is not attached to its recorded execution branch and baseline.");
    const checkout = attachment.path;
    const ref = branchRef(entry);
    const [records, tree] = await Promise.all([gitWorktreeRecords(cwd), git(entry.path, ["rev-parse", "HEAD^{tree}"])]);
    const registered = records.filter(
        (record) => record.includes(`worktree ${checkout}`) || record.includes(`branch ${ref}`),
    );
    if (
        registered.length !== 1 ||
        !registered[0].includes(`worktree ${checkout}`) ||
        !registered[0].includes(`branch ${ref}`) ||
        !registered[0].includes(`HEAD ${expected.baseCommit}`) ||
        registered[0].some((line) => line === "bare" || line.startsWith("prunable")) ||
        tree.trim() !== entry.baseTree
    )
        throw new Error("The replacement is not attached to its recorded execution branch and baseline.");
    const { publication: _publication, ...verified } = snapshot(entry);
    return { ...verified, planId: expected.planId };
}

/** Require Git itself to report a non-repository directory. */
async function proveNonGit(cwd: string): Promise<void> {
    const result = await runGitResult(cwd, ["rev-parse", "--is-inside-work-tree"]);
    if (result.code === 0 || !result.stderr.includes("not a git repository"))
        throw new Error("Execution directory is not a proven non-Git project.");
}

/** Read Git and filesystem evidence without changing a checkout or a branch. */
export const recoveryCheckoutEvidence = {
    proveRetired: proveRetiredExecution,
    proveRecreationDiscard,
    proveReplacement: proveRecreatedExecution,
    proveNonGit,
};
