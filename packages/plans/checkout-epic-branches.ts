import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { isGitRepository } from "@runwield/project-runtime/git-probe";
import { prepareTargetBranchRef, resolveTargetBranchName } from "@runwield/project-runtime/retained-worktree-git";
import { readCheckoutWorktrees } from "@runwield/project-runtime/retained-worktrees";
import { projects } from "@runwield/projects";
import { captureForegroundProcess } from "@runwield/resources/process";
import { listPlanExecutionDocuments } from "./checkout-execution.ts";
import { checkoutPlanDocuments } from "./checkout-plan-documents.ts";
import { ensurePlanIdentity } from "./checkout-plan-identity.ts";
import { checkoutPlanLocations } from "./checkout-plan-locations.ts";
import { checkoutPlanUpdates } from "./checkout-plan-updates.ts";
import { defaultEpicBranchName, epicTargetBranch, isProjectEpic, isSequenceEpic } from "./epic-branch.ts";
import { isPlannedChangeClassification, parsePlanFrontMatter } from "./format.ts";
import type { PlanListEntry } from "./project-plan-catalog.ts";

/** Child statuses that mean no execution has started, so the Epic can still adopt a branch. */
const UNSTARTED_CHILD_STATUSES = new Set(["draft", "approved", "ready_for_work"]);

/** Why a checkout has no Epic branch to prepare. */
export type CheckoutEpicBranchUnavailableReason =
    "not_git" | "not_epic" | "missing" | "started_without_branch" | "sequence_without_branch" | "branch_unavailable";

/** An Epic branch is unavailable, or ready for child work. */
export type CheckoutEpicBranchResult = CheckoutEpicBranchUnavailable | CheckoutEpicBranchReady;

/** The operation did not prepare an Epic branch. */
export interface CheckoutEpicBranchUnavailable {
    /** Identifies an unavailable branch. */
    kind: "none";
    /** The reason no Epic branch was prepared. */
    reason: CheckoutEpicBranchUnavailableReason;
    /** The Git failure message if an unnamed default branch could not be created. */
    error?: string;
}

/** The operation prepared an Epic branch for child work. */
export interface CheckoutEpicBranchReady {
    /** Identifies a ready branch. */
    kind: "ready";
    /** The Epic's target branch. */
    branch: string;
    /** Whether this call created the branch. */
    created: boolean;
    /** Names of the child drafts added to the branch during this call. */
    seededChildren: string[];
}

/** Select when the checkout workflow is preparing the branch. */
export interface CheckoutEpicBranchOptions {
    /** Child planning leaves drafts on an existing branch as saved. */
    forChildPlanning?: boolean;
}

interface GitResult {
    success: boolean;
    stdout: string;
    stderr: string;
}

async function runGitResult(cwd: string, args: string[], env?: Record<string, string>): Promise<GitResult> {
    const output = await captureForegroundProcess("git", { cwd, args, env });
    return {
        success: output.success,
        stdout: new TextDecoder().decode(output.stdout),
        stderr: new TextDecoder().decode(output.stderr),
    };
}

async function runGit(cwd: string, args: string[], env?: Record<string, string>): Promise<string> {
    const result = await runGitResult(cwd, args, env);
    if (!result.success) throw new Error(`git ${args.join(" ")} failed: ${result.stderr || result.stdout}`.trim());
    return result.stdout;
}

/**
 * Check the supplied children for execution status, delivery evidence, or a registered attempt.
 * Legacy preparation supplies local children with no registered execution document.
 */
async function canAdoptEpicBranch(primaryRoot: string, children: readonly PlanListEntry[]): Promise<boolean> {
    if (children.some((child) => !UNSTARTED_CHILD_STATUSES.has(child.attrs.status) || child.attrs.deliveryEvidence)) {
        return false;
    }
    const childIds = new Set(children.map((child) => child.attrs.planId).filter(Boolean));
    const attempts = await readCheckoutWorktrees(primaryRoot);
    return !attempts.some((entry) => entry.planId && childIds.has(entry.planId));
}

/** Record the default branch on the Epic and eligible local children. */
async function adoptDefaultEpicBranch(
    documentRoot: string,
    epicPlanName: string,
    branch: string,
    children: readonly PlanListEntry[],
): Promise<void> {
    const epic = await checkoutPlanDocuments.open(documentRoot).load(epicPlanName);
    if (!epic) throw new Error(`Epic not found: ${epicPlanName}`);
    if (!epicTargetBranch(epic.attrs)) {
        await checkoutPlanUpdates.saveDefinition(
            documentRoot,
            epicPlanName,
            { targetBranch: branch },
            {
                expectedPlanId: epic.attrs.planId,
                expectedRevision: epic.revision,
            },
        );
    }
    await inheritEpicBranch(documentRoot, branch, children);
}

/** Give unstarted children without a branch of their own the Epic branch. */
async function inheritEpicBranch(
    documentRoot: string,
    branch: string,
    children: readonly PlanListEntry[],
): Promise<void> {
    for (const child of children) {
        if (!UNSTARTED_CHILD_STATUSES.has(child.attrs.status)) continue;
        if (epicTargetBranch(child.attrs)) continue;
        const current = await checkoutPlanDocuments.open(documentRoot).load(child.name);
        if (!current || epicTargetBranch(current.attrs)) continue;
        await checkoutPlanUpdates.saveDefinition(
            documentRoot,
            child.name,
            { targetBranch: branch },
            {
                expectedPlanId: current.attrs.planId,
                expectedRevision: current.revision,
            },
        );
    }
}

async function remoteExists(primaryRoot: string): Promise<boolean> {
    return (await runGitResult(primaryRoot, ["remote", "get-url", "origin"])).success;
}

async function refCommit(primaryRoot: string, ref: string): Promise<string | null> {
    const result = await runGitResult(primaryRoot, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]);
    return result.success ? result.stdout.trim() : null;
}

/** Whether a local branch exists locally or on origin, refreshing the remote ref. */
async function epicBranchExists(primaryRoot: string, branch: string): Promise<boolean> {
    if (await remoteExists(primaryRoot)) {
        const fetched = await runGitResult(primaryRoot, [
            "fetch",
            "origin",
            `+refs/heads/${branch}:refs/remotes/origin/${branch}`,
        ]);
        if (fetched.success) return true;
        if (!fetched.stderr.includes("couldn't find remote ref")) {
            throw new Error(`Could not refresh Epic branch origin/${branch}: ${fetched.stderr || fetched.stdout}`);
        }
    }
    return Boolean(await refCommit(primaryRoot, `refs/heads/${branch}`));
}

/** The checkout that has `branch` checked out, if any. */
async function checkoutForBranch(primaryRoot: string, branch: string): Promise<string | null> {
    const listing = await runGit(primaryRoot, ["worktree", "list", "--porcelain"]);
    let path = "";
    for (const line of listing.split(/\r?\n/)) {
        if (line.startsWith("worktree ")) path = line.slice("worktree ".length);
        if (line === `branch refs/heads/${branch}`) return path;
    }
    return null;
}

/**
 * Prefer the local tracking ref for origin when it exists, even if the last fetch found no remote branch.
 * Otherwise use the local branch.
 */
async function canonicalEpicRef(primaryRoot: string, branch: string): Promise<{ ref: string; remote: boolean }> {
    if (await refCommit(primaryRoot, `refs/remotes/origin/${branch}`)) {
        return { ref: `refs/remotes/origin/${branch}`, remote: true };
    }
    return { ref: `refs/heads/${branch}`, remote: false };
}

async function plansOnRef(primaryRoot: string, ref: string, epicPlanName: string): Promise<Set<string>> {
    const listing = await runGit(primaryRoot, ["ls-tree", "-r", "--name-only", ref, `docs/plans/${epicPlanName}`]);
    const onRef = new Set<string>();
    for (const relativePath of listing.split(/\r?\n/).filter((line) => line.endsWith(".md"))) {
        // A draft committed before RunWield gave it an identity is not yet adopted work; the identified copy replaces it.
        const text = await runGitResult(primaryRoot, ["show", `${ref}:${relativePath}`]);
        const attrs = text.success ? parsePlanFrontMatter(text.stdout).attrs : null;
        if (attrs && !attrs.planId && UNSTARTED_CHILD_STATUSES.has(attrs.status)) continue;
        onRef.add(relativePath);
    }
    return onRef;
}

/**
 * Commit child drafts onto the Epic branch without touching any working tree.
 * Existing identified child documents are authoritative. An unstarted branch
 * draft without an identity can be replaced by its identified checkout copy.
 */
async function seedEpicChildren(
    primaryRoot: string,
    documentRoot: string,
    epicPlanName: string,
    branch: string,
    children: readonly PlanListEntry[],
): Promise<string[]> {
    const { ref, remote } = await canonicalEpicRef(primaryRoot, branch);
    const head = await refCommit(primaryRoot, ref);
    if (!head) throw new Error(`Epic branch ${branch} has no commit to add child drafts to.`);
    const onBranch = await plansOnRef(primaryRoot, ref, epicPlanName);
    const pending = children.filter((child) => {
        const relativePath = relative(documentRoot, child.path).replaceAll("\\", "/");
        return !onBranch.has(relativePath) && epicTargetBranch(child.attrs) === branch;
    });
    const epic = await checkoutPlanDocuments.open(documentRoot).load(epicPlanName);
    if (!epic) throw new Error(`Epic document is missing: ${epicPlanName}`);
    const epicPath = relative(documentRoot, epic.path).replaceAll("\\", "/");
    const epicOnBranch = await runGit(primaryRoot, ["ls-tree", "--name-only", head, "--", epicPath]);
    // Once present, the branch owns the requirements. Never replace them with a primary copy.
    const documents = epicOnBranch.trim()
        ? pending
        : [...pending, { name: epicPlanName, path: epic.path, attrs: epic.attrs }];
    if (documents.length === 0) return [];

    const checkout = await checkoutForBranch(primaryRoot, branch);
    if (checkout) {
        throw new Error(
            `Epic branch ${branch} is checked out at ${checkout}, so RunWield cannot add the Epic documents to it ` +
                `without changing that checkout. Switch that checkout to another branch and load the Epic again.`,
        );
    }

    const indexDir = await mkdtemp(join(tmpdir(), "wld-epic-seed-"));
    try {
        const env = { GIT_INDEX_FILE: join(indexDir, "index") };
        await runGit(primaryRoot, ["read-tree", head], env);
        for (const child of documents) {
            const relativePath = relative(documentRoot, child.path).replaceAll("\\", "/");
            const blob = (await runGit(primaryRoot, ["hash-object", "-w", "--path", relativePath, child.path])).trim();
            await runGit(primaryRoot, ["update-index", "--add", "--cacheinfo", `100644,${blob},${relativePath}`], env);
        }
        const tree = (await runGit(primaryRoot, ["write-tree"], env)).trim();
        const message = `Add ${epicPlanName} documents to the Epic branch\n\n${documents
            .map((child) => `- ${child.name}`)
            .join("\n")}\n`;
        const commit = (await runGit(primaryRoot, ["commit-tree", tree, "-p", head, "-m", message])).trim();
        if (remote) {
            // A plain push uses the remote tip at push time for its fast-forward check.
            await runGit(primaryRoot, ["push", "origin", `${commit}:refs/heads/${branch}`]);
            // Push normally advances the tracking ref itself. Only settle it
            // explicitly when it still holds the old head; never rewind a newer fetch.
            if ((await refCommit(primaryRoot, `refs/remotes/origin/${branch}`)) === head) {
                await runGit(primaryRoot, ["update-ref", `refs/remotes/origin/${branch}`, commit, head]);
            }
            const local = await refCommit(primaryRoot, `refs/heads/${branch}`);
            if (local === head) await runGit(primaryRoot, ["update-ref", `refs/heads/${branch}`, commit, head]);
        } else {
            await runGit(primaryRoot, ["update-ref", `refs/heads/${branch}`, commit, head]);
        }
    } finally {
        await rm(indexDir, { recursive: true }).catch(() => {});
    }
    return pending.map((child) => child.name);
}

/** Child drafts the Epic owns in its document checkout, excluding those already registered elsewhere. */
async function localEpicChildren(
    primaryRoot: string,
    documentRoot: string,
    epicPlanName: string,
): Promise<PlanListEntry[]> {
    const registered = new Set((await listPlanExecutionDocuments(primaryRoot)).map((entry) => entry.planName));
    const children = [];
    for (const child of await checkoutPlanDocuments.open(documentRoot).children(epicPlanName)) {
        if (!isPlannedChangeClassification(child.attrs.classification) || registered.has(child.name)) continue;
        // The catalog can report a branch copy; the Epic's own draft is the local document.
        const local = child.path.includes(":docs/plans/")
            ? await checkoutPlanDocuments.open(documentRoot).load(child.name)
            : child;
        if (local && !local.path.includes(":docs/plans/")) {
            children.push({ name: child.name, path: local.path, attrs: local.attrs });
        }
    }
    return children;
}

async function resolveChildExecutionTarget(projectRoot: string, parentName: string): Promise<string | undefined> {
    const plans = await checkoutPlanDocuments.open(projectRoot).listSaved();
    const parent = plans.find((plan) => plan.name === parentName);
    if (!parent || !isProjectEpic(parent.attrs)) return;
    const namedBranch = epicTargetBranch(parent.attrs);
    if (namedBranch) return namedBranch;
    if (isSequenceEpic(parent.attrs)) return;
    const branch = defaultEpicBranchName(parentName);
    if (await epicBranchExists(projectRoot, branch)) return branch;
    const children = plans.filter(
        (plan) => plan.attrs.parentPlan === parentName && isPlannedChangeClassification(plan.attrs.classification),
    );
    if (await canAdoptEpicBranch(projectRoot, children)) return branch;
}

async function prepare(
    projectRoot: string,
    epicPlanName: string,
    options: CheckoutEpicBranchOptions = {},
): Promise<CheckoutEpicBranchResult> {
    if (!(await isGitRepository(projectRoot))) return { kind: "none", reason: "not_git" };
    const primaryRoot = projects.checkout.primaryRoot(projectRoot);
    const location = await checkoutPlanLocations.resolve(primaryRoot, epicPlanName);
    const epic = location.plan;
    if (!epic) return { kind: "none", reason: "missing" };
    if (!isProjectEpic(epic.attrs)) return { kind: "none", reason: "not_epic" };
    const documentRoot = location.documentRoot;

    let children = await localEpicChildren(primaryRoot, documentRoot, epicPlanName);
    const namedBranch = epicTargetBranch(epic.attrs);
    // Sequences are lightweight on purpose: they get a branch only when the user asks for one.
    if (!namedBranch && isSequenceEpic(epic.attrs)) return { kind: "none", reason: "sequence_without_branch" };
    const branch = await resolveTargetBranchName(primaryRoot, namedBranch || defaultEpicBranchName(epicPlanName));
    const branchExists = await epicBranchExists(primaryRoot, branch);
    // Check the local child candidates only when creating a new default branch.
    if (!namedBranch && !branchExists && !(await canAdoptEpicBranch(primaryRoot, children))) {
        return { kind: "none", reason: "started_without_branch" };
    }

    // Create the branch before recording anything, so a failure never leaves the
    // Epic pointing at a branch that does not exist.
    let created = false;
    if (!branchExists) {
        try {
            await prepareTargetBranchRef(primaryRoot, branch);
        } catch (error) {
            // An Epic nobody named a branch for keeps working as it did; a named one cannot.
            if (namedBranch) throw error;
            return {
                kind: "none",
                reason: "branch_unavailable",
                error: error instanceof Error ? error.message : String(error),
            };
        }
        created = true;
    }

    if (!namedBranch) {
        await adoptDefaultEpicBranch(documentRoot, epicPlanName, branch, children);
        children = await localEpicChildren(primaryRoot, documentRoot, epicPlanName);
    }
    if (created) {
        const baseCommit = await refCommit(primaryRoot, `refs/heads/${branch}`);
        const current = await checkoutPlanDocuments.open(documentRoot).load(epicPlanName);
        if (baseCommit && current && !current.attrs.epicBaseCommit) {
            await checkoutPlanUpdates.saveDefinition(
                documentRoot,
                epicPlanName,
                { epicBaseCommit: baseCommit },
                {
                    expectedPlanId: current.attrs.planId,
                    expectedRevision: current.revision,
                },
            );
        }
    }

    if (!created && options.forChildPlanning) return { kind: "ready", branch, created, seededChildren: [] };

    // Children are found on the Epic branch by Plan ID, so every draft needs one before it goes there.
    if (children.some((child) => !child.attrs.planId)) {
        for (const child of children.filter((candidate) => !candidate.attrs.planId)) {
            await ensurePlanIdentity(documentRoot, child.name);
        }
        children = await localEpicChildren(primaryRoot, documentRoot, epicPlanName);
    }
    const seededChildren = await seedEpicChildren(primaryRoot, documentRoot, epicPlanName, branch, children);
    return { kind: "ready", branch, created, seededChildren };
}

/** Checkout-bound Epic branch preparation and delivery routing for child Plans. */
export const checkoutEpicBranches = {
    /** Prepare a named or eligible default branch and make its child planning documents available. */
    prepare,
    /** Resolve the Epic target for a child at execution time while preserving the saved definitions. */
    resolveChildExecutionTarget,
} as const;
