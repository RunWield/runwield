import { createHash } from "node:crypto";
import { lstat, mkdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { captureWorktreeTree, isSameFilesystemPath, type Project } from "@runwield/projects";
import { assertContainedPath, openNativeFileLock } from "@runwield/resources/fs";
import { executionGit } from "./execution-git.ts";
import {
    executionGitWithSignal,
    fetchLandingRef,
    gitContains,
    verifyRemotePublication,
} from "./publication-receipt.ts";
import { readRemoteTip, type PublicationRemote } from "./publication-target.ts";

interface PublicationTarget {
    project: Project;
    planId: string;
    landingBranch: string;
    remote?: PublicationRemote;
    signal?: AbortSignal;
}

export interface PublicationRepairEvidence {
    landingBranch: string;
    targetHead: string;
    sourceCommit: string;
    remote?: PublicationRemote;
    remoteConfiguration?: string;
    createRemote: boolean;
}

export class PublicationConflict extends Error {
    constructor(
        readonly evidence: PublicationRepairEvidence,
        readonly cwd: string,
    ) {
        super(`The publication merge has conflicts. Resolve them in ${cwd}.`);
    }
}

export class PublicationRepairIncomplete extends Error {}

export interface PublicationRepairReceipt {
    evidence: PublicationRepairEvidence;
    commit: string;
}

export interface StagedPublicationInput extends PublicationTarget {
    sourceCommit: string;
    repair?: PublicationRepairReceipt;
    assertCurrent(): Promise<void>;
}

function stagingPath(project: Project, planId: string) {
    return join(project.path, "staging", planId);
}

async function stagingExists(project: Project, planId: string) {
    const path = stagingPath(project, planId);
    await assertContainedPath(project.path, path);
    try {
        await lstat(path);
    } catch (error) {
        if (error instanceof Error && "code" in error && error.code === "ENOENT") return false;
        throw error;
    }
    const commonPath = (cwd: string) => executionGit(cwd, "rev-parse", "--path-format=absolute", "--git-common-dir");
    if (
        !(await isSameFilesystemPath(path, await executionGit(path, "rev-parse", "--show-toplevel"))) ||
        !(await isSameFilesystemPath(await commonPath(project.root), await commonPath(path)))
    )
        throw new Error(`The saved publication checkout is unavailable. Its files are preserved at ${path}.`);
    return true;
}

function targetCheckout(worktrees: string, ref: string) {
    for (const entry of worktrees.split("\0\0")) {
        const [folder, ...facts] = entry.split("\0");
        if (folder?.startsWith("worktree ") && facts.includes(`branch ${ref}`)) return folder.slice("worktree ".length);
    }
}

async function publishLocal(input: StagedPublicationInput, targetRef: string, targetHead: string, commit: string) {
    const { project, signal } = input;
    const checkouts = await executionGit(project.root, "worktree", "list", "--porcelain", "-z");
    const cwd = targetCheckout(checkouts, targetRef);
    await input.assertCurrent();
    if (cwd) {
        if (
            (await executionGit(cwd, "symbolic-ref", "HEAD")) !== targetRef ||
            (await executionGit(cwd, "rev-parse", "HEAD")) !== targetHead ||
            (await executionGit(cwd, "status", "--porcelain", "--untracked-files=no"))
        )
            throw new Error(
                `The landing checkout at ${cwd} changed or has local edits. Preserve or finish those changes before retrying publication.`,
            );
        await executionGitWithSignal(cwd, signal, "merge", "--ff-only", "--", commit);
    } else {
        await executionGitWithSignal(project.root, signal, "update-ref", targetRef, commit, targetHead);
    }
}

async function publishRemote(
    input: StagedPublicationInput,
    remote: PublicationRemote,
    commit: string,
    observedTip: string,
) {
    const { project, signal } = input;
    await input.assertCurrent();
    await executionGitWithSignal(
        project.root,
        signal,
        "push",
        `--force-with-lease=${remote.ref}:${observedTip}`,
        "--",
        remote.name,
        `${commit}:${remote.ref}`,
    );
    if (!(await verifyRemotePublication(project.root, remote, commit, signal)))
        throw new Error("The upstream branch does not contain the published commit.");
}

interface Landing {
    targetRef: string;
    targetHead: string;
    createRemote: boolean;
}

async function withLanding<T>(
    { project, planId, landingBranch, remote, signal }: PublicationTarget,
    run: (landing: Landing) => Promise<T>,
) {
    const localRef = `refs/heads/${landingBranch}`;
    if (remote && !remote.ref.startsWith("refs/heads/")) throw new Error("Publication requires a remote branch ref.");
    await executionGit(project.root, "check-ref-format", remote?.ref ?? localRef);
    const commonDir = await executionGit(project.root, "rev-parse", "--path-format=absolute", "--git-common-dir");
    const targetKey = createHash("sha256")
        .update(`${remote?.name ?? ""}:${remote?.ref ?? localRef}`)
        .digest("hex")
        .slice(0, 24);
    const lock = openNativeFileLock(join(commonDir, `runwield-publish-${targetKey}.lock`));
    try {
        await lock.lock(true);
        signal?.throwIfAborted();
        const createRemote = Boolean(remote && !(await readRemoteTip(project.root, remote, signal)));
        const targetRef = remote && !createRemote ? await fetchLandingRef(project, planId, remote, signal) : localRef;
        const targetHead = await executionGit(
            project.root,
            "rev-parse",
            "--verify",
            "--end-of-options",
            `${targetRef}^{commit}`,
        );
        return await run({ targetRef, targetHead, createRemote });
    } finally {
        lock.close();
    }
}

async function remoteConfiguration(project: Project, remote?: PublicationRemote) {
    if (!remote) return undefined;
    const fetch = await executionGit(project.root, "remote", "get-url", "--all", "--", remote.name);
    const push = await executionGit(project.root, "remote", "get-url", "--push", "--all", "--", remote.name);
    return createHash("sha256")
        .update(JSON.stringify([fetch, push]))
        .digest("hex");
}

async function assertRepairConfiguration(destination: PublicationTarget, repair: PublicationRepairEvidence) {
    const { project, landingBranch, remote } = destination;
    if (
        landingBranch !== repair.landingBranch ||
        remote?.name !== repair.remote?.name ||
        remote?.ref !== repair.remote?.ref ||
        (await remoteConfiguration(project, remote)) !== repair.remoteConfiguration
    ) {
        throw new Error("The destination changed during publication repair. The staging files are preserved.");
    }
}

export async function verifyAcceptedPublicationRepair(
    project: Project,
    repair: PublicationRepairReceipt,
    signal?: AbortSignal,
) {
    const { remote, remoteConfiguration: configuration, landingBranch } = repair.evidence;
    if ((await remoteConfiguration(project, remote)) !== configuration)
        throw new Error("The destination changed during publication repair. The staging files are preserved.");
    return remote
        ? await verifyRemotePublication(project.root, remote, repair.commit, signal)
        : await gitContains(project.root, repair.commit, `refs/heads/${landingBranch}`);
}

function assertOriginalLanding(landing: Landing, repair: PublicationRepairEvidence) {
    if (landing.targetHead !== repair.targetHead || landing.createRemote !== repair.createRemote)
        throw new Error("The landing branch changed during publication repair. The staging files are preserved.");
}

async function mergeSource(stage: string) {
    const path = await executionGit(stage, "rev-parse", "--path-format=absolute", "--git-path", "MERGE_HEAD");
    try {
        return (await readFile(path, "utf8")).trim();
    } catch (error) {
        if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
        throw error;
    }
}

/** Verify the local staging checkout and merge parents without contacting the landing remote. */
export async function readPublicationRepairCheckout(
    project: Project,
    planId: string,
    repair: PublicationRepairEvidence,
) {
    const cwd = stagingPath(project, planId);
    if (
        !(await stagingExists(project, planId)) ||
        (await executionGit(cwd, "rev-parse", "--abbrev-ref", "HEAD")) !== "HEAD"
    )
        throw new Error(`The saved publication repair checkout is unavailable. Its files are preserved at ${cwd}.`);
    const head = await executionGit(cwd, "rev-parse", "HEAD");
    const merging = await mergeSource(cwd);
    if (merging === repair.sourceCommit && head === repair.targetHead) return { cwd, merging: true, head };
    if (
        !merging &&
        (await executionGit(cwd, "show", "-s", "--format=%P", head)) === `${repair.targetHead} ${repair.sourceCommit}`
    )
        return { cwd, merging: false, head };
    throw new Error(`The publication repair checkout changed. Its files are preserved at ${cwd}.`);
}

export async function inspectPublicationRepair(destination: PublicationTarget, repair: PublicationRepairEvidence) {
    await assertRepairConfiguration(destination, repair);
    return await withLanding(destination, async (landing) => {
        assertOriginalLanding(landing, repair);
        return await readPublicationRepairCheckout(destination.project, destination.planId, repair);
    });
}

/** Seal staged resolutions, or accept an existing clean merge commit with the recorded parents. */
export async function sealPublicationRepair(input: StagedPublicationInput, repair: PublicationRepairEvidence) {
    await assertRepairConfiguration(input, repair);
    return await withLanding(input, async (landing) => {
        assertOriginalLanding(landing, repair);
        await input.assertCurrent();
        const { project, planId, signal } = input;
        const stage = await readPublicationRepairCheckout(project, planId, repair);
        const incomplete = new PublicationRepairIncomplete(
            `Finish and stage the conflict resolutions at ${stage.cwd} before reporting completion.`,
        );
        if (await executionGit(stage.cwd, "ls-files", "-u")) throw incomplete;
        const tree = await executionGit(stage.cwd, "write-tree");
        if ((await captureWorktreeTree(stage.cwd)) !== tree) throw incomplete;
        if (!stage.merging) {
            if ((await executionGit(stage.cwd, "rev-parse", "HEAD^{tree}")) !== tree) throw incomplete;
            return stage.head;
        }
        await input.assertCurrent();
        await executionGitWithSignal(stage.cwd, signal, "commit", "--no-edit");
        const sealed = await readPublicationRepairCheckout(project, planId, repair);
        if (
            sealed.merging ||
            (await executionGit(sealed.cwd, "rev-parse", "HEAD^{tree}")) !== tree ||
            (await captureWorktreeTree(sealed.cwd)) !== tree
        )
            throw new Error(
                `The publication repair changed while committing. Its files are preserved at ${sealed.cwd}.`,
            );
        return sealed.head;
    });
}

async function reportConflict(input: StagedPublicationInput, landing: Landing, stage: string) {
    if (
        (await mergeSource(stage)) !== input.sourceCommit ||
        (await executionGit(stage, "rev-parse", "HEAD")) !== landing.targetHead
    )
        return;
    await input.assertCurrent();
    throw new PublicationConflict(
        {
            landingBranch: input.landingBranch,
            targetHead: landing.targetHead,
            sourceCommit: input.sourceCommit,
            createRemote: landing.createRemote,
            remote: input.remote,
            remoteConfiguration: await remoteConfiguration(input.project, input.remote),
        },
        stage,
    );
}

/** Stage the source in the Plan's own checkout, then confirm the landing branch contains the result. */
export async function publishExecutionWorktreeIsolated(input: StagedPublicationInput): Promise<string> {
    const { project, planId, sourceCommit, remote, signal, repair } = input;
    if (repair) await assertRepairConfiguration(input, repair.evidence);
    return await withLanding(input, async (landing) => {
        await input.assertCurrent();
        const { targetRef, targetHead, createRemote } = landing;
        const stage = stagingPath(project, planId);
        if (repair) {
            if (
                repair.evidence.sourceCommit !== sourceCommit ||
                (await executionGit(project.root, "show", "-s", "--format=%P", repair.commit)) !==
                    `${repair.evidence.targetHead} ${sourceCommit}`
            )
                throw new Error("The confirmed publication repair does not match the reviewed work.");
            // A push may have succeeded before its receipt was saved. Never send it again in that case.
            if (!createRemote && (await gitContains(project.root, repair.commit, targetHead))) return repair.commit;
            assertOriginalLanding(landing, repair.evidence);
            const checkout = await readPublicationRepairCheckout(project, planId, repair.evidence);
            if (
                checkout.merging ||
                checkout.head !== repair.commit ||
                (await captureWorktreeTree(stage)) !== (await executionGit(stage, "rev-parse", "HEAD^{tree}")) ||
                (await executionGit(stage, "status", "--porcelain", "--untracked-files=all"))
            )
                throw new Error(`The accepted publication repair changed. Its files are preserved at ${stage}.`);
        }
        const exists = await stagingExists(project, planId);
        if (!repair && (await gitContains(project.root, sourceCommit, targetHead))) {
            if (remote && createRemote) {
                await publishRemote(input, remote, targetHead, "");
                return targetHead;
            }
            if (!exists) return sourceCommit;
            const head = await executionGit(stage, "rev-parse", "HEAD");
            return (await gitContains(stage, sourceCommit, head)) && (await gitContains(stage, head, targetHead))
                ? head
                : sourceCommit;
        }
        if (!exists) {
            await mkdir(dirname(stage), { recursive: true, mode: 0o700 });
            await executionGitWithSignal(project.root, signal, "worktree", "add", "--detach", "--", stage, targetHead);
        }
        if (!repair) {
            await reportConflict(input, landing, stage);
            if (await executionGit(stage, "status", "--porcelain", "--untracked-files=all"))
                throw new Error(
                    `The publication checkout has unfinished changes at ${stage}. Resolve or preserve the changes before retrying.`,
                );
        }
        let commit = await executionGit(stage, "rev-parse", "HEAD");
        if (commit === targetHead) {
            try {
                await executionGitWithSignal(stage, signal, "merge", "--no-edit", "--", sourceCommit);
            } catch (error) {
                if (signal?.aborted) throw error;
                await reportConflict(input, landing, stage);
                throw new Error(`Could not integrate the Plan. The publication checkout is preserved at ${stage}.`, {
                    cause: error,
                });
            }
            commit = await executionGit(stage, "rev-parse", "HEAD");
        }
        const expectedParents = `${targetHead} ${sourceCommit}`;
        const candidateMatches =
            commit === sourceCommit
                ? await gitContains(stage, targetHead, commit)
                : (await executionGit(stage, "show", "-s", "--format=%P", commit)) === expectedParents;
        if (!candidateMatches)
            throw new Error(
                `The landing branch or reviewed source changed. The publication checkout is preserved at ${stage}.`,
            );
        if (repair) await assertRepairConfiguration(input, repair.evidence);
        if (remote) {
            await publishRemote(input, remote, commit, createRemote ? "" : targetHead);
        } else {
            await publishLocal(input, targetRef, targetHead, commit);
            if (!(await gitContains(project.root, commit, targetRef)))
                throw new Error("The landing branch does not contain the published commit.");
        }
        return commit;
    });
}

export async function removeCleanPublicationStage(project: Project, planId: string, commit: string) {
    if (!(await stagingExists(project, planId))) return;
    const stage = stagingPath(project, planId);
    if (
        (await executionGit(stage, "rev-parse", "HEAD")) !== commit ||
        (await executionGit(stage, "status", "--porcelain", "--untracked-files=all", "--ignored")) ||
        (await captureWorktreeTree(stage)) !== (await executionGit(stage, "rev-parse", "HEAD^{tree}"))
    )
        return;
    await executionGit(project.root, "worktree", "remove", "--", stage);
}
