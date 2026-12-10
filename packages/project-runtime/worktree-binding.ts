import { join } from "node:path";
import { projects, resolveStandardGitCheckout, type ProjectIdentity } from "@runwield/projects";
import { captureForegroundProcess } from "@runwield/resources/process";
import type { PublicationAttempt } from "@runwield/workflow-publication-format";
import { lstat, readFile, realpath } from "node:fs/promises";
import { enter, enterForWorktreeIntegration, ProjectRuntimeReadPendingError } from "./layout.ts";
import { homeProjectRuntimeLayout, inspectHomeProjectRuntime } from "./home.ts";
import { ProjectRuntimeEntryRefusedError } from "./layout-contract.ts";
import { activeRegistryLayout, findById, withWorktreeRegistryMutation } from "./registry-driver.ts";
import {
    readInspectedWorktreeRegistry,
    type WorktreeRegistryEntry,
    type WorktreeRegistryInspection,
} from "./registry-inspection.ts";

type WorktreePublicationProgress = Pick<
    PublicationAttempt,
    "planId" | "attemptId" | "phase" | "updatedAt" | "verifiedAt" | "failure"
>;

export interface WorktreeSnapshot {
    id: string;
    planName: string;
    planId?: string;
    purpose: "planning" | "execution";
    status: WorktreeRegistryEntry["status"];
    path: string;
    branch: string;
    baseBranch: string;
    baseRef: string;
    baseCommit: string;
    baseTree?: string;
    executionBaselineTree?: string;
    implementationCommit?: string;
    createdAt: string;
    updatedAt: string;
    publication?: WorktreePublicationProgress;
    reattachmentPending?: true;
    /** Disposition of the previous branch when replacing a checkout. */
    retiredBranch?: "removed" | "retained";
}

interface AttachedWorktreeHead {
    kind: "attached";
    path: string;
    branch: string;
    headCommit: string;
    checkoutId: string | null;
}

interface AttachedWorktree extends AttachedWorktreeHead {
    headTree: string;
    baseCommit: string;
    baseTree: string;
    dirty: boolean;
}

type WorktreeUnavailable = { kind: "missing" } | { kind: "unattached"; path: string; reason: string };
type WorktreeHeadInspection = AttachedWorktreeHead | WorktreeUnavailable;
export type WorktreeGitInspection = AttachedWorktree | WorktreeUnavailable;

export interface WorktreeBinding {
    readonly checkout: ProjectIdentity;
    readonly attemptId: string;
    readEntry(): Promise<WorktreeRegistryEntry | null>;
    mutate<Result>(run: (projectRoot: string) => Promise<Result>, mode?: "integration"): Promise<Result>;
}

export function snapshot(entry: WorktreeRegistryEntry): WorktreeSnapshot {
    const { publication } = entry;
    return {
        id: entry.id,
        planName: entry.planName,
        planId: entry.planId,
        status: entry.status,
        path: entry.path,
        branch: entry.branch,
        baseBranch: entry.baseBranch,
        baseRef: entry.baseRef,
        baseCommit: entry.baseCommit,
        baseTree: entry.baseTree,
        executionBaselineTree: entry.executionBaselineTree,
        implementationCommit: entry.implementationCommit,
        createdAt: entry.createdAt,
        updatedAt: entry.updatedAt,
        purpose: entry.status === "planning" ? "planning" : "execution",
        ...(entry.reattachment ? { reattachmentPending: true as const } : {}),
        ...(publication
            ? {
                  publication: {
                      planId: publication.planId,
                      attemptId: publication.attemptId,
                      phase: publication.phase,
                      updatedAt: publication.updatedAt,
                      verifiedAt: publication.verifiedAt,
                      failure: publication.failure,
                  },
              }
            : {}),
    };
}

export async function inspectCheckoutRegistry(checkout: ProjectIdentity): Promise<WorktreeRegistryInspection> {
    try {
        projects.home.assertStoreIdentity(checkout);
        const access = await inspectHomeProjectRuntime(checkout, { registryDiagnostics: true });
        if (access.kind === "blocked") throw new ProjectRuntimeEntryRefusedError(access);
        if (!access.worktreeRegistry && access.kind === "pending") throw new ProjectRuntimeReadPendingError();
        if (!access.worktreeRegistry) throw new Error("Worktree registry evidence is unavailable.");
        return access.worktreeRegistry;
    } catch (error) {
        return {
            version: 0,
            entries: [],
            integrityIssues: [],
            readError: error instanceof Error ? error : new Error(String(error)),
        };
    }
}

export function bindWorktree(checkout: ProjectIdentity, attemptId: string): WorktreeBinding {
    if (!/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(attemptId)) throw new Error("Invalid worktree attempt ID.");
    return {
        checkout,
        attemptId,
        async readEntry() {
            const inspection = await inspectCheckoutRegistry(checkout);
            if (inspection.readError) throw inspection.readError;
            return findInspectedEntry(inspection, attemptId);
        },
        async mutate(run, mode) {
            projects.home.assertStoreIdentity(checkout);
            return await projects.launch.withContext(checkout, async () => {
                // The publication adapter may already hold this repository's registry
                // transaction. Admission takes the registry lock after the adoption lock.
                const active = activeRegistryLayout();
                if (active) {
                    if (
                        active.primary.worktreeRegistryLockPath !==
                        homeProjectRuntimeLayout(checkout).primary.worktreeRegistryLockPath
                    )
                        throw new Error("The bound worktree belongs to a different registry transaction.");
                    return await run(checkout.checkoutRoot);
                }
                const layout = await (mode === "integration" ? enterForWorktreeIntegration(checkout) : enter(checkout));
                return await withWorktreeRegistryMutation(layout, async () => {
                    projects.home.assertStoreIdentity(checkout);
                    return await run(layout.selected.checkoutRoot);
                });
            });
        },
    };
}

export function findInspectedEntry(inspection: WorktreeRegistryInspection, attemptId: string) {
    const entries = readInspectedWorktreeRegistry(inspection);
    const issue = inspection.integrityIssues.find(
        ({ ids, kind }) => ids.includes(attemptId) && kind === "malformed_registry_entry",
    );
    if (issue) throw new Error(issue.message);
    return entries.find((entry) => entry?.id === attemptId) ?? null;
}

export async function readBoundEntry(projectRoot: string, binding: WorktreeBinding): Promise<WorktreeRegistryEntry> {
    const entry = await findById(projectRoot, binding.attemptId);
    if (!entry) throw new Error(`Worktree attempt ${binding.attemptId} is missing.`);
    return entry;
}

export async function gitResult(cwd: string, args: string[]) {
    const result = await captureForegroundProcess("git", {
        cwd,
        args,
        env: { GIT_NO_LAZY_FETCH: "1", GIT_OPTIONAL_LOCKS: "0" },
    });
    const decoder = new TextDecoder();
    return { code: result.code, stdout: decoder.decode(result.stdout), stderr: decoder.decode(result.stderr) };
}

export async function git(cwd: string, args: string[]) {
    const result = await gitResult(cwd, args);
    if (result.code) throw new Error(result.stderr.trim() || `Git command failed: ${args.join(" ")}`);
    return result.stdout;
}

interface GitWorktreeLocation {
    path: string;
    branch: string;
}

export async function listGitWorktreeLocations(projectRoot: string): Promise<GitWorktreeLocation[]> {
    return parseGitWorktreeLocations(await git(projectRoot, ["worktree", "list", "--porcelain", "-z"]));
}

/** Decode Git's NUL-delimited checkout listing without splitting whitespace in paths. */
export function parseGitWorktreeLocations(output: string): GitWorktreeLocation[] {
    const locations: GitWorktreeLocation[] = [];
    let current: GitWorktreeLocation | undefined;
    for (const field of output.split("\0")) {
        if (field.startsWith("worktree ")) {
            current = { path: field.slice("worktree ".length), branch: "" };
            locations.push(current);
        } else if (current && field.startsWith("branch refs/heads/")) {
            current.branch = field.slice("branch refs/heads/".length);
        }
    }
    return locations;
}

/** Verify the registration and read HEAD even when a pending branch update has changed its base. */
export async function inspectAttachedWorktreeHead(
    projectRoot: string,
    entry: WorktreeRegistryEntry | null,
    reservedLockReason?: string,
): Promise<WorktreeHeadInspection> {
    if (!entry) return { kind: "missing" };
    const unattached = (reason: string): WorktreeUnavailable => ({ kind: "unattached", path: entry.path, reason });
    try {
        const info = await lstat(entry.path);
        if (!info.isDirectory() || info.isSymbolicLink())
            return unattached("The recorded path is not a checkout directory.");
        const path = await realpath(entry.path);
        const locations = await listGitWorktreeLocations(projectRoot);
        const matches = locations.filter(({ branch }) => branch === entry.branch);
        if (matches.length !== 1 || (await realpath(matches[0].path)) !== path)
            return unattached("Git does not attach the recorded branch at the recorded path.");
        const fastWorktree = resolveStandardGitCheckout(path);
        const fastProject = resolveStandardGitCheckout(await realpath(projectRoot));
        let top: string;
        let commonDir: string;
        let checkoutCommonDir: string;
        let gitDirectory: string;
        let branch: string;
        let headCommit: string;
        if (fastWorktree?.kind === "git" && fastProject?.kind === "git") {
            top = fastWorktree.root;
            checkoutCommonDir = fastWorktree.common;
            gitDirectory = fastWorktree.admin;
            commonDir = fastProject.common;
            [branch, headCommit] = await Promise.all([
                git(path, ["symbolic-ref", "HEAD"]),
                git(path, ["rev-parse", "--verify", "HEAD"]),
            ]);
        } else {
            [top, commonDir, checkoutCommonDir, gitDirectory, branch, headCommit] = await Promise.all([
                git(path, ["rev-parse", "--show-toplevel"]),
                git(projectRoot, ["rev-parse", "--path-format=absolute", "--git-common-dir"]),
                git(path, ["rev-parse", "--path-format=absolute", "--git-common-dir"]),
                git(path, ["rev-parse", "--absolute-git-dir"]),
                git(path, ["symbolic-ref", "HEAD"]),
                git(path, ["rev-parse", "--verify", "HEAD"]),
            ]);
        }
        if (
            (await realpath(top.trimEnd())) !== path ||
            (await realpath(commonDir.trimEnd())) !== (await realpath(checkoutCommonDir.trimEnd())) ||
            branch.trimEnd() !== `refs/heads/${entry.branch}`
        )
            return unattached("The recorded path belongs to a different branch or repository.");
        const checkoutId = projects.checkout.gitRegistrationId(gitDirectory.trimEnd());
        if (!entry.checkoutId) {
            const registration = projects.checkout.inspect(projectRoot);
            if (
                registration.kind === "existing" &&
                projects.checkout.hasOtherRegistration(registration.identity, path, checkoutId)
            ) {
                const reserved =
                    reservedLockReason &&
                    (await readFile(join(gitDirectory.trimEnd(), "locked"), "utf8")).trimEnd() === reservedLockReason;
                if (!reserved)
                    return unattached("The older registry cannot distinguish two Git registrations at the same path.");
            }
        }
        if (entry.checkoutId && checkoutId !== entry.checkoutId)
            return unattached("The recorded worktree was replaced by a different Git checkout.");
        return {
            kind: "attached",
            path,
            branch: entry.branch,
            headCommit: headCommit.trimEnd(),
            checkoutId,
        };
    } catch (error) {
        return unattached(error instanceof Error ? error.message : String(error));
    }
}

export async function inspectEntryGit(
    projectRoot: string,
    entry: WorktreeRegistryEntry | null,
    reservedLockReason?: string,
): Promise<WorktreeGitInspection> {
    if (!entry) return { kind: "missing" };
    const head = await inspectAttachedWorktreeHead(projectRoot, entry, reservedLockReason);
    if (head.kind !== "attached") return head;
    const { path, headCommit } = head;
    try {
        let headTree: string;
        let baseCommit: string;
        let baseTree: string;
        let status: string;
        const hexSha = /^[0-9a-f]{40,64}$/i;
        if (hexSha.test(headCommit) && hexSha.test(entry.baseCommit)) {
            let batched: string;
            [batched, status] = await Promise.all([
                git(path, [
                    "rev-parse",
                    `${headCommit}^{tree}`,
                    `${entry.baseCommit}^{commit}`,
                    `${entry.baseCommit}^{tree}`,
                ]),
                git(path, ["status", "--porcelain", "-z", "--untracked-files=all"]),
            ]);
            const resolved = batched.trim().split("\n");
            if (resolved.length !== 3 || !resolved.every((line) => hexSha.test(line))) {
                throw new Error("Unexpected git rev-parse output while inspecting worktree entry.");
            }
            [headTree, baseCommit, baseTree] = resolved;
        } else {
            [headTree, baseCommit, baseTree, status] = await Promise.all([
                git(path, ["rev-parse", "--verify", `${headCommit}^{tree}`]),
                git(path, ["rev-parse", "--verify", "--end-of-options", `${entry.baseCommit}^{commit}`]),
                git(path, ["rev-parse", "--verify", "--end-of-options", `${entry.baseCommit}^{tree}`]),
                git(path, ["status", "--porcelain", "-z", "--untracked-files=all"]),
            ]);
        }
        if (
            baseCommit.trimEnd() !== entry.baseCommit ||
            (entry.baseTree && baseTree.trimEnd() !== entry.baseTree) ||
            (await gitResult(path, ["merge-base", "--is-ancestor", baseCommit.trimEnd(), headCommit])).code
        ) {
            return {
                kind: "unattached",
                path: entry.path,
                reason: "The checkout no longer contains the recorded base commit and tree.",
            };
        }
        return {
            ...head,
            headTree: headTree.trimEnd(),
            baseCommit: baseCommit.trimEnd(),
            baseTree: baseTree.trimEnd(),
            dirty: status.length > 0,
        };
    } catch (error) {
        return { kind: "unattached", path: entry.path, reason: error instanceof Error ? error.message : String(error) };
    }
}

export async function requireWorktreeAttachment(
    projectRoot: string,
    entry: WorktreeRegistryEntry,
    reservedLockReason?: string,
): Promise<AttachedWorktree> {
    const inspected = await inspectEntryGit(projectRoot, entry, reservedLockReason);
    if (inspected.kind !== "attached")
        throw new Error(inspected.kind === "unattached" ? inspected.reason : "The worktree is missing.");
    return inspected;
}
