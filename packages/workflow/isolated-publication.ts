import { createHash } from "node:crypto";
import { linkSync, lstatSync, readFileSync, renameSync, unlinkSync } from "node:fs";
import { copyFile, lstat, mkdir, mkdtemp, readFile, readlink, rm, symlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { captureWorktreeTree, isSameFilesystemPath, type Project } from "@runwield/projects";
import { assertContainedPath, openNativeFileLock } from "@runwield/resources/fs";
import { captureForegroundProcess, spawnForegroundProcess } from "@runwield/resources/process";
import {
    commitThroughHooks,
    HookRejected,
    mergeTree,
    resumeHookCommitFold,
    type HookAdjustment,
    type HookCommitFold,
} from "./hook-commit.ts";
import { executionGit } from "./execution-git.ts";
import { workflowExecutionSetup, type ExecutionSetupInteraction } from "./execution-setup.ts";
import {
    executionGitWithSignal,
    fetchLandingRef,
    gitContains,
    verifyRemotePublication,
} from "./publication-receipt.ts";
import { readRemoteTip, type PublicationRemote } from "./publication-target.ts";

import type { StagingMerge } from "./validation-attempt.ts";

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

export class PublicationHookRejected extends HookRejected {
    constructor(
        readonly evidence: PublicationRepairEvidence,
        readonly cwd: string,
        output: string,
    ) {
        super(output);
    }
}

export class PublicationRepairIncomplete extends Error {}

export interface PublicationRepairReceipt {
    evidence: PublicationRepairEvidence;
    commit: string;
    hookAdjustments?: HookAdjustment[];
}

export class PublicationReintegrationRequired extends Error {
    constructor(readonly evidence: PublicationRepairEvidence) {
        super("Integrate the accepted publication repair with the updated landing branch.");
    }
}

export interface StagedPublicationInput extends PublicationTarget {
    sourceCommit: string;
    repair?: PublicationRepairReceipt;
    stagingMerge?: StagingMerge;
    onStagingMerge?(merge: StagingMerge): Promise<void>;
    onPreservedFiles?(path: string): void | Promise<void>;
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

async function newPreservedStagingDirectory({ project, planId }: Pick<PublicationTarget, "project" | "planId">) {
    const parent = join(project.path, "staging-preserved", planId);
    await assertContainedPath(project.path, parent);
    await mkdir(parent, { recursive: true, mode: 0o700 });
    return await mkdtemp(join(parent, `${Date.now()}-`));
}

/** Keep a superseded resolution and its Git index together, without resetting either. */
export async function preserveSupersededPublicationStage(
    input: Pick<PublicationTarget, "project" | "planId" | "signal">,
) {
    const { project, planId, signal } = input;
    if (!(await stagingExists(project, planId))) return;
    const stage = stagingPath(project, planId);
    if ((await executionGit(stage, "rev-parse", "--abbrev-ref", "HEAD")) !== "HEAD")
        throw new Error(`The publication checkout is no longer detached. Its files are preserved at ${stage}.`);
    const saved = join(await newPreservedStagingDirectory(input), "checkout");
    await executionGitWithSignal(project.root, signal, "worktree", "move", "--", stage, saved);
    return saved;
}

async function preserveAndResetStagingStrays(input: StagedPublicationInput, stage: string, expectedHead: string) {
    const { signal } = input;
    const git = (...args: string[]) => executionGitWithSignal(stage, signal, ...args);
    const readGitBytes = async (...args: string[]) => {
        const result = await captureForegroundProcess("git", { cwd: stage, signal, args });
        if (!result.success)
            throw new Error(new TextDecoder().decode(result.stderr).trim() || `git ${args[0]} failed at ${stage}.`);
        return result.stdout;
    };
    const decoder = new TextDecoder("utf8", { fatal: true, ignoreBOM: true });
    const readStatus = async () =>
        decoder.decode(await readGitBytes("status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=all"));
    const expectedTree = await git("rev-parse", `${expectedHead}^{tree}`);
    let status = await readStatus();
    const worktreeTree = await captureWorktreeTree(stage);
    if ((await mergeSource(stage)) !== undefined)
        throw new Error(`A merge is still in progress. Its files are preserved at ${stage}.`);
    if (!status && worktreeTree === expectedTree) return;
    if (!status) {
        const refresh = await captureForegroundProcess("git", {
            cwd: stage,
            signal,
            args: ["update-index", "-q", "--really-refresh"],
        });
        if (!refresh.success && refresh.code !== 1)
            throw new Error(new TextDecoder().decode(refresh.stderr).trim() || "Git could not refresh staging.");
        status = await readStatus();
    }
    const indexTree = await git("write-tree");
    const entries = status.split("\0").filter(Boolean);
    const paths = new Set(entries.map((entry) => entry.slice(3)));
    let hiddenTrackedEdit = false;
    if (worktreeTree !== expectedTree) {
        // A refresh can still miss edits with unchanged stat data.
        const changed = decoder.decode(
            await readGitBytes("diff-tree", "-r", "--no-renames", "--name-only", "-z", expectedTree, worktreeTree),
        );
        for (const path of changed.split("\0").filter(Boolean)) {
            if (!paths.has(path)) hiddenTrackedEdit = true;
            paths.add(path);
        }
    }
    const missingStaged = new Set(entries.filter((entry) => /^[AM]D /.test(entry)).map((entry) => entry.slice(3)));
    const preserved = await newPreservedStagingDirectory(input);
    let copied = false;
    for (const path of paths) {
        const from = join(stage, path);
        const to = join(preserved, path);
        await assertContainedPath(stage, dirname(from));
        await assertContainedPath(preserved, to);
        const stat = await lstat(from, { throwIfNoEntry: false });
        if (!stat && !missingStaged.has(path)) continue;
        await mkdir(dirname(to), { recursive: true, mode: 0o700 });
        if (stat?.isSymbolicLink()) await symlink(await readlink(from, { encoding: "buffer" }), to);
        else if (stat?.isFile()) await copyFile(from, to);
        else if (!stat) {
            const entry = await git("--literal-pathspecs", "ls-files", "--stage", "-z", "--", path);
            const blob = /^(100644|100755|120000) ([a-f0-9]+) 0\t/.exec(entry);
            if (!blob) throw new Error(`Git could not find the staged file ${from}.`);
            const contents = await readGitBytes("cat-file", "blob", blob[2]!);
            if (blob[1] === "120000") await symlink(Buffer.from(contents), to);
            else await writeFile(to, contents, { mode: blob[1] === "100755" ? 0o700 : 0o600 });
        } else if (stat.isDirectory()) {
            // File-to-directory replacements appear as a deletion plus separate entries for the new files.
            if (entries.some((entry) => entry.slice(3) === path && entry[1] === "D")) {
                if (
                    await git(
                        "--literal-pathspecs",
                        "ls-files",
                        "--others",
                        "--ignored",
                        "--exclude-standard",
                        "-z",
                        "--",
                        path,
                    )
                )
                    throw new Error(`Reset would remove ignored files under ${from}. Staging was not reset.`);
                continue;
            }
            throw new Error(`Cannot save the staging directory ${from} as a stray file.`);
        } else throw new Error(`Cannot save the staging file ${from}.`);
        copied = true;
    }
    if (!copied) await writeFile(join(preserved, "git-status.txt"), `${entries.join("\n")}\n`);
    if (indexTree !== expectedTree && indexTree !== worktreeTree) {
        // Keep the index version as well when staged bytes differ from the files on disk.
        const metadata = await mkdtemp(join(preserved, ".index-"));
        const patch = await readGitBytes(
            "diff",
            "--binary",
            "--no-color",
            "--no-ext-diff",
            "--no-textconv",
            expectedTree,
            indexTree,
        );
        await writeFile(join(metadata, "staged.patch"), patch);
    }
    await input.assertCurrent();
    if (
        (await git("rev-parse", "--abbrev-ref", "HEAD")) !== "HEAD" ||
        (await git("rev-parse", "HEAD")) !== expectedHead ||
        (await mergeSource(stage)) !== undefined ||
        (await readStatus()) !== status ||
        (await git("write-tree")) !== indexTree ||
        (await captureWorktreeTree(stage)) !== worktreeTree
    )
        throw new Error(`Staging changed while saving its files. Check ${stage} and ${preserved}.`);
    // Reset can also trust stale stat data. Put the hidden bytes in the index so Git replaces them.
    if (hiddenTrackedEdit) await git("add", "--renormalize", "--", ".");
    await git("reset", "--hard", expectedHead);
    // Clean only paths already saved. Reset may change the rules in .gitignore.
    const untracked = entries.filter((entry) => entry.startsWith("?? ")).map((entry) => entry.slice(3));
    if (untracked.length) await git("--literal-pathspecs", "clean", "-fd", "--", ...untracked);
    if (
        (await readStatus()) ||
        (await captureWorktreeTree(stage)) !== expectedTree ||
        (await mergeSource(stage)) !== undefined
    )
        throw new Error(`Could not clean staging at ${stage}. Leftover files were saved at ${preserved}.`);
    await input.onPreservedFiles?.(preserved);
}

async function assertResetKeepsIgnoredFiles(stage: string, current: string, target: string) {
    const ignored = (await executionGit(stage, "ls-files", "--others", "--ignored", "--exclude-standard", "-z"))
        .split("\0")
        .filter(Boolean);
    if (!ignored.length) return;
    const written = await executionGit(
        stage,
        "diff",
        "--name-only",
        "-z",
        "--no-renames",
        "--diff-filter=AMT",
        current,
        target,
    );
    for (const path of written.split("\0").filter(Boolean)) {
        const blocker = ignored.find(
            (file) => file === path || file.startsWith(`${path}/`) || path.startsWith(`${file}/`),
        );
        if (blocker)
            throw new Error(`Restoring the landing commit would overwrite the ignored file ${join(stage, blocker)}.`);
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

async function restoreMergeIndex(cwd: string, tree: string) {
    // Leave hook edits in the working files for the repair turn.
    if ((await executionGit(cwd, "ls-files", "-u")) || (await executionGit(cwd, "write-tree")) !== tree)
        await executionGit(cwd, "read-tree", tree);
}

/** Start the recorded reintegration, or reopen the merge that a previous call started. */
export async function preparePublicationRepair(
    input: StagedPublicationInput,
    repair: PublicationRepairEvidence,
    fold?: HookCommitFold,
    beforeFold?: (fold: HookCommitFold) => Promise<void>,
) {
    await assertRepairConfiguration(input, repair);
    const { project, planId, signal } = input;
    const cwd = stagingPath(project, planId);
    let result;
    if (fold?.site === "repair_reintegration") {
        await input.assertCurrent();
        const stage = await readPublicationRepairCheckout(project, planId, repair);
        if (stage.merging) throw new Error(`The pending hook adjustment lost its commit at ${cwd}.`);
        result = await resumeHookCommitFold(cwd, fold, stage.head, signal);
    } else if (
        repair.previousRepairCommit &&
        (await stagingExists(project, planId)) &&
        (await executionGit(cwd, "rev-parse", "--abbrev-ref", "HEAD")) === "HEAD" &&
        (await executionGit(cwd, "rev-parse", "HEAD")) === repair.previousRepairCommit &&
        (await mergeSource(cwd)) === undefined
    ) {
        await preserveAndResetStagingStrays(input, cwd, repair.previousRepairCommit);
        if (!(await gitContains(cwd, repair.targetHead, repair.previousRepairCommit)))
            await prepareStagingCommit(input, cwd, repair.previousRepairCommit);
        const expectedTree = await mergeTree(cwd, repair.previousRepairCommit, repair.targetHead, signal);
        await input.assertCurrent();
        try {
            result = await commitThroughHooks(
                cwd,
                "repair_reintegration",
                expectedTree,
                ["merge", "--no-ff", "--no-edit", "--", repair.targetHead],
                { signal, beforeFold },
            );
        } catch (error) {
            if (signal?.aborted) throw error;
            if (error instanceof HookRejected) {
                const stage = await readPublicationRepairCheckout(project, planId, repair);
                if (!stage.merging)
                    throw new Error(`The rejected commit changed the merge at ${cwd}.`, { cause: error });
                if (expectedTree) await restoreMergeIndex(cwd, expectedTree);
                throw error;
            }
            if ((await mergeSource(cwd)) !== repair.targetHead || !(await executionGit(cwd, "ls-files", "-u")))
                throw error;
        }
    }
    const stage = await readPublicationRepairCheckout(project, planId, repair);
    if (
        result &&
        (stage.head !== result.commit ||
            stage.merging ||
            (await executionGit(cwd, "status", "--porcelain", "--untracked-files=all")))
    )
        throw new Error(`The publication reintegration is no longer clean. Its files are preserved at ${cwd}.`);
    if (stage.merging) await prepareStagingCommit(input, stage.cwd, stage.head, repairParents(repair)[1]);
    return { ...stage, adjustment: result?.adjustment };
}

/** Seal staged resolutions, or accept an existing clean merge commit with the recorded parents. */
export async function sealPublicationRepair(
    input: StagedPublicationInput,
    repair: PublicationRepairEvidence,
    fold?: HookCommitFold,
    beforeFold?: (fold: HookCommitFold) => Promise<void>,
) {
    await assertRepairConfiguration(input, repair);
    return await withLanding(input, async () => {
        await input.assertCurrent();
        const { project, planId, signal } = input;
        const stage = await readPublicationRepairCheckout(project, planId, repair);
        const incomplete = new PublicationRepairIncomplete(
            `Finish and stage the conflict resolutions at ${stage.cwd} before reporting completion.`,
        );
        if (fold) {
            if (stage.merging) throw new Error(`The pending hook adjustment lost its commit at ${stage.cwd}.`);
            return await resumeHookCommitFold(stage.cwd, fold, stage.head, signal);
        }
        if (await executionGit(stage.cwd, "ls-files", "-u")) throw incomplete;
        const tree = await executionGit(stage.cwd, "write-tree");
        if ((await captureWorktreeTree(stage.cwd)) !== tree) throw incomplete;
        if (!stage.merging) {
            if ((await executionGit(stage.cwd, "rev-parse", "HEAD^{tree}")) !== tree) throw incomplete;
            return { commit: stage.head };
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
        const result = await commitThroughHooks(stage.cwd, "repair_seal", tree, ["commit", "--no-edit"], {
            signal,
            beforeFold,
        }).catch(async (error: Error) => {
            if (error instanceof HookRejected) {
                const rejected = await readPublicationRepairCheckout(project, planId, repair);
                if (!rejected.merging)
                    throw new Error(`The rejected commit changed the merge at ${stage.cwd}.`, { cause: error });
                // Keep the staged resolution. Leave any hook edits in the working files for the repair turn.
                await restoreMergeIndex(stage.cwd, tree);
            }
            throw error;
        });
        const sealed = await readPublicationRepairCheckout(project, planId, repair);
        if (
            sealed.merging ||
            sealed.head !== result.commit ||
            (await captureWorktreeTree(sealed.cwd)) !== (result.adjustment?.committedTree ?? tree) ||
            (await executionGit(sealed.cwd, "status", "--porcelain", "--untracked-files=all"))
        )
            throw new Error(
                `The sealed publication repair is no longer clean. Its files are preserved at ${sealed.cwd}.`,
            );
        return result;
    });
}

async function repairEvidence(input: StagedPublicationInput, landing: Landing): Promise<PublicationRepairEvidence> {
    await input.assertCurrent();
    return {
        landingBranch: input.landingBranch,
        targetHead: landing.targetHead,
        sourceCommit: input.sourceCommit,
        createRemote: landing.createRemote,
        remote: input.remote,
        remoteConfiguration: await remoteConfiguration(input.project, input.remote),
    };
}

async function reportConflict(input: StagedPublicationInput, landing: Landing, stage: string) {
    if (
        (await mergeSource(stage)) === input.sourceCommit &&
        (await executionGit(stage, "rev-parse", "HEAD")) === landing.targetHead &&
        (await executionGit(stage, "ls-files", "-u"))
    )
        throw new PublicationConflict(await repairEvidence(input, landing), stage);
}

async function stageSource(input: StagedPublicationInput, landing: Landing, stage: string) {
    const { targetHead } = landing;
    const { sourceCommit, signal, stagingMerge, onStagingMerge } = input;
    const preserved = `The publication checkout is preserved at ${stage}.`;
    const merge = { targetHead, sourceCommit };
    const saved =
        stagingMerge?.targetHead === targetHead && stagingMerge.sourceCommit === sourceCommit
            ? stagingMerge
            : undefined;
    if (stagingMerge && !saved) throw new Error(`The landing branch or reviewed source changed. ${preserved}`);
    if ((await executionGit(stage, "rev-parse", "--abbrev-ref", "HEAD")) !== "HEAD")
        throw new Error(`The publication checkout is no longer detached. ${preserved}`);
    let commit = await executionGit(stage, "rev-parse", "HEAD");
    let result;
    let expectedTree;
    if (saved?.fold) {
        result = await resumeHookCommitFold(stage, saved.fold, commit, signal);
        commit = result.commit;
    }
    await reportConflict(input, landing, stage);
    if ((await mergeSource(stage)) !== undefined) throw new Error(`A merge is still in progress. ${preserved}`);
    const commitChanged = `The landing branch or reviewed source changed. ${preserved}`;
    if (saved?.commit && !saved.fold && commit !== saved.commit) throw new Error(commitChanged);
    if (saved && !saved.commit && !result && commit !== targetHead) throw new Error(commitChanged);
    if (!result) {
        await preserveAndResetStagingStrays(input, stage, commit);
        if (
            !saved &&
            commit !== targetHead &&
            !(commit === sourceCommit && (await gitContains(stage, targetHead, commit))) &&
            (await executionGit(stage, "show", "-s", "--format=%P", commit)) !== `${targetHead} ${sourceCommit}`
        ) {
            await input.assertCurrent();
            if (
                (await executionGit(stage, "rev-parse", "--abbrev-ref", "HEAD")) !== "HEAD" ||
                (await executionGit(stage, "rev-parse", "HEAD")) !== commit ||
                (await mergeSource(stage)) !== undefined ||
                (await executionGit(stage, "status", "--porcelain", "--untracked-files=all")) ||
                (await captureWorktreeTree(stage)) !== (await executionGit(stage, "rev-parse", `${commit}^{tree}`))
            )
                throw new Error(`Staging changed before restoring the landing commit. ${preserved}`);
            await assertResetKeepsIgnoredFiles(stage, commit, targetHead);
            await executionGitWithSignal(stage, signal, "reset", "--hard", targetHead);
            commit = targetHead;
        }
    }
    if (commit === targetHead && !result && !saved?.commit) {
        const needsCommit = await mergeNeedsCommit(stage, targetHead, sourceCommit, signal);
        if (needsCommit) {
            await prepareStagingCommit(input, stage, targetHead);
            expectedTree = await mergeTree(stage, targetHead, sourceCommit, signal);
        }
        await input.assertCurrent();
        try {
            if (needsCommit) {
                result = await commitThroughHooks(
                    stage,
                    "staging_merge",
                    expectedTree,
                    ["merge", "--no-edit", "--", sourceCommit],
                    {
                        signal,
                        beforeFold: onStagingMerge && ((fold) => onStagingMerge({ ...merge, fold })),
                    },
                );
                commit = result.commit;
            } else {
                await executionGitWithSignal(stage, signal, "merge", "--ff-only", "--no-edit", "--", sourceCommit);
                commit = await executionGit(stage, "rev-parse", "HEAD");
            }
        } catch (error) {
            if (signal?.aborted) throw error;
            if (
                error instanceof HookRejected &&
                (await executionGit(stage, "rev-parse", "HEAD")) === targetHead &&
                (await mergeSource(stage)) === sourceCommit
            ) {
                if (expectedTree) await restoreMergeIndex(stage, expectedTree);
                throw new PublicationHookRejected(await repairEvidence(input, landing), stage, error.output);
            }
            await reportConflict(input, landing, stage);
            throw new Error(`Could not integrate the Plan. ${preserved}`, { cause: error });
        }
    }
    if (!saved && !result && commit === sourceCommit && (await gitContains(stage, targetHead, commit))) return commit;
    if (
        (saved?.commit && !saved.fold && commit !== saved.commit) ||
        (await executionGit(stage, "show", "-s", "--format=%P", commit)) !== `${targetHead} ${sourceCommit}`
    )
        throw new Error(`The landing branch or reviewed source changed. ${preserved}`);
    expectedTree =
        result?.adjustment?.committedTree ??
        saved?.adjustment?.committedTree ??
        saved?.fold?.tree ??
        expectedTree ??
        (result ? undefined : await mergeTree(stage, targetHead, sourceCommit, signal));
    if (
        (expectedTree
            ? (await executionGit(stage, "rev-parse", `${commit}^{tree}`)) !== expectedTree
            : !result && !saved?.commit) ||
        (await executionGit(stage, "status", "--porcelain", "--untracked-files=all"))
    )
        throw new Error(`The staging merge tree changed. ${preserved}`);
    if (result) await onStagingMerge?.({ ...merge, ...result });
    return commit;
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
            if (checkout.merging || checkout.head !== repair.commit)
                throw new Error(
                    `The staging checkout is no longer at the accepted repair commit ${repair.commit}. Its files are preserved at ${stage}.`,
                );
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
            await preserveAndResetStagingStrays(input, stage, repair.commit);
        }
        const stagedCommit = input.stagingMerge?.commit;
        if (
            !repair &&
            input.stagingMerge?.sourceCommit === sourceCommit &&
            stagedCommit &&
            !createRemote &&
            (await gitContains(project.root, stagedCommit, targetHead))
        )
            return stagedCommit;
        const exists = await stagingExists(project, planId);
        if (!repair && !input.stagingMerge && (await gitContains(project.root, sourceCommit, targetHead))) {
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
        const commit = repair ? repair.commit : await stageSource(input, landing, stage);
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
