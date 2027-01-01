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
    sourceCommit?: string;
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

async function branchSourceCommit(git: Git, source: string): Promise<string> {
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

async function detectRepositoryDefaultBranch(projectRoot: string): Promise<string | undefined> {
    const git = (...args: string[]) => executionGit(projectRoot, ...args);
    const tracked = await trackedOriginDefaultBranch(git);
    if (tracked) return tracked;
    const configured = await git("config", "--get", "init.defaultBranch").catch(() => "");
    for (const branch of new Set([configured, "main", "master"])) {
        if (branch && (await git("show-ref", "--verify", "refs/heads/" + branch).catch(() => ""))) return branch;
    }
    return remoteDefaultBranch(git);
}

/** Resolve an Epic's default without treating the current checkout as the default. */
export async function readRepositoryDefaultBranch(projectRoot: string): Promise<string> {
    const branch = await detectRepositoryDefaultBranch(projectRoot);
    if (!branch)
        throw new Error("Could not determine the repository default branch. Set the Project's targetBranch setting.");
    return branch;
}

/** Older standalone Plans can fall back to the current branch. */
export async function readLegacyDefaultBranch(projectRoot: string): Promise<string> {
    return (
        (await detectRepositoryDefaultBranch(projectRoot)) ??
        executionGit(projectRoot, "symbolic-ref", "--short", "HEAD")
    );
}

/** Preserve execution's legacy ability to start from a repository default that only exists upstream. */
export async function repositoryDefaultBranch(projectRoot: string, selectedBranch?: string): Promise<string> {
    const branch = selectedBranch ?? (await readLegacyDefaultBranch(projectRoot));
    const git = (...args: string[]) => executionGit(projectRoot, ...args);
    const ref = `refs/heads/${branch}`;
    const present = () => git("show-ref", "--verify", ref).catch(() => "");
    if (await present()) return branch;
    const cached = await git(
        "rev-parse",
        "--verify",
        "--end-of-options",
        `refs/remotes/origin/${branch}^{commit}`,
    ).catch(() => "");
    const commit = cached || (await branchSourceCommit(git, "origin/" + branch));
    await git("update-ref", ref, commit, "").catch(async (error: Error) => {
        if (!(await present())) throw error;
    });
    return branch;
}

async function gitWithInput(cwd: string, args: string[], stdinText: string): Promise<string> {
    const result = await captureForegroundProcess("git", { cwd, args, stdinText, env: { LC_ALL: "C" } });
    const decoder = new TextDecoder();
    if (!result.success)
        throw new Error(decoder.decode(result.stderr).trim() || `git exited with code ${result.code}.`);
    return decoder.decode(result.stdout).trimEnd();
}

function reservedBranch(refs: string, owner: string) {
    return refs
        .split("\n")
        .find((ref) => ref.startsWith(owner + " "))
        ?.slice(owner.length + 1 + PLAN_BRANCH_OWNERS.length);
}

/** Read a Plan's reservation without creating a branch or moving any refs. */
export async function findReservedPlanBranch(projectRoot: string, planId: string) {
    const owner = await gitWithInput(projectRoot, ["hash-object", "--stdin"], planId);
    const refs = await executionGit(
        projectRoot,
        "for-each-ref",
        "--format=%(objectname) %(refname)",
        PLAN_BRANCH_OWNERS,
    );
    return reservedBranch(refs, owner);
}

/** Claim the branch and its Plan ownership in a single Git transaction. */
export async function ensurePlanBranch({
    projectRoot,
    planId,
    planName,
    sourceBranch,
    sourceCommit,
}: PlanBranchOptions) {
    const git = (...args: string[]) => executionGit(projectRoot, ...args);
    const owner = await gitWithInput(projectRoot, ["hash-object", "-w", "--stdin"], planId);
    const reservations = () => git("for-each-ref", "--format=%(objectname) %(refname)", PLAN_BRANCH_OWNERS);
    const preferred = defaultPlanBranchName(planName);
    let branch = reservedBranch(await reservations(), owner);
    if (branch && (await git("show-ref", "--verify", `refs/heads/${branch}`).catch(() => "")))
        return { branch, created: false };

    const explicitSource = sourceBranch?.trim();
    const defaultBranch =
        sourceCommit !== undefined || explicitSource
            ? undefined
            : ((await trackedOriginDefaultBranch(git)) ?? (await remoteDefaultBranch(git)));
    const commit =
        sourceCommit !== undefined
            ? await git("rev-parse", "--verify", "--end-of-options", `${sourceCommit}^{commit}`)
            : await branchSourceCommit(git, explicitSource || (defaultBranch ? `origin/${defaultBranch}` : "main"));
    for (let suffix = 1; ; suffix++) {
        branch ??= suffix === 1 ? preferred : `${preferred}-${suffix}`;
        const head = `refs/heads/${branch}`;
        const reservation = PLAN_BRANCH_OWNERS + branch;
        const refs = await reservations();
        const existing = reservedBranch(refs, owner);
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
            const owned = reservedBranch(latest, owner);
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

/** Read the branch and reservation together, including Git's checked-out branch protection. */
export async function inspectPlanBranch(projectRoot: string, planId: string, branch: string) {
    const head = `refs/heads/${branch}`;
    const reservation = PLAN_BRANCH_OWNERS + branch;
    await executionGit(projectRoot, "check-ref-format", head);
    const ref = (name: string) =>
        executionGit(
            projectRoot,
            "for-each-ref",
            "--count=1",
            "--format=%(refname)%00%(objectname)%00%(symref)%00%(worktreepath)",
            "--",
            name,
        ).then((value) => {
            const [refname, tip, symbolic, checkout] = value.split("\0");
            return refname === name ? { tip, symbolic, checkout } : undefined;
        });
    const [local, reserved] = await Promise.all([ref(head), ref(reservation)]);
    const owner = reserved && (await gitWithInput(projectRoot, ["hash-object", "--stdin"], planId));
    return {
        tip: local?.tip,
        checkout: local?.checkout,
        ownReservation: reserved?.tip === owner && !reserved?.symbolic ? reserved?.tip : undefined,
        protectedRef: Boolean(local?.symbolic || (reserved && (reserved.symbolic || reserved.tip !== owner))),
    };
}

interface LandingTip {
    ref: string;
    tip: string;
}

/** Compare the source, reservation and verified landing tip before deleting refs. */
export async function deletePlanBranch(
    projectRoot: string,
    planId: string,
    branch: string,
    inspectedTip?: string,
    landing?: LandingTip,
) {
    const current = await inspectPlanBranch(projectRoot, planId, branch);
    if (current.protectedRef || current.checkout || current.tip !== inspectedTip)
        throw new Error(`Branch ${branch} changed or is in use.`);
    const head = `refs/heads/${branch}`;
    const reservation = PLAN_BRANCH_OWNERS + branch;
    const branchCommand = inspectedTip ? `delete ${head} ${inspectedTip}` : `verify ${head}`;
    const ownerCommand = current.ownReservation
        ? `delete ${reservation} ${current.ownReservation}`
        : `verify ${reservation}`;
    const landingCommand = landing ? `verify ${landing.ref} ${landing.tip}\n` : "";
    await gitWithInput(
        projectRoot,
        ["update-ref", "--no-deref", "--stdin"],
        `${landingCommand}${branchCommand}\n${ownerCommand}\n`,
    );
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
