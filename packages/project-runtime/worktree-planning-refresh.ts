import { mergePlanningDocumentBlobs } from "@runwield/plan-document-format/planning-merge";
import type { PlanId } from "@runwield/plan-storage-format";
import { lstat, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { captureForegroundProcess, type CapturedProcessOptions } from "@runwield/resources/process";
import {
    checkpointExecutionPreparation,
    hasExecutionChangesSince,
    PLANNING_CHECKPOINT_GIT_OPTIONS,
} from "./git-worktree-driver.ts";
import { gitStatusPaths } from "./git-runtime-safety.ts";
import { isRunWieldOwnedRuntimePath } from "./owned-paths.ts";
import type { WorktreeRegistryEntry } from "./registry-inspection.ts";
import { gitResult, inspectEntryGit } from "./worktree-binding.ts";
import { isTransferredProjectContext, recordedProjectContextPaths } from "./worktree-project-context.ts";

interface PlanningRefreshTarget {
    planId: PlanId;
    expectedBaseCommit: string;
    baseRef: string;
    baseCommit: string;
}

interface PlanningPlanMerge {
    path: string;
    blobs: string[];
}

interface PlanningRefreshObservation {
    head: string;
    tree: string;
    targetTree: string;
    operation: "import" | "replant" | "settle";
    plans: PlanningPlanMerge[];
}

/** Identify the planning base being replaced and the commit selected for its successor. */
export interface RefreshPlanningCheckout extends PlanningRefreshTarget {
    kind: "refresh";
}

async function git(cwd: string, args: string[], options: Pick<CapturedProcessOptions, "env" | "stdinText"> = {}) {
    const result = await captureForegroundProcess("git", { cwd, args, ...options });
    if (!result.success) throw new Error(`git ${args.join(" ")} failed: ${new TextDecoder().decode(result.stderr)}`);
    return new TextDecoder().decode(result.stdout);
}

async function isAncestor(cwd: string, ancestor: string, descendant: string) {
    const result = await gitResult(cwd, ["merge-base", "--is-ancestor", ancestor, descendant]);
    if (result.code === 0) return true;
    if (result.code === 1) return false;
    throw new Error(`Could not check planning branch history: ${result.stderr}`);
}

function isPlanDocumentPath(path: string) {
    return (
        path.startsWith("docs/plans/") &&
        path.endsWith(".md") &&
        path.split("/").every((part) => part && part !== ".." && part !== "." && !part.includes("\\"))
    );
}

async function withScratchIndex<Result>(run: (options: { env: { GIT_INDEX_FILE: string } }) => Promise<Result>) {
    const scratch = await mkdtemp(join(tmpdir(), "runwield-planning-replant-"));
    try {
        return await run({ env: { GIT_INDEX_FILE: join(scratch, "index") } });
    } finally {
        await rm(scratch, { recursive: true });
    }
}

async function capturePlanningTree(path: string, head: string, dirty: string[]) {
    return await withScratchIndex(async (options) => {
        await git(path, ["read-tree", head], options);
        for (const file of dirty) await git(path, ["--literal-pathspecs", "add", "-A", "--", file], options);
        for (const file of await recordedProjectContextPaths(path)) {
            if (await isTransferredProjectContext(path, file)) {
                await git(path, ["--literal-pathspecs", "add", "-f", "--", file], options);
            }
        }
        return (await git(path, ["write-tree"], options)).trim();
    });
}

async function replantEntries(path: string, base: string, tree: string, target: string) {
    const paths = (await git(path, ["diff", "--no-renames", "--name-only", "-z", base, tree]))
        .split("\0")
        .filter((file) => file && !isRunWieldOwnedRuntimePath(file));
    return await Promise.all(
        paths.map(async (file) => {
            const [original, current, incoming] = await Promise.all(
                [base, tree, target].map(async (ref) => {
                    const listing = await git(path, ["--literal-pathspecs", "ls-tree", "-z", ref, "--", file]);
                    return (
                        listing
                            .split("\0")
                            .find((line) => line.slice(line.indexOf("\t") + 1) === file)
                            ?.split("\t")[0] || ""
                    );
                }),
            );
            return { path: file, original, current, incoming };
        }),
    );
}

function blobConflicts(entries: Awaited<ReturnType<typeof replantEntries>>) {
    const result: PlanningPlanMerge[] = [];
    for (const { path, original, current, incoming } of entries) {
        if (current === original || current === incoming || incoming === original) continue;
        const versions = [original, current, incoming];
        if (!isPlanDocumentPath(path) || !versions.every((value) => /^100(644|755) blob [a-f0-9]+$/.test(value))) {
            throw new Error(
                `Cannot refresh ${path}: saved planning edits conflict with the rewritten branch. Your files are preserved.`,
            );
        }
        result.push({ path, blobs: versions.map((value) => value.split(" ")[2]) });
    }
    return result;
}

async function observePlanningRefresh(
    root: string,
    entry: WorktreeRegistryEntry,
    target: PlanningRefreshTarget,
): Promise<PlanningRefreshObservation | null> {
    if (entry.planId !== target.planId) throw new Error("The planning checkout belongs to a different Plan.");
    if (entry.status !== "planning" || entry.baseCommit === target.baseCommit) return null;
    if (entry.baseCommit !== target.expectedBaseCommit)
        throw new Error("The planning baseline changed before refresh.");
    if (!/^[a-f0-9]{40,64}$/.test(target.baseCommit)) throw new Error("Planning requires a target commit.");
    const targetTree = (await git(root, ["rev-parse", `${target.baseCommit}^{tree}`])).trim();
    const tip = (
        await git(root, ["rev-parse", "--verify", "--end-of-options", `refs/heads/${entry.branch}^{commit}`])
    ).trim();
    const attached = await inspectEntryGit(root, { ...entry, baseCommit: tip, baseTree: undefined });
    if (attached.kind !== "attached") {
        throw new Error(attached.kind === "unattached" ? attached.reason : "The planning checkout is missing.");
    }
    const imported = await isAncestor(root, target.baseCommit, attached.headCommit);
    if ((await gitResult(entry.path, ["rev-parse", "--verify", "--quiet", "MERGE_HEAD"])).code === 0) {
        throw new Error(`Planning worktree has an unfinished merge: ${entry.path}`);
    }
    if (await isAncestor(entry.path, target.baseCommit, entry.baseCommit)) return null;
    if (!imported && !(await isAncestor(root, entry.baseCommit, attached.headCommit)))
        throw new Error(
            `Cannot refresh planning for ${entry.planName}: planning branch history no longer contains its recorded base.`,
        );
    if (entry.baseTree && (await git(root, ["rev-parse", `${entry.baseCommit}^{tree}`])).trim() !== entry.baseTree)
        throw new Error("The recorded planning base commit and tree no longer match.");
    const rewritten = !imported && !(await isAncestor(entry.path, entry.baseCommit, target.baseCommit));
    if (
        await hasExecutionChangesSince({
            worktreePath: entry.path,
            baseRef: imported ? target.baseCommit : entry.baseCommit,
            includeWorkingTree: true,
            publishedRef: target.baseCommit,
        })
    ) {
        throw new Error(
            rewritten
                ? `Cannot refresh planning for ${entry.planName}: the Epic branch was rewritten after planning started, and this worktree contains implementation changes. Your files are preserved.`
                : `Cannot refresh planning for ${entry.planName}: this worktree already contains implementation changes.`,
        );
    }
    const dirty = (await gitStatusPaths(entry.path)).filter((file) => !isRunWieldOwnedRuntimePath(file));
    const tree = dirty.length ? await capturePlanningTree(entry.path, attached.headCommit, dirty) : attached.headTree;
    const mergeBase =
        imported || rewritten
            ? target.baseCommit
            : (await git(entry.path, ["merge-base", attached.headCommit, target.baseCommit])).trim();
    const entries = imported
        ? []
        : await replantEntries(entry.path, rewritten ? entry.baseCommit : mergeBase, tree, target.baseCommit);
    return {
        head: attached.headCommit,
        tree,
        targetTree,
        operation: imported ? "settle" : rewritten ? "replant" : "import",
        plans: rewritten ? blobConflicts(entries) : await importPlans(entry.path, entries),
    };
}

async function importPlans(path: string, entries: Awaited<ReturnType<typeof replantEntries>>) {
    const plans: PlanningPlanMerge[] = [];
    for (const { path: file, original, current, incoming } of entries) {
        const source = [original, current, incoming];
        if (!isPlanDocumentPath(file) || !source.every((value) => /^100(644|755) blob [a-f0-9]+$/.test(value)))
            continue;
        const blobs = source.map((value) => value.split(" ")[2]);
        const sizes = await Promise.all(blobs.map((oid) => git(path, ["cat-file", "-s", oid])));
        if (sizes.every((size) => Number(size) > 0)) plans.push({ path: file, blobs });
    }
    return plans;
}

export async function applyPlanningRefresh(
    root: string,
    entry: WorktreeRegistryEntry,
    change: RefreshPlanningCheckout,
) {
    const expected = await observePlanningRefresh(root, entry, change);
    if (!expected) return null;
    const resolved = new Map<string, string>();
    for (const { path, blobs } of expected.plans)
        resolved.set(path, await mergePlanningDocumentBlobs(entry.path, path, entry.planName, blobs));
    const observed = await observePlanningRefresh(root, entry, change);
    if (!observed) return null;
    if (
        observed.head !== expected.head ||
        observed.tree !== expected.tree ||
        observed.targetTree !== expected.targetTree ||
        observed.operation !== expected.operation ||
        observed.plans.length !== expected.plans.length ||
        observed.plans.some(
            ({ path, blobs }, index) =>
                path !== expected.plans[index].path ||
                blobs.some((oid, source) => oid !== expected.plans[index].blobs[source]),
        )
    ) {
        throw new Error(
            `Cannot refresh planning for ${entry.planName}: saved files changed during refresh. Your latest edits are preserved. Retry to use them.`,
        );
    }
    for (const oid of resolved.values()) {
        if (!/^[a-f0-9]{40,64}$/.test(oid) || (await git(entry.path, ["cat-file", "-t", oid])).trim() !== "blob")
            throw new Error("The Plan merge result is not a Git blob.");
    }
    const replacement =
        observed.operation === "replant" ? await buildReplantedCommit(entry, change, observed, resolved) : null;
    if ((await gitStatusPaths(entry.path)).some((path) => !isRunWieldOwnedRuntimePath(path))) {
        await checkpointExecutionPreparation({
            phase: "planning",
            worktreePath: entry.path,
            branch: entry.branch,
            baseCommit: observed.head,
            planName: entry.planName,
            planRelativePath: `docs/plans/${entry.planName}.md`,
        });
    }
    const head = (await git(entry.path, ["rev-parse", "HEAD"])).trim();
    if ((await git(entry.path, ["rev-parse", `${head}^{tree}`])).trim() !== observed.tree) {
        throw new Error(
            `Cannot refresh planning for ${entry.planName}: saved files changed during refresh. Your latest edits are preserved. Retry to use them.`,
        );
    }
    if (replacement) {
        await git(entry.path, ["update-ref", `refs/runwield/planning-replaced/${entry.id}`, head]);
        await git(entry.path, [
            ...PLANNING_CHECKPOINT_GIT_OPTIONS,
            "checkout",
            "--no-overwrite-ignore",
            "-B",
            entry.branch,
            replacement,
        ]);
    } else if (observed.operation === "import") {
        await importTarget(entry, change.baseCommit, resolved);
    }
    return observed.targetTree;
}

async function buildReplantedCommit(
    entry: WorktreeRegistryEntry,
    change: RefreshPlanningCheckout,
    observed: PlanningRefreshObservation,
    resolved: ReadonlyMap<string, string>,
) {
    return await withScratchIndex(async (options) => {
        const entries = await replantEntries(entry.path, entry.baseCommit, observed.tree, change.baseCommit);
        await git(entry.path, ["read-tree", change.baseCommit], options);
        for (const { path, original, current, incoming } of entries) {
            if (current === original || current === incoming) continue;
            const oid = resolved.get(path);
            if (current) {
                const [mode, , currentOid] = current.split(" ");
                await git(entry.path, ["update-index", "--add", "--cacheinfo", mode, oid ?? currentOid, path], options);
            } else {
                await git(entry.path, ["update-index", "--force-remove", "--", path], options);
            }
        }
        const tree = (await git(entry.path, ["write-tree"], options)).trim();
        return (
            await git(entry.path, [
                ...PLANNING_CHECKPOINT_GIT_OPTIONS,
                "commit-tree",
                tree,
                "-p",
                change.baseCommit,
                "-m",
                `Refresh ${entry.planName} onto rewritten ${entry.baseBranch}`,
            ])
        ).trim();
    });
}

async function importTarget(entry: WorktreeRegistryEntry, target: string, documents: ReadonlyMap<string, string>) {
    const { path } = entry;
    try {
        const merged = await captureForegroundProcess("git", {
            cwd: path,
            args: [
                ...PLANNING_CHECKPOINT_GIT_OPTIONS,
                "merge",
                "--no-ff",
                "--no-squash",
                "--no-commit",
                "--no-autostash",
                "--no-overwrite-ignore",
                target,
            ],
        });
        const conflicts = (await git(path, ["diff", "--name-only", "-z", "--diff-filter=U"]))
            .split("\0")
            .filter(Boolean);
        if ((!merged.success && !conflicts.length) || conflicts.some((file) => !documents.has(file))) {
            throw new Error(
                `Cannot refresh planning for ${entry.planName}: ${new TextDecoder().decode(merged.stderr)}`,
            );
        }
        const root = await realpath(path);
        for (const [file, oid] of documents) {
            const destination = join(root, file);
            if (
                !isPlanDocumentPath(file) ||
                (await realpath(dirname(destination))) !== dirname(destination) ||
                !(await lstat(destination)).isFile()
            ) {
                throw new Error(`The Plan merge path changed during refresh: ${file}`);
            }
            await writeFile(destination, await git(path, ["cat-file", "blob", oid]));
            await git(path, ["--literal-pathspecs", "add", "--", file]);
        }
        await git(path, [
            ...PLANNING_CHECKPOINT_GIT_OPTIONS,
            "commit",
            "-m",
            `Refresh ${entry.planName} from ${entry.baseBranch}`,
        ]);
    } catch (error) {
        await git(path, ["merge", "--abort"]).catch(() => {});
        throw error;
    }
}
