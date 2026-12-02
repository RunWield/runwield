import { isRunWieldWorktreeBranch } from "./legacy-paths.ts";
import {
    readRetainedPlanDocument,
    readRetainedControllerBinding,
    findRetainedExecutionPlans,
} from "@runwield/plan-storage-format/retained-execution";
import { lstat } from "node:fs/promises";
import { isSameFilesystemPath } from "./git-worktree-driver.ts";
import {
    activeRegistryLayout,
    findById,
    reconcileEntryGitLocation,
    restoreEntryFromPlanEvidence,
    reconcileEntryIdentity,
    listEntries,
} from "./registry-driver.ts";
import { isNonterminalWorktreeStatus, type WorktreeRegistryEntry } from "./registry-inspection.ts";
import {
    git,
    inspectEntryGit,
    listGitWorktreeLocations,
    snapshot,
    type WorktreeBinding,
    type WorktreeSnapshot,
} from "./worktree-binding.ts";
import { finishReservedCreation } from "./worktree-preparation.ts";
import { finishWorktreeReattachment } from "./worktree-reattach.ts";
import { recoverCheckpoints } from "./worktree-checkpoint.ts";

export type WorktreeRecoveryResult =
    | { kind: "recovered" | "unchanged"; worktree: WorktreeSnapshot }
    | { kind: "missing" }
    | { kind: "blocked"; reason: string };

export async function recoverWorktree(binding: WorktreeBinding): Promise<WorktreeRecoveryResult> {
    return await binding.mutate(async (root) => {
        try {
            const entry = await findById(root, binding.attemptId);
            if (!entry) return await restoreLegacyWorktree(root, binding.attemptId);
            if (entry.creationContext)
                return { kind: "recovered", worktree: snapshot(await finishReservedCreation(root, entry)) };
            if (entry.reattachment)
                return { kind: "recovered", worktree: snapshot(await finishWorktreeReattachment(root, entry)) };

            let recovered = await recoverRegistration(root, entry);
            const attached = await inspectEntryGit(root, recovered);
            if (attached.kind !== "attached")
                return {
                    kind: "blocked",
                    reason: attached.kind === "unattached" ? attached.reason : "The worktree is missing.",
                };
            const checkpoints = await recoverCheckpoints(root, recovered, attached.headCommit);
            const changed = checkpoints || recovered !== entry;
            if (checkpoints) recovered = (await findById(root, entry.id))!;
            return { kind: changed ? "recovered" : "unchanged", worktree: snapshot(recovered) };
        } catch (error) {
            return { kind: "blocked", reason: error instanceof Error ? error.message : String(error) };
        }
    });
}

async function recoverRegistration(root: string, entry: WorktreeRegistryEntry): Promise<WorktreeRegistryEntry> {
    let path = entry.path;
    if (!(await pathInfo(path))) {
        const candidates = (await listGitWorktreeLocations(root)).filter(({ branch }) => branch === entry.branch);
        if (candidates.length !== 1) return entry;
        path = candidates[0].path;
    }
    if (path === entry.path && entry.planId) return entry;
    const attachment = await inspectEntryGit(root, { ...entry, path });
    if (attachment.kind !== "attached") return entry;
    const evidence = await readRetainedPlanDocument(path, entry.planName);
    if (
        !evidence ||
        (evidence.worktreeId && evidence.worktreeId !== entry.id) ||
        (evidence.planId && entry.planId && evidence.planId !== entry.planId) ||
        (evidence.worktreeBranch && evidence.worktreeBranch !== entry.branch) ||
        (evidence.worktreeBaseCommit && evidence.worktreeBaseCommit !== entry.baseCommit)
    )
        throw new Error("The checkout does not contain matching Plan evidence for this attempt.");
    if (!evidence.planId || !evidence.worktreeId) {
        // Older checkout documents can omit execution fields. The stable registry
        // entry, matching primary document, and unique Git attachment must agree.
        const layout = activeRegistryLayout(root);
        const planId = entry.planId;
        if (!layout || !planId) throw new Error("The checkout does not identify its Plan attempt.");
        const primary = await readRetainedPlanDocument(layout.primary.checkoutRoot, entry.planName);
        const controller = await readRetainedControllerBinding(
            layout.primary.controllerPlansDir,
            planId,
            entry.planName,
        );
        if (primary?.planId !== planId || primary.body.trim() !== evidence.body.trim())
            throw new Error("The moved checkout does not contain the matching retained Plan document.");
        if (
            (primary.worktreeId && primary.worktreeId !== entry.id) ||
            (controller?.worktreeId && controller.worktreeId !== entry.id) ||
            (controller?.worktreeBranch && controller.worktreeBranch !== entry.branch) ||
            (controller?.worktreeBaseCommit && controller.worktreeBaseCommit !== entry.baseCommit)
        )
            throw new Error("The retained Plan controller does not identify the recorded execution attempt.");
    }
    if (!entry.planId && evidence.planId) {
        const competing = (await listEntries(root)).some(
            (candidate) =>
                candidate.id !== entry.id &&
                candidate.planId === evidence.planId &&
                isNonterminalWorktreeStatus(candidate.status),
        );
        if (competing) throw new Error("More than one unfinished attempt claims this Plan.");
        entry = await reconcileEntryIdentity(root, entry.id, {
            planId: evidence.planId,
            checkoutId: attachment.checkoutId ?? undefined,
        });
    }
    if (path !== entry.path) entry = await reconcileEntryGitLocation(root, entry.id, { path, branch: entry.branch });
    return entry;
}

async function pathInfo(path: string) {
    try {
        return await lstat(path);
    } catch (error) {
        if (error instanceof Error && "code" in error && (error.code === "ENOENT" || error.code === "ENOTDIR"))
            return null;
        throw error;
    }
}

async function restoreLegacyWorktree(root: string, attemptId: string): Promise<WorktreeRecoveryResult> {
    const candidates = [];
    for (const { path, branch } of await listGitWorktreeLocations(root)) {
        if (!isRunWieldWorktreeBranch(branch) || !(await pathInfo(path))?.isDirectory()) continue;
        for (const found of await findRetainedExecutionPlans(path, attemptId))
            candidates.push({ ...found, path, branch });
    }
    if (!candidates.length) return { kind: "missing" };
    if (candidates.length > 1)
        return { kind: "blocked", reason: "More than one saved Plan claims this legacy worktree attempt." };
    const [{ plan, name, path, branch }] = candidates;
    if (plan.worktreeBranch !== branch || !plan.worktreeBaseBranch || !plan.worktreeBaseCommit)
        return { kind: "blocked", reason: "The saved Plan does not identify the legacy worktree branch and base." };
    if (plan.worktreePath && !(await isSameFilesystemPath(plan.worktreePath, path)))
        return { kind: "blocked", reason: "The saved Plan names a different legacy worktree path." };
    const entry: WorktreeRegistryEntry = {
        id: attemptId,
        planId: plan.planId,
        planName: name,
        baseBranch: plan.worktreeBaseBranch,
        baseRef: `refs/heads/${plan.worktreeBaseBranch}`,
        baseCommit: plan.worktreeBaseCommit,
        branch,
        path,
        status: plan.worktreeStatus ?? "completed",
        createdAt: "",
        updatedAt: "",
    };
    const attached = await inspectEntryGit(root, entry);
    if (attached.kind !== "attached")
        return {
            kind: "blocked",
            reason: attached.kind === "unattached" ? attached.reason : "The legacy worktree is missing.",
        };
    if (
        plan.executionBaselineTree &&
        (await git(root, ["cat-file", "-t", plan.executionBaselineTree])).trimEnd() !== "tree"
    )
        return { kind: "blocked", reason: "The legacy execution baseline does not identify a Git tree." };
    const restored = await restoreEntryFromPlanEvidence(root, {
        ...entry,
        planId: plan.planId,
        baseTree: attached.baseTree,
        executionBaselineTree: plan.executionBaselineTree,
    });
    return restored.restored && restored.entry
        ? { kind: "recovered", worktree: snapshot(restored.entry) }
        : { kind: "blocked", reason: restored.reason ?? "The legacy worktree could not be restored." };
}
