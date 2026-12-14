import { lstat, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import {
    assertPreMergeCandidateUnchanged,
    findCheckoutPathForBranch,
    getBranchHead,
    isSameFilesystemPath,
    mergeExecutionWorktree,
    runGit,
    runGitResult,
} from "./git-worktree-driver.ts";
import { resolvePublicationUpstream, type PublicationUpstream } from "./git-upstream.ts";
import { withWorktreeRegistryLock } from "./registry-driver.ts";
import { checkoutWorktreeForPublication } from "./retained-worktrees.ts";

export { ownPublicationMetadataCheckout } from "./publication-checkout-ownership.ts";

export async function assertPublicationSourceCandidate(executionCwd: string, sealedExecutionCommit: string) {
    await assertPreMergeCandidateUnchanged({
        worktreePath: executionCwd,
        sealedExecutionCommit,
        allowedPlanPaths: [],
    });
    if ((await runGit(executionCwd, ["rev-parse", "HEAD"])).trimEnd() !== sealedExecutionCommit)
        throw new Error("The execution worktree changed after the validated candidate was sealed.");
}

interface ExternalPublicationTarget {
    projectRoot: string;
    executionBranch: string;
    targetBranch: string;
    preservePlanPaths: string[];
}

interface IsolatedPublicationStaging extends ExternalPublicationTarget {
    kind: "staging_clone";
    sourceRoot: string;
    sealedExecutionCommit: string;
}

interface UnregisteredPublicationCheckout extends ExternalPublicationTarget {
    kind: "unregistered_checkout";
    executionCwd: string;
    planName: string;
    planDescription?: string;
    sealedExecutionCommit: string;
    targetCommit: string;
}

/** Merge in an independent publication clone or a source with no Runtime reservation. */
export async function mergeExternalPublicationCheckout(
    request: IsolatedPublicationStaging | UnregisteredPublicationCheckout,
): Promise<void> {
    if (request.kind === "staging_clone") {
        const configuredSource = (
            await runGit(request.projectRoot, ["remote", "get-url", "runwield-source"])
        ).trimEnd();
        const checkoutRoot = (await runGit(request.projectRoot, ["rev-parse", "--show-toplevel"])).trimEnd();
        const branch = (await runGit(request.projectRoot, ["symbolic-ref", "--short", "HEAD"])).trimEnd();
        if (
            !isAbsolute(configuredSource) ||
            !(await isSameFilesystemPath(request.sourceRoot, configuredSource)) ||
            !(await isSameFilesystemPath(request.projectRoot, checkoutRoot)) ||
            (await isSameFilesystemPath(request.sourceRoot, request.projectRoot)) ||
            branch !== request.targetBranch
        )
            throw new Error("The isolated publication clone does not match its source and target.");
        const [source, stage] = await Promise.all([
            runGit(request.sourceRoot, ["rev-parse", "--path-format=absolute", "--git-common-dir"]),
            runGit(request.projectRoot, ["rev-parse", "--path-format=absolute", "--git-common-dir"]),
        ]);
        if ((await realpath(source.trimEnd())) === (await realpath(stage.trimEnd())))
            throw new Error("Publication staging must be an independent Git repository.");
        if ((await getBranchHead(request.projectRoot, request.executionBranch)) !== request.sealedExecutionCommit)
            throw new Error("The staged execution branch changed after the validated candidate was sealed.");
        await mergeExecutionWorktree({
            projectRoot: request.projectRoot,
            branch: request.executionBranch,
            targetBranch: request.targetBranch,
            preservePlanPaths: request.preservePlanPaths,
        });
        return;
    }

    await withWorktreeRegistryLock(request.projectRoot, async () => {
        if (await checkoutWorktreeForPublication(request))
            throw new Error("The publication source now belongs to a registered execution worktree.");
        const checkoutPath = await findCheckoutPathForBranch(request.projectRoot, request.executionBranch);
        if (
            !checkoutPath ||
            !(await isSameFilesystemPath(checkoutPath, request.executionCwd)) ||
            (await isSameFilesystemPath(checkoutPath, request.projectRoot)) ||
            (await runGit(checkoutPath, ["rev-parse", "HEAD"])).trimEnd() !== request.sealedExecutionCommit
        )
            throw new Error("The unregistered publication source is not the sealed execution checkout.");
        await mergeExecutionWorktree({
            projectRoot: request.projectRoot,
            branch: request.executionBranch,
            targetBranch: request.targetBranch,
            worktreePath: request.executionCwd,
            preservePlanPaths: request.preservePlanPaths,
            expectedTargetHead: request.targetCommit,
            sealedExecutionCommit: request.sealedExecutionCommit,
            planName: request.planName,
            planDescription: request.planDescription,
        });
    });
}

export type TargetCommitObservation =
    { kind: "contained" } | { kind: "not_contained" } | { kind: "unavailable"; reason: string };

const fullCommitId = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i;
const observationEnvironment = {
    GIT_NO_LAZY_FETCH: "1",
    GIT_NO_REPLACE_OBJECTS: "1",
    GIT_OPTIONAL_LOCKS: "0",
};

export type BranchCommitObservation =
    { kind: "present"; commit: string } | { kind: "absent" } | { kind: "unavailable"; reason: string };

/** Read the exact branch advertised by a known remote without fetching its objects. */
export async function inspectRemoteBranch(
    checkout: string,
    remote: string,
    branch: string,
): Promise<BranchCommitObservation> {
    const target = `refs/heads/${branch}`;
    const unavailable = { kind: "unavailable", reason: "Git could not read the remote publication target." } as const;
    try {
        const advertised = await runGitResult(
            checkout,
            ["ls-remote", "--exit-code", "--heads", "--", remote, target],
            observationEnvironment,
        );
        if (advertised.code === 2) return { kind: "absent" };
        if (advertised.code !== 0) return unavailable;
        // ls-remote's patterns also match ref suffixes. Require the full ref name.
        for (const line of advertised.stdout.split(/\r?\n/)) {
            const [commit, ref] = line.split("\t");
            if (ref === target) return fullCommitId.test(commit) ? { kind: "present", commit } : unavailable;
        }
        return { kind: "absent" };
    } catch {
        return unavailable;
    }
}

/** Pin the exact local branch to its current immutable commit ID. */
export async function inspectLocalBranch(checkout: string, branch: string): Promise<BranchCommitObservation> {
    const target = `refs/heads/${branch}`;
    const unavailable = { kind: "unavailable", reason: "Git could not resolve the local publication target." } as const;
    try {
        await runGit(checkout, ["check-ref-format", target], observationEnvironment);
        // rev-parse can fall back to a branch whose short name is the given full ref.
        const local = await runGitResult(checkout, ["show-ref", "--verify", "--hash", target], observationEnvironment);
        if (local.code !== 0) return (await localTargetIsAbsent(checkout, target)) ? { kind: "absent" } : unavailable;
        const commit = local.stdout.trim();
        if (!fullCommitId.test(commit)) return unavailable;
        const resolved = await runGitResult(
            checkout,
            ["rev-parse", "--verify", "--end-of-options", `${commit}^{commit}`],
            observationEnvironment,
        );
        if (resolved.code === 0 && resolved.stdout.trim() === commit) return { kind: "present", commit };
    } catch {
        // Report unavailable evidence without printing Git's command or output.
    }
    return unavailable;
}

/** Inspect a ref in a repository that already holds the target evidence. */
export async function inspectCommitAtRef(
    checkout: string,
    target: string,
    commit: string,
): Promise<TargetCommitObservation> {
    if (!fullCommitId.test(commit))
        return { kind: "unavailable", reason: "Publication inspection requires a full commit ID." };
    const unavailable = {
        kind: "unavailable",
        reason: "Git could not resolve the publication target commit.",
    } as const;
    try {
        if (target.startsWith("refs/heads/")) {
            const local = await inspectLocalBranch(checkout, target.slice("refs/heads/".length));
            if (local.kind === "absent") return { kind: "not_contained" };
            if (local.kind === "unavailable") return local;
            return await inspectCommitAncestry(checkout, local.commit, commit);
        }
        const tip = await runGitResult(
            checkout,
            ["rev-parse", "--verify", "--end-of-options", `${target}^{commit}`],
            observationEnvironment,
        );
        if (tip.code === 0) return await inspectCommitAncestry(checkout, tip.stdout.trim(), commit);
    } catch {
        // Report unavailable evidence without printing Git's command or output.
    }
    return unavailable;
}

async function inspectCommitAncestry(
    checkout: string,
    target: string,
    commit: string,
): Promise<TargetCommitObservation> {
    const candidate = await runGitResult(
        checkout,
        ["rev-parse", "--verify", "--quiet", `${commit}^{commit}`],
        observationEnvironment,
    );
    if (candidate.code === 0 && candidate.stdout.trim() !== commit.toLowerCase()) return { kind: "not_contained" };

    const result =
        candidate.code === 0
            ? await runGitResult(checkout, ["merge-base", "--is-ancestor", commit, target], observationEnvironment)
            : candidate;
    if (candidate.code === 0 && result.code === 0) return { kind: "contained" };

    const shallow = await runGit(checkout, ["rev-parse", "--is-shallow-repository"], observationEnvironment);
    if (shallow.trim() === "true") return { kind: "unavailable", reason: "The target history is shallow." };
    if (candidate.code === 0 && result.code === 1) return { kind: "not_contained" };

    // An absent commit object can still be ruled out by walking the complete target history.
    if (candidate.code === 1) {
        const history = await runGitResult(checkout, ["rev-list", "--quiet", target], observationEnvironment);
        if (history.code === 0) return { kind: "not_contained" };
    }
    return { kind: "unavailable", reason: "Git could not inspect target ancestry." };
}

async function inspectUpstreamCommit(
    checkout: string,
    upstream: PublicationUpstream,
    commits: readonly string[],
): Promise<TargetCommitObservation> {
    const target = `refs/heads/${upstream.branch}`;
    const root = (await runGit(checkout, ["rev-parse", "--show-toplevel"], observationEnvironment)).replace(
        /\r?\n$/,
        "",
    );
    const advertised = await inspectRemoteBranch(root, upstream.remote, upstream.branch);
    if (advertised.kind === "absent") return { kind: "not_contained" };
    if (advertised.kind === "unavailable") return advertised;

    const inspection = await mkdtemp(join(tmpdir(), "runwield-publication-inspection-"));
    try {
        await runGit(
            root,
            ["clone", "--no-hardlinks", "--no-checkout", "--origin", "runwield-source", "--", root, inspection],
            observationEnvironment,
        );
        // A filesystem remote can be relative to the caller's checkout.
        const url = upstream.url.includes(":") ? upstream.url : resolve(root, upstream.url);
        const fetched = await runGitResult(
            inspection,
            ["fetch", "--no-auto-maintenance", "--no-tags", "--", url, target],
            observationEnvironment,
        );
        if (fetched.code !== 0)
            return { kind: "unavailable", reason: "Git could not fetch the configured remote publication target." };
        const head = (await runGit(inspection, ["rev-parse", "FETCH_HEAD^{commit}"], observationEnvironment)).trim();
        return await inspectCommitClaims(inspection, head, commits);
    } finally {
        await rm(inspection, { recursive: true, force: true }).catch(() => {});
    }
}

async function inspectCommitClaims(checkout: string, head: string, commits: readonly string[]) {
    for (const commit of commits) {
        const result = await inspectCommitAncestry(checkout, head, commit);
        if (result.kind !== "contained") return result;
    }
    return { kind: "contained" } as const;
}

async function localTargetIsAbsent(checkout: string, target: string): Promise<boolean> {
    const result = await runGitResult(checkout, ["show-ref", "--exists", target], observationEnvironment);
    if (result.code === 2) return true;
    if (result.code !== 129) return false;

    // Older Git can report the same status for a missing or malformed loose ref.
    const path = await runGit(
        checkout,
        ["rev-parse", "--path-format=absolute", "--git-path", target],
        observationEnvironment,
    );
    const loose = await lstat(path.replace(/\r?\n$/, "")).catch((error) => {
        if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
        throw error;
    });
    if (loose && !loose.isDirectory()) return false;
    const listed = await runGitResult(
        checkout,
        ["for-each-ref", "--format=%(refname)", target],
        observationEnvironment,
    );
    return listed.code === 0 && !listed.stderr.trim() && !listed.stdout.split(/\r?\n/).includes(target);
}

/** Inspect the configured publication authority without fetching into or modifying the supplied checkout. */
export async function inspectTargetCommit(
    checkout: string,
    targetBranch: string,
    commit: string,
): Promise<TargetCommitObservation> {
    return await inspectTargetCommits(checkout, targetBranch, [commit]);
}

/** Check every claimed commit against one observation of the configured target. */
export async function inspectTargetCommits(
    checkout: string,
    targetBranch: string,
    commits: readonly string[],
): Promise<TargetCommitObservation> {
    if (!commits.length || commits.some((commit) => !fullCommitId.test(commit)))
        return { kind: "unavailable", reason: "Publication inspection requires a full commit ID." };
    try {
        const target = `refs/heads/${targetBranch}`;
        await runGit(checkout, ["check-ref-format", target], observationEnvironment);
        const upstream = await resolvePublicationUpstream(checkout, targetBranch);
        if (upstream) return await inspectUpstreamCommit(checkout, upstream, commits);

        const local = await inspectLocalBranch(checkout, targetBranch);
        if (local.kind === "absent") return { kind: "not_contained" };
        if (local.kind === "unavailable") return local;
        return await inspectCommitClaims(checkout, local.commit, commits);
    } catch {
        return { kind: "unavailable", reason: "Git could not inspect the configured publication authority." };
    }
}
