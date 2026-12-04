import { readFile as fsReadFile, stat as fsStat } from "node:fs/promises";
import { join } from "node:path";
import { resolvePublicationUpstream } from "@runwield/project-runtime/git-upstream";
import { withProjectRuntimeReadScope } from "@runwield/project-runtime/layout";
import { projects } from "@runwield/projects";
import { captureForegroundProcess } from "@runwield/resources/process";
import { inspectPlanTextStrict, loadPlan, storedCheckoutPlanPath } from "./checkout-plan-read.ts";
import type { PlanFrontMatterWithCustomFields } from "./document.ts";
import {
    canonicalizeStoredPlanName,
    isEpicArtifactPlanName,
    isHiddenPlanName,
    parsePlanFrontMatter,
    PlanFrontMatterParseError,
    PLANS_DIR_NAME,
} from "./format.ts";
import { readManagedPlan } from "./managed-plan-client.ts";
import { managedPlanStoreActive } from "./managed-project-connection.ts";
import type { PlanDocumentDiagnostic } from "./project-plan-catalog.ts";
import { TargetBranchSnapshotUnavailableError } from "./store-errors.ts";
import { listControllerDocumentWorktrees } from "./workflow-controller.ts";

async function readSelectedPlan(cwd: string, name: string) {
    return managedPlanStoreActive()
        ? await readManagedPlan(cwd, name)
        : await loadPlan(cwd, `${PLANS_DIR_NAME}/${name}.md`);
}

async function pathExists(path: string): Promise<boolean> {
    try {
        await fsStat(path);
        return true;
    } catch (error) {
        if (error instanceof Error && "code" in error && error.code === "ENOENT") return false;
        throw error;
    }
}

async function runGit(cwd: string, args: string[]): Promise<string> {
    const output = await captureForegroundProcess("git", { cwd, args, env: { GIT_NO_LAZY_FETCH: "1" } });
    const stdout = new TextDecoder().decode(output.stdout);
    const stderr = new TextDecoder().decode(output.stderr);
    if (!output.success) {
        if (["rev-parse", "ls-tree"].includes(args[0])) throw new TargetBranchSnapshotUnavailableError(args[1]);
        throw new Error(`git ${args.join(" ")} failed: ${stderr || stdout}`.trim());
    }
    return stdout;
}

async function gitRefExists(projectRoot: string, ref: string): Promise<boolean> {
    const result = await captureForegroundProcess("git", {
        cwd: projectRoot,
        env: { GIT_NO_LAZY_FETCH: "1" },
        args: ["rev-parse", "--verify", "--quiet", ref],
    });
    if (result.success) return true;
    if (result.code === 1) return false;
    throw new TargetBranchSnapshotUnavailableError(ref);
}

/** Preserve cached origin history for read-only lookups without overriding an explicit local remote. */
async function cachedTargetRemote(projectRoot: string, branch: string): Promise<string | undefined> {
    const upstream = await resolvePublicationUpstream(projectRoot, branch);
    if (upstream) return upstream.remote;
    const configured = await captureForegroundProcess("git", {
        cwd: projectRoot,
        env: { GIT_NO_LAZY_FETCH: "1" },
        args: ["config", "--get", `branch.${branch}.remote`],
    });
    return configured.code === 1 ? "origin" : undefined;
}

/** Read only locally available target evidence. */
export async function resolveExistingTargetSnapshot(projectRoot: string, targetBranch: string) {
    const target = targetBranch.trim();
    if (!target || target === "HEAD" || target.startsWith("refs/")) {
        throw new Error(`Invalid target branch name: ${targetBranch}`);
    }
    const branch = target.startsWith("origin/") ? target.slice("origin/".length) : target;
    const remote = await cachedTargetRemote(projectRoot, branch);
    const remoteRef = remote ? `refs/remotes/${remote}/${branch}` : "";
    const baseRef =
        remoteRef && (await gitRefExists(projectRoot, remoteRef))
            ? remoteRef
            : (await gitRefExists(projectRoot, `refs/heads/${branch}`))
              ? `refs/heads/${branch}`
              : "";
    if (!baseRef) throw new TargetBranchSnapshotUnavailableError(targetBranch, "missing_ref");
    const commit = (await runGit(projectRoot, ["rev-parse", `${baseRef}^{commit}`])).trim();
    return { baseRef: commit, baseBranch: branch, targetRef: baseRef };
}

/** Only the primary checkout on the named target can supply unpublished family edits. */
export async function isPrimaryTargetCheckout(projectRoot: string, targetBranch: string): Promise<boolean> {
    const branch = targetBranch.trim().replace(/^origin\//, "");
    const current = await captureForegroundProcess("git", {
        cwd: projectRoot,
        env: { GIT_NO_LAZY_FETCH: "1" },
        args: ["symbolic-ref", "--quiet", "HEAD"],
    });
    return current.success && new TextDecoder().decode(current.stdout).trim() === `refs/heads/${branch}`;
}

export async function readTargetPlanMarkdown(projectRoot: string, planName: string, baseRef: string) {
    const relativePath = `docs/plans/${planName}.md`;
    const result = await captureForegroundProcess("git", {
        cwd: projectRoot,
        env: { GIT_NO_LAZY_FETCH: "1" },
        args: ["show", `${baseRef}:${relativePath}`],
    });
    if (!result.success) {
        // A missing path is different from a promised object that is not local.
        const listed = await runGit(projectRoot, ["ls-tree", baseRef, "--", relativePath]);
        if (listed.trim()) throw new TargetBranchSnapshotUnavailableError(baseRef);
        return null;
    }
    return {
        relativePath,
        markdown: new TextDecoder().decode(result.stdout),
    };
}

/** Read many Plan documents from one ref with a single Git process; missing paths are omitted. */
async function readTargetPlanMarkdowns(
    projectRoot: string,
    relativePaths: string[],
    baseRef: string,
): Promise<Map<string, string>> {
    const found = new Map<string, string>();
    if (relativePaths.length === 0) return found;
    const output = await captureForegroundProcess("git", {
        cwd: projectRoot,
        env: { GIT_NO_LAZY_FETCH: "1" },
        args: ["cat-file", "--batch"],
        stdinText: relativePaths.map((path) => `${baseRef}:${path}\n`).join(""),
    });
    if (!output.success) throw new TargetBranchSnapshotUnavailableError(baseRef);
    const bytes = output.stdout;
    const decoder = new TextDecoder();
    let offset = 0;
    for (const relativePath of relativePaths) {
        const headerEnd = bytes.indexOf(10, offset);
        if (headerEnd < 0) throw new TargetBranchSnapshotUnavailableError(baseRef);
        const header = decoder.decode(bytes.subarray(offset, headerEnd));
        offset = headerEnd + 1;
        const [, type, size] = header.split(" ");
        if (type === undefined || size === undefined) throw new TargetBranchSnapshotUnavailableError(baseRef);
        const end = offset + Number(size);
        if (type === "blob") found.set(relativePath, decoder.decode(bytes.subarray(offset, end)));
        offset = end + 1;
    }
    return found;
}

export async function loadTargetPlan(projectRoot: string, planName: string, baseRef: string) {
    const source = await readTargetPlanMarkdown(projectRoot, planName, baseRef);
    if (!source) return null;
    const plan = await inspectPlanTextStrict(
        source.markdown,
        `${baseRef}:${source.relativePath}`,
        storedCheckoutPlanPath(projectRoot, source.relativePath),
    );
    if (plan.kind === "malformed") throw plan.error;
    return plan;
}

export async function findTargetBranchPlan(cwd: string, targetBranch: string, planName: string) {
    const projectRoot = projects.checkout.primaryRoot(cwd);
    const branch = targetBranch.trim().replace(/^origin\//, "");
    if (!branch || branch === "HEAD" || branch.startsWith("refs/")) {
        throw new Error(`Invalid target branch name: ${targetBranch}`);
    }
    if (await isPrimaryTargetCheckout(projectRoot, targetBranch)) {
        return await readSelectedPlan(projectRoot, canonicalizeStoredPlanName(planName).name);
    }
    // Lookup uses the known snapshot. Only session preparation fetches into project refs.
    const remote = await cachedTargetRemote(projectRoot, branch);
    const remoteRef = remote ? `refs/remotes/${remote}/${branch}` : `refs/heads/${branch}`;
    const ref = (await gitRefExists(projectRoot, remoteRef)) ? remoteRef : `refs/heads/${branch}`;
    // Undefined means this checkout has not fetched the branch; null means the
    // known branch has no document at this path.
    if (!(await gitRefExists(projectRoot, ref))) return undefined;
    const commit = (await runGit(projectRoot, ["rev-parse", `${ref}^{commit}`])).trim();
    return await loadTargetPlan(projectRoot, canonicalizeStoredPlanName(planName).name, commit);
}

/** Inspect committed target children using local evidence only. */
export async function inspectTargetBranchPlansByParent(cwd: string, targetBranch: string, parentPlanName: string) {
    return await withProjectRuntimeReadScope(async () => {
        const projectRoot = projects.checkout.primaryRoot(cwd);
        const target = await resolveExistingTargetSnapshot(projectRoot, targetBranch);
        return await readTargetChildren(projectRoot, target.baseRef, parentPlanName);
    });
}

function isActivePlanPath(path: string): boolean {
    if (!path.startsWith("docs/plans/") || !path.endsWith(".md")) return false;
    const name = path.slice("docs/plans/".length, -3);
    return !isHiddenPlanName(name) && !isEpicArtifactPlanName(name);
}

async function readTargetChildren(projectRoot: string, ref: string, parentPlanName: string) {
    const listed = await runGit(projectRoot, ["ls-tree", "-r", "--name-only", ref, "docs/plans"]);
    const parentName = canonicalizeStoredPlanName(parentPlanName).name;
    const children: Array<{ name: string; path: string; attrs: PlanFrontMatterWithCustomFields }> = [];
    const relativePaths = listed.split(/\r?\n/).filter(isActivePlanPath);
    const sources = await readTargetPlanMarkdowns(projectRoot, relativePaths, ref);
    for (const [relativePath, markdown] of sources) {
        const planName = relativePath.slice("docs/plans/".length, -".md".length);
        const parsed = parsePlanFrontMatter(markdown);
        if (parsed.attrs.parentPlan !== parentName) continue;
        const path = `${ref}:${relativePath}`;
        const inspected = await inspectPlanTextStrict(
            markdown,
            path,
            storedCheckoutPlanPath(projectRoot, relativePath),
        );
        if (inspected.kind === "malformed") throw inspected.error;
        children.push({ name: planName, path, attrs: inspected.attrs });
    }
    return children;
}

export async function findTargetBranchPlansByParent(cwd: string, targetBranch: string, parentPlanName: string) {
    return (await readTargetBranchPlansByParent(cwd, targetBranch, parentPlanName)).plans;
}

/** Display discovery isolates document failures without inferring their parent membership. */
export async function readTargetBranchPlanCatalogByParent(cwd: string, targetBranch: string, parentPlanName: string) {
    return await readTargetBranchPlansByParent(cwd, targetBranch, parentPlanName, undefined, true);
}

export async function readTargetBranchPlansByParent(
    cwd: string,
    targetBranch: string,
    parentPlanName: string,
    preparedTarget?: Awaited<ReturnType<typeof resolveExistingTargetSnapshot>>,
    display = false,
) {
    const projectRoot = projects.checkout.primaryRoot(cwd);
    const localTarget = await isPrimaryTargetCheckout(projectRoot, targetBranch);
    const target = localTarget
        ? null
        : preparedTarget || (await resolveExistingTargetSnapshot(projectRoot, targetBranch));
    const parentName = canonicalizeStoredPlanName(parentPlanName).name;
    const children = new Map<string, { name: string; path: string; attrs: PlanFrontMatterWithCustomFields }>();
    const diagnostics = new Map<string, PlanDocumentDiagnostic>();
    const sources = new Map<string, string>();
    if (localTarget) {
        const listed = await runGit(projectRoot, [
            "ls-files",
            "-z",
            "--cached",
            "--others",
            "--exclude-standard",
            "--",
            "docs/plans",
        ]);
        for (const relativePath of new Set(listed.split("\0").filter(isActivePlanPath))) {
            if (await pathExists(join(projectRoot, relativePath))) {
                sources.set(relativePath, await fsReadFile(join(projectRoot, relativePath), "utf8"));
            }
        }
    } else if (target) {
        const listed = await runGit(projectRoot, ["ls-tree", "-r", "--name-only", target.baseRef, "docs/plans"]);
        const relativePaths = listed.split(/\r?\n/).filter(isActivePlanPath);
        for (const [path, markdown] of await readTargetPlanMarkdowns(projectRoot, relativePaths, target.baseRef)) {
            sources.set(path, markdown);
        }
    }
    for (const [relativePath, markdown] of sources) {
        const planName = relativePath.slice("docs/plans/".length, -".md".length);
        let parsed;
        try {
            parsed = parsePlanFrontMatter(markdown);
        } catch (error) {
            if (!display) throw error;
            diagnostics.set(planName, {
                name: planName,
                path: target ? `${target.baseRef}:${relativePath}` : join(projectRoot, relativePath),
                kind: "malformed",
                message: error instanceof Error ? error.message : String(error),
            });
            continue;
        }
        if (parsed.attrs.parentPlan !== parentName) continue;
        children.set(planName, {
            name: planName,
            path: target ? `${target.baseRef}:${relativePath}` : join(projectRoot, relativePath),
            attrs: parsed.attrs,
        });
    }
    for (const entry of await listControllerDocumentWorktrees(projectRoot)) {
        if (entry.documentUnavailable) continue;
        const targetPlan = children.get(entry.planName);
        let plan;
        try {
            plan = await readSelectedPlan(entry.path, entry.planName);
        } catch (error) {
            if (!display || !(error instanceof PlanFrontMatterParseError)) throw error;
            children.delete(entry.planName);
            diagnostics.set(entry.planName, {
                name: entry.planName,
                path: error.path,
                kind: "malformed",
                message: error.cause instanceof Error ? error.cause.message : error.message,
                ...(entry.planId ? { planId: entry.planId } : {}),
            });
            continue;
        }
        if (!plan) continue;
        diagnostics.delete(entry.planName);
        if (plan.attrs.parentPlan !== parentName) {
            if (display) children.delete(entry.planName);
            continue;
        }
        // The branch owns membership and names; a saved planning checkout cannot restore a removed child.
        if (!targetPlan && entry.status === "planning") continue;
        if (targetPlan?.attrs.planId && entry.planId && targetPlan.attrs.planId !== entry.planId) {
            throw new Error(`Registered Plan ${entry.planName} does not match the target Plan ID.`);
        }
        if (entry.planId && plan.attrs.planId && entry.planId !== plan.attrs.planId) {
            throw new Error(`Registered Plan ${entry.planName} contains a different Plan ID.`);
        }
        children.set(entry.planName, { name: entry.planName, path: plan.path, attrs: plan.attrs });
    }
    return { plans: [...children.values()], diagnostics: [...diagnostics.values()] };
}
