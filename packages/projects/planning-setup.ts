import { assertContainedPath, atomicWriteTextFile } from "@runwield/resources/fs";
import { execFile } from "node:child_process";
import { lstat, mkdir, mkdtemp, readFile, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";

const setupPaths = [".wld/settings.json", "docs/domain-language.md", ".gitignore"] as const;
const managedIgnore =
    /^# BEGIN RunWield owned runtime state\r?\n[\s\S]*?^# END RunWield owned runtime state(?:\r?\n|$)/m;
const exec = promisify(execFile);
const git = (root: string, ...args: string[]) => exec("git", ["-C", root, ...args], { windowsHide: true });
const ignoreBlock = (text: string | null) => text?.match(managedIgnore)?.[0] ?? null;

export interface PlanningSetupFile {
    path: (typeof setupPaths)[number];
    before: string | null;
    after: string | null;
}

export function isPlanningSetup(files: PlanningSetupFile[]) {
    return (
        Array.isArray(files) &&
        files.every(
            (file) =>
                file &&
                setupPaths.includes(file.path) &&
                (file.before === null || typeof file.before === "string") &&
                (file.after === null || typeof file.after === "string"),
        )
    );
}

async function checkedOutFile(root: string, path: string): Promise<string | null> {
    const file = join(root, path);
    await assertContainedPath(root, file);
    try {
        if (!(await lstat(file)).isFile()) throw new Error(`Project setup must be a regular file: ${path}`);
        return await readFile(file, "utf8");
    } catch (error) {
        if (error instanceof Error && "code" in error && error.code === "ENOENT") return null;
        throw error;
    }
}

async function committedFile(
    root: string,
    ref: string,
    path: string,
    gitOptions: string[] = [],
): Promise<string | null> {
    const parent = dirname(path);
    if (parent !== ".") {
        const entry = (await git(root, ...gitOptions, "ls-tree", ref, "--", parent)).stdout;
        if (entry && !entry.startsWith("040000 tree "))
            throw new Error(`Project setup requires a directory at ${ref}:${parent}.`);
    }
    const entry = (await git(root, ...gitOptions, "ls-tree", ref, "--", path)).stdout;
    if (!entry) return null;
    if (!/^100[0-7]{3} blob /.test(entry)) throw new Error(`Project setup must be a regular file: ${ref}:${path}`);
    return (await git(root, ...gitOptions, "show", `${ref}:${path}`)).stdout;
}

async function mergeSetup(
    root: string,
    path: string,
    base: string | null,
    pending: string | null,
    target: string | null,
) {
    if (base === pending || pending === target) return target;
    if (base === target) return pending;
    const conflict = `Pending Project setup conflicts with the worktree source: ${path}. Reconcile the changes and try again.`;
    if (base === null || pending === null || target === null) throw new Error(conflict);
    const dir = await mkdtemp(join(tmpdir(), "runwield-planning-setup-"));
    try {
        const paths = ["target", "base", "pending"].map((name) => join(dir, name));
        await Promise.all([target, base, pending].map((content, index) => writeFile(paths[index], content)));
        return (await git(root, "merge-file", "-p", ...paths)).stdout;
    } catch (error) {
        if (
            error instanceof Error &&
            "code" in error &&
            typeof error.code === "number" &&
            error.code > 0 &&
            error.code <= 127
        )
            throw new Error(conflict, { cause: error });
        throw error;
    } finally {
        await rm(dir, { recursive: true });
    }
}

export async function capturePlanningSetup(root: string, startCommit: string, targetGitOptions?: string[]) {
    const files: PlanningSetupFile[] = [];
    const baseCommit = (await git(root, "rev-parse", "HEAD^{commit}")).stdout.trim();
    for (const path of setupPaths) {
        const pending = await checkedOutFile(root, path);
        const base = await committedFile(root, baseCommit, path);
        const primary = path === ".gitignore" ? ignoreBlock(pending) : pending;
        const previous = path === ".gitignore" ? ignoreBlock(base) : base;
        if (primary === previous) continue;
        const target = await committedFile(root, startCommit, path, targetGitOptions);
        let after: string | null;
        if (path === ".gitignore") {
            const before = ignoreBlock(target);
            const merged = await mergeSetup(root, path, previous, primary, before);
            if (merged === before) continue;
            const text = target ?? "";
            after = before
                ? text.replace(managedIgnore, () => merged ?? "")
                : `${text}${text && !text.endsWith("\n") ? "\n" : ""}${merged}`;
        } else {
            after = await mergeSetup(root, path, base, pending, target);
        }
        if (target !== after) files.push({ path, before: target, after });
    }
    return files;
}

export async function applyPlanningSetup(root: string, files: PlanningSetupFile[]) {
    for (const { path, before, after } of files) {
        const current = await checkedOutFile(root, path);
        if (current === after) continue;
        if (current !== before)
            throw new Error(`Project setup changed during worktree creation: ${path}. The files were preserved.`);
        const file = join(root, path);
        if (after === null) await unlink(file);
        else {
            await mkdir(dirname(file), { recursive: true });
            await atomicWriteTextFile(file, after);
        }
    }
}
