import { readFileSync } from "node:fs";
import { readFile as fsReadFile, stat as fsStat } from "node:fs/promises";
import { join } from "node:path";
import { isNonterminalWorktreeStatus } from "@runwield/project-runtime/registry-inspection";
import { extractYaml } from "@runwield/parsing/front-matter";
import { resolvePublicationRemoteLookup } from "@runwield/project-runtime/git-upstream";
import { resolveTargetBranchName } from "@runwield/project-runtime/retained-worktree-git";
import { withProjectRuntimeReadScope } from "@runwield/project-runtime/layout";
import { projects, resolveStandardGitCheckout } from "@runwield/projects";
import { captureForegroundProcess } from "@runwield/resources/process";
import { inspectPlanTextStrict, loadPlan, storedCheckoutPlanPath } from "./checkout-plan-read.ts";
import type { PlanFrontMatterWithCustomFields } from "./document.ts";
import {
    canonicalizeStoredPlanName,
    isEpicArtifactPlanName,
    isHiddenPlanName,
    isPlannedChangeClassification,
    isProjectPlan,
    parsePlanFrontMatter,
    parsePlanTextStrict,
    PlanFrontMatterParseError,
    PLANS_DIR_NAME,
} from "./format.ts";
import type { LoadedPlan, PlanDocumentDiagnostic } from "./project-plan-catalog.ts";
import { PlanAccessMismatchError, TargetBranchSnapshotUnavailableError } from "./store-errors.ts";
import { listControllerDocumentWorktrees, type ControllerDocumentWorktree } from "./workflow-controller.ts";

/** A verified branch owns the member name while its active worktree owns the document. */
export function registeredEpicMemberName(
    entry: ControllerDocumentWorktree,
    publishedNames: ReadonlyMap<string, string>,
): string | undefined {
    const published = entry.planId && publishedNames.get(entry.planId);
    if (!published || published === entry.planName) return entry.planName;
    if (entry.status !== "planning" && isNonterminalWorktreeStatus(entry.status)) return published;
}

async function readSelectedPlan(cwd: string, name: string) {
    return await loadPlan(cwd, `${PLANS_DIR_NAME}/${name}.md`);
}

async function pathExists(path: string): Promise<boolean> {
    try {
        await fsStat(path);
        return true;
    } catch (error) {
        if (error instanceof Error && "code" in error && error.code === "ENOENT") return false;
        throw error;
    }
}

async function runGit(cwd: string, args: string[]): Promise<string> {
    const output = await captureForegroundProcess("git", { cwd, args, env: { GIT_NO_LAZY_FETCH: "1" } });
    if (args[0] === "ls-tree") {
        const ref = args[args.indexOf("--") - 1];
        if (!output.success) throw new TargetBranchSnapshotUnavailableError(ref);
        try {
            return new TextDecoder("utf-8", { fatal: true }).decode(output.stdout);
        } catch {
            throw new TargetBranchSnapshotUnavailableError(ref);
        }
    }
    const stdout = new TextDecoder().decode(output.stdout);
    const stderr = new TextDecoder().decode(output.stderr);
    if (!output.success) {
        if (args[0] === "rev-parse") throw new TargetBranchSnapshotUnavailableError(args[1]);
        throw new Error(`git ${args.join(" ")} failed: ${stderr || stdout}`.trim());
    }
    return stdout;
}

/** Preserve cached origin history for read-only lookups without overriding an explicit local remote. */
async function cachedTargetRemote(projectRoot: string, branch: string): Promise<string | undefined> {
    const lookup = await resolvePublicationRemoteLookup(projectRoot, branch);
    if (lookup.kind === "upstream") return lookup.upstream.remote;
    return lookup.kind === "no_remote" ? "origin" : undefined;
}

interface TargetRefEntry {
    type: string;
    object: string;
}

/** Read only locally available target evidence without repeating branch-name validation. */
async function resolveLocalTargetSnapshot(projectRoot: string, branch: string, targetLabel: string) {
    const remote = await cachedTargetRemote(projectRoot, branch);
    const remoteRef = remote ? `refs/remotes/${remote}/${branch}` : "";
    const refs = remoteRef ? [remoteRef, `refs/heads/${branch}`] : [`refs/heads/${branch}`];
    const listed = await captureForegroundProcess("git", {
        cwd: projectRoot,
        env: { GIT_NO_LAZY_FETCH: "1" },
        args: ["for-each-ref", "--format=%(refname)%00%(objecttype)%00%(objectname)", ...refs],
    });
    if (!listed.success) throw new TargetBranchSnapshotUnavailableError(targetLabel);
    const entries = new Map<string, TargetRefEntry>();
    for (const line of new TextDecoder().decode(listed.stdout).split("\n")) {
        if (!line) continue;
        const [refname = "", type = "", object = ""] = line.split("\0");
        if (refname && object) entries.set(refname, { type, object });
    }
    const baseRef =
        remoteRef && entries.has(remoteRef)
            ? remoteRef
            : entries.has(`refs/heads/${branch}`)
              ? `refs/heads/${branch}`
              : "";
    if (!baseRef) return undefined;
    const entry = entries.get(baseRef);
    const commit =
        entry?.type === "commit"
            ? entry.object
            : (await runGit(projectRoot, ["rev-parse", `${baseRef}^{commit}`])).trim();
    return { baseRef: commit, baseBranch: branch, targetRef: baseRef };
}

/** Read only locally available target evidence. */
export async function resolveExistingTargetSnapshot(projectRoot: string, targetBranch: string) {
    const branch = await resolveTargetBranchName(projectRoot, targetBranch);
    const snapshot = await resolveLocalTargetSnapshot(projectRoot, branch, targetBranch);
    if (!snapshot) throw new TargetBranchSnapshotUnavailableError(targetBranch, "missing_ref");
    return snapshot;
}

const HEX_COMMIT_SHA = /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/;
const MAX_CACHED_TREES = 128;
const MAX_CACHED_BLOBS = 256;
const cachedTargetPlanTrees = new Map<string, Map<string, string>>();
const cachedTargetPlanBlobs = new Map<string, string>();

function targetPlanTreeKey(common: string, baseRef: string, forAction: boolean): string {
    return `${common}\0${baseRef}\0${forAction ? "action" : "catalog"}`;
}

function rememberBoundedCache<T>(cache: Map<string, T>, key: string, value: T, limit: number): void {
    if (cache.has(key)) cache.delete(key);
    else if (cache.size >= limit) {
        const oldest = cache.keys().next().value;
        if (oldest !== undefined) cache.delete(oldest);
    }
    cache.set(key, value);
}

/** Whether this checkout is currently on the resolved target branch. */
export async function isCheckoutOnTargetBranch(projectRoot: string, targetBranch: string): Promise<boolean> {
    const branch = await resolveTargetBranchName(projectRoot, targetBranch);
    const checkout = resolveStandardGitCheckout(projectRoot);
    if (checkout?.kind === "git") {
        try {
            const head = readFileSync(join(checkout.admin, "HEAD"), "utf8").trim();
            if (head.startsWith("ref: ")) return head.slice(5).trim() === `refs/heads/${branch}`;
            if (/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/i.test(head)) return false;
        } catch {
            // Fall back to Git if HEAD is unreadable or non-standard.
        }
    }
    const current = await captureForegroundProcess("git", {
        cwd: projectRoot,
        env: { GIT_NO_LAZY_FETCH: "1" },
        args: ["symbolic-ref", "--quiet", "HEAD"],
    });
    return current.success && new TextDecoder().decode(current.stdout).trim() === `refs/heads/${branch}`;
}

export { isCheckoutOnTargetBranch as isPrimaryTargetCheckout };

export async function readTargetPlanMarkdown(projectRoot: string, planName: string, baseRef: string) {
    const relativePath = `docs/plans/${planName}.md`;
    const checkout = HEX_COMMIT_SHA.test(baseRef) ? resolveStandardGitCheckout(projectRoot) : null;
    const common = checkout?.kind === "git" ? checkout.common : undefined;
    const blobKey = common ? `${common}\0${baseRef}\0${relativePath}` : undefined;
    if (blobKey) {
        const cachedBlob = cachedTargetPlanBlobs.get(blobKey);
        if (cachedBlob !== undefined) return { relativePath, markdown: cachedBlob };
        if (common && isActivePlanPath(relativePath)) {
            const cachedTree =
                cachedTargetPlanTrees.get(targetPlanTreeKey(common, baseRef, false)) ??
                cachedTargetPlanTrees.get(targetPlanTreeKey(common, baseRef, true));
            if (cachedTree) {
                const markdown = cachedTree.get(relativePath);
                return markdown !== undefined ? { relativePath, markdown } : null;
            }
        }
    }
    const result = await captureForegroundProcess("git", {
        cwd: projectRoot,
        env: { GIT_NO_LAZY_FETCH: "1" },
        args: ["show", `${baseRef}:${relativePath}`],
    });
    if (!result.success) {
        // A missing path is different from a promised object that is not local.
        const listed = await runGit(projectRoot, ["ls-tree", baseRef, "--", relativePath]);
        if (listed.trim()) throw new TargetBranchSnapshotUnavailableError(baseRef);
        return null;
    }
    const markdown = new TextDecoder().decode(result.stdout);
    if (blobKey) rememberBoundedCache(cachedTargetPlanBlobs, blobKey, markdown, MAX_CACHED_BLOBS);
    return {
        relativePath,
        markdown,
    };
}

export interface RetainedEpicBranchSource {
    documentRoot: string;
    plan: Pick<LoadedPlan, "attrs" | "body" | "markdown">;
    targetCommit?: string;
}

interface AuthoredEpicMetadata {
    createdAt?: string | Date;
}

function authoredCreationTime(markdown: string): string | undefined {
    const value = extractYaml<AuthoredEpicMetadata>(markdown).attrs?.createdAt;
    if (value instanceof Date) return value.toISOString();
    if (typeof value === "string" && value.trim()) return value;
}

/** A legacy anonymous branch Epic requires a matching committed authoring generation in its owning checkout. */
export async function retainedEpicBranchOwnership(
    source: RetainedEpicBranchSource,
    name: string,
    destinationMarkdown: string | undefined,
    destinationCommit: string,
): Promise<boolean> {
    if (destinationMarkdown === undefined) return false;
    try {
        const published = await parsePlanTextStrict(destinationMarkdown, name);
        if (published.kind !== "loaded" || !isProjectPlan(published.attrs)) return false;
        const { plan, documentRoot } = source;
        if (published.attrs.planId) return published.attrs.planId === plan.attrs.planId;

        const sourceCommit = (await runGit(documentRoot, ["rev-parse", "HEAD^{commit}"])).trim();
        const ancestry = await captureForegroundProcess("git", {
            cwd: documentRoot,
            env: { GIT_NO_LAZY_FETCH: "1" },
            args: ["merge-base", "--all", sourceCommit, destinationCommit],
        });
        if (!ancestry.success) return false;
        const bases = new TextDecoder().decode(ancestry.stdout).trim().split("\n");
        if (bases.length !== 1) return false;
        const committed = await readTargetPlanMarkdown(documentRoot, name, bases[0]);
        if (!committed) return false;
        const baseline = await parsePlanTextStrict(committed.markdown, committed.relativePath);
        if (baseline.kind !== "loaded") return false;
        if (!isProjectPlan(baseline.attrs)) return false;
        const createdAt = authoredCreationTime(committed.markdown);
        if (
            !createdAt ||
            authoredCreationTime(plan.markdown) !== createdAt ||
            authoredCreationTime(destinationMarkdown) !== createdAt ||
            !baseline.body.trim() ||
            published.body !== baseline.body
        )
            return false;
        return baseline.attrs.planId ? baseline.attrs.planId === plan.attrs.planId : baseline.body === plan.body;
    } catch (error) {
        if (error instanceof TargetBranchSnapshotUnavailableError) return false;
        throw error;
    }
}

/** Read the exact Plan paths and blobs listed by a local Git snapshot. */
async function readTargetPlanMarkdowns(
    projectRoot: string,
    baseRef: string,
    forAction = false,
): Promise<Map<string, string>> {
    const checkout = HEX_COMMIT_SHA.test(baseRef) ? resolveStandardGitCheckout(projectRoot) : null;
    const treeKey = checkout?.kind === "git" ? targetPlanTreeKey(checkout.common, baseRef, forAction) : undefined;
    if (treeKey) {
        const cached = cachedTargetPlanTrees.get(treeKey);
        if (cached) return new Map(cached);
    }
    const docsDirectory = PLANS_DIR_NAME.split("/")[0];
    const listed = await runGit(projectRoot, [
        "ls-tree",
        "-rz",
        baseRef,
        "--",
        forAction ? docsDirectory : PLANS_DIR_NAME,
    ]);
    const files = new Map<string, string>();
    for (const entry of listed.split("\0")) {
        if (!entry) continue;
        const separator = entry.indexOf("\t");
        if (separator < 0) throw new TargetBranchSnapshotUnavailableError(baseRef);
        const path = entry.slice(separator + 1);
        const [mode, type, objectId] = entry.slice(0, separator).split(" ");
        if (forAction && mode === "120000" && blocksPlanTreeTraversal(path, docsDirectory))
            throw new TargetBranchSnapshotUnavailableError(baseRef);
        if (!isActivePlanPath(path)) continue;
        if (type !== "blob" || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(objectId))
            throw new TargetBranchSnapshotUnavailableError(baseRef);
        files.set(path, objectId);
    }
    const found = new Map<string, string>();
    if (!files.size) return found;
    const output = await captureForegroundProcess("git", {
        cwd: projectRoot,
        env: { GIT_NO_LAZY_FETCH: "1" },
        args: ["cat-file", "--batch"],
        stdinText: [...files.values()].map((objectId) => `${objectId}\n`).join(""),
    });
    if (!output.success) throw new TargetBranchSnapshotUnavailableError(baseRef);
    const bytes = output.stdout;
    const decoder = new TextDecoder();
    let offset = 0;
    for (const [relativePath, objectId] of files) {
        const headerEnd = bytes.indexOf(10, offset);
        if (headerEnd < 0) throw new TargetBranchSnapshotUnavailableError(baseRef);
        const header = decoder.decode(bytes.subarray(offset, headerEnd));
        offset = headerEnd + 1;
        const [actualId, type, size] = header.split(" ");
        if (actualId !== objectId || type !== "blob" || !/^\d+$/.test(size))
            throw new TargetBranchSnapshotUnavailableError(baseRef);
        const end = offset + Number(size);
        if (bytes[end] !== 10) throw new TargetBranchSnapshotUnavailableError(baseRef);
        found.set(relativePath, decoder.decode(bytes.subarray(offset, end)));
        offset = end + 1;
    }
    if (treeKey) rememberBoundedCache(cachedTargetPlanTrees, treeKey, new Map(found), MAX_CACHED_TREES);
    return found;
}

function blocksPlanTreeTraversal(path: string, docsDirectory: string): boolean {
    if (path === docsDirectory || path === PLANS_DIR_NAME) return true;
    if (!path.startsWith(`${PLANS_DIR_NAME}/`)) return false;
    const name = path.slice(PLANS_DIR_NAME.length + 1);
    return !isHiddenPlanName(name) && (!name.endsWith(".md") || isActivePlanPath(path));
}

export async function loadTargetPlan(projectRoot: string, planName: string, baseRef: string) {
    const source = await readTargetPlanMarkdown(projectRoot, planName, baseRef);
    if (!source) return null;
    const plan = await inspectPlanTextStrict(
        source.markdown,
        `${baseRef}:${source.relativePath}`,
        storedCheckoutPlanPath(projectRoot, source.relativePath),
    );
    if (plan.kind === "malformed") throw plan.error;
    return plan;
}

/** A retained child can use its own Plan on a target with no copy or the same stable identity. */
export function assertIndependentTargetPlan(
    name: string,
    expectedPlanId: PlanFrontMatterWithCustomFields["planId"],
    committed: Awaited<ReturnType<typeof loadTargetPlan>>,
) {
    if (committed && (!expectedPlanId || committed.attrs.planId !== expectedPlanId)) {
        throw new Error(`Target Plan ${name} has a different or unverified Plan ID. Your files were not changed.`);
    }
}

/** Validate a retained child's identity against the immutable code baseline of its selected target. */
export async function resolveIndependentExecutionBase(
    projectRoot: string,
    name: string,
    planId: string,
    baseRef: string,
): Promise<string> {
    const commit = (await runGit(projectRoot, ["rev-parse", `${baseRef}^{commit}`])).trim();
    assertIndependentTargetPlan(name, planId, await loadTargetPlan(projectRoot, name, commit));
    return commit;
}

export async function findTargetBranchPlan(cwd: string, targetBranch: string, planName: string) {
    const projectRoot = projects.checkout.primaryRoot(cwd);
    const branch = await resolveTargetBranchName(projectRoot, targetBranch);
    if (await isCheckoutOnTargetBranch(projectRoot, branch)) {
        return await readSelectedPlan(projectRoot, canonicalizeStoredPlanName(planName).name);
    }
    // Lookup uses the known snapshot. Only session preparation fetches into project refs.
    // Undefined means this checkout has not fetched the branch; null means the
    // known branch has no document at this path.
    const snapshot = await resolveLocalTargetSnapshot(projectRoot, branch, targetBranch);
    if (!snapshot) return undefined;
    return await loadTargetPlan(projectRoot, canonicalizeStoredPlanName(planName).name, snapshot.baseRef);
}

/** Inspect committed target children using local evidence only. */
export async function inspectTargetBranchPlansByParent(cwd: string, targetBranch: string, parentPlanName: string) {
    return await withProjectRuntimeReadScope(async () => {
        const projectRoot = projects.checkout.primaryRoot(cwd);
        const target = await resolveExistingTargetSnapshot(projectRoot, targetBranch);
        return await readTargetChildrenAtCommit(projectRoot, target.baseRef, parentPlanName);
    });
}

function isActivePlanPath(path: string): boolean {
    if (!path.startsWith("docs/plans/") || !path.endsWith(".md")) return false;
    const name = path.slice("docs/plans/".length, -3);
    return !isHiddenPlanName(name) && !isEpicArtifactPlanName(name);
}

export async function readTargetChildrenAtCommit(projectRoot: string, ref: string, parentPlanName: string) {
    const parentName = canonicalizeStoredPlanName(parentPlanName).name;
    const children: Array<{ name: string; path: string; attrs: PlanFrontMatterWithCustomFields }> = [];
    const names = new Map<string, string>();
    const sources = await readTargetPlanMarkdowns(projectRoot, ref);
    for (const [relativePath, markdown] of sources) {
        const planName = relativePath.slice("docs/plans/".length, -".md".length);
        const parsed = parsePlanFrontMatter(markdown);
        if (parsed.attrs.parentPlan !== parentName) continue;
        recordPublishedChildName(names, planName, parsed.attrs);
        const path = `${ref}:${relativePath}`;
        const inspected = await inspectPlanTextStrict(
            markdown,
            path,
            storedCheckoutPlanPath(projectRoot, relativePath),
        );
        if (inspected.kind === "malformed") throw inspected.error;
        children.push({ name: planName, path, attrs: inspected.attrs });
    }
    return children;
}

export async function findTargetBranchPlansByParent(cwd: string, targetBranch: string, parentPlanName: string) {
    return (await readTargetBranchPlansByParent(cwd, targetBranch, parentPlanName)).plans;
}

/** Observe the pinned target and the checked-out paths whose owner cannot be proved. */
export async function readRetainedEpicTarget(
    cwd: string,
    targetBranch: string,
    parentPlanName: string,
    epic: RetainedEpicBranchSource,
) {
    return await readTargetBranchPlansByParent(cwd, targetBranch, parentPlanName, undefined, false, false, epic);
}

function publishedEpicChildNames(sources: Map<string, string>, parentName: string): Map<string, string> {
    const names = new Map<string, string>();
    for (const [path, markdown] of sources) {
        const attrs = parsePlanFrontMatter(markdown).attrs;
        if (attrs.parentPlan !== parentName) continue;
        const name = path.slice(PLANS_DIR_NAME.length + 1, -".md".length);
        recordPublishedChildName(names, name, attrs);
    }
    return names;
}

function recordPublishedChildName(
    names: Map<string, string>,
    name: string,
    attrs: PlanFrontMatterWithCustomFields,
): void {
    if (!isPlannedChangeClassification(attrs.classification) || !attrs.planId) return;
    const existing = names.get(attrs.planId);
    if (existing)
        throw new PlanAccessMismatchError(
            `Published Epic children ${existing} and ${name} have the same Plan ID. Your files are unchanged.`,
        );
    names.set(attrs.planId, name);
}

/** Resolve published child names only after proving ownership of the pinned Epic document. */
export async function readPublishedEpicChildNames(
    projectRoot: string,
    parentName: string,
    committedRef: string,
    epic: RetainedEpicBranchSource,
): Promise<Map<string, string> | null> {
    const parent = await readTargetPlanMarkdown(projectRoot, parentName, committedRef);
    if (!(await retainedEpicBranchOwnership(epic, parentName, parent?.markdown, committedRef))) return null;
    return publishedEpicChildNames(await readTargetPlanMarkdowns(projectRoot, committedRef), parentName);
}

export async function findTargetBranchPlansForAction(cwd: string, targetBranch: string, parentPlanName: string) {
    return (await readTargetBranchPlansByParent(cwd, targetBranch, parentPlanName, undefined, false, true)).plans;
}

/** Display discovery isolates document failures without inferring their parent membership. */
export async function readTargetBranchPlanCatalogByParent(cwd: string, targetBranch: string, parentPlanName: string) {
    return await readTargetBranchPlansByParent(cwd, targetBranch, parentPlanName, undefined, true);
}

export async function readTargetBranchPlansByParent(
    cwd: string,
    targetBranch: string,
    parentPlanName: string,
    preparedTarget?: Awaited<ReturnType<typeof resolveExistingTargetSnapshot>>,
    display = false,
    forAction = false,
    epic?: RetainedEpicBranchSource,
) {
    const projectRoot = projects.checkout.primaryRoot(cwd);
    const selectedCheckout = epic?.documentRoot ?? projectRoot;
    const localTarget = epic?.targetCommit
        ? undefined
        : (await isCheckoutOnTargetBranch(selectedCheckout, targetBranch))
          ? selectedCheckout
          : selectedCheckout !== projectRoot && (await isCheckoutOnTargetBranch(projectRoot, targetBranch))
            ? projectRoot
            : undefined;
    const target =
        localTarget || epic?.targetCommit
            ? null
            : preparedTarget || (await resolveExistingTargetSnapshot(projectRoot, targetBranch));
    const parentName = canonicalizeStoredPlanName(parentPlanName).name;
    const children = new Map<string, { name: string; path: string; attrs: PlanFrontMatterWithCustomFields }>();
    const diagnostics = new Map<string, PlanDocumentDiagnostic>();
    let sources = new Map<string, string>();
    let committedRef = epic?.targetCommit ?? target?.baseRef;
    let targetOwned: boolean | undefined;
    let committedTarget: string | undefined;
    const unverifiedCheckoutNames = new Set<string>();
    const exactCommittedChildren = new Set<string>();
    let committedSources: Map<string, string> | undefined;
    const occupiedTargetPlans = new Map<string, string>();
    let publishedNamesById = new Map<string, string>();
    if (epic) {
        committedRef ??= (await runGit(localTarget ?? projectRoot, ["rev-parse", "HEAD^{commit}"])).trim();
        committedTarget = committedRef;
        const parent = await readTargetPlanMarkdown(projectRoot, parentName, committedRef);
        const ownsTarget = await retainedEpicBranchOwnership(epic, parentName, parent?.markdown, committedRef);
        targetOwned = ownsTarget;
        committedSources = await readTargetPlanMarkdowns(projectRoot, committedRef, forAction);
        for (const [path, markdown] of committedSources) {
            const name = path.slice(PLANS_DIR_NAME.length + 1, -".md".length);
            occupiedTargetPlans.set(name, markdown);
            if (!ownsTarget && localTarget === cwd) unverifiedCheckoutNames.add(name);
        }
        if (ownsTarget) publishedNamesById = publishedEpicChildNames(committedSources, parentName);
        if (!ownsTarget) {
            return {
                plans: [],
                diagnostics: [],
                unverifiedCheckoutNames,
                exactCommittedChildren,
                occupiedTargetPlans,
                publishedNamesById,
                targetOwned,
                committedTarget,
                targetEpicMissing: !parent,
            };
        }
    }
    if (localTarget) {
        const listed = await runGit(localTarget, [
            "ls-files",
            "-z",
            "--cached",
            "--others",
            "--exclude-standard",
            "--",
            PLANS_DIR_NAME,
        ]);
        for (const relativePath of new Set(listed.split("\0").filter(isActivePlanPath))) {
            if (await pathExists(join(localTarget, relativePath))) {
                sources.set(relativePath, await fsReadFile(join(localTarget, relativePath), "utf8"));
            }
        }
        if (epic && committedRef) {
            const parent = sources.get(`${PLANS_DIR_NAME}/${parentName}.md`);
            if (!(await retainedEpicBranchOwnership(epic, parentName, parent, committedRef))) {
                sources = committedSources ?? (await readTargetPlanMarkdowns(projectRoot, committedRef, forAction));
            } else {
                committedRef = undefined;
            }
        }
    } else if (committedRef) {
        sources = committedSources ?? (await readTargetPlanMarkdowns(projectRoot, committedRef, forAction));
    }
    for (const [relativePath, markdown] of sources) {
        const planName = relativePath.slice("docs/plans/".length, -".md".length);
        let parsed;
        try {
            parsed = parsePlanFrontMatter(markdown);
        } catch (error) {
            if (!display) throw error;
            diagnostics.set(planName, {
                name: planName,
                path: committedRef ? `${committedRef}:${relativePath}` : join(localTarget ?? projectRoot, relativePath),
                kind: "malformed",
                message: error instanceof Error ? error.message : String(error),
            });
            continue;
        }
        if (parsed.attrs.parentPlan !== parentName) continue;
        if (committedSources?.get(relativePath) === markdown) exactCommittedChildren.add(planName);
        children.set(planName, {
            name: planName,
            path: committedRef ? `${committedRef}:${relativePath}` : join(localTarget ?? projectRoot, relativePath),
            attrs: parsed.attrs,
        });
    }
    for (const entry of await listControllerDocumentWorktrees(projectRoot)) {
        if (entry.documentUnavailable) continue;
        const name = registeredEpicMemberName(entry, publishedNamesById);
        if (!name) continue;
        const targetPlan = children.get(name);
        let plan;
        try {
            plan = await readSelectedPlan(entry.path, entry.planName);
        } catch (error) {
            if (!display || !(error instanceof PlanFrontMatterParseError)) throw error;
            children.delete(entry.planName);
            diagnostics.set(entry.planName, {
                name: entry.planName,
                path: error.path,
                kind: "malformed",
                message: error.cause instanceof Error ? error.cause.message : error.message,
                ...(entry.planId ? { planId: entry.planId } : {}),
            });
            continue;
        }
        if (!plan) continue;
        diagnostics.delete(entry.planName);
        if (plan.attrs.parentPlan !== parentName) {
            if (display) children.delete(entry.planName);
            continue;
        }
        // The branch owns membership and names; a saved planning checkout cannot restore a removed child.
        if (!targetPlan && entry.status === "planning") continue;
        if (targetPlan?.attrs.planId && entry.planId && targetPlan.attrs.planId !== entry.planId) {
            throw new PlanAccessMismatchError(`Registered Plan ${entry.planName} does not match the target Plan ID.`);
        }
        if (entry.planId && plan.attrs.planId && entry.planId !== plan.attrs.planId) {
            throw new PlanAccessMismatchError(`Registered Plan ${entry.planName} contains a different Plan ID.`);
        }
        if (name !== entry.planName && (!targetPlan || plan.attrs.planId !== entry.planId)) continue;
        exactCommittedChildren.delete(name);
        children.set(name, { name, path: plan.path, attrs: plan.attrs });
    }
    return {
        plans: [...children.values()],
        diagnostics: [...diagnostics.values()],
        unverifiedCheckoutNames,
        exactCommittedChildren,
        occupiedTargetPlans,
        publishedNamesById,
        targetOwned,
        committedTarget,
        targetEpicMissing: false,
    };
}
