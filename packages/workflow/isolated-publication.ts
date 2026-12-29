import { createHash } from "node:crypto";
import { linkSync, lstatSync, readFileSync, renameSync, unlinkSync } from "node:fs";
import { lstat, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { captureWorktreeTree, isSameFilesystemPath, withWorktreeIndex, type Project } from "@runwield/projects";
import { assertContainedPath, openNativeFileLock } from "@runwield/resources/fs";
import { captureForegroundProcess, spawnForegroundProcess } from "@runwield/resources/process";
import { executionGit, inspectExecutionGit } from "./execution-git.ts";
import { workflowExecutionSetup, type ExecutionSetupInteraction } from "./execution-setup.ts";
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
    previousRepairCommit?: string;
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

export class PublicationReintegrationRequired extends Error {
    constructor(readonly evidence: PublicationRepairEvidence) {
        super("Integrate the accepted publication repair with the updated landing branch.");
    }
}

export interface StagedPublicationInput extends PublicationTarget {
    sourceCommit: string;
    repair?: PublicationRepairReceipt;
    setupInteraction?: ExecutionSetupInteraction;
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

const settingsPath = ".wld/settings.json";
const stagedSettings = `A  ${settingsPath}`;

async function matchingPendingSettings(cwd: string, commit: string, status: string) {
    if (status !== stagedSettings) {
        const pending = await executionGit(cwd, "status", "--porcelain", "--untracked-files=all", "--", settingsPath);
        if (pending !== `?? ${settingsPath}`) return;
    }
    const entry = await executionGit(cwd, "ls-tree", commit, "--", settingsPath);
    const blob = /^100644 blob ([0-9a-f]+)\t/.exec(entry)?.[1];
    if (!blob) return;
    const file = join(cwd, settingsPath);
    await assertContainedPath(cwd, file);
    const info = await lstat(file);
    if (!info.isFile() || info.mode & 0o111) return;
    if ((await executionGit(cwd, "hash-object", "--no-filters", "--", settingsPath)) !== blob) return;
    if (status === stagedSettings && (await readSettingsIndexEntry(cwd)) !== settingsIndexEntry(blob)) return;
    return blob;
}

function readSettingsIndexEntry(cwd: string) {
    return executionGit(cwd, "ls-files", "--stage", "--", settingsPath);
}

function settingsIndexEntry(blob: string) {
    return `100644 ${blob} 0\t${settingsPath}`;
}

function readIndex(index: string) {
    try {
        return readFileSync(index);
    } catch (error) {
        if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
    }
}

// Call under the per-index guard. Only remove a Git lock that is a hard link to our marker.
function clearLandingIndexLock(index: string) {
    const prepared = `${index}.runwield-prepared`;
    const owner = lstatSync(prepared, { bigint: true, throwIfNoEntry: false });
    if (!owner) return;
    const lock = `${index}.lock`;
    const held = lstatSync(lock, { bigint: true, throwIfNoEntry: false });
    if (held?.dev === owner.dev && held.ino === owner.ino) unlinkSync(lock);
    unlinkSync(prepared);
}

async function verifyLandingSignature(cwd: string, commit: string, signal?: AbortSignal) {
    const verify = await executionGit(
        cwd,
        "config",
        "--type=bool",
        "--default=false",
        "--get",
        "merge.verifySignatures",
    );
    if (verify === "false") return;
    if (verify !== "true") throw new Error(`Git could not determine the merge signature policy at ${cwd}.`);
    // Merge requires marginal trust by default; verify-commit has a lower default.
    const trust = await executionGit(cwd, "config", "--null", "--default=marginal", "--get", "gpg.minTrustLevel");
    if (!trust.endsWith("\0")) throw new Error(`Git could not determine the minimum signature trust at ${cwd}.`);
    try {
        await executionGitWithSignal(
            cwd,
            signal,
            "-c",
            `gpg.minTrustLevel=${trust.slice(0, -1)}`,
            "verify-commit",
            commit,
        );
    } catch (error) {
        if (signal?.aborted) throw error;
        throw new Error(`Could not verify the landing commit ${commit}.`, { cause: error });
    }
}

async function updateLandingCheckout(
    cwd: string,
    index: string,
    targetRef: string,
    targetHead: string,
    commit: string,
    signal?: AbortSignal,
) {
    const changed = `The landing checkout at ${cwd} changed or has local edits. Preserve or finish those changes before retrying publication.`;
    if (
        (await executionGit(cwd, "symbolic-ref", "HEAD")) !== targetRef ||
        (await executionGit(cwd, "rev-parse", "HEAD")) !== targetHead
    )
        throw new Error(changed);
    const status = await executionGit(cwd, "status", "--porcelain", "--untracked-files=no");
    if (status && status !== stagedSettings) throw new Error(changed);
    const blob = await matchingPendingSettings(cwd, commit, status);
    if (status && !blob) throw new Error(changed);
    await verifyLandingSignature(cwd, commit, signal);

    const original = readIndex(index);
    const directory = await mkdtemp(join(dirname(index), "runwield-index-"));
    try {
        const scratch = join(directory, "index");
        if (original) await writeFile(scratch, original);
        const scratchGit = async (...args: string[]) => {
            const result = await captureForegroundProcess("git", {
                cwd,
                args,
                env: { GIT_INDEX_FILE: scratch, LC_ALL: "C" },
            });
            const decoder = new TextDecoder();
            if (!result.success)
                throw new Error(
                    decoder.decode(result.stderr).trim() || `git ${args[0]} exited with code ${result.code}.`,
                );
            return decoder.decode(result.stdout).trimEnd();
        };
        // read-tree can adopt a matching settings entry without overwriting the working file.
        if (blob && !status) {
            if (await scratchGit("ls-files", "--stage", "--", settingsPath)) throw new Error(changed);
            await scratchGit("update-index", "--add", "--cacheinfo", `100644,${blob},${settingsPath}`);
        }

        // Keep Git writers out until the checkout and ref agree. The marker proves ownership after interruption.
        const prepared = `${index}.runwield-prepared`;
        const lock = `${index}.lock`;
        await writeFile(prepared, "", { flag: "wx" });
        try {
            linkSync(prepared, lock);
            const current = readIndex(index);
            if (original ? !current?.equals(original) : current !== undefined) throw new Error(changed);
            if ((await executionGit(cwd, "rev-parse", "--symbolic-full-name", "HEAD")) !== targetRef)
                throw new Error(changed);
            signal?.throwIfAborted();
            await withPreparedFastForward(cwd, targetHead, commit, async () => {
                if ((await executionGit(cwd, "symbolic-ref", "HEAD")) !== targetRef) throw new Error(changed);
                for (const ref of ["MERGE_HEAD", "CHERRY_PICK_HEAD"]) {
                    const path = await executionGit(cwd, "rev-parse", "--path-format=absolute", "--git-path", ref);
                    if (lstatSync(path, { throwIfNoEntry: false })) throw new Error(changed);
                }
                signal?.throwIfAborted();
                await scratchGit("read-tree", "-m", "-u", targetHead, commit);
                renameSync(scratch, index);
            });
        } finally {
            clearLandingIndexLock(index);
        }
    } finally {
        await rm(directory, { recursive: true, force: true });
    }
}

async function withPreparedFastForward(
    cwd: string,
    targetHead: string,
    commit: string,
    updateCheckout: () => Promise<void>,
) {
    // Preparing an update through HEAD locks both HEAD and its resolved branch. Check the saved
    // branch only after prepare succeeds, then commit the same transaction without resolving HEAD again.
    const child = spawnForegroundProcess({
        command: "git",
        cwd,
        args: ["update-ref", "-m", "RunWield publication: Fast-forward", "--stdin"],
        stdin: "piped",
        env: { LC_ALL: "C" },
    });
    const input = child.stdin?.getWriter();
    if (!input) throw new Error("Git did not open its ref transaction input.");
    const output = child.stdout.getReader();
    const stderr = new Response(child.stderr).text();
    const encode = new TextEncoder();
    const decode = new TextDecoder();
    const prepared = "start: ok\nprepare: ok\n";
    let reply = "";
    try {
        await input.write(
            encode.encode(
                `start\nupdate HEAD ${commit} ${targetHead}\noption no-deref\nupdate ORIG_HEAD ${targetHead}\nprepare\n`,
            ),
        );
        while (reply.length < prepared.length) {
            const result = await output.read();
            if (result.done) break;
            reply += decode.decode(result.value);
        }
        if (reply === prepared) {
            await updateCheckout();
            await input.write(encode.encode("commit\n"));
        }
    } finally {
        // EOF aborts any transaction that has not received commit.
        try {
            await input.close();
        } finally {
            while (!(await output.read()).done) {
                // Drain the commit reply before checking Git's exit status.
            }
            await child.done;
            await stderr;
        }
    }
    if (reply !== prepared || (await child.done).exitCode !== 0)
        throw new Error((await stderr).trim() || "Git could not update the landing ref.");
}

async function publishLocal(input: StagedPublicationInput, targetRef: string, targetHead: string, commit: string) {
    const { project, signal } = input;
    const checkouts = await executionGit(project.root, "worktree", "list", "--porcelain", "-z");
    const cwd = targetCheckout(checkouts, targetRef);
    if (!cwd) {
        await input.assertCurrent();
        await executionGitWithSignal(project.root, signal, "update-ref", targetRef, commit, targetHead);
        return;
    }
    const index = await executionGit(cwd, "rev-parse", "--path-format=absolute", "--git-path", "index");
    const guard = openNativeFileLock(`${index}.runwield-guard`);
    try {
        await guard.lock(true);
        await input.assertCurrent();
        clearLandingIndexLock(index);
        await updateLandingCheckout(cwd, index, targetRef, targetHead, commit, signal);
    } finally {
        guard.close();
    }
    // Like a native fast-forward, run the hook after releasing Git's locks. It cannot veto publication.
    try {
        await executionGit(cwd, "hook", "run", "--ignore-missing", "post-merge", "--", "0");
    } catch (error) {
        console.warn(`Could not run the post-merge hook at ${cwd}: ${String(error)}`);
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

function repairParents(repair: PublicationRepairEvidence): [string, string] {
    return repair.previousRepairCommit
        ? [repair.previousRepairCommit, repair.targetHead]
        : [repair.targetHead, repair.sourceCommit];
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

async function mergeNeedsCommit(cwd: string, target: string, source: string, signal?: AbortSignal) {
    // Staging is detached and merges an exact commit, so no branch merge options or tag policy apply.
    const decoder = new TextDecoder();
    const config = await captureForegroundProcess("git", {
        cwd,
        signal,
        args: ["config", "-z", "--type=bool-or-str", "--get-all", "merge.ff"],
    });
    if (config.success ? config.stdout.length === 0 : config.code !== 1)
        throw new Error(decoder.decode(config.stderr).trim() || "Git could not read merge.ff.");
    // Git ignores invalid values and keeps the last valid setting.
    const ff = decoder
        .decode(config.stdout)
        .split("\0")
        .findLast((value) => value === "true" || value === "false" || value === "only");
    if (ff === "only") return false;
    const base = await captureForegroundProcess("git", { cwd, signal, args: ["merge-base", target, source] });
    if (base.code === 1) return false; // Git refuses a merge with no common ancestor.
    const ancestor = decoder.decode(base.stdout).trim();
    if (!base.success || !ancestor)
        throw new Error(decoder.decode(base.stderr).trim() || "Git did not return a merge base.");
    return ancestor !== source && (ancestor !== target || ff === "false");
}

async function prepareStagingCommit(input: StagedPublicationInput, cwd: string, head: string, mergeHead?: string) {
    const { project, planId, signal, setupInteraction } = input;
    await workflowExecutionSetup.prepare(cwd, {
        projectRoot: project.root,
        interaction: setupInteraction,
        publication: {
            signal,
            async assertCurrent() {
                signal?.throwIfAborted();
                await input.assertCurrent();
                if (
                    !(await stagingExists(project, planId)) ||
                    (await executionGit(cwd, "rev-parse", "--abbrev-ref", "HEAD")) !== "HEAD" ||
                    (await executionGit(cwd, "rev-parse", "HEAD")) !== head ||
                    (await mergeSource(cwd)) !== mergeHead
                )
                    throw new Error(
                        `The publication checkout or merge parents changed. Its files are preserved at ${cwd}.`,
                    );
                if (
                    mergeHead === undefined &&
                    (await executionGit(cwd, "status", "--porcelain", "--untracked-files=all"))
                )
                    throw new Error(
                        `The publication checkout has unfinished changes. Its files are preserved at ${cwd}.`,
                    );
            },
        },
    });
    signal?.throwIfAborted();
    await input.assertCurrent();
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
    const parents = repairParents(repair);
    if (merging === parents[1] && head === parents[0]) return { cwd, merging: true, head };
    if (merging === undefined && (await executionGit(cwd, "show", "-s", "--format=%P", head)) === parents.join(" "))
        return { cwd, merging: false, head };
    throw new Error(`The publication repair checkout changed. Its files are preserved at ${cwd}.`);
}

export async function inspectPublicationRepair(destination: PublicationTarget, repair: PublicationRepairEvidence) {
    await assertRepairConfiguration(destination, repair);
    return await readPublicationRepairCheckout(destination.project, destination.planId, repair);
}

/** Start the recorded reintegration, or reopen the merge that a previous call started. */
export async function preparePublicationRepair(input: StagedPublicationInput, repair: PublicationRepairEvidence) {
    await assertRepairConfiguration(input, repair);
    const { project, planId, signal } = input;
    const cwd = stagingPath(project, planId);
    if (
        repair.previousRepairCommit &&
        (await stagingExists(project, planId)) &&
        (await executionGit(cwd, "rev-parse", "--abbrev-ref", "HEAD")) === "HEAD" &&
        (await executionGit(cwd, "rev-parse", "HEAD")) === repair.previousRepairCommit &&
        (await mergeSource(cwd)) === undefined &&
        !(await executionGit(cwd, "status", "--porcelain", "--untracked-files=all")) &&
        (await captureWorktreeTree(cwd)) === (await executionGit(cwd, "rev-parse", "HEAD^{tree}"))
    ) {
        if (!(await gitContains(cwd, repair.targetHead, repair.previousRepairCommit)))
            await prepareStagingCommit(input, cwd, repair.previousRepairCommit);
        await input.assertCurrent();
        try {
            await executionGitWithSignal(cwd, signal, "merge", "--no-ff", "--no-edit", "--", repair.targetHead);
        } catch (error) {
            if (
                signal?.aborted ||
                (await mergeSource(cwd)) !== repair.targetHead ||
                !(await executionGit(cwd, "ls-files", "-u"))
            )
                throw error;
        }
    }
    const stage = await readPublicationRepairCheckout(project, planId, repair);
    if (stage.merging) await prepareStagingCommit(input, stage.cwd, stage.head, repairParents(repair)[1]);
    return stage;
}

/** Seal staged resolutions, or accept an existing clean merge commit with the recorded parents. */
export async function sealPublicationRepair(input: StagedPublicationInput, repair: PublicationRepairEvidence) {
    await assertRepairConfiguration(input, repair);
    return await withLanding(input, async () => {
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
        await prepareStagingCommit(input, stage.cwd, stage.head, repairParents(repair)[1]);
        if (
            (await executionGit(stage.cwd, "ls-files", "-u")) ||
            (await executionGit(stage.cwd, "write-tree")) !== tree ||
            (await captureWorktreeTree(stage.cwd)) !== tree
        )
            throw new Error(
                `The staged resolution changed before committing. Its files are preserved at ${stage.cwd}.`,
            );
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
                    repairParents(repair.evidence).join(" ") ||
                !(await gitContains(project.root, sourceCommit, repair.commit))
            )
                throw new Error("The confirmed publication repair does not match the reviewed work.");
            // A push may have succeeded before its receipt was saved. Never send it again in that case.
            if (!createRemote && (await gitContains(project.root, repair.commit, targetHead))) return repair.commit;
            const checkout = await readPublicationRepairCheckout(project, planId, repair.evidence);
            if (
                checkout.merging ||
                checkout.head !== repair.commit ||
                (await captureWorktreeTree(stage)) !== (await executionGit(stage, "rev-parse", "HEAD^{tree}")) ||
                (await executionGit(stage, "status", "--porcelain", "--untracked-files=all"))
            )
                throw new Error(`The accepted publication repair changed. Its files are preserved at ${stage}.`);
            if (createRemote && !repair.evidence.createRemote)
                throw new Error(`The upstream branch was removed. The publication repair is preserved at ${stage}.`);
            if (targetHead !== repair.evidence.targetHead) {
                if (!(await gitContains(project.root, repair.evidence.targetHead, targetHead)))
                    throw new Error(
                        `The landing branch history was rewritten. The publication repair is preserved at ${stage}.`,
                    );
                if (!(await gitContains(stage, targetHead, repair.commit))) {
                    // Checkpoint the new merge parents before changing the staging checkout.
                    throw new PublicationReintegrationRequired({
                        ...repair.evidence,
                        targetHead,
                        createRemote,
                        previousRepairCommit: repair.commit,
                    });
                }
            }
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
            if (await mergeNeedsCommit(stage, targetHead, sourceCommit, signal))
                await prepareStagingCommit(input, stage, targetHead);
            await input.assertCurrent();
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
        const candidateMatches = repair
            ? commit === repair.commit && (await gitContains(stage, targetHead, commit))
            : commit === sourceCommit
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

export type CheckoutCleanup = { kind: "clean" | "initialized_submodules" } | { kind: "keep"; reason: string };

type RemovableCheckout = Exclude<CheckoutCleanup, { kind: "keep" }>;

export async function inspectCheckoutCleanup(cwd: string): Promise<CheckoutCleanup> {
    return await inspectCheckout(cwd, await inspectExecutionGit(cwd, ["rev-parse", "--absolute-git-dir"]));
}

async function inspectCheckout(cwd: string, gitDir: string): Promise<CheckoutCleanup> {
    for (const marker of [
        "MERGE_HEAD",
        "rebase-merge",
        "rebase-apply",
        "CHERRY_PICK_HEAD",
        "REVERT_HEAD",
        "BISECT_START",
        "index.lock",
        "sequencer",
    ]) {
        if (lstatSync(join(gitDir, marker), { throwIfNoEntry: false }))
            return { kind: "keep", reason: `A Git operation is in progress at ${cwd} (${marker}).` };
    }
    if (
        (await inspectExecutionGit(cwd, [
            "status",
            "--porcelain",
            "--untracked-files=all",
            "--ignore-submodules=all",
        ])) ||
        (await inspectExecutionGit(cwd, ["diff", "--cached", "--name-only", "--ignore-submodules=none", "HEAD", "--"]))
    )
        return { kind: "keep", reason: `Git reports changed or untracked files at ${cwd}.` };

    const submodules = new Set<string>();
    for (const entry of (await inspectExecutionGit(cwd, ["ls-files", "--stage", "-z"])).split("\0")) {
        if (!entry.startsWith("160000 ")) continue;
        const path = entry.slice(entry.indexOf("\t") + 1);
        const submodule = join(cwd, path);
        await assertContainedPath(cwd, submodule);
        if (!lstatSync(join(submodule, ".git"), { throwIfNoEntry: false })) {
            if (lstatSync(submodule, { throwIfNoEntry: false }) && (await readdir(submodule)).length)
                return { kind: "keep", reason: `The uninitialized submodule at ${submodule} has files.` };
            continue;
        }
        submodules.add(path);
        const submoduleGitDir = await inspectExecutionGit(submodule, ["rev-parse", "--absolute-git-dir"]);
        await assertContainedPath(join(gitDir, "modules"), submoduleGitDir);
        if (lstatSync(join(submoduleGitDir, "worktrees"), { throwIfNoEntry: false }))
            return { kind: "keep", reason: `The submodule at ${submodule} has linked worktrees.` };
        // A detached commit or a commit reachable only from a reflog can still be local work.
        if (await inspectExecutionGit(submodule, ["rev-list", "-1", "HEAD", "--all", "--reflog", "--not", "--remotes"]))
            return {
                kind: "keep",
                reason: `The submodule at ${submodule} has commits not found in its remote-tracking refs.`,
            };
        if (
            await inspectExecutionGit(submodule, [
                "ls-files",
                "--others",
                "--ignored",
                "--exclude-standard",
                "--directory",
            ])
        )
            return { kind: "keep", reason: `The submodule at ${submodule} has ignored files.` };
        const nested = await inspectCheckout(submodule, submoduleGitDir);
        if (nested.kind === "keep") return nested;
    }

    // Re-read tracked file contents without changing the checkout's index or object database.
    const diff = await withWorktreeIndex(
        cwd,
        (root, env) =>
            inspectExecutionGit(
                root,
                ["diff", "--cached", "--raw", "-z", "--no-renames", "--ignore-submodules=none", "HEAD", "--"],
                env,
            ),
        undefined,
        { isolateObjects: true },
    );
    if (diff) {
        // A merge can update the index's submodule pins without checking out the new submodule commits.
        const changes = diff.split("\0");
        if (changes.pop() !== "" || changes.length === 0 || changes.length % 2 !== 0)
            throw new Error(`Could not read Git's list of file changes at ${cwd}.`);
        for (let index = 0; index < changes.length; index += 2) {
            if (!changes[index].startsWith(":160000 160000 ") || !submodules.has(changes[index + 1]))
                return { kind: "keep", reason: `Tracked files at ${cwd} differ from the checkout's commit.` };
        }
    }
    return { kind: submodules.size ? "initialized_submodules" : "clean" };
}

export async function inspectPublicationStageCleanup(project: Project, planId: string, commit: string) {
    if (!(await stagingExists(project, planId))) return;
    const path = stagingPath(project, planId);
    const cleanup: CheckoutCleanup =
        (await inspectExecutionGit(path, ["rev-parse", "HEAD"])) === commit &&
        (await inspectExecutionGit(path, ["rev-parse", "--abbrev-ref", "HEAD"])) === "HEAD"
            ? await inspectCheckoutCleanup(path)
            : { kind: "keep", reason: "Staging does not have a detached HEAD at the published commit." };
    return { path, cleanup };
}

export async function removeCleanPublicationStage(project: Project, planId: string, commit: string) {
    const stage = await inspectPublicationStageCleanup(project, planId, commit);
    if (!stage || stage.cleanup.kind === "keep") return;
    await removeInspectedCheckout(project, stage.path, stage.cleanup);
    return true;
}

export async function removeInspectedCheckout(project: Project, path: string, cleanup: RemovableCheckout) {
    // Git requires force for any initialized submodule, even after the content and history checks pass.
    await executionGit(
        project.root,
        "worktree",
        "remove",
        ...(cleanup.kind === "initialized_submodules" ? ["--force"] : []),
        "--",
        path,
    );
}
