import { captureForegroundProcess } from "@runwield/resources/process";
import { workflowExecutionPreferences } from "./execution-preferences.ts";
import type { TriageMeta } from "./state.ts";
import { executionGit } from "./execution-git.ts";
export const PLAN_BRANCH_PREFIX = "plan/";
const PLAN_BRANCH_OWNERS = "refs/runwield/plan-branches/";

/** Use the same full-name slug as execution worktrees. */
export function defaultPlanBranchName(planName: string): string {
    return `${PLAN_BRANCH_PREFIX}${
        planName
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, "-")
            .slice(0, 48)
            .replace(/^-|-$/g, "") || "change"
    }`;
}

interface PlanBranchOptions {
    projectRoot: string;
    planId: string;
    planName: string;
    sourceBranch?: string;
}

type Git = (...args: string[]) => Promise<string>;

async function trackedOriginDefaultBranch(git: Git): Promise<string | undefined> {
    const tracked = await git("symbolic-ref", "--short", "refs/remotes/origin/HEAD").catch(() => "");
    if (tracked.startsWith("origin/")) return tracked.slice("origin/".length);
}

async function remoteDefaultBranch(git: Git): Promise<string | undefined> {
    if (!(await git("remote", "get-url", "origin").catch(() => ""))) return undefined;
    const refs = await git("ls-remote", "--symref", "origin", "HEAD").catch(() => "");
    return refs.match(/^ref: refs\/heads\/(.+)\tHEAD/m)?.[1];
}

async function sourceCommit(git: Git, source: string): Promise<string> {
    const remote = source.startsWith("origin/");
    if (remote) {
        const ref = source.slice(7);
        await git("check-ref-format", "refs/heads/" + ref);
        await git("fetch", "--no-tags", "origin", "refs/heads/" + ref + ":refs/remotes/origin/" + ref);
    }
    const ref = (remote ? "refs/remotes/" : "refs/heads/") + source;
    const commit = await git("rev-parse", "--verify", "--end-of-options", ref + "^{commit}").catch(() => "");
    if (!commit) throw new Error("Source branch does not exist: " + source);
    return commit;
}

export async function repositoryDefaultBranch(projectRoot: string): Promise<string> {
    const git = (...args: string[]) => executionGit(projectRoot, ...args);
    const localBranchExists = (branch: string) => git("show-ref", "--verify", "refs/heads/" + branch).catch(() => "");
    const tracked = await trackedOriginDefaultBranch(git);
    if (!tracked) {
        const configured = await git("config", "--get", "init.defaultBranch").catch(() => "");
        for (const branch of new Set([configured, "main", "master"])) {
            if (branch && (await localBranchExists(branch))) return branch;
        }
    }
    const remote = tracked ?? (await remoteDefaultBranch(git));
    if (remote) {
        if (!(await localBranchExists(remote))) {
            const cached = await git(
                "rev-parse",
                "--verify",
                "--end-of-options",
                `refs/remotes/origin/${remote}^{commit}`,
            ).catch(() => "");
            const commit = cached || (await sourceCommit(git, "origin/" + remote));
            await git("update-ref", `refs/heads/${remote}`, commit, "").catch(async (error: Error) => {
                if (!(await localBranchExists(remote))) throw error;
            });
        }
        return remote;
    }
    return git("symbolic-ref", "--short", "HEAD");
}

async function gitWithInput(cwd: string, args: string[], stdinText: string): Promise<string> {
    const result = await captureForegroundProcess("git", { cwd, args, stdinText, env: { LC_ALL: "C" } });
    const decoder = new TextDecoder();
    if (!result.success)
        throw new Error(decoder.decode(result.stderr).trim() || `git exited with code ${result.code}.`);
    return decoder.decode(result.stdout).trimEnd();
}

/** Claim the branch and its Plan ownership in a single Git transaction. */
export async function ensurePlanBranch({ projectRoot, planId, planName, sourceBranch }: PlanBranchOptions) {
    const git = (...args: string[]) => executionGit(projectRoot, ...args);
    const owner = await gitWithInput(projectRoot, ["hash-object", "-w", "--stdin"], planId);
    const reservations = () => git("for-each-ref", "--format=%(objectname) %(refname)", PLAN_BRANCH_OWNERS);
    const reservedBranch = (refs: string) =>
        refs
            .split("\n")
            .find((ref) => ref.startsWith(owner + " "))
            ?.slice(owner.length + 1 + PLAN_BRANCH_OWNERS.length);
    const preferred = defaultPlanBranchName(planName);
    let branch = reservedBranch(await reservations());
    if (branch && (await git("show-ref", "--verify", `refs/heads/${branch}`).catch(() => "")))
        return { branch, created: false };

    const defaultBranch = sourceBranch?.trim()
        ? undefined
        : ((await trackedOriginDefaultBranch(git)) ?? (await remoteDefaultBranch(git)));
    const source = sourceBranch?.trim() || (defaultBranch ? `origin/${defaultBranch}` : "main");
    const commit = await sourceCommit(git, source);
    for (let suffix = 1; ; suffix++) {
        branch ??= suffix === 1 ? preferred : `${preferred}-${suffix}`;
        const head = `refs/heads/${branch}`;
        const reservation = PLAN_BRANCH_OWNERS + branch;
        const refs = await reservations();
        const existing = reservedBranch(refs);
        if (existing && existing !== branch) return { branch: existing, created: false };
        const claim = existing ? `verify ${reservation} ${owner}` : `create ${reservation} ${owner}`;
        try {
            await gitWithInput(
                projectRoot,
                ["-c", "core.filesRefLockTimeout=1000", "update-ref", "--stdin"],
                `create ${head} ${commit}\n${claim}\n`,
            );
            return { branch, created: true };
        } catch (error) {
            const latest = await reservations();
            const owned = reservedBranch(latest);
            if (owned && (await git("show-ref", "--verify", `refs/heads/${owned}`).catch(() => "")))
                return { branch: owned, created: false };
            const taken =
                latest.split("\n").some((ref) => ref.endsWith(` ${reservation}`) || ref.includes(` ${reservation}/`)) ||
                (await git("for-each-ref", "--format=%(refname)", head));
            if (!taken) throw error;
            branch = undefined;
        }
    }
}

export function isStandalonePlannedChange(attrs: Partial<TriageMeta>): boolean {
    return attrs.classification === "PLANNED_CHANGE" && !attrs.parentPlan?.trim();
}

/** Epic children, recorded attempts, and authored Plan Branches keep their landing. */
export function shouldAdoptPlanBranch(projectRoot: string, attrs: Partial<TriageMeta>): boolean {
    return (
        isStandalonePlannedChange(attrs) &&
        !attrs.deliveryBranch?.trim() &&
        !attrs.targetBranch?.trim().startsWith(PLAN_BRANCH_PREFIX) &&
        !workflowExecutionPreferences.read(projectRoot).autoMergePlansIntoTargetBranch
    );
}
