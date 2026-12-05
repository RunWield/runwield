import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { captureForegroundProcess } from "@runwield/resources/process";
import { checkoutPlanAccess } from "./checkout-access.ts";
import { withPlanCatalogLock, withPlanLock } from "./checkout-locks.ts";
import { checkoutPlanDocuments } from "./checkout-plan-documents.ts";
import { saveRetainedCheckoutPlan, updatePlanFrontMatter } from "./checkout-plan-writes.ts";
import {
    EPIC_ARTIFACT_FILE_NAMES,
    PLANS_DIR_NAME,
    canonicalizeStoredPlanName,
    injectFrontMatter,
    parsePlanFrontMatter,
    planDocumentMarkdown,
} from "./format.ts";
import { buildPlanEventUpdates } from "./lifecycle.ts";
import { inspectLocalHomeStore } from "./local-plan-owner.ts";
import { assertControllerDocumentAvailable, listControllerDocumentWorktrees } from "./workflow-controller.ts";

/** Sibling statuses Planner may still reshape. */
const RESHAPEABLE_STATUSES = new Set(["draft", "approved", "ready_for_work"]);
/** Reshaped siblings in these statuses go back to draft: their approval covered different scope. */
const APPROVED_STATUSES = new Set(["approved", "ready_for_work"]);

interface GitResult {
    success: boolean;
    code: number;
    stdout: string;
    stderr: string;
}

async function runGitResult(cwd: string, args: string[]): Promise<GitResult> {
    const output = await captureForegroundProcess("git", { cwd, args });
    const decoder = new TextDecoder();
    return {
        success: output.success,
        code: output.code,
        stdout: decoder.decode(output.stdout),
        stderr: decoder.decode(output.stderr),
    };
}

/** Changed paths in the worktree, including untracked files, relative to its root. */
async function changedPaths(worktreePath: string): Promise<string[]> {
    const status = await runGitResult(worktreePath, ["status", "--porcelain", "-z", "--untracked-files=all"]);
    if (!status.success) return [];
    const entries = status.stdout.split("\0").filter(Boolean);
    const paths: string[] = [];
    for (let index = 0; index < entries.length; index++) {
        const entry = entries[index];
        const code = entry.slice(0, 2);
        paths.push(entry.slice(3));
        // A rename lists its source path as the next entry.
        if (code.includes("R") || code.includes("C")) index++;
    }
    return paths;
}

/** Compare planning content independently of lifecycle state and legacy formatting. */
function scopeMarkdown(markdown: string): string {
    return planDocumentMarkdown(injectFrontMatter(markdown, { status: "draft", userVerifiedAt: null }));
}

async function mergeSiblingScope(cwd: string, name: string, current: string, base: string, incoming: string) {
    if (current === base || current === incoming) return incoming;
    if (incoming === base) return current;
    const directory = await mkdtemp(join(tmpdir(), "runwield-sibling-scope-"));
    try {
        const paths = ["current", "base", "incoming"].map((name) => join(directory, name));
        await Promise.all(paths.map((path, index) => writeFile(path, [current, base, incoming][index])));
        const merged = await runGitResult(cwd, ["merge-file", "-p", ...paths]);
        if (merged.code > 127) throw new Error(`Cannot reconcile ${name}: ${merged.stderr.trim()}`);
        if (!merged.success) {
            throw new Error(
                `${name} has conflicting scope changes from two planning sessions. ` +
                    "Both versions are preserved. Review which requirements this sibling should implement before proceeding.",
            );
        }
        return merged.stdout;
    } finally {
        await rm(directory, { recursive: true });
    }
}

async function resetReshapedApproval(cwd: string, name: string) {
    const plan = await checkoutPlanDocuments.open(cwd).load(name);
    if (!plan || !APPROVED_STATUSES.has(String(plan.attrs.status))) return;
    const updates = buildPlanEventUpdates("manual_status_change", plan.attrs.status, {
        triageMeta: plan.attrs,
        manualTargetStatus: "draft",
    });
    await updatePlanFrontMatter(cwd, name, updates, plan.attrs, { expectedRevision: plan.revision });
}

/** The selected Epic child's name and the checkout that contains its planning edits. */
export interface SiblingScopeRequest {
    checkoutRoot: string;
    planName: string;
}

/**
 * Reconcile edited retained sibling Plans before the execution preparation checkpoint.
 * Returns their checkout-relative paths for the checkpoint. Canonical Plans return an empty list.
 * Call before locking an existing execution checkout's selected Plan.
 */
export async function reconcileSiblingScopes({ checkoutRoot, planName }: SiblingScopeRequest): Promise<string[]> {
    if (checkoutPlanAccess.hasCanonicalAccess() || inspectLocalHomeStore(checkoutRoot).kind !== "retained-checkout")
        return [];
    const plan = await checkoutPlanDocuments.open(checkoutRoot).load(planName);
    const epicPlanName = typeof plan?.attrs.parentPlan === "string" ? plan.attrs.parentPlan.trim() : "";
    if (!plan || !epicPlanName) return [];
    const planRelativePath = `${PLANS_DIR_NAME}/${canonicalizeStoredPlanName(planName).name}.md`;
    const prefix = `${PLANS_DIR_NAME}/${epicPlanName}/`;
    const siblingPaths = (await changedPaths(checkoutRoot)).filter(
        (path) =>
            path.startsWith(prefix) &&
            path.endsWith(".md") &&
            path !== planRelativePath &&
            !path.slice(prefix.length).includes("/") &&
            !EPIC_ARTIFACT_FILE_NAMES.includes(path.slice(prefix.length)),
    );
    if (siblingPaths.length === 0) return [];

    const registered = await listControllerDocumentWorktrees(checkoutRoot);
    for (const path of siblingPaths) {
        const siblingName = path.slice(PLANS_DIR_NAME.length + 1, -".md".length);
        const committed = await runGitResult(checkoutRoot, ["show", `HEAD:${path}`]);
        const before = committed.success ? parsePlanFrontMatter(committed.stdout).attrs : null;
        // A new draft Planner split out of this child starts as a draft of its own.
        if (!before) continue;
        const sibling = await checkoutPlanDocuments.open(checkoutRoot).load(siblingName);
        if (!sibling) continue;
        const base = scopeMarkdown(committed.stdout);
        const incoming = scopeMarkdown(sibling.markdown);
        // Reading old Plans can normalize their metadata without changing scope.
        if (incoming === base) continue;
        const authority = registered.find((entry) => entry.planName === siblingName);
        if (authority) assertControllerDocumentAvailable(authority);
        const authorityRoot = authority?.path || checkoutRoot;
        const synchronized = await withPlanCatalogLock(authorityRoot, () =>
            withPlanLock(authorityRoot, siblingName, async () => {
                const authoritative = await checkoutPlanDocuments.open(authorityRoot).load(siblingName);
                if (!authoritative || authoritative.attrs.planId !== sibling.attrs.planId) {
                    throw new Error(
                        `Cannot confirm the authoritative Plan identity for ${siblingName}. Both copies are preserved.`,
                    );
                }
                const sameWorktree = (await realpath(authorityRoot)) === (await realpath(checkoutRoot));
                const currentScope = scopeMarkdown(authoritative.markdown);
                // A previous attempt may already have synchronized this scope and the
                // sibling may since have started. Refresh the copy without reshaping it.
                if (!sameWorktree && currentScope === incoming) {
                    return authoritative.markdown;
                }
                if (!RESHAPEABLE_STATUSES.has(String(authoritative.attrs.status))) {
                    throw new Error(
                        `${siblingName} has already started (${authoritative.attrs.status}), so its Plan stays as it is. ` +
                            `Undo the edit to ${path} and put that work in a new child instead.`,
                    );
                }
                const merged = await mergeSiblingScope(checkoutRoot, siblingName, currentScope, base, incoming);
                await saveRetainedCheckoutPlan(
                    authorityRoot,
                    siblingName,
                    merged,
                    { status: authoritative.attrs.status },
                    {
                        expectedRevision: authoritative.revision,
                    },
                );
                // A retry must not revoke a new approval of scope already synchronized
                // into the authoritative worktree since the previous preparation.
                if (sameWorktree || merged !== currentScope) {
                    await resetReshapedApproval(authorityRoot, siblingName);
                }
                if (!sameWorktree) {
                    const settled = await checkoutPlanDocuments.open(authorityRoot).load(siblingName);
                    if (!settled) throw new Error(`Plan disappeared while synchronizing ${siblingName}.`);
                    return settled.markdown;
                }
            }),
        );
        // Never hold one worktree's Plan lock while acquiring another's.
        if (synchronized !== undefined) {
            await saveRetainedCheckoutPlan(
                checkoutRoot,
                siblingName,
                synchronized,
                {},
                { expectedRevision: sibling.revision },
            );
        }
    }
    return siblingPaths;
}
