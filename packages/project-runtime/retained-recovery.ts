import { projects, ProjectIdentityEntryRequired } from "@runwield/projects";
import { normalizePlanId } from "@runwield/plan-storage-format";
import { isAbsolute } from "node:path";
import { isRunWieldWorktreeBranch } from "./legacy-paths.ts";
import { isSameFilesystemPath, runGit, runGitResult, validateWorktreeDiscard } from "./git-worktree-driver.ts";
import { addEntry, findById, listEntries, updateEntry } from "./registry-driver.ts";
import { isNonterminalWorktreeStatus, type WorktreeRegistryEntry } from "./registry-inspection.ts";
import { bindWorktree, inspectEntryGit, snapshot } from "./worktree-binding.ts";
import { discardConfirmedWorktree, worktreePathExists, type WorktreeCleanupResult } from "./worktree-cleanup.ts";

export interface RetainedWorktreeReference {
    id?: string;
    planId: string;
    planName: string;
    path: string;
    branch: string;
    baseBranch: string;
    baseCommit?: string;
    baseRef?: string;
    baseTree?: string;
    executionBaselineTree?: string;
}

type RecoveredStatus = "active" | "execution_failed" | "completed" | "abandoned";

async function bindRetainedRecovery(cwd: string, id: string) {
    const admission = await projects.checkout.admit(cwd);
    if (admission.kind !== "existing") throw new ProjectIdentityEntryRequired(admission);
    return bindWorktree(admission.identity, id);
}

async function resolveLegacyEntry(
    root: string,
    evidence: RetainedWorktreeReference,
    id: string,
    status: RecoveredStatus,
    allowMissingPath: boolean,
): Promise<WorktreeRegistryEntry> {
    const planId = normalizePlanId(evidence.planId);
    if (!planId || !evidence.planName || !isAbsolute(evidence.path) || !isRunWieldWorktreeBranch(evidence.branch))
        throw new Error("The retained Plan does not identify a RunWield worktree.");
    const targetRef = evidence.baseBranch === "HEAD" ? "HEAD" : `refs/heads/${evidence.baseBranch}`;
    if (targetRef !== "HEAD") await runGit(root, ["check-ref-format", targetRef]);
    await validateWorktreeDiscard({ projectRoot: root, ...evidence });
    const expected = await listEntries(root);
    for (const entry of expected) {
        if (
            entry.id === id ||
            entry.branch === evidence.branch ||
            (await isSameFilesystemPath(entry.path, evidence.path)) ||
            (entry.planId === planId && isNonterminalWorktreeStatus(entry.status))
        )
            throw new Error("Another worktree reservation claims this Plan, path, or branch.");
    }

    const exists = await worktreePathExists(evidence.path);
    if (!exists && !allowMissingPath) throw new Error("The retained Plan checkout is missing.");
    const branchRef = `refs/heads/${evidence.branch}`;
    const head = await runGitResult(root, ["rev-parse", "--verify", branchRef]);
    const baseCommit =
        evidence.baseCommit ||
        (head.code === 0 ? (await runGit(root, ["merge-base", targetRef, branchRef])).trim() : undefined);
    if (!baseCommit || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(baseCommit))
        throw new Error("The retained Plan does not identify the original base commit.");
    const baseTree = (await runGit(root, ["rev-parse", "--verify", `${baseCommit}^{tree}`])).trim();
    if (evidence.baseTree && baseTree !== evidence.baseTree)
        throw new Error("The retained Plan's recorded base tree changed.");
    if (
        head.code === 0 &&
        (await runGitResult(root, ["merge-base", "--is-ancestor", baseCommit, branchRef])).code !== 0
    )
        throw new Error("The retained branch does not contain the recorded base.");
    if (evidence.executionBaselineTree) {
        const baseline = await runGit(root, ["cat-file", "-t", evidence.executionBaselineTree]);
        if (baseline.trim() !== "tree") throw new Error("The retained execution baseline is not a Git tree.");
    }

    const now = new Date().toISOString();
    const entry: WorktreeRegistryEntry = {
        id,
        planId,
        planName: evidence.planName,
        status,
        path: evidence.path,
        branch: evidence.branch,
        baseBranch: evidence.baseBranch,
        baseRef: evidence.baseRef || targetRef,
        baseCommit,
        baseTree,
        executionBaselineTree: evidence.executionBaselineTree,
        createdAt: now,
        updatedAt: now,
    };
    if (exists) {
        const git = await inspectEntryGit(root, entry);
        if (git.kind !== "attached")
            throw new Error(git.kind === "unattached" ? git.reason : "The retained worktree is missing.");
        if (git.checkoutId) entry.checkoutId = git.checkoutId;
    }
    return entry;
}

/** Admit only the reservation attested by the retained Plan and this repository's Git state. */
export async function restoreRetainedCheckout(
    cwd: string,
    evidence: RetainedWorktreeReference & { id: string },
    status: RecoveredStatus,
    purpose: "resume" | "recreate" | "retain",
) {
    const binding = await bindRetainedRecovery(cwd, evidence.id);
    return await binding.mutate(async (root) => {
        const existing = await findById(root, evidence.id);
        if (existing) {
            if (
                existing.planId !== evidence.planId ||
                existing.planName !== evidence.planName ||
                existing.branch !== evidence.branch ||
                !(await isSameFilesystemPath(existing.path, evidence.path)) ||
                (evidence.baseCommit && existing.baseCommit !== evidence.baseCommit)
            )
                throw new Error("The retained Plan no longer matches its worktree reservation.");
            return { restored: false, entry: snapshot(existing) };
        }
        if (purpose === "recreate" && !evidence.baseCommit)
            throw new Error("Recreation requires the original recorded base commit.");
        const entry = await resolveLegacyEntry(root, evidence, evidence.id, status, purpose === "recreate");
        return { restored: true, entry: snapshot(await addEntry(root, entry)) };
    });
}

/** Remove only the legacy attachment confirmed by the Plan owner. */
export async function cleanupRetainedCheckout(
    cwd: string,
    evidence: RetainedWorktreeReference,
    decision: { kind: "abandonment" } | { kind: "user_verified"; acceptedRevision: string },
): Promise<WorktreeCleanupResult> {
    if (decision.kind === "user_verified" && !decision.acceptedRevision)
        throw new Error("The retained User Verified Plan does not have a saved revision.");
    const id = evidence.id || "retained-" + crypto.randomUUID();
    const binding = await bindRetainedRecovery(cwd, id);
    return await binding.mutate(async (root) => {
        if (!(await worktreePathExists(evidence.path))) {
            await validateWorktreeDiscard({ projectRoot: root, ...evidence });
            const branch = await runGitResult(root, [
                "show-ref",
                "--verify",
                "--quiet",
                `refs/heads/${evidence.branch}`,
            ]);
            if (branch.code === 1)
                return {
                    worktree: "removed",
                    branch: "removed",
                    details: ["The recorded worktree and branch are gone."],
                };
            if (branch.code !== 0)
                throw new Error(branch.stderr.trim() || "Git could not inspect the retained branch.");
        }
        const entry = await resolveLegacyEntry(root, evidence, id, "abandoned", true);
        // An inferred base can identify the old checkout; only a recorded base
        // can prove that an unmerged branch never moved.
        const cleaned = await discardConfirmedWorktree(root, entry, { noWorkBase: evidence.baseCommit || null });
        if (
            cleaned.worktree === "removed" &&
            cleaned.branch === "retained" &&
            evidence.id &&
            decision.kind === "abandonment"
        )
            await addEntry(root, { ...entry, checkoutId: undefined });
        return cleaned;
    });
}

export interface LostWorktreeRetirement {
    id: string;
    planId: string;
    previousStatus: WorktreeRegistryEntry["status"];
    updatedAt: string;
}

/** Retire bookkeeping for a confirmed lost checkout without touching Git. */
export async function retireLostCheckout(
    cwd: string,
    evidence: { id: string; planId: string; planName: string },
): Promise<LostWorktreeRetirement | null> {
    const binding = await bindRetainedRecovery(cwd, evidence.id);
    return await binding.mutate(async (root) => {
        const entry = await findById(root, evidence.id);
        if (!entry || entry.status === "abandoned") return null;
        if (entry.planId !== evidence.planId || entry.planName !== evidence.planName || entry.publication)
            throw new Error("The lost checkout no longer matches the Plan recovery evidence.");
        await validateWorktreeDiscard({ projectRoot: root, ...entry });
        const branch = await runGitResult(root, ["show-ref", "--verify", "--quiet", `refs/heads/${entry.branch}`]);
        if (branch.code !== 1 || (await worktreePathExists(entry.path)))
            throw new Error("The checkout or branch is still present.");
        const retired = await updateEntry(root, evidence.id, { status: "abandoned" });
        if (!retired) throw new Error("The lost worktree could not be retired.");
        return { id: retired.id, planId: evidence.planId, previousStatus: entry.status, updatedAt: retired.updatedAt };
    });
}

export async function restoreLostCheckoutRetirement(cwd: string, retirement: LostWorktreeRetirement): Promise<void> {
    const binding = await bindRetainedRecovery(cwd, retirement.id);
    await binding.mutate(async (root) => {
        const entry = await findById(root, retirement.id);
        if (
            !entry ||
            entry.planId !== retirement.planId ||
            entry.status !== "abandoned" ||
            entry.updatedAt !== retirement.updatedAt ||
            entry.publication ||
            entry.userVerifiedRevision ||
            entry.replacement
        )
            throw new Error("The worktree changed after retirement; its newer record was kept.");
        await updateEntry(root, entry.id, { status: retirement.previousStatus });
    });
}
