import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { isGitRepository } from "@runwield/project-runtime/git-probe";
import { inspectTargetCommits } from "@runwield/project-runtime/publication-git";
import { prepareTargetBranchRef, resolveTargetBranchName } from "@runwield/project-runtime/retained-worktree-git";
import { readCheckoutWorktrees } from "@runwield/project-runtime/retained-worktrees";
import { projects, type ProjectId } from "@runwield/projects";
import { captureForegroundProcess } from "@runwield/resources/process";
import { listPlanExecutionDocuments } from "./checkout-execution.ts";
import { checkoutPlanAccess } from "./checkout-access.ts";
import { checkoutPlanDocuments } from "./checkout-plan-documents.ts";
import { ensurePlanIdentity } from "./checkout-plan-identity.ts";
import { checkoutPlanLocations } from "./checkout-plan-locations.ts";
import { checkoutPlanUpdates } from "./checkout-plan-updates.ts";
import {
    defaultEpicBranchName,
    epicTargetBranch,
    isProjectEpic,
    isSequenceEpic,
    sameEpicTarget,
} from "./epic-branch.ts";
import { isPlannedChangeClassification, parsePlanFrontMatter, PLANS_DIR_NAME } from "./format.ts";
import { hasRetainedCheckoutSource } from "./retained-checkout.ts";
import {
    epicPublicationCommits,
    isConfirmedNonGitProject,
    recordedPublicationAtCommit,
    withRecordedPublicationEvidence,
} from "./recorded-publication.ts";
import { withPlanCatalogLock, withPlanLock } from "./checkout-locks.ts";
import { commitPackageWorkflowMetadata } from "./lifecycle-metadata.ts";
import { updateRetainedPlanFrontMatter } from "./checkout-plan-writes.ts";
import {
    isCheckoutOnTargetBranch,
    readTargetChildrenAtCommit,
    readTargetPlanMarkdown,
    readRetainedEpicTarget,
    retainedEpicBranchOwnership,
} from "./target-plan-read.ts";
import { listRetainedEpicDecompositionFamily, type RetainedEpicFamilyTarget } from "./active-plan-catalog.ts";
import type { LoadedPlan, PlanListEntry } from "./project-plan-catalog.ts";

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
    expectedEpic?: RetainedEpicBranchAuthority;
}

export interface RetainedEpicBranchAuthority {
    projectId: ProjectId;
    planId: string;
    revision: string;
}

const changedEpicBranchSource = "The saved Epic changed before branch preparation. Reopen the Epic and retry.";

interface GitResult {
    success: boolean;
    stdout: string;
    stderr: string;
}

async function runGitResult(
    cwd: string,
    args: string[],
    env?: Record<string, string>,
    stdinText?: string,
): Promise<GitResult> {
    const output = await captureForegroundProcess("git", { cwd, args, env, stdinText });
    return {
        success: output.success,
        stdout: new TextDecoder().decode(output.stdout),
        stderr: new TextDecoder().decode(output.stderr),
    };
}

async function runGit(cwd: string, args: string[], env?: Record<string, string>, stdinText?: string): Promise<string> {
    const result = await runGitResult(cwd, args, env, stdinText);
    if (!result.success) throw new Error(`git ${args.join(" ")} failed: ${result.stderr || result.stdout}`.trim());
    return result.stdout;
}

/**
 * Only a child's inherited work can prevent the Epic from adopting a default branch.
 * An independent child's saved route and attempt remain its own.
 */
async function canAdoptEpicBranch(
    primaryRoot: string,
    branch: string,
    children: readonly PlanListEntry[],
): Promise<boolean> {
    const inherited = [];
    for (const child of children) {
        if (child.attrs.inheritEpicTargetBranch === false) continue;
        const authoredTarget = epicTargetBranch(child.attrs);
        if (authoredTarget && !(await sameEpicTarget(primaryRoot, authoredTarget, branch))) continue;
        if (!UNSTARTED_CHILD_STATUSES.has(child.attrs.status) || child.attrs.deliveryEvidence) return false;
        inherited.push(child);
    }
    const childIds = new Set(inherited.map((child) => child.attrs.planId).filter(Boolean));
    const attempts = await readCheckoutWorktrees(primaryRoot);
    return !attempts.some((entry) => entry.planId && childIds.has(entry.planId));
}

async function readEpicBranchSource(
    documentRoot: string,
    name: string,
    expected: RetainedEpicBranchAuthority | undefined,
): Promise<LoadedPlan> {
    const location = await checkoutPlanLocations.inspect(documentRoot, name);
    const plan = location.plan;
    if (!plan || (await realpath(location.documentRoot)) !== (await realpath(documentRoot)))
        throw new Error(changedEpicBranchSource);
    if (expected) {
        const project = projects.checkout.inspect(location.documentRoot);
        if (
            project.kind !== "existing" ||
            project.identity.projectId !== expected.projectId ||
            plan.attrs.planId !== expected.planId ||
            plan.revision !== expected.revision
        ) {
            throw new Error(changedEpicBranchSource);
        }
    }
    return plan;
}

/** Give unstarted children without a branch of their own the Epic branch. */
async function inheritEpicBranch(
    documentRoot: string,
    epicPlanName: string,
    branch: string,
    children: readonly PlanListEntry[],
    expectedEpic?: RetainedEpicBranchAuthority,
): Promise<void> {
    for (const child of children) {
        if (!UNSTARTED_CHILD_STATUSES.has(child.attrs.status)) continue;
        if (epicTargetBranch(child.attrs) || child.attrs.inheritEpicTargetBranch === false) continue;
        const current = await checkoutPlanDocuments.open(documentRoot).load(child.name);
        if (
            !current ||
            current.attrs.planId !== child.attrs.planId ||
            !UNSTARTED_CHILD_STATUSES.has(current.attrs.status) ||
            current.attrs.parentPlan !== child.attrs.parentPlan ||
            epicTargetBranch(current.attrs) ||
            current.attrs.inheritEpicTargetBranch === false
        )
            continue;
        await readEpicBranchSource(documentRoot, epicPlanName, expectedEpic);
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

async function plansOnRef(primaryRoot: string, ref: string, epicPlanName: string) {
    const listing = await runGit(primaryRoot, [
        "ls-tree",
        "-r",
        "--name-only",
        ref,
        `${PLANS_DIR_NAME}/${epicPlanName}`,
    ]);
    const children = new Map<string, LoadedPlan["attrs"]>();
    for (const path of listing.split(/\r?\n/).filter((line) => line.endsWith(".md"))) {
        const text = await runGit(primaryRoot, ["show", `${ref}:${path}`]);
        children.set(path, parsePlanFrontMatter(text).attrs);
    }
    return children;
}

function hasRenamedChild(child: PlanListEntry, published: readonly Pick<PlanListEntry, "name" | "attrs">[]): boolean {
    const id = child.attrs.planId;
    return Boolean(id && published.some(({ name, attrs }) => name !== child.name && attrs.planId === id));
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
    expectedEpic?: RetainedEpicBranchAuthority,
): Promise<string[]> {
    const { ref, remote } = await canonicalEpicRef(primaryRoot, branch);
    const head = await refCommit(primaryRoot, ref);
    if (!head) throw new Error(`Epic branch ${branch} has no commit to add child drafts to.`);
    const epic = await readEpicBranchSource(documentRoot, epicPlanName, expectedEpic);
    const epicPath = relative(documentRoot, epic.path).replaceAll("\\", "/");
    const epicOnBranch = (await runGit(primaryRoot, ["ls-tree", "--name-only", head, "--", epicPath])).trim();
    if (epicOnBranch) {
        const published = await runGit(primaryRoot, ["show", `${head}:${epicPath}`]);
        if (!(await retainedEpicBranchOwnership({ documentRoot, plan: epic }, epicPlanName, published, head))) {
            throw new Error(
                `Epic branch ${branch} contains a different Epic or its identity is unverified at ${epicPath}.`,
            );
        }
    }
    const publishedChildren = await readTargetChildrenAtCommit(primaryRoot, head, epicPlanName);
    if (!epicOnBranch) {
        for (const { name, attrs } of publishedChildren) {
            const local = await checkoutPlanLocations.inspect(documentRoot, name);
            if (
                !attrs.planId ||
                local.publishedSnapshot ||
                local.missingExecutionCheckout ||
                local.plan?.attrs.planId !== attrs.planId ||
                local.plan.attrs.parentPlan !== epicPlanName ||
                (await isCheckoutOnTargetBranch(local.documentRoot, branch))
            ) {
                throw new Error(`Epic branch ${branch} contains a child with unverified Epic membership: ${name}.`);
            }
        }
    }
    // The verified branch copy owns its prose, including an older Epic that has no saved ID.

    const onBranch = await plansOnRef(primaryRoot, head, epicPlanName);
    const pending = [];
    for (const child of children) {
        const relativePath = relative(documentRoot, child.path).replaceAll("\\", "/");
        const published = onBranch.get(relativePath);
        // An unstarted anonymous branch draft can be replaced once the family is verified.
        const canSeed =
            !published ||
            (published.parentPlan === epicPlanName &&
                !published.planId &&
                UNSTARTED_CHILD_STATUSES.has(published.status));
        const target = epicTargetBranch(child.attrs);
        if (
            canSeed &&
            !hasRenamedChild(child, publishedChildren) &&
            target &&
            (await resolveTargetBranchName(primaryRoot, target)) === branch
        ) {
            pending.push(child);
        }
    }
    const documents = [];
    for (const child of pending) {
        const observed = await checkoutPlanDocuments.open(documentRoot).load(child.name);
        const target = observed && epicTargetBranch(observed.attrs);
        if (
            !observed ||
            observed.attrs.planId !== child.attrs.planId ||
            observed.attrs.parentPlan !== epicPlanName ||
            !target ||
            (await resolveTargetBranchName(primaryRoot, target)) !== branch
        ) {
            throw new Error(`Child Plan ${child.name} changed before branch preparation.`);
        }
        documents.push({ ...observed, name: child.name });
    }
    if (!epicOnBranch) documents.push({ ...epic, name: epicPlanName });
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
            const blob = (
                await runGit(
                    primaryRoot,
                    ["hash-object", "-w", "--path", relativePath, "--stdin"],
                    undefined,
                    child.markdown,
                )
            ).trim();
            await runGit(primaryRoot, ["update-index", "--add", "--cacheinfo", `100644,${blob},${relativePath}`], env);
        }
        const tree = (await runGit(primaryRoot, ["write-tree"], env)).trim();
        const message = `Add ${epicPlanName} documents to the Epic branch\n\n${documents
            .map((child) => `- ${child.name}`)
            .join("\n")}\n`;
        const commit = (await runGit(primaryRoot, ["commit-tree", tree, "-p", head, "-m", message])).trim();
        await readEpicBranchSource(documentRoot, epicPlanName, expectedEpic);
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
    if (await canAdoptEpicBranch(projectRoot, branch, children)) return branch;
}

async function prepare(
    projectRoot: string,
    epicPlanName: string,
    options: CheckoutEpicBranchOptions = {},
): Promise<CheckoutEpicBranchResult> {
    if (!(await isGitRepository(projectRoot))) return { kind: "none", reason: "not_git" };
    const primaryRoot = projects.checkout.primaryRoot(projectRoot);
    const location = await checkoutPlanLocations.resolve(projectRoot, epicPlanName);
    const epic = location.plan;
    if (options.expectedEpic && epic?.attrs.planId !== options.expectedEpic.planId)
        throw new Error(changedEpicBranchSource);
    if (!epic) return { kind: "none", reason: "missing" };
    if (!isProjectEpic(epic.attrs)) return { kind: "none", reason: "not_epic" };
    if (checkoutPlanAccess.hasCanonicalAccess()) {
        return await withPlanLock(projectRoot, epicPlanName, async () => {
            const current = (await checkoutPlanLocations.inspect(projectRoot, epicPlanName)).plan;
            if (
                !current ||
                current.attrs.planId !== epic.attrs.planId ||
                !isProjectEpic(current.attrs) ||
                (options.expectedEpic && current.revision !== options.expectedEpic.revision)
            ) {
                throw new Error(changedEpicBranchSource);
            }
            return await preparePackageBranch(primaryRoot, projectRoot, epicPlanName, current);
        });
    }
    const documentRoot = location.documentRoot;

    const authority = projects.checkout.inspect(documentRoot);
    const expectedEpic =
        options.expectedEpic ??
        (hasRetainedCheckoutSource(documentRoot) && authority.kind === "existing" && epic.attrs.planId
            ? { projectId: authority.identity.projectId, planId: epic.attrs.planId, revision: epic.revision }
            : undefined);
    const apply = () => prepareOwnedBranch(primaryRoot, documentRoot, epicPlanName, { ...options, expectedEpic });
    return expectedEpic
        ? await withPlanCatalogLock(documentRoot, () => withPlanLock(documentRoot, epicPlanName, apply))
        : await apply();
}

/** Establish the Git branch for a package Epic whose documents live in the Plan Store. */
async function preparePackageBranch(
    primaryRoot: string,
    projectRoot: string,
    name: string,
    plan: LoadedPlan,
): Promise<CheckoutEpicBranchResult> {
    const namedBranch = epicTargetBranch(plan.attrs);
    if (!namedBranch && isSequenceEpic(plan.attrs)) return { kind: "none", reason: "sequence_without_branch" };
    const branch = await resolveTargetBranchName(primaryRoot, namedBranch || defaultEpicBranchName(name));
    if (await epicBranchExists(primaryRoot, branch))
        return { kind: "ready", branch, created: false, seededChildren: [] };
    if (
        !namedBranch &&
        !(await canAdoptEpicBranch(primaryRoot, branch, await checkoutPlanDocuments.open(projectRoot).children(name)))
    )
        return { kind: "none", reason: "started_without_branch" };
    let prepared;
    try {
        prepared = await prepareTargetBranchRef(primaryRoot, namedBranch || branch);
    } catch (error) {
        if (namedBranch) throw error;
        return {
            kind: "none",
            reason: "branch_unavailable",
            error: error instanceof Error ? error.message : String(error),
        };
    }
    const base = await refCommit(primaryRoot, prepared.baseRef);
    if (!base) throw new Error(`Epic branch ${branch} has no starting commit.`);
    if (!plan.attrs.epicBaseCommit) {
        // The Git baseline is bookkeeping and must not reopen the approved Epic.
        await commitPackageWorkflowMetadata(
            plan.attrs.planId ? { planId: plan.attrs.planId, expectedName: name } : name,
            { epicBaseCommit: base, status: plan.attrs.status },
            plan.revision,
        );
    }
    return { kind: "ready", branch, created: true, seededChildren: [] };
}

async function prepareOwnedBranch(
    primaryRoot: string,
    documentRoot: string,
    epicPlanName: string,
    options: CheckoutEpicBranchOptions,
): Promise<CheckoutEpicBranchResult> {
    let expected = options.expectedEpic;
    const epic = await readEpicBranchSource(documentRoot, epicPlanName, expected);
    const namedBranch = epicTargetBranch(epic.attrs);
    // Sequences are lightweight on purpose: they get a branch only when the user asks for one.
    if (!namedBranch && isSequenceEpic(epic.attrs)) return { kind: "none", reason: "sequence_without_branch" };
    const defaultBranch = defaultEpicBranchName(epicPlanName);
    const branch = await resolveTargetBranchName(primaryRoot, namedBranch || defaultBranch);
    const branchExists = await epicBranchExists(primaryRoot, branch);
    const inheritUnassigned = !namedBranch || branch === defaultBranch;
    const targetFamily =
        branchExists && (inheritUnassigned || (await isCheckoutOnTargetBranch(documentRoot, branch)))
            ? await readRetainedEpicTarget(documentRoot, branch, epicPlanName, { documentRoot, plan: epic })
            : undefined;
    const readLocalChildren = async () =>
        (await localEpicChildren(primaryRoot, documentRoot, epicPlanName)).filter(
            (child) =>
                !targetFamily?.unverifiedCheckoutNames.has(child.name) &&
                !(targetFamily && hasRenamedChild(child, targetFamily.plans)),
        );
    let children = await readLocalChildren();
    // Check the local child candidates only when creating a new default branch.
    if (!namedBranch && !branchExists && !(await canAdoptEpicBranch(primaryRoot, branch, children))) {
        return { kind: "none", reason: "started_without_branch" };
    }

    await readEpicBranchSource(documentRoot, epicPlanName, expected);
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

    const current = await readEpicBranchSource(documentRoot, epicPlanName, expected);
    const baseCommit = created ? await refCommit(primaryRoot, `refs/heads/${branch}`) : null;
    const changes = {
        ...(!namedBranch ? { targetBranch: branch } : {}),
        ...(baseCommit && !current.attrs.epicBaseCommit ? { epicBaseCommit: baseCommit } : {}),
    };
    if (Object.keys(changes).length) {
        const precondition = { expectedPlanId: current.attrs.planId, expectedRevision: current.revision };
        if (expected) {
            const saved = await updateRetainedPlanFrontMatter(documentRoot, epicPlanName, changes, {}, precondition);
            expected = { ...expected, revision: saved.revision };
        } else {
            await checkoutPlanUpdates.saveDefinition(documentRoot, epicPlanName, changes, precondition);
        }
    }
    if (inheritUnassigned) {
        await inheritEpicBranch(documentRoot, epicPlanName, branch, children, expected);
        children = await readLocalChildren();
    }

    if (!created && options.forChildPlanning) return { kind: "ready", branch, created, seededChildren: [] };

    // Children are found on the Epic branch by Plan ID, so every draft needs one before it goes there.
    if (children.some((child) => !child.attrs.planId)) {
        for (const child of children.filter((candidate) => !candidate.attrs.planId)) {
            await ensurePlanIdentity(documentRoot, child.name);
        }
        children = await readLocalChildren();
    }
    const seededChildren = await seedEpicChildren(primaryRoot, documentRoot, epicPlanName, branch, children, expected);
    return { kind: "ready", branch, created, seededChildren };
}

/** Find the retained children authorized by the saved Epic and, when provided, the exact gate revision. */
async function inspectRetainedFamily(projectRoot: string, name: string, target?: RetainedEpicFamilyTarget) {
    const location = await checkoutPlanLocations.inspect(projectRoot, name);
    const epic = location.plan;
    if (!epic || !isProjectEpic(epic.attrs) || isSequenceEpic(epic.attrs)) return null;
    const family = await listRetainedEpicDecompositionFamily(location.documentRoot, name, epic, { target });
    return {
        planId: epic.attrs.planId,
        revision: epic.revision,
        children: family.children,
        committedTarget: family.committedTarget,
        targetOwned: family.targetOwned,
        targetEpicMissing: family.targetEpicMissing,
        targetConflict: family.targetConflict,
    };
}

/** Use the same owned snapshot as dependency browsing when persisting legacy verification. */
async function isRetainedChildPublished(projectRoot: string, name: string, parent: string, plan: LoadedPlan) {
    const primaryRoot = projects.checkout.primaryRoot(projectRoot);
    const authored = parsePlanFrontMatter(plan.markdown).attrs;
    const attrs = withRecordedPublicationEvidence(authored, plan.attrs);
    const commits = new Set(epicPublicationCommits(authored, plan.attrs));
    if (!commits.size && (await isConfirmedNonGitProject(primaryRoot))) return true;
    if (attrs.inheritEpicTargetBranch === false) {
        const evidence = attrs.deliveryEvidence;
        if (evidence?.mode !== "worktree_merge") return false;
        const target = await resolveTargetBranchName(primaryRoot, evidence.targetBranch);
        return (await inspectTargetCommits(primaryRoot, target, [...commits])).kind === "contained";
    }
    const family = await inspectRetainedFamily(projectRoot, parent);
    const head = family?.targetOwned ? family.committedTarget : undefined;
    if (!head) return !commits.size && attrs.deliveryEvidence?.mode === "non_git_in_place";
    const child = family?.children.find((member) => member.name === name);
    if (child && child.attrs.planId !== attrs.planId) return false;
    for (const commit of child?.publicationCommits ?? []) commits.add(commit);
    const committed = await readTargetPlanMarkdown(primaryRoot, name, head);
    return await recordedPublicationAtCommit(primaryRoot, head, attrs, committed?.markdown === plan.markdown, [
        ...commits,
    ]);
}

/** Checkout-bound Epic branch preparation and delivery routing for child Plans. */
export const checkoutEpicBranches = {
    inspectRetainedFamily,
    /** Check a child's recorded publication against the chosen Epic branch snapshot. */
    isChildPublishedAtCommit: recordedPublicationAtCommit,
    childPublicationCommits: epicPublicationCommits,
    childPublicationAttrs: withRecordedPublicationEvidence,
    isRetainedChildPublished,
    /** Prepare a named or eligible default branch and make its child planning documents available. */
    prepare,
    /** Resolve the Epic target for a child at execution time while preserving the saved definitions. */
    resolveChildExecutionTarget,
} as const;
