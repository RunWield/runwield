import { spawnNativeProcess } from "@runwield/resources/process";
import { isUtf8 } from "node:buffer";
import { execFile } from "node:child_process";
import { lstat, realpath } from "node:fs/promises";
import { basename, join, relative } from "node:path";
import { promisify } from "node:util";
import type { Project } from "./index.ts";
import { assertCleanWorktree, removeCleanWorktree } from "./review-git.ts";

export async function git(folder: string, ...args: string[]) {
    const result = await promisify(execFile)("git", ["-C", folder, ...args], {
        windowsHide: true,
    });
    return result.stdout.trim();
}

export async function assertCompleteWorktree(path: string, commit: string) {
    // Index flags can hide missing files. The default ls-tree format with -z emits raw path bytes.
    const abort = new AbortController();
    const tree = spawnNativeProcess("git", {
        cwd: path,
        args: ["--no-replace-objects", "ls-tree", "-rtz", commit],
        stdin: "null",
        stdout: "piped",
        stderr: "piped",
        signal: abort.signal,
    });
    const completed = Promise.all([tree.status, new Response(tree.stderr).text()]);
    const prefix = Buffer.from(`${path}/`);
    let remainder: Buffer = Buffer.alloc(0);
    try {
        for await (const chunk of tree.stdout) {
            const bytes = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
            const entries = remainder.length ? Buffer.concat([remainder, bytes]) : bytes;
            let offset = 0;
            for (let end = entries.indexOf(0); end !== -1; end = entries.indexOf(0, offset)) {
                const entry = entries.subarray(offset, end);
                offset = end + 1;
                const mode = entry.toString("ascii", 0, 6);
                if (mode === "160000") continue; // A checkout does not populate submodules.
                const file = entry.subarray(entry.indexOf(9) + 1);
                const stat = await lstat(Buffer.concat([prefix, file]), { throwIfNoEntry: false });
                // Check parent directories first so a symlink cannot stand in for a committed directory.
                const present = mode === "040000" ? stat?.isDirectory() : stat?.isFile() || stat?.isSymbolicLink();
                if (!present) {
                    const name = isUtf8(file) ? JSON.stringify(file.toString()) : `path bytes ${file.toString("hex")}`;
                    throw new Error(
                        `The checkout at ${path} is incomplete at ${name}. Restore the missing committed files before resuming. Local files were preserved.`,
                    );
                }
            }
            remainder = entries.subarray(offset);
        }
        const [status, stderr] = await completed;
        if (!status.success)
            throw new Error(
                `Could not list commit ${commit} at ${path}: git exited with ${status.code}. ${stderr.trim()}`,
            );
        if (remainder.length)
            throw new Error(`Git returned an incomplete tree listing for commit ${commit} at ${path}.`);
    } finally {
        abort.abort();
        await Promise.allSettled([completed]);
    }
}

export async function isSameFilesystemPath(left: string, right: string) {
    try {
        return (await realpath(left)) === (await realpath(right));
    } catch (error) {
        if (error instanceof Error && "code" in error && error.code === "ENOENT") return false;
        throw error;
    }
}

export async function verifyWorktreeBranch(project: Project, path: string, branch: string) {
    const invalid = `Invalid worktree branch: ${branch}`;
    const checked = await git(project.root, "check-ref-format", "--branch", branch).catch((cause) => {
        throw new Error(invalid, { cause });
    });
    if (checked !== branch) throw new Error(invalid);
    const ref = `refs/heads/${branch}`;
    const namespace = `refs/heads/${branch.split("/", 1)[0]}`;
    const refs = (await git(project.root, "for-each-ref", "--format=%(refname)", "--", namespace)).split("\n");
    const conflict = refs.find((name) => name.startsWith(`${ref}/`) || ref.startsWith(`${name}/`));
    if (conflict)
        throw new Error(`Branch ${branch} conflicts with existing branch ${conflict.slice("refs/heads/".length)}.`);
    const canonicalPath = join(await realpath(project.path), relative(project.path, path));
    const listing = await git(project.root, "worktree", "list", "--porcelain", "-z");
    if (!listing.startsWith("worktree ")) throw new Error(`Could not verify Git worktrees for ${path}.`);
    for (const record of listing.split("\0\0")) {
        const [location, ...fields] = record.split("\0");
        if (!location?.startsWith("worktree ") || !fields.includes(`branch ${ref}`)) continue;
        const listed = location.slice("worktree ".length);
        if (listed !== path && listed !== canonicalPath && !(await isSameFilesystemPath(listed, path)))
            throw new Error(`Branch ${branch} is already checked out at ${listed}, not ${path}.`);
    }
    return refs.includes(ref);
}

export function branchHead(root: string, branch: string) {
    return git(root, "rev-parse", "--verify", "--end-of-options", `refs/heads/${branch}^{commit}`);
}

export async function folderState(path: string) {
    const folder = await lstat(path).catch((error: Error & { code?: string }) => {
        if (error.code === "ENOENT") return undefined;
        throw new Error(`The saved worktree folder at ${path} could not be read.`, { cause: error });
    });
    if (folder && !folder.isDirectory()) throw new Error(`The saved worktree at ${path} is not a directory.`);
    return folder;
}

export async function inspectWorktree(project: Project, path: string) {
    const common = (cwd: string) => git(cwd, "rev-parse", "--path-format=absolute", "--git-common-dir");
    if (
        !(await isSameFilesystemPath(path, await git(path, "rev-parse", "--show-toplevel"))) ||
        !(await isSameFilesystemPath(await common(project.root), await common(path)))
    )
        throw new Error("The saved worktree does not belong to this checkout.");
    const branch = await git(path, "symbolic-ref", "--short", "HEAD");
    return { id: basename(path), path, branch };
}

export async function removeUnchangedWorktree(
    project: Project,
    path: string,
    branch: string,
    baseBranch: string,
    expectedHead: string,
) {
    if (branch === baseBranch) throw new Error(`The execution branch is the target branch ${baseBranch}.`);
    const tree = await folderState(path)
        .then((folder) => (folder ? inspectWorktree(project, path) : undefined))
        .catch((cause) => {
            throw new Error(`Could not verify the registered worktree at ${path}. ${String(cause)}`, { cause });
        });
    if (tree && tree.branch !== branch) throw new Error(`The worktree is on ${tree.branch}, not ${branch}.`);

    const ref = `refs/heads/${branch}`;
    const base = `refs/heads/${baseBranch}`;
    const branchExists = async () =>
        (await git(project.root, "for-each-ref", "--format=%(refname)", "--", ref)).split("\n").includes(ref);
    if (!tree && !(await branchExists())) return;
    if ((await branchHead(project.root, branch)) !== expectedHead)
        throw new Error(`The execution branch ${branch} changed after confirmation.`);
    await git(project.root, "--no-replace-objects", "merge-base", "--is-ancestor", expectedHead, base);
    const deleteBranch = () =>
        git(
            project.root,
            "-c",
            `branch.${branch}.remote=.`,
            "-c",
            `branch.${branch}.merge=${base}`,
            "branch",
            "-d",
            "--",
            branch,
        );
    if (!tree) {
        await deleteBranch();
        return;
    }
    await assertCleanWorktree(path, expectedHead);
    // Detach at the same commit without changing any files. Git can then check and delete the branch before
    // removing the checkout. If either command fails, put the checkout back on its branch.
    await git(path, "update-ref", "--no-deref", "HEAD", expectedHead, expectedHead);
    try {
        await deleteBranch();
        await removeCleanWorktree(project.root, path, expectedHead);
    } catch (error) {
        try {
            if (!(await branchExists())) await git(project.root, "update-ref", ref, expectedHead, "");
            if ((await branchHead(project.root, branch)) !== expectedHead)
                throw new Error(`The branch ${branch} is no longer at the confirmed commit.`);
            await git(path, "symbolic-ref", "HEAD", ref);
        } catch (restoreError) {
            throw new Error(`${String(error)} Could not restore ${branch} at ${path}: ${String(restoreError)}`);
        }
        throw error;
    }
}
