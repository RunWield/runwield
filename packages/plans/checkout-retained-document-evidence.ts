import { constants, type BigIntStats } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { extractComparableYaml } from "@runwield/parsing/front-matter";
import { listGitWorktreeLocations } from "@runwield/project-runtime/retained-worktree-git";
import { assertContainedPath } from "@runwield/resources/fs";
import { captureForegroundProcess } from "@runwield/resources/process";
import { withPlanLock } from "./checkout-locks.ts";
import { writeObservedCheckoutMarkdown } from "./checkout-markdown.ts";
import { stripRuntimeFields } from "./controller-state.ts";
import type { PlanFrontMatter } from "./document.ts";
import {
    canonicalizeStoredPlanName,
    isEpicArtifactPlanName,
    mergeFrontMatterText,
    parsePlanTextStrict,
    planDocumentMarkdown,
} from "./format.ts";

type SealedCheckout = {
    projectRoot: string;
    executionCwd: string;
    executionBranch: string;
    sealedExecutionCommit: string;
};

type SealedPlanPaths = SealedCheckout & { allowedPlanPaths: readonly string[] };

interface SetupLifecycleEvidence {
    cwd: string;
    path: string;
    originalTree: string;
    expected?: string;
    checkIndex: boolean;
}

const plansPrefix = "docs/plans/";
const gitEvidenceEnvironment = { GIT_NO_LAZY_FETCH: "1", GIT_NO_REPLACE_OBJECTS: "1", GIT_OPTIONAL_LOCKS: "0" };
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

function retainedPlanName(path: string): string | undefined {
    if (!path.startsWith(plansPrefix) || !path.endsWith(".md") || path.includes("\\")) return;
    for (let index = 0; index < path.length; index++) {
        const code = path.charCodeAt(index);
        if (code < 0x20 || code === 0x7f) return;
    }
    const name = path.slice(plansPrefix.length, -3);
    try {
        if (canonicalizeStoredPlanName(path).name === name && !isEpicArtifactPlanName(name)) return name;
    } catch {
        return;
    }
}

function git(cwd: string, args: string[]) {
    return captureForegroundProcess("git", { cwd, args, env: gitEvidenceEnvironment });
}

async function gitLine(cwd: string, args: string[]): Promise<string | undefined> {
    const result = await git(cwd, args);
    return result.success ? utf8.decode(result.stdout).replace(/\r?\n$/, "") : undefined;
}

async function matchesWorkingMode(root: string, file: BigIntStats, trackedMode: string): Promise<boolean> {
    const honorsMode = await gitLine(root, ["config", "--type=bool", "--default", "true", "--get", "core.filemode"]);
    return (
        honorsMode === "false" ||
        (honorsMode === "true" && ((file.mode & 0o100n) !== 0n) === (trackedMode === "100755"))
    );
}

async function physicalCheckout(cwd: string): Promise<string | undefined> {
    const root = await realpath(cwd);
    const top = await gitLine(root, ["rev-parse", "--show-toplevel"]);
    if (top && (await realpath(top)) === root) return root;
}

// The host checks its reservation where one exists. Even an older publication without a
// reservation can only use the exact checkout that Git attaches to this branch and repository.
async function sealedCheckout(request: SealedCheckout): Promise<string | undefined> {
    if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(request.sealedExecutionCommit)) return;
    const root = await physicalCheckout(request.executionCwd);
    if (!root) return;
    const locations = await listGitWorktreeLocations(request.projectRoot);
    const matches = locations.filter(({ branch }) => branch === request.executionBranch);
    if (matches.length !== 1 || (await realpath(matches[0].path)) !== root) return;
    const [branch, projectGit, executionGit, commit] = await Promise.all([
        gitLine(root, ["symbolic-ref", "--quiet", "HEAD"]),
        gitLine(request.projectRoot, ["rev-parse", "--path-format=absolute", "--git-common-dir"]),
        gitLine(root, ["rev-parse", "--path-format=absolute", "--git-common-dir"]),
        gitLine(root, ["cat-file", "-t", request.sealedExecutionCommit]),
    ]);
    if (
        branch === `refs/heads/${request.executionBranch}` &&
        projectGit &&
        executionGit &&
        (await realpath(projectGit)) === (await realpath(executionGit)) &&
        commit === "commit"
    )
        return root;
}

function sameFileRevision(before: BigIntStats, current: BigIntStats): boolean {
    return (
        current.isFile() &&
        current.dev === before.dev &&
        current.ino === before.ino &&
        current.mode === before.mode &&
        current.ctimeNs === before.ctimeNs &&
        current.mtimeNs === before.mtimeNs &&
        current.size === before.size
    );
}

async function observeRetainedPlan(root: string, relativePath: string) {
    const path = join(root, relativePath);
    await assertContainedPath(root, path);
    const parent = await lstat(dirname(path), { bigint: true });
    const file = await lstat(path, { bigint: true });
    if (!parent.isDirectory() || !file.isFile()) return;
    const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    try {
        if (!sameFileRevision(file, await handle.stat({ bigint: true }))) return;
        const markdown = utf8.decode(await handle.readFile());
        await assertContainedPath(root, path);
        if (
            !sameFileRevision(file, await handle.stat({ bigint: true })) ||
            !sameFileRevision(file, await lstat(path, { bigint: true }))
        )
            return;
        const current = await parsePlanTextStrict(markdown, path);
        if (current.kind === "loaded" && current.hasFrontMatter) return { current, target: { parent, file } };
    } finally {
        await handle.close();
    }
}

async function readGitPlanBlob(root: string, objectId: string, source: string) {
    const result = await git(root, ["cat-file", "blob", objectId]);
    if (!result.success) return;
    const markdown = utf8.decode(result.stdout);
    const parsed = await parsePlanTextStrict(markdown, source);
    if (parsed.kind === "loaded" && parsed.hasFrontMatter) return markdown;
}

async function planTreeEntry(root: string, ref: string, path: string) {
    if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(ref)) return;
    const tree = await gitLine(root, ["--literal-pathspecs", "ls-tree", "-z", ref, "--", path]);
    const entry = tree && /^(100(?:644|755)) blob ([a-f0-9]+)\t([^\0]+)\0$/.exec(tree);
    if (!entry || entry[3] !== path) return;
    return { mode: entry[1], blob: entry[2] };
}

async function sealedPlan(root: string, commit: string, path: string) {
    const entry = await planTreeEntry(root, commit, path);
    if (!entry) return;
    const markdown = await readGitPlanBlob(root, entry.blob, `${commit}:${path}`);
    if (markdown !== undefined) return { mode: entry.mode, markdown };
}

function samePlanContent(
    before: string,
    after: string,
    ignoredFields: readonly string[] = [],
    lifecycleClears: readonly string[] = [],
): boolean {
    if (before === after) return true;
    const originalDocument = extractComparableYaml(before);
    const currentDocument = extractComparableYaml(after);
    if (!originalDocument || !currentDocument || originalDocument.body !== currentDocument.body) return false;
    const original = originalDocument.attrs;
    const current = currentDocument.attrs;
    if (
        !original ||
        !current ||
        Object.getPrototypeOf(original) !== Object.prototype ||
        Object.getPrototypeOf(current) !== Object.prototype
    )
        return false;
    const retainedFields = (fields: typeof original) =>
        Object.entries(fields).filter(
            ([name, value]) =>
                !ignoredFields.includes(name) &&
                !(lifecycleClears.includes(name) && value === null && !Object.hasOwn(current, name)),
        );
    return isDeepStrictEqual(Object.fromEntries(retainedFields(original)), Object.fromEntries(retainedFields(current)));
}

/** Compute the exact Markdown expected by a persisted native setup lifecycle receipt. */
export async function prepareSetupLifecycleEvidence(cwd: string, path: string, updates: Partial<PlanFrontMatter>) {
    const root = retainedPlanName(path) && (await physicalCheckout(cwd));
    const observed = root && (await observeRetainedPlan(root, path).catch(() => undefined));
    if (!observed) throw new Error("Execution checkpoint does not identify a retained Plan document.");
    return planDocumentMarkdown(mergeFrontMatterText(observed.current.markdown, stripRuntimeFields(updates)));
}

/** Verify ready setup's retained file mode and any expected host lifecycle write. */
export async function matchesSetupLifecycleEvidence(evidence: SetupLifecycleEvidence): Promise<boolean> {
    const { cwd, path, originalTree, expected, checkIndex } = evidence;
    if (!retainedPlanName(path)) return false;
    try {
        const root = await physicalCheckout(cwd);
        if (!root) return false;
        const before = await planTreeEntry(root, originalTree, path);
        const observed = await observeRetainedPlan(root, path);
        if (!before || !observed || !(await matchesWorkingMode(root, observed.target.file, before.mode))) return false;
        if (checkIndex) {
            const staged = await gitLine(root, ["--literal-pathspecs", "ls-files", "--stage", "-z", "--", path]);
            if (staged === undefined) return false;
            if (staged) {
                const entry = /^(100(?:644|755)) [a-f0-9]+ 0\t([^\0]+)\0$/.exec(staged);
                if (!entry || entry[1] !== before.mode || entry[2] !== path) return false;
            }
        }
        // The checkout lifecycle writer can omit a cleared field that older receipts spelled as null.
        return (
            expected === undefined ||
            samePlanContent(
                expected,
                observed.current.markdown,
                [],
                [
                    "userVerificationNote",
                    "closedWithoutVerificationReason",
                    "closedWithoutVerificationAt",
                    "validatedCommit",
                ],
            )
        );
    } catch {
        return false;
    }
}

/** Check a Recorder wait against the sealed Plan, allowing only the lifecycle and backlink fields it owns. */
export async function matchesSealedRecordingEvidence(request: SealedCheckout, path: string): Promise<boolean> {
    if (!retainedPlanName(path)) return false;
    try {
        const root = await sealedCheckout(request);
        if (!root) return false;
        const before = await sealedPlan(root, request.sealedExecutionCommit, path);
        const observed = await observeRetainedPlan(root, path);
        if (!before || !observed || !(await matchesWorkingMode(root, observed.target.file, before.mode))) return false;

        const recorderFields = ["status", "workRecord", "validatedCommit", "userVerifiedAt"];
        if (!samePlanContent(before.markdown, observed.current.markdown, recorderFields)) return false;
        const headCommit = await gitLine(root, ["rev-parse", "--verify", "HEAD"]);
        if (!headCommit) return false;
        if (headCommit !== request.sealedExecutionCommit) {
            const head = await sealedPlan(root, headCommit, path);
            if (head?.mode !== before.mode || !samePlanContent(before.markdown, head.markdown, recorderFields))
                return false;
        }
        const index = await git(root, [
            "--literal-pathspecs",
            "diff",
            "--no-ext-diff",
            "--cached",
            "--quiet",
            "--",
            path,
        ]);
        if (index.success) return true;
        if (index.code !== 1) return false;
        const staged = await gitLine(root, ["--literal-pathspecs", "ls-files", "--stage", "-z", "--", path]);
        const entry = staged && /^(100(?:644|755)) ([a-f0-9]+) 0\t([^\0]+)\0$/.exec(staged);
        if (!entry || entry[1] !== before.mode || entry[3] !== path) return false;
        const markdown = await readGitPlanBlob(root, entry[2], `index:${path}`);
        return markdown !== undefined && samePlanContent(before.markdown, markdown, recorderFields);
    } catch {
        return false;
    }
}

/** Restore canonical sealed bytes only over unstaged serialization drift in the proven checkout. */
export async function recoverSealedFormatting(request: SealedPlanPaths): Promise<void> {
    const root = await sealedCheckout(request).catch(() => undefined);
    if (!root) return;
    for (const path of request.allowedPlanPaths) {
        const name = retainedPlanName(path);
        if (!name) continue;
        await withPlanLock(request.executionCwd, name, async () => {
            try {
                const commit = request.sealedExecutionCommit;
                const unchanged = async () =>
                    (
                        await git(root, [
                            "--literal-pathspecs",
                            "diff",
                            "--no-ext-diff",
                            "--quiet",
                            commit,
                            "HEAD",
                            "--",
                            path,
                        ])
                    ).success &&
                    (
                        await git(root, [
                            "--literal-pathspecs",
                            "diff",
                            "--no-ext-diff",
                            "--cached",
                            "--quiet",
                            "--",
                            path,
                        ])
                    ).success;
                if (!(await unchanged())) return;
                const before = await sealedPlan(root, commit, path);
                if (!before || planDocumentMarkdown(before.markdown) !== before.markdown) return;
                const observed = await observeRetainedPlan(root, path);
                if (!observed) return;
                const { current, target } = observed;
                if (before.markdown === current.markdown || !samePlanContent(before.markdown, current.markdown)) return;
                if (!(await matchesWorkingMode(root, target.file, before.mode))) return;
                if ((await sealedCheckout(request)) !== root || !(await unchanged())) return;
                const refreshed = await observeRetainedPlan(root, path);
                if (!refreshed) return;
                await writeObservedCheckoutMarkdown(
                    current.path,
                    before.markdown,
                    { expectedRevision: current.revision, current: refreshed.current },
                    target,
                );
            } catch {
                // Missing, ambiguous or concurrently changed evidence is left for normal publication revalidation.
            }
        });
    }
}
