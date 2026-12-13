import { lstat } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { inspectCommitAtRef, inspectLocalBranch, inspectTargetCommit } from "@runwield/project-runtime/publication-git";
import { captureForegroundProcess } from "@runwield/resources/process";
import { effectiveDeliveryBranch } from "@runwield/workflow-publication-format";
import { getDeclaredPlanStatus, planDocumentMarkdown, type PlanFrontMatter } from "./format.ts";

/** Detect Git on disk so a missing/broken Git executable cannot imply non-Git completion. */
async function hasGitDirectory(projectRoot: string): Promise<boolean> {
    let directory = resolve(projectRoot);
    while (true) {
        try {
            await lstat(join(directory, ".git"));
            return true;
        } catch (error) {
            if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
        }
        const parent = dirname(directory);
        if (parent === directory) return false;
        directory = parent;
    }
}

/** A failed probe of an existing repository is not proof of a non-Git project. */
export async function isConfirmedNonGitProject(projectRoot: string): Promise<boolean> {
    if (await hasGitDirectory(projectRoot)) return false;
    const probe = await captureForegroundProcess("git", {
        cwd: projectRoot,
        args: ["rev-parse", "--is-inside-work-tree"],
        env: { LC_ALL: "C" },
    }).catch(() => null);
    return probe?.code === 128 && /^fatal: not a git repository\b/.test(new TextDecoder().decode(probe.stderr));
}

export interface RecordedPublicationClaim {
    targetBranch?: string;
    commit?: string;
}

/** Extract the target and exact candidate from current and retained Plan evidence. */
export function recordedPublicationClaim(
    attrs: Pick<PlanFrontMatter, "targetBranch" | "deliveryBranch" | "deliveryEvidence" | "validatedCommit">,
): RecordedPublicationClaim {
    const evidence = attrs.deliveryEvidence;
    const legacy = evidence?.mode === "worktree_merge" ? evidence : undefined;
    return {
        targetBranch: effectiveDeliveryBranch(attrs) || legacy?.targetBranch,
        commit: attrs.validatedCommit || legacy?.executionCommit,
    };
}

/** Keep the selected controller claim, with the saved document as legacy evidence. */
export function withRecordedPublicationEvidence(
    authored: PlanFrontMatter,
    effective: PlanFrontMatter,
): PlanFrontMatter {
    return { ...effective, deliveryEvidence: effective.deliveryEvidence ?? authored.deliveryEvidence };
}

/** The validation stamp and delivery record do not mark either claim as superseded. */
export function epicPublicationCommits(...sources: PlanFrontMatter[]): string[] {
    const commits = new Set<string>();
    for (const { validatedCommit, deliveryEvidence } of sources) {
        if (validatedCommit) commits.add(validatedCommit);
        if (deliveryEvidence?.mode === "worktree_merge" && deliveryEvidence.executionCommit)
            commits.add(deliveryEvidence.executionCommit);
    }
    return [...commits];
}

/** A declared commit must be contained. Exact historical bytes can prove unstamped delivery. */
export async function recordedPublicationAtCommit(
    projectRoot: string,
    target: string,
    attrs: PlanFrontMatter,
    committedCompletion: boolean,
    commits = epicPublicationCommits(attrs),
): Promise<boolean> {
    if (commits.length) {
        for (const commit of commits) {
            if ((await inspectCommitAtRef(projectRoot, target, commit)).kind !== "contained") return false;
        }
        return true;
    }
    return committedCompletion || attrs.deliveryEvidence?.mode === "non_git_in_place";
}

export interface RecordedPublicationResult {
    published: boolean;
    targetBranch?: string;
    unavailable?: boolean;
}

export interface PublicationPlanDocument {
    planName: string;
    markdown: string;
}

/**
 * Prove the terminal publication state that intentionally has no worktree record.
 *
 * Once Direct Delivery succeeds, RunWield removes the attempt from the worktree
 * registry. A verified Plan or a legacy validated document can retain publication
 * proof after controller removal; an effective reviewed state may still need Git reconciliation.
 */
export async function verifyRecordedPublication(
    projectRoot: string,
    attrs: PlanFrontMatter,
    document?: PublicationPlanDocument,
): Promise<RecordedPublicationResult> {
    if (!["reviewed", "validated", "verified", "user_verified"].includes(attrs.status || "")) {
        return { published: false };
    }
    if (!(await hasGitDirectory(projectRoot))) return { published: attrs.status !== "reviewed" };
    const { targetBranch, commit } = recordedPublicationClaim(attrs);
    if (!targetBranch) return { published: false };
    let unavailable = false;
    if (commit) {
        if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(commit)) return { published: false, targetBranch };
        const observation = await inspectTargetCommit(projectRoot, targetBranch, commit);
        if (observation.kind === "contained") return { published: true, targetBranch };
        unavailable = observation.kind === "unavailable";
        if (attrs.validatedCommit)
            return { published: false, targetBranch, ...(unavailable ? { unavailable: true } : {}) };
    }
    // Older published Plans predate the stamp. Exact committed document equality
    // proves their completion without inventing evidence or rewriting the Plan.
    if (
        document &&
        ["validated", "verified", "user_verified"].includes(getDeclaredPlanStatus(document.markdown) || "")
    ) {
        const branch = await inspectLocalBranch(projectRoot, targetBranch);
        if (branch.kind === "unavailable") return { published: false, targetBranch, unavailable: true };
        if (branch.kind === "present") {
            const path = `docs/plans/${document.planName}.md`;
            const git = (args: string[]) =>
                captureForegroundProcess("git", {
                    cwd: projectRoot,
                    env: { GIT_NO_LAZY_FETCH: "1", GIT_NO_REPLACE_OBJECTS: "1" },
                    args,
                }).catch(() => null);
            const saved = await git(["show", `${branch.commit}:${path}`]);
            if (!saved) return { published: false, targetBranch, unavailable: true };
            if (saved.code !== 0) {
                const entry = await git([
                    "--literal-pathspecs",
                    "ls-tree",
                    "--full-tree",
                    "--name-only",
                    "-z",
                    branch.commit,
                    "--",
                    path,
                ]);
                if (!entry || entry.code !== 0 || entry.stdout.length)
                    return { published: false, targetBranch, unavailable: true };
            } else if (
                planDocumentMarkdown(new TextDecoder().decode(saved.stdout)) === planDocumentMarkdown(document.markdown)
            ) {
                return { published: true, targetBranch };
            }
        }
    }
    return { published: false, targetBranch, ...(unavailable ? { unavailable: true } : {}) };
}
