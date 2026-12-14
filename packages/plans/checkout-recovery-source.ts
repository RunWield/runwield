import { checkoutPlanDocuments } from "./checkout-plan-documents.ts";
import type { PublicationAttempt } from "@runwield/workflow-publication-format";
import { findExistingProjectPath } from "@runwield/project-runtime/checkout";
import { captureForegroundProcess } from "@runwield/resources/process";
import { type PlanFrontMatter } from "./index.ts";

import { slugify } from "@runwield/project-runtime/retained-worktree-git";
import { WORKTREE_BRANCH_PREFIX } from "@runwield/project-runtime/legacy-paths";
import { readPublicationRegistryEntry } from "@runwield/project-runtime/publication-registry";
import { readLegacyActiveCheckoutWorktree } from "@runwield/project-runtime/retained-worktrees";
export interface PlanRecoveryIdentity {
    planName: string;
    attrs: PlanFrontMatter;
    revision?: string;
}
export interface RecoveryWorktreeContext {
    id?: string;
    path?: string;
    branch?: string;
    baseBranch?: string;
    status?: string;
    baseRef?: string;
    baseCommit?: string;
    baseTree?: string;
    executionBaselineTree?: string;
    publication?: PublicationAttempt;
}
interface AttachedWorktreeRecord {
    path: string;
    branch: string;
}

async function listAttachedWorktrees(projectRoot: string): Promise<AttachedWorktreeRecord[]> {
    const command = captureForegroundProcess("git", { args: ["worktree", "list", "--porcelain"], cwd: projectRoot });
    const output = await command;
    if (output.code !== 0) return [];
    return new TextDecoder()
        .decode(output.stdout)
        .trim()
        .split("\n\n")
        .filter(Boolean)
        .map((block) => {
            const lines = block.split("\n");
            return {
                path:
                    lines
                        .find((line) => line.startsWith("worktree "))
                        ?.slice("worktree ".length)
                        .trim() || "",
                branch:
                    lines
                        .find((line) => line.startsWith("branch "))
                        ?.slice("branch ".length)
                        .trim() || "",
            };
        })
        .filter((record) => Boolean(record.path && record.branch));
}

async function discoverAttachedPlanWorktree(
    projectRoot: string,
    plan: PlanRecoveryIdentity,
): Promise<RecoveryWorktreeContext | null> {
    const projectPath = await findExistingProjectPath(projectRoot);
    const matches: RecoveryWorktreeContext[] = [];
    // Execution branches are created only as `worktree/<plan-slug>-<attempt-id>`, a
    // prefix target branches may not use, and attempt IDs contain no dash. A child
    // Plan's slug extends its Epic's with another dash, so only this Plan's own
    // attempts can match; reading every other checkout's Plan would cost a runtime
    // entry each.
    const executionBranchPrefix = `refs/heads/${WORKTREE_BRANCH_PREFIX}${slugify(plan.planName)}-`;
    const isOwnExecutionBranch = (branch: string) =>
        branch.startsWith(executionBranchPrefix) && !branch.slice(executionBranchPrefix.length).includes("-");
    for (const record of await listAttachedWorktrees(projectRoot)) {
        if (!isOwnExecutionBranch(record.branch)) continue;
        const recordPath = await findExistingProjectPath(record.path);
        if (!recordPath || recordPath === projectPath) continue;
        const executionPlan = await checkoutPlanDocuments
            .open(record.path)
            .load(plan.planName)
            .catch(() => null);
        if (!executionPlan || executionPlan.attrs.executionMode !== "worktree") continue;
        const attrs = executionPlan.attrs;
        if (
            !attrs.planId ||
            !attrs.worktreeId ||
            !attrs.worktreePath ||
            !attrs.worktreeBranch ||
            !attrs.worktreeBaseBranch
        )
            continue;
        if (plan.attrs.planId && plan.attrs.planId !== attrs.planId) continue;
        if ((await findExistingProjectPath(attrs.worktreePath)) !== recordPath) continue;
        if (record.branch !== `refs/heads/${attrs.worktreeBranch}`) continue;
        if (!["in_progress", "failed", "implemented", "validated_ci", "reviewed", "validated"].includes(attrs.status))
            continue;
        matches.push({
            id: attrs.worktreeId,
            path: record.path,
            branch: attrs.worktreeBranch,
            baseBranch: attrs.worktreeBaseBranch,
            executionBaselineTree: attrs.executionBaselineTree || undefined,
            status: attrs.worktreeStatus || undefined,
        });
    }
    return matches.length === 1 ? matches[0] : null;
}

export async function resolveRecoveryWorktree(
    projectRoot: string,
    plan: PlanRecoveryIdentity,
): Promise<RecoveryWorktreeContext | null> {
    let entry = null;
    if (plan.attrs.worktreeId) entry = await readPublicationRegistryEntry(projectRoot, plan.attrs.worktreeId);
    if (!entry) entry = await readLegacyActiveCheckoutWorktree(projectRoot, plan.planName);
    if (!entry && !plan.attrs.worktreePath && !plan.attrs.worktreeBranch && !plan.attrs.worktreeId) {
        const discovered = await discoverAttachedPlanWorktree(projectRoot, plan);
        if (discovered) return discovered;
    }
    const path = entry?.path || plan.attrs.worktreePath || undefined;
    const branch = entry?.branch || plan.attrs.worktreeBranch || undefined;
    const id = entry?.id || plan.attrs.worktreeId || undefined;
    const recordedBaseBranch = entry?.baseBranch || plan.attrs.worktreeBaseBranch || undefined;
    const baseBranch = recordedBaseBranch === "HEAD" ? undefined : recordedBaseBranch;
    if (!path && !branch && !id) return null;
    return {
        id,
        path,
        branch,
        baseBranch,
        // Once execution starts, the registry records operational attempt state.
        // The primary-checkout Plan is intentionally immutable during publication,
        // so its older worktreeStatus must not hide a failed push or conflict.
        status: entry?.status || plan.attrs.worktreeStatus || undefined,
        baseRef: entry?.baseRef || plan.attrs.worktreeBaseCommit || undefined,
        baseCommit: entry?.baseCommit || plan.attrs.worktreeBaseCommit || undefined,
        baseTree: entry?.baseTree,
        executionBaselineTree: entry?.executionBaselineTree || plan.attrs.executionBaselineTree || undefined,
        publication: entry?.publication,
    };
}

/**
 * Refuse to detach a generation RunWield does not manage.
 *
 * Worktree metadata with a path or branch but no registry id is a worktree
 * nothing can abandon: there is no entry to mark. Detaching the Plan from it
 * anyway would strand a real working tree with no record pointing at it.
 *
 * @param {string} planName
 * @param {RecoveryWorktreeContext | null | undefined} priorWorktree
 */
export function assertRecoveryWorktreeIsManaged(
    planName: string,
    priorWorktree: RecoveryWorktreeContext | null | undefined,
): void {
    if (priorWorktree?.id) return;
    if (!priorWorktree?.path && !priorWorktree?.branch) return;
    throw new Error(
        `Cannot reopen ${planName} for review while recovery worktree metadata lacks a registry id. Resolve or abandon the recorded worktree (${
            priorWorktree.path || "unknown path"
        }, ${priorWorktree.branch || "unknown branch"}) before reopening review.`,
    );
}
