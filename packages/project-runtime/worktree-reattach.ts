import {
    parseRetainedPlanDocument,
    readRetainedControllerBinding,
    readRetainedPlanDocument,
} from "@runwield/plan-storage-format/retained-execution";
import { projects, type ProjectIdentity } from "@runwield/projects";
import { lstat, mkdir, readdir, readFile, realpath } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { isSameFilesystemPath } from "./git-worktree-driver.ts";
import { activeRegistryLayout, bindReattachedCheckout, updateEntry } from "./registry-driver.ts";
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
    sourceCommit?: string;
    sourceRef: string;
    sourceKind: "recorded" | "rescue";
}

export interface RecordedWorktreeReattachment {
    token: string;
    sourceCommit: string;
    sourceRef: string;
    sourceKind: ReattachWorktree["sourceKind"] | "attempt";
    checkoutId?: string;
}

type WorktreeReattachmentRequest =
    | ReattachWorktree
    | (Omit<ReattachWorktree, "sourceKind"> & {
          sourceKind: "attempt";
          expected: WorktreeRegistryEntry;
      });

const executionStatuses = new Set(["in_progress", "failed", "implemented", "validated_ci", "reviewed", "validated"]);
const commitPattern = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;

/** The retained host found the rescue source; Runtime verifies it and owns the reattachment. */
export async function recoverDetachedCheckout(checkout: ProjectIdentity, request: ReattachWorktree) {
    return await reattachCheckout(checkout, request);
}

/** Recreate only the exact checkout and branch bound to a saved Plan attempt. */
export async function recoverRecordedCheckout(checkout: ProjectIdentity, expected: WorktreeRegistryEntry) {
    if (!expected.planId) throw new Error("Reattachment requires a saved Plan ID.");
    return await reattachCheckout(checkout, {
        attemptId: expected.id,
        planId: expected.planId,
        planName: expected.planName,
        path: expected.path,
        branch: expected.branch,
        baseCommit: expected.baseCommit,
        sourceRef: `refs/heads/${expected.branch}`,
        sourceKind: "attempt",
        expected,
    });
}

async function reattachCheckout(checkout: ProjectIdentity, request: WorktreeReattachmentRequest) {
    const binding = bindWorktree(checkout, request.attemptId);
    return await binding.mutate(async (root) => {
        let entry = await readBoundEntry(root, binding);
        if (
            entry.planId !== request.planId ||
            entry.planName !== request.planName ||
            entry.path !== request.path ||
            entry.branch !== request.branch ||
            entry.baseCommit !== request.baseCommit ||
            (request.sourceKind === "attempt" &&
                (entry.checkoutId !== request.expected.checkoutId ||
                    entry.baseBranch !== request.expected.baseBranch ||
                    entry.baseRef !== request.expected.baseRef ||
                    entry.baseTree !== request.expected.baseTree ||
                    entry.implementationCommit !== request.expected.implementationCommit)) ||
            entry.creationContext ||
            entry.publication ||
            entry.integration ||
            entry.replacement ||
            entry.status === "abandoned"
        )
            throw new Error("The worktree attempt changed before reattachment.");
        if (!entry.reattachment) {
            if (await pathExists(entry.path)) throw new Error("The original worktree path already exists.");
            const { sourceRef, sourceKind } = request;
            if (!/^refs\/(?:heads|remotes)\//.test(sourceRef))
                throw new Error("The rescue branch changed before reattachment.");
            if (sourceKind !== "rescue" && sourceRef !== `refs/heads/${entry.branch}`)
                throw new Error("The recovered commit does not belong to the recorded worktree branch.");
            const observedSource = (
                await git(root, ["rev-parse", "--verify", "--end-of-options", `${sourceRef}^{commit}`])
            ).trimEnd();
            const sourceCommit = request.sourceCommit ?? observedSource;
            if (observedSource !== sourceCommit || (!request.sourceCommit && sourceKind === "rescue"))
                throw new Error("The rescue branch changed before reattachment.");
            await verifyRescueSource(root, entry, { sourceCommit, sourceKind });
            entry = (await updateEntry(root, entry.id, {
                reattachment: { token: crypto.randomUUID(), sourceCommit, sourceRef, sourceKind },
            }))!;
        } else if (
            (request.sourceKind === "attempt" && entry.reattachment.sourceKind !== "attempt") ||
            (request.sourceCommit && entry.reattachment.sourceCommit !== request.sourceCommit) ||
            (!request.sourceCommit && entry.reattachment.sourceRef !== request.sourceRef)
        ) {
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
        const [registered] = attached;
        let checkoutPath = entry.path;
        if (registered) {
            checkoutPath = await resolveMissingCheckoutPath(entry.path);
            if (
                attached.length !== 1 ||
                registered.path !== checkoutPath ||
                (await pathExists(checkoutPath)) ||
                !(await matchesRegisteredWorktreeBacklink(root, ref, checkoutPath))
            )
                throw new Error("Git has attached the execution branch to another checkout.");
        }
        const observed = await gitResult(root, ["rev-parse", "--verify", "--end-of-options", ref]);
        if (observed.code && operation.sourceKind === "rescue") {
            await git(root, ["branch", "--", entry.branch, operation.sourceCommit]);
        } else if (observed.code || observed.stdout.trimEnd() !== operation.sourceCommit) {
            throw new Error("The recorded worktree branch changed before reattachment.");
        }
        // A missing parent can prevent Git from recognizing its existing registration during add.
        if (registered) await mkdir(dirname(checkoutPath), { recursive: true });
        await git(root, [
            "worktree",
            "add",
            ...(attached.length ? ["--force"] : []),
            "--lock",
            "--reason",
            reason,
            checkoutPath,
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
    if (source.sourceKind === "attempt") {
        const { baseCommit, baseTree, implementationCommit } = entry;
        if (
            (baseTree && (await git(root, ["rev-parse", `${baseCommit}^{tree}`])).trimEnd() !== baseTree) ||
            (await gitResult(root, ["merge-base", "--is-ancestor", baseCommit, source.sourceCommit])).code ||
            (implementationCommit &&
                (!commitPattern.test(implementationCommit) ||
                    (await gitResult(root, ["merge-base", "--is-ancestor", implementationCommit, source.sourceCommit]))
                        .code))
        )
            throw new Error("The recorded branch no longer contains the execution base or implementation commit.");
        return;
    }
    const relativePath = `docs/plans/${entry.planName}.md`;
    const mode = await git(root, ["--literal-pathspecs", "ls-tree", source.sourceCommit, "--", relativePath]);
    if (!/^100[0-7]{3} blob /.test(mode))
        throw new Error("The rescue commit does not contain a regular Plan document.");
    const saved = parseRetainedPlanDocument(await git(root, ["show", `${source.sourceCommit}:${relativePath}`]));
    if (
        !saved?.planId ||
        (saved.planId !== entry.planId &&
            !(source.sourceKind === "recorded" && (await provesStaleRecordedPlanIdentity(root, entry, saved.body)))) ||
        (saved.worktreeId && saved.worktreeId !== entry.id) ||
        (saved.worktreePath && !(await isSameFilesystemPath(saved.worktreePath, entry.path))) ||
        (saved.worktreeBranch && saved.worktreeBranch !== entry.branch) ||
        (saved.worktreeBaseCommit && saved.worktreeBaseCommit !== entry.baseCommit) ||
        (source.sourceKind === "rescue" && !executionStatuses.has(saved.status ?? "")) ||
        (await gitResult(root, ["merge-base", "--is-ancestor", entry.baseCommit, source.sourceCommit])).code
    )
        throw new Error("The rescue commit does not prove this Plan attempt and its recorded base.");
}

async function provesStaleRecordedPlanIdentity(root: string, entry: WorktreeRegistryEntry, body: string) {
    const layout = activeRegistryLayout(root);
    if (!layout || !entry.planId) return false;
    const primary = await readRetainedPlanDocument(layout.primary.checkoutRoot, entry.planName);
    if (
        primary?.planId !== entry.planId ||
        primary.body.trim() !== body.trim() ||
        (primary.worktreeId && primary.worktreeId !== entry.id) ||
        (primary.worktreePath && !(await isSameFilesystemPath(primary.worktreePath, entry.path))) ||
        (primary.worktreeBranch && primary.worktreeBranch !== entry.branch) ||
        (primary.worktreeBaseCommit && primary.worktreeBaseCommit !== entry.baseCommit)
    )
        return false;
    const controller = await readRetainedControllerBinding(
        layout.primary.controllerPlansDir,
        entry.planId,
        entry.planName,
    );
    if (
        (controller?.worktreeId && controller.worktreeId !== entry.id) ||
        (controller?.documentWorktreeId && controller.documentWorktreeId !== entry.id) ||
        (controller?.worktreePath && !(await isSameFilesystemPath(controller.worktreePath, entry.path))) ||
        (controller?.worktreeBranch && controller.worktreeBranch !== entry.branch) ||
        (controller?.worktreeBaseCommit && controller.worktreeBaseCommit !== entry.baseCommit)
    )
        return false;
    if (
        primary.worktreeId === entry.id ||
        controller?.worktreeId === entry.id ||
        controller?.documentWorktreeId === entry.id
    )
        return true;

    // The oldest controller files omitted attempt IDs. Require the recorded
    // creation commit to contain the same canonical Plan and approved body.
    const baseline = await gitResult(root, ["show", `${entry.baseCommit}:docs/plans/${entry.planName}.md`]);
    const original = baseline.code === 0 ? parseRetainedPlanDocument(baseline.stdout) : null;
    return original?.planId === entry.planId && original.body.trim() === body.trim();
}

async function pathInfo(path: string) {
    try {
        return await lstat(path);
    } catch (error) {
        if (error instanceof Error && "code" in error && error.code === "ENOENT") return null;
        throw error;
    }
}

async function pathExists(path: string) {
    return (await pathInfo(path)) !== null;
}

async function resolveMissingCheckoutPath(path: string): Promise<string> {
    const parent = dirname(path);
    if (parent === path) return await realpath(path);
    const physicalParent = (await pathExists(parent))
        ? await realpath(parent)
        : await resolveMissingCheckoutPath(parent);
    return join(physicalParent, basename(path));
}

async function matchesRegisteredWorktreeBacklink(
    root: string,
    branchRef: string,
    checkoutPath: string,
): Promise<boolean> {
    // Git can follow current symlinks when listing a relative worktree. Resolve the stored
    // backlink lexically from its physical admin directory to recover the original destination.
    const gitCommon = (await git(root, ["rev-parse", "--path-format=absolute", "--git-common-dir"])).trimEnd();
    const worktrees = join(await realpath(gitCommon), "worktrees");
    if (!(await pathInfo(worktrees))?.isDirectory()) return false;
    let matched = false;
    for (const entry of await readdir(worktrees, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const admin = join(worktrees, entry.name);
        const head = await gitResult(root, ["symbolic-ref", "--quiet", `worktrees/${entry.name}/HEAD`]);
        if (head.code === 1) continue;
        if (head.code !== 0) return false;
        if (head.stdout.trimEnd() !== branchRef) continue;
        const gitdir = join(admin, "gitdir");
        if (matched || !(await pathInfo(gitdir))?.isFile()) return false;
        const backlink = (await readFile(gitdir, "utf8")).trimEnd();
        if (basename(backlink) !== ".git" || dirname(resolve(admin, backlink)) !== checkoutPath) return false;
        matched = true;
    }
    return matched;
}
