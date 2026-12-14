import {
    matchesSealedRecordingEvidence,
    matchesSetupLifecycleEvidence,
    prepareSetupLifecycleEvidence,
    recoverSealedFormatting,
} from "./checkout-retained-document-evidence.ts";
import { loadPackageWorkflowPlan } from "./lifecycle-metadata.ts";
import { readCheckoutWorktree } from "@runwield/project-runtime/retained-worktrees";
import { assertManagedRuntimePath } from "@runwield/project-runtime/owned-paths";
import { resolveProjectRuntimeLayout } from "@runwield/project-runtime/layout";
import { projects } from "@runwield/projects";
import { checkoutPlanAccess } from "./checkout-access.ts";
import { captureForegroundProcess } from "@runwield/resources/process";
import fs, { lstat as fsLstat, mkdir as fsMkdir } from "node:fs/promises";
/**
 * Materialize and verify canonical Plan files inside execution worktrees.
 */

import { dirname, join, relative, sep as SEPARATOR } from "node:path";
import { writeObservedCheckoutMarkdown } from "./checkout-markdown.ts";
import { storedCheckoutPlanPath } from "./checkout-plan-read.ts";
import {
    decodePackageMarkdown,
    getPlanRevisionForText,
    mergeFrontMatterText,
    parsePlanFrontMatter,
    parsePlanTextStrict,
    planDocumentMarkdown,
} from "./format.ts";
import { assertContainedPath, atomicWriteTextFileIfAbsent } from "@runwield/resources/fs";
import { test as hasFrontMatter } from "@runwield/parsing/front-matter";

import { constants, type BigIntStats } from "node:fs";
import type { PlanFrontMatter } from "./document.ts";
import { resolveIndependentExecutionBase } from "./target-plan-read.ts";

export interface ReconciledPlanIdentity {
    from: string | undefined;
    to: string;
}
export interface ExecutionPlanFileResult {
    kind:
        | "present"
        | "restored"
        | "reconciled"
        | "absent"
        | "unreadable"
        | "malformed"
        | "symlink"
        | "non_regular"
        | "restore_failed";
    relativePath: string;
    path?: string;
    reason?: string;
    /** Revision of the exact bytes written by an absent-file restore. */
    restoredRevision?: string;
    /** Set when a diverged execution-copy Plan ID was reconciled to the canonical one. */
    healedPlanId?: ReconciledPlanIdentity;
}
export interface LoadedCanonicalExecutionPlanSource {
    kind: "loaded";
    path: string;
    relativePath: string;
    markdown: string;
    attrs: PlanFrontMatter;
}
export type CanonicalExecutionPlanSource = LoadedCanonicalExecutionPlanSource | ExecutionPlanFileResult;
interface VerifiedParentChain {
    ok: true;
}
interface CanonicalParentFailure {
    ok: false;
    kind: "absent" | "unreadable" | "symlink" | "non_regular";
    reason: string;
}
type CanonicalParentInspection = VerifiedParentChain | CanonicalParentFailure;
interface ExecutionParentFailure {
    ok: false;
    kind: "symlink" | "non_regular" | "restore_failed";
    path: string;
    reason: string;
}
type ExecutionParentInspection = VerifiedParentChain | ExecutionParentFailure;
export interface EnsureExecutionPlanFileOptions {
    executionCwd: string;
    planName: string;
    canonicalSource: Pick<LoadedCanonicalExecutionPlanSource, "markdown" | "attrs">;
    reconcileFromCanonical?: boolean;
    replaceFromCanonical?: boolean;
}
export interface PrepareExecutionPlanFileOptions {
    projectRoot: string;
    executionCwd: string;
    planName: string;
    executionAuthoritative?: boolean;
}
export interface RestoreExecutionPlanFromBaselineOptions {
    expectedPlanId: string;
    /** The original attempt's locator. Plans reads and verifies the registry before accepting legacy bytes. */
    attempt?: { projectRoot: string; worktreeId: string };
    executionCwd: string;
    planName: string;
    baselineTree: string;
}

function isPlanId(value: PlanFrontMatter[keyof PlanFrontMatter]): value is string {
    return typeof value === "string" && value.trim().length > 0;
}

function mustReconcilePlanId(canonicalPlanId: PlanFrontMatter["planId"], executionPlanId: PlanFrontMatter["planId"]) {
    return isPlanId(canonicalPlanId) && canonicalPlanId !== executionPlanId;
}

function hasPlanIdConflict(canonicalPlanId: PlanFrontMatter["planId"], executionPlanId: PlanFrontMatter["planId"]) {
    return isPlanId(canonicalPlanId) && isPlanId(executionPlanId) && canonicalPlanId !== executionPlanId;
}

/**
 * Metadata required to start execution comes from the locked canonical Plan.
 * The worktree can contain an older committed copy when readiness was recorded
 * only in the primary checkout. Reconcile only those RunWield-owned fields; the
 * execution copy's user-owned body and unrelated Front Matter remain untouched.
 */
function executionMetadataOverrides(canonicalAttrs: PlanFrontMatter, executionAttrs: PlanFrontMatter) {
    const overrides: Partial<PlanFrontMatter> = {};
    if (executionAttrs.classification !== canonicalAttrs.classification) {
        overrides.classification = canonicalAttrs.classification;
    }
    if (executionAttrs.status !== canonicalAttrs.status) {
        overrides.status = canonicalAttrs.status;
    }
    // At initial setup the source is the locked primary Plan; on continuation
    // it is the execution Plan itself. Runtime facts are not document fields.
    if (mustReconcilePlanId(canonicalAttrs.planId, executionAttrs.planId)) {
        overrides.planId = canonicalAttrs.planId;
    }

    const documentKeys: (keyof PlanFrontMatter)[] = [
        "executionAgent",
        "collaborationRecommendation",
        "targetBranch",
        "inheritEpicTargetBranch",
        "deliveryBranch",
        "origin",
        "parentPlan",
        "order",
        "dependencies",
        "createdAt",
        "userVerifiedAt",
        "userVerificationNote",
        "closedWithoutVerificationReason",
        "closedWithoutVerificationAt",
        "workRecord",
        "epicCompletionMode",
        "epicDoneEnoughAt",
        "epicDoneEnoughSummary",
        "heldFromStatus",
        "heldAt",
        "holdReason",
        "archivedAt",
        "archiveReason",
        "archivedFromStatus",
        "archivedFromPath",
        "restoredAt",
        "restoredFromPath",
    ];
    for (const key of documentKeys) {
        if (JSON.stringify(canonicalAttrs[key]) !== JSON.stringify(executionAttrs[key])) {
            Object.assign(overrides, { [key]: canonicalAttrs[key] });
        }
    }
    return overrides;
}

function classifyNonRegular(info: BigIntStats): "symlink" | "non_regular" | null {
    if (info.isSymbolicLink()) return "symlink";
    if (!info.isFile()) return "non_regular";
    return null;
}

function projectRelativePath(projectRoot: string, absolutePath: string) {
    return relative(projectRoot, absolutePath).split(SEPARATOR).join("/");
}

/**
 * Inspect an existing canonical-source parent chain without following symlinked ancestors.
 */
async function inspectCanonicalParentChain(
    projectRoot: string,
    segments: string[],
    sourceRelativePath: string,
): Promise<CanonicalParentInspection> {
    let current = projectRoot;
    for (const segment of segments) {
        current = join(current, segment);
        const currentRelativePath = projectRelativePath(projectRoot, current);
        let info;
        try {
            info = await lstatOrNull(current);
        } catch {
            return {
                ok: false,
                kind: "unreadable",
                reason: `Canonical Plan source parent is unreadable at ${currentRelativePath}; source: ${sourceRelativePath}.`,
            };
        }
        if (!info) {
            return {
                ok: false,
                kind: "absent",
                reason: `Canonical Plan source is absent: ${sourceRelativePath} (missing parent ${currentRelativePath}).`,
            };
        }
        if (info.isSymbolicLink()) {
            return {
                ok: false,
                kind: "symlink",
                reason: `Canonical Plan source parent is a symlink at ${currentRelativePath}; source: ${sourceRelativePath}.`,
            };
        }
        if (!info.isDirectory()) {
            return {
                ok: false,
                kind: "non_regular",
                reason: `Canonical Plan source parent is not a directory at ${currentRelativePath}; source: ${sourceRelativePath}.`,
            };
        }
    }
    return { ok: true };
}

function sameLocation(before: BigIntStats, current: BigIntStats) {
    return before.dev === current.dev && before.ino === current.ino && before.birthtimeNs === current.birthtimeNs;
}

async function readObservedPlan(
    root: string,
    path: string,
    expectedDirectory: BigIntStats,
    expectedFile: BigIntStats,
    publishedMarkdown?: () => string,
): Promise<string> {
    const checkDirectory = async () => {
        await assertContainedPath(root, path);
        const current = await fsLstat(dirname(path), { bigint: true });
        if (!current.isDirectory() || !sameLocation(expectedDirectory, current))
            throw new Error("The execution Plan directory changed during inspection.");
    };
    let observedFile = expectedFile;
    const checkFile = (current: BigIntStats) => {
        if (
            !current.isFile() ||
            !sameLocation(observedFile, current) ||
            observedFile.mode !== current.mode ||
            observedFile.uid !== current.uid ||
            observedFile.gid !== current.gid ||
            observedFile.mtimeNs !== current.mtimeNs ||
            observedFile.size !== current.size
        )
            throw new Error("The execution Plan file changed during inspection.");
        if (observedFile.ctimeNs === current.ctimeNs && observedFile.nlink === current.nlink) return;
        // The publishing writer can unlink its staging name while another reader checks the target.
        if (publishedMarkdown && observedFile.nlink === 2n && current.nlink === 1n) {
            observedFile = current;
            return;
        }
        throw new Error("The execution Plan file changed during inspection.");
    };
    await checkDirectory();
    const handle = await fs.open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    try {
        checkFile(await handle.stat({ bigint: true }));
        const bytes = await handle.readFile();
        checkFile(await handle.stat({ bigint: true }));
        await checkDirectory();
        checkFile(await fsLstat(path, { bigint: true }));
        if (observedFile !== expectedFile && publishedMarkdown && !bytes.equals(Buffer.from(publishedMarkdown()))) {
            throw new Error("The execution Plan file changed during inspection.");
        }
        return decodePackageMarkdown(bytes);
    } finally {
        await handle.close();
    }
}

async function loadCanonicalExecutionPlanSource(
    projectRoot: string,
    planName: string,
    expectedDirectory?: BigIntStats,
    publishedMarkdown?: () => string,
): Promise<CanonicalExecutionPlanSource> {
    if (checkoutPlanAccess.hasCanonicalAccess())
        return { ...(await loadPackageWorkflowPlan(planName)), relativePath: "context.md" };
    const path = storedCheckoutPlanPath(projectRoot, planName);
    const relativePath = projectRelativePath(projectRoot, path);
    const parentRelativePath = dirname(relativePath);
    const parentSegments = parentRelativePath === "." ? [] : parentRelativePath.split("/");
    const parents = await inspectCanonicalParentChain(projectRoot, parentSegments, relativePath);
    if (!parents.ok) return { kind: parents.kind, path, relativePath, reason: parents.reason };

    let directory;
    let info;
    try {
        directory = expectedDirectory ?? (await fsLstat(dirname(path), { bigint: true }));
        info = await fsLstat(path, { bigint: true });
    } catch (error) {
        if (error instanceof Error && "code" in error && error.code === "ENOENT") {
            return { kind: "absent", path, relativePath, reason: `Canonical Plan source is absent: ${relativePath}.` };
        }
        return {
            kind: "unreadable",
            path,
            relativePath,
            reason: `Canonical Plan source is unreadable: ${relativePath}.`,
        };
    }
    const nonRegular = classifyNonRegular(info);
    if (nonRegular) {
        return {
            kind: nonRegular,
            path,
            relativePath,
            reason: `Canonical Plan source is ${
                nonRegular === "symlink" ? "a symlink" : "not a regular file"
            }: ${relativePath}.`,
        };
    }
    let markdown;
    try {
        markdown = await readObservedPlan(projectRoot, path, directory, info, publishedMarkdown);
    } catch {
        return {
            kind: "unreadable",
            path,
            relativePath,
            reason: `Canonical Plan source is unreadable: ${relativePath}.`,
        };
    }
    try {
        const { attrs } = parsePlanFrontMatter(markdown);
        const recheckedParents = await inspectCanonicalParentChain(projectRoot, parentSegments, relativePath);
        if (!recheckedParents.ok) {
            return { kind: recheckedParents.kind, path, relativePath, reason: recheckedParents.reason };
        }
        return { kind: "loaded", path, relativePath, markdown, attrs };
    } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        return {
            kind: "malformed",
            path,
            relativePath,
            reason: `Canonical Plan source has malformed Front Matter at ${relativePath}: ${reason}`,
        };
    }
}

async function lstatOrNull(path: string) {
    try {
        return await fsLstat(path, { bigint: true });
    } catch (error) {
        if (error instanceof Error && "code" in error && error.code === "ENOENT") return null;
        throw error;
    }
}

/**
 * Inspect or create the directory chain one segment at a time without following symlinks.
 */
async function verifyParentChain(
    root: string,
    segments: string[],
    createMissing: boolean,
): Promise<ExecutionParentInspection> {
    let current = root;
    for (const segment of segments) {
        current = join(current, segment);
        let info;
        try {
            info = await lstatOrNull(current);
        } catch {
            return {
                ok: false,
                kind: "restore_failed",
                path: current,
                reason: `Cannot inspect execution Plan parent ${current}. Existing evidence was preserved.`,
            };
        }
        if (!info) {
            if (!createMissing) {
                return {
                    ok: false,
                    kind: "restore_failed",
                    path: current,
                    reason: `Execution Plan parent is absent: ${current}.`,
                };
            }
            try {
                await fsMkdir(current);
            } catch (error) {
                if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) {
                    return {
                        ok: false,
                        kind: "restore_failed",
                        path: current,
                        reason: `Cannot create execution Plan parent ${current}. Existing evidence was preserved.`,
                    };
                }
            }
            try {
                info = await fsLstat(current, { bigint: true });
            } catch {
                return {
                    ok: false,
                    kind: "restore_failed",
                    path: current,
                    reason: `Cannot inspect created execution Plan parent ${current}. Existing evidence was preserved.`,
                };
            }
        }
        if (info.isSymbolicLink()) {
            return {
                ok: false,
                kind: "symlink",
                path: current,
                reason: `Execution Plan parent is a symlink: ${current}. Existing evidence was preserved.`,
            };
        }
        if (!info.isDirectory()) {
            return {
                ok: false,
                kind: "non_regular",
                path: current,
                reason: `Execution Plan parent is not a directory: ${current}. Existing evidence was preserved.`,
            };
        }
    }
    return { ok: true };
}

async function checkoutCreateStaging(cwd: string, targetParent: BigIntStats) {
    const checkout = projects.checkout.inspect(cwd);
    if (checkout.kind !== "existing") return undefined;
    const home = checkout.identity.executionAccountHome;
    const homeDirectory = await lstatOrNull(home);
    if (!homeDirectory?.isDirectory() || homeDirectory.dev !== targetParent.dev) return undefined;
    const path = join(resolveProjectRuntimeLayout(cwd).selected.internalRoot, "plan-creation");
    // A pending or unavailable home path must never send Plan staging back into the checkout runtime.
    await assertManagedRuntimePath(path, home);
    const parents = await verifyParentChain(home, relative(home, path).split(SEPARATOR), true);
    if (!parents.ok) return undefined;
    const identity = await fsLstat(path, { bigint: true });
    if (identity.isDirectory() && identity.dev === targetParent.dev) return { path, identity };
}

async function ensureExecutionPlanFile(options: EnsureExecutionPlanFileOptions): Promise<ExecutionPlanFileResult> {
    const {
        executionCwd,
        planName,
        canonicalSource,
        reconcileFromCanonical = true,
        replaceFromCanonical = false,
    } = options;
    if (checkoutPlanAccess.hasCanonicalAccess()) {
        const source = await loadPackageWorkflowPlan(planName);
        return { kind: "present", path: source.path, relativePath: "context.md" };
    }
    const targetPath = storedCheckoutPlanPath(executionCwd, planName);
    const relativePath = projectRelativePath(executionCwd, targetPath);
    const targetDir = dirname(targetPath);
    const parentRelative = dirname(relativePath);
    const parentSegments = parentRelative === "." ? [] : parentRelative.split("/");

    const parents = await verifyParentChain(executionCwd, parentSegments, true);
    if (!parents.ok) return { kind: parents.kind, path: parents.path, relativePath, reason: parents.reason };

    let parent;
    let targetInfo;
    try {
        parent = await fsLstat(targetDir, { bigint: true });
        if (!parent.isDirectory()) throw new Error("Execution Plan parent changed during inspection.");
        targetInfo = await lstatOrNull(targetPath);
    } catch (error) {
        return {
            kind: "unreadable",
            path: targetPath,
            relativePath,
            reason: `Cannot inspect execution Plan path ${relativePath}: ${String(
                error,
            )}. Existing evidence was preserved.`,
        };
    }
    const loadCurrent = async (publishedMarkdown?: () => string) => {
        const current = await loadCanonicalExecutionPlanSource(executionCwd, planName, parent, publishedMarkdown);
        return current.kind === "loaded" ? current : null;
    };
    if (targetInfo) {
        const nonRegular = classifyNonRegular(targetInfo);
        if (nonRegular) {
            return {
                kind: nonRegular,
                path: targetPath,
                relativePath,
                reason: `Execution Plan path ${relativePath} is ${
                    nonRegular === "symlink" ? "a symlink" : "not a regular file"
                }. Existing evidence was preserved.`,
            };
        }
        let markdown;
        try {
            markdown = await readObservedPlan(executionCwd, targetPath, parent, targetInfo, () =>
                planDocumentMarkdown(canonicalSource.markdown),
            );
        } catch (error) {
            return {
                kind: "unreadable",
                path: targetPath,
                relativePath,
                reason: `Execution Plan path ${relativePath} is unreadable: ${String(
                    error,
                )}. Existing evidence was preserved.`,
            };
        }
        try {
            const { attrs } = parsePlanFrontMatter(markdown);
            const canonicalId = canonicalSource.attrs.planId;
            const independent = canonicalSource.attrs.inheritEpicTargetBranch === false;
            if (
                !reconcileFromCanonical &&
                (hasPlanIdConflict(canonicalId, attrs.planId) || (independent && canonicalId !== attrs.planId))
            ) {
                return {
                    kind: "restore_failed",
                    path: targetPath,
                    relativePath,
                    reason: `Execution Plan identity does not match ${relativePath}. Existing evidence was preserved.`,
                };
            }
            const writeObservedPlan = async (next: string) => {
                const current = await parsePlanTextStrict(markdown, targetPath);
                if (current.kind === "malformed") throw current.error;
                await writeObservedCheckoutMarkdown(targetPath, next, undefined, { parent, file: targetInfo });
            };
            if (replaceFromCanonical) {
                if (markdown === canonicalSource.markdown) return { kind: "present", path: targetPath, relativePath };
                try {
                    await writeObservedPlan(planDocumentMarkdown(canonicalSource.markdown));
                } catch {
                    const concurrent = await loadCurrent();
                    if (concurrent?.markdown === planDocumentMarkdown(canonicalSource.markdown)) {
                        return { kind: "present", path: targetPath, relativePath };
                    }
                    return {
                        kind: "restore_failed",
                        path: targetPath,
                        relativePath,
                        reason: `Could not materialize the latest execution Plan at ${relativePath}. Existing evidence was preserved.`,
                    };
                }
                if ((await loadCurrent())?.markdown !== planDocumentMarkdown(canonicalSource.markdown)) {
                    return {
                        kind: "restore_failed",
                        path: targetPath,
                        relativePath,
                        reason: `Could not verify the latest execution Plan at ${relativePath}.`,
                    };
                }
                return { kind: "reconciled", path: targetPath, relativePath };
            }
            if (!reconcileFromCanonical) {
                return { kind: "present", path: targetPath, relativePath };
            }
            const overrides = executionMetadataOverrides(canonicalSource.attrs, attrs);
            if (Object.keys(overrides).length > 0) {
                const reconciledMarkdown = planDocumentMarkdown(mergeFrontMatterText(markdown, overrides));
                try {
                    await writeObservedPlan(reconciledMarkdown);
                } catch {
                    // Another real writer may have won the revision race. Accept
                    // that outcome only when it independently produced the locked
                    // canonical metadata; otherwise preserve its evidence and stop.
                    const concurrent = await loadCurrent();
                    if (
                        concurrent &&
                        !hasPlanIdConflict(canonicalSource.attrs.planId, concurrent.attrs.planId) &&
                        Object.keys(executionMetadataOverrides(canonicalSource.attrs, concurrent.attrs)).length === 0
                    )
                        return { kind: "present", path: targetPath, relativePath };
                    return {
                        kind: "restore_failed",
                        path: targetPath,
                        relativePath,
                        reason: `Could not synchronize execution Plan metadata at ${relativePath}. Existing evidence was preserved.`,
                    };
                }
                const verified = await loadCurrent();
                if (
                    !verified ||
                    hasPlanIdConflict(canonicalSource.attrs.planId, verified.attrs.planId) ||
                    Object.keys(executionMetadataOverrides(canonicalSource.attrs, verified.attrs)).length > 0
                ) {
                    return {
                        kind: "restore_failed",
                        path: targetPath,
                        relativePath,
                        reason: `Could not verify synchronized execution Plan metadata at ${relativePath}. Existing evidence was preserved.`,
                    };
                }
                return {
                    kind: "reconciled",
                    path: targetPath,
                    relativePath,
                    ...(overrides.planId ? { healedPlanId: { from: attrs.planId, to: overrides.planId } } : {}),
                };
            }
            return { kind: "present", path: targetPath, relativePath };
        } catch (error) {
            return {
                kind: "malformed",
                path: targetPath,
                relativePath,
                reason: `Execution Plan path ${relativePath} is malformed: ${String(
                    error,
                )}. Existing evidence was preserved.`,
            };
        }
    }

    try {
        const { attrs } = parsePlanFrontMatter(canonicalSource.markdown);
        if (hasPlanIdConflict(canonicalSource.attrs.planId, attrs.planId)) {
            return {
                kind: "restore_failed",
                path: targetPath,
                relativePath,
                reason: `Canonical execution Plan validation failed for ${relativePath}. Existing evidence was preserved.`,
            };
        }
        const recheckedParents = await verifyParentChain(executionCwd, parentSegments, false);
        if (!recheckedParents.ok) {
            return {
                kind: recheckedParents.kind,
                path: recheckedParents.path,
                relativePath,
                reason: recheckedParents.reason,
            };
        }
        const restoredSource = planDocumentMarkdown(canonicalSource.markdown);
        try {
            await atomicWriteTextFileIfAbsent(
                targetPath,
                restoredSource,
                parent,
                await checkoutCreateStaging(executionCwd, parent),
            );
        } catch (error) {
            if (error instanceof Error && "code" in error && error.code === "EEXIST") {
                const concurrent = await loadCurrent(() => restoredSource);
                if (concurrent?.markdown === restoredSource) return { kind: "present", path: targetPath, relativePath };
            }
            throw error;
        }
        if ((await loadCurrent())?.markdown !== restoredSource) {
            return {
                kind: "restore_failed",
                path: targetPath,
                relativePath,
                reason: `Atomic execution Plan restore verification failed for ${relativePath}.`,
            };
        }
        return {
            kind: "restored",
            path: targetPath,
            relativePath,
            restoredRevision: await getPlanRevisionForText(restoredSource),
        };
    } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        return {
            kind: "restore_failed",
            path: targetPath,
            relativePath,
            reason: `Failed to restore execution Plan path ${relativePath}: ${reason}. Existing evidence was preserved.`,
        };
    }
}

async function prepareExecutionPlanFile({
    projectRoot,
    executionCwd,
    planName,
    executionAuthoritative = false,
}: PrepareExecutionPlanFileOptions): Promise<ExecutionPlanFileResult> {
    if (executionAuthoritative) {
        const executionSource = await loadCanonicalExecutionPlanSource(executionCwd, planName);
        if (executionSource.kind === "loaded") {
            return await ensureExecutionPlanFile({
                executionCwd,
                planName,
                canonicalSource: executionSource,
                reconcileFromCanonical: false,
            });
        }
        if (executionSource.kind !== "absent") return executionSource;
    }
    const canonicalSource = await loadCanonicalExecutionPlanSource(projectRoot, planName);
    if (canonicalSource.kind !== "loaded") return canonicalSource;
    return await ensureExecutionPlanFile({ executionCwd, planName, canonicalSource });
}

/**
 * Restore a deleted execution Plan from the immutable pre-implementation tree.
 * Existing files are classified and preserved; only an absent path is restored.
 */
async function restoreExecutionPlanFromBaseline({
    executionCwd,
    planName,
    baselineTree,
    expectedPlanId,
    attempt,
}: RestoreExecutionPlanFromBaselineOptions): Promise<ExecutionPlanFileResult> {
    const existing = await loadCanonicalExecutionPlanSource(executionCwd, planName);
    if (existing.kind === "loaded") {
        return await ensureExecutionPlanFile({
            executionCwd,
            planName,
            canonicalSource: existing,
            reconcileFromCanonical: false,
        });
    }
    if (existing.kind !== "absent") return existing;
    if (!/^[0-9a-f]{40,64}$/i.test(baselineTree)) {
        return {
            kind: "restore_failed",
            relativePath: existing.relativePath,
            reason: `Execution baseline is not a Git object id: ${baselineTree}.`,
        };
    }
    const treeResult = await captureForegroundProcess("git", {
        cwd: executionCwd,
        args: ["rev-parse", `${baselineTree}^{tree}`],
    });
    if (treeResult.code !== 0) {
        return {
            kind: "restore_failed",
            relativePath: existing.relativePath,
            reason: `Execution baseline tree is unavailable for ${existing.relativePath}.`,
        };
    }
    const tree = new TextDecoder().decode(treeResult.stdout).trim();
    const blobResult = await captureForegroundProcess("git", {
        cwd: executionCwd,
        args: ["show", `${tree}:${existing.relativePath}`],
    });
    if (blobResult.code !== 0) {
        return {
            kind: "restore_failed",
            relativePath: existing.relativePath,
            reason: `Execution baseline does not contain ${existing.relativePath}.`,
        };
    }
    try {
        const markdown = decodePackageMarkdown(blobResult.stdout);
        const { attrs } = parsePlanFrontMatter(markdown);
        const matchesPlanId = isPlanId(expectedPlanId) && attrs.planId === expectedPlanId;
        const legacyRegistry =
            attempt &&
            isPlanId(expectedPlanId) &&
            !attrs.planId &&
            hasFrontMatter(markdown) &&
            attrs.status === "ready_for_work"
                ? await readCheckoutWorktree(attempt.projectRoot, attempt.worktreeId)
                : null;
        const provenLegacyIdentity =
            legacyRegistry?.planId === expectedPlanId &&
            legacyRegistry.planName === planName &&
            legacyRegistry.path === executionCwd &&
            legacyRegistry.status !== "planning" &&
            legacyRegistry.status !== "abandoned" &&
            (legacyRegistry.executionBaselineTree ?? legacyRegistry.baseTree) === baselineTree;
        if (!matchesPlanId && !provenLegacyIdentity) {
            return {
                kind: "restore_failed",
                relativePath: existing.relativePath,
                reason: "Execution baseline does not establish the selected Plan identity.",
            };
        }
        return await ensureExecutionPlanFile({
            executionCwd,
            planName,
            canonicalSource: { markdown, attrs },
            reconcileFromCanonical: false,
        });
    } catch (error) {
        return {
            kind: "restore_failed",
            relativePath: existing.relativePath,
            reason: `Execution baseline Plan is malformed: ${error instanceof Error ? error.message : String(error)}.`,
        };
    }
}

/** Inspect, prepare, and recover Plan documents in their selected execution checkout. */
export const checkoutExecutionDocuments = {
    inspect: loadCanonicalExecutionPlanSource,
    materialize: ensureExecutionPlanFile,
    resolveIndependentBase: resolveIndependentExecutionBase,
    prepare: prepareExecutionPlanFile,
    restore: restoreExecutionPlanFromBaseline,
    prepareSetupLifecycleEvidence,
    matchesSetupLifecycleEvidence,
    matchesSealedRecordingEvidence,
    recoverSealedFormatting,
};
