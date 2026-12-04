import { projects } from "@runwield/projects";
import type { WorktreeProjectContext } from "./registry-inspection.ts";
import { mkdtemp, rename } from "node:fs/promises";
import { tmpdir } from "node:os";
import { captureForegroundProcess } from "@runwield/resources/process";
import {
    lstat as fsLstat,
    mkdir as fsMkdir,
    readFile as fsReadFile,
    rm as fsRm,
    writeFile as fsWriteFile,
} from "node:fs/promises";
import { parse as parseJsonc } from "@runwield/parsing/jsonc";
import { basename, dirname, join, relative } from "node:path";
import { enterProjectRuntime, resolveProjectRuntimeLayout } from "./layout.ts";
import { homeProjectRuntimeLayout } from "./home.ts";
import { activeRegistryLayout } from "./registry-driver.ts";
import { ensureRunWieldOwnedGitignoreBlock, RUNWIELD_GITIGNORE_BLOCK } from "./owned-paths.ts";

/** Versionable setup artifacts; these are not disposable .wld/internal runtime state. */
export const PROJECT_CONTEXT_PATHS = [".wld/settings.json", "docs/domain-language.md"] as const;

async function git(cwd: string, args: string[]) {
    const result = await captureForegroundProcess("git", { cwd, args });
    return {
        code: result.code,
        stdout: new TextDecoder().decode(result.stdout),
        stderr: new TextDecoder().decode(result.stderr),
    };
}

export async function readProjectContextFile(root: string, path: string): Promise<string | null> {
    // Setup paths must stay inside their checkout, including parent directories.
    let current = root;
    for (const part of path.split("/")) {
        current = join(current, part);
        try {
            if ((await fsLstat(current)).isSymbolicLink()) {
                throw new Error(`Cannot carry project context through a symlink: ${path}`);
            }
        } catch (error) {
            if (error instanceof Error && "code" in error && error.code === "ENOENT") return null;
            throw error;
        }
    }
    return await fsReadFile(current, "utf8");
}

export async function readProjectContextRevision(root: string, ref: string, path: string): Promise<string | null> {
    const entry = await git(root, ["ls-tree", ref, "--", path]);
    if (entry.code !== 0) throw new Error(entry.stderr);
    if (!entry.stdout) return null;
    if (!/^100[0-7]{3} blob /.test(entry.stdout)) {
        throw new Error(`Project context must be a regular file: ${ref}:${path}`);
    }
    const result = await git(root, ["show", `${ref}:${path}`]);
    if (result.code !== 0) throw new Error(result.stderr);
    return result.stdout;
}

async function mergeContext(root: string, path: string, base: string, source: string, target: string): Promise<string> {
    const temporary = await mkdtemp(join(tmpdir(), "runwield-project-context-"));
    try {
        const paths = ["target", "base", "source"].map((name) => join(temporary, name));
        for (const [index, content] of [target, base, source].entries()) {
            await fsWriteFile(paths[index], content);
        }
        const result = await git(root, ["merge-file", "-p", ...paths]);
        if (result.code !== 0) {
            throw new Error(
                `Uncommitted project context conflicts with the worktree target: ${path}. ` +
                    "The original files are unchanged; reconcile this file before retrying execution.",
            );
        }
        return result.stdout;
    } finally {
        await fsRm(temporary, { recursive: true });
    }
}

/**
 * Capture only uncommitted setup files (staged, unstaged, untracked, or ignored).
 * Merge against the source HEAD so another target branch keeps its own changes.
 * Resolve conflicts before creating a worktree, without modifying the source index.
 */
export async function captureWorktreeProjectContext(root: string, targetRef: string): Promise<WorktreeProjectContext> {
    const files: WorktreeProjectContext["files"] = [];
    for (const path of PROJECT_CONTEXT_PATHS) {
        const source = await readProjectContextFile(root, path);
        if (source === null) continue;
        const base = await readProjectContextRevision(root, "HEAD", path);
        if (source === base) continue;
        const target = await readProjectContextRevision(root, targetRef, path);
        if (source === target) continue;
        const content = target === base ? source : await mergeContext(root, path, base ?? "", source, target ?? "");
        files.push({
            path,
            content,
            ...((await isOwnedProjectContext(root, path)) ? { sourceDigest: await digest(source) } : {}),
        });
    }
    const ignore = await readProjectContextFile(root, ".gitignore");
    return { files, ownedGitignore: ignore?.includes(RUNWIELD_GITIGNORE_BLOCK.split("\n")[0]) ?? false };
}

/** Only call on a newly created checkout; resumed worktrees own their local edits. */
export async function materializeWorktreeProjectContext(
    root: string,
    context: WorktreeProjectContext,
    reservedBase?: string,
): Promise<void> {
    if (
        !context ||
        typeof context.ownedGitignore !== "boolean" ||
        !Array.isArray(context.files) ||
        context.files.some(
            (file) =>
                !file ||
                !PROJECT_CONTEXT_PATHS.some((path) => path === file.path) ||
                typeof file.content !== "string" ||
                (file.sourceDigest !== undefined && !/^[0-9a-f]{64}$/.test(file.sourceDigest)),
        )
    )
        throw new Error("Invalid recorded worktree project context.");
    for (const file of context.files) {
        const current = await readProjectContextFile(root, file.path);
        if (
            reservedBase &&
            current !== file.content &&
            current !== (await readProjectContextRevision(root, reservedBase, file.path))
        )
            throw new Error(`Project context changed during interrupted worktree creation: ${file.path}`);
        await fsMkdir(dirname(join(root, file.path)), { recursive: true });
        await fsWriteFile(join(root, file.path), file.content);
    }
    // Recreate only our managed block, never copy unrelated source ignore edits.
    if (context.ownedGitignore || context.files.length > 0) {
        await readProjectContextFile(root, ".gitignore");
        await ensureRunWieldOwnedGitignoreBlock(root);
    }
    if (context.files.length > 0) {
        const receipt = await materializedContextReceipt(root);
        const files = [];
        for (const file of context.files) {
            files.push({ path: file.path, digest: await digest(file.content), sourceDigest: file.sourceDigest });
        }
        const internalRoot = dirname(receipt);
        await readProjectContextFile(dirname(internalRoot), join(basename(internalRoot), basename(receipt)));
        await fsMkdir(dirname(receipt), { recursive: true });
        await fsWriteFile(receipt, JSON.stringify({ files }) + "\n");
    }
}

async function materializedContextReceipt(root: string): Promise<string> {
    const held = activeRegistryLayout();
    if (!held) {
        await enterProjectRuntime(root);
        return receiptPath(root);
    }
    // Runtime adoption takes the registry lock after the adoption lock. A fresh
    // checkout needs only its Project binding to record these transferred bytes.
    const admission = await projects.checkout.admit(root);
    if (admission.kind !== "existing") throw new Error("The new worktree checkout could not be admitted.");
    const layout = homeProjectRuntimeLayout(admission.identity);
    if (layout.primary.worktreeRegistryPath !== held.primary.worktreeRegistryPath)
        throw new Error("The new worktree checkout belongs to a different Project registry.");
    const path = join(layout.selected.internalRoot, "worktree-project-context.json");
    const home = admission.identity.executionAccountHome;
    await readProjectContextFile(home, relative(home, path).split("\\").join("/"));
    return path;
}

interface ContextReceiptFile {
    path: string;
    digest: string;
    sourceDigest?: string;
    owned?: boolean;
}

interface ContextReceipt {
    files: ContextReceiptFile[];
}

async function readContextReceipt(root: string): Promise<ContextReceipt> {
    try {
        const receipt: ContextReceipt = JSON.parse(await fsReadFile(receiptPath(root), "utf8"));
        return { files: Array.isArray(receipt?.files) ? receipt.files : [] };
    } catch (error) {
        if ((error instanceof Error && "code" in error && error.code === "ENOENT") || error instanceof SyntaxError) {
            return { files: [] };
        }
        throw error;
    }
}

/** Versionable receipt paths remain delivery inputs after their validated repair. */
export async function recordedProjectContextPaths(root: string): Promise<string[]> {
    const receipt = await readContextReceipt(root);
    const paths: string[] = [];
    for (const path of PROJECT_CONTEXT_PATHS) {
        const file = receipt.files.find((entry) => entry?.path === path);
        if (
            typeof file?.digest === "string" &&
            /^[a-f0-9]{64}$/.test(file.digest) &&
            (await readProjectContextFile(root, path)) !== null
        )
            paths.push(path);
    }
    return paths;
}

export interface ValidationSettingsWrite {
    primaryRoot: string;
    executionRoot: string;
    before: string | null;
    ownedPrimary: boolean;
}

/** Snapshot ownership before the host writes, so existing user edits are not adopted. */
export async function captureValidationSettingsWrite(executionRoot: string): Promise<ValidationSettingsWrite> {
    const primaryRoot = projects.checkout.primaryRoot(executionRoot);
    const path = ".wld/settings.json";
    const before = await readProjectContextFile(primaryRoot, path);
    const head = await git(primaryRoot, ["rev-parse", "HEAD"]);
    const ownedPrimary =
        head.code === 0 &&
        (before === (await readProjectContextRevision(primaryRoot, "HEAD", path)) ||
            (await isOwnedProjectContext(primaryRoot, path)) ||
            (await isUnchangedTransferredSource(primaryRoot, executionRoot, path)));
    return { primaryRoot, executionRoot, before, ownedPrimary };
}

type SettingValue = string | number | boolean | null | SettingValue[] | SettingValues;
interface SettingValues {
    [key: string]: SettingValue;
}

type ProjectCommandKey = "verification_command" | "worktree_setup_command";

/** The exact normalized bytes written by the settings API, for durable host-write intent. */
export function projectCommandSettingsContent(before: string | null, command: string, key: ProjectCommandKey): string {
    const settings = parseJsonc(before ?? "{}") as SettingValues;
    if (!settings || Array.isArray(settings) || typeof settings !== "object") {
        throw new Error("Project settings must be a JSON object before saving a command.");
    }
    return JSON.stringify({ ...settings, [key]: command }, null, 2);
}

function onlyCommandChanged(before: string | null, after: string, command: string, key: ProjectCommandKey): boolean {
    const previous = parseJsonc(before ?? "{}") as SettingValues;
    const current = parseJsonc(after) as SettingValues;
    if (current[key] !== command) return false;
    delete previous[key];
    delete current[key];
    return JSON.stringify(previous) === JSON.stringify(current);
}

/** Retain the host-written command's provenance without replacing other context receipts. */
export async function recordValidationSettingsWrite(
    snapshot: ValidationSettingsWrite,
    command: string,
    key: ProjectCommandKey = "verification_command",
): Promise<void> {
    const path = ".wld/settings.json";
    const execution = await readProjectContextFile(snapshot.executionRoot, path);
    if (execution === null) return;
    const primary = await readProjectContextFile(snapshot.primaryRoot, path);
    const sourceOwned =
        snapshot.ownedPrimary && primary !== null && onlyCommandChanged(snapshot.before, primary, command, key);
    const receipt = await readContextReceipt(snapshot.executionRoot);
    receipt.files = receipt.files.filter((file) => file?.path !== path);
    receipt.files.push({
        path,
        digest: await digest(execution),
        owned: sourceOwned,
        ...(sourceOwned ? { sourceDigest: await digest(primary) } : {}),
    });
    await enterProjectRuntime(snapshot.executionRoot);
    const target = receiptPath(snapshot.executionRoot);
    await fsMkdir(dirname(target), { recursive: true });
    const temporary = `${target}.${crypto.randomUUID()}.tmp`;
    await fsWriteFile(temporary, JSON.stringify(receipt) + "\n", { mode: 0o600 });
    await rename(temporary, target);
}

function receiptPath(root: string): string {
    return join(resolveProjectRuntimeLayout(root).selected.internalRoot, "worktree-project-context.json");
}

async function digest(content: string): Promise<string> {
    const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(content));
    return Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** Only the captured bytes count as preparation; later edits are implementation. */
export async function isTransferredProjectContext(root: string, path: string, ref?: string): Promise<boolean> {
    if (!PROJECT_CONTEXT_PATHS.some((candidate) => candidate === path)) return false;
    let receipt: ContextReceipt;
    try {
        receipt = JSON.parse(await fsReadFile(receiptPath(root), "utf8"));
    } catch (error) {
        if ((error instanceof Error && "code" in error && error.code === "ENOENT") || error instanceof SyntaxError) {
            return false;
        }
        throw error;
    }
    const recorded = Array.isArray(receipt?.files) ? receipt.files.find((file) => file?.path === path) : undefined;
    if (typeof recorded?.digest !== "string") return false;
    const content = ref ? await readProjectContextRevision(root, ref, path) : await readProjectContextFile(root, path);
    return content !== null && (await digest(content)) === recorded.digest;
}

/** Transfer identity alone does not prove that RunWield authored the copied edits. */
export async function isOwnedProjectContext(root: string, path: string): Promise<boolean> {
    const receipt = await readContextReceipt(root);
    const file = receipt.files.find((entry) => entry?.path === path);
    return file?.owned === true && (await isTransferredProjectContext(root, path));
}

/** Remember successful Init output without copying or changing the output files. */
export async function recordInitializedProjectContext(root: string): Promise<void> {
    await enterProjectRuntime(root);
    const files = [];
    for (const path of PROJECT_CONTEXT_PATHS) {
        const content = await readProjectContextFile(root, path);
        if (content !== null) files.push({ path, digest: await digest(content), owned: true });
    }
    const receipt = receiptPath(root);
    await fsMkdir(dirname(receipt), { recursive: true });
    await fsWriteFile(receipt, JSON.stringify({ files }) + "\n");
}

/** Original source bytes may differ from the merged target bytes in the worktree. */
export async function isUnchangedTransferredSource(
    root: string,
    executionRoot: string,
    path: string,
): Promise<boolean> {
    if (!PROJECT_CONTEXT_PATHS.some((candidate) => candidate === path)) return false;
    let receipt: ContextReceipt;
    try {
        receipt = JSON.parse(await fsReadFile(receiptPath(executionRoot), "utf8"));
    } catch (error) {
        if ((error instanceof Error && "code" in error && error.code === "ENOENT") || error instanceof SyntaxError) {
            return false;
        }
        throw error;
    }
    const file = Array.isArray(receipt?.files) ? receipt.files.find((file) => file?.path === path) : undefined;
    const expected = file?.sourceDigest;
    if (typeof expected !== "string") return false;
    const content = await readProjectContextFile(root, path);
    return content !== null && (await digest(content)) === expected;
}
