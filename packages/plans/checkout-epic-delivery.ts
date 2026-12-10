/**
 * Observe the approved Epic family and its delivery evidence through Plans' checkout authority.
 * A local observation only uses available refs. Reconciliation can verify independent targets
 * against their publication upstreams. Neither observation transitions the Epic lifecycle.
 */
import { captureForegroundProcess } from "@runwield/resources/process";
import { projects } from "@runwield/projects";
import { isGitRepository } from "@runwield/project-runtime/git-probe";
import { resolvePublicationUpstream } from "@runwield/project-runtime/git-upstream";
import { inspectTargetCommit, inspectTargetCommits } from "@runwield/project-runtime/publication-git";
import { resolveTargetBranchName } from "@runwield/project-runtime/retained-worktree-git";
import { checkoutPlanAccess } from "./checkout-access.ts";
import { checkoutEpicBranches } from "./checkout-epic-branches.ts";
import { checkoutPlanDocuments } from "./checkout-plan-documents.ts";
import { checkoutPlanLocations } from "./checkout-plan-locations.ts";
import { defaultEpicBranchName } from "./epic-branch.ts";
import {
    compareChildPlansByOrder,
    isPlannedChangeClassification,
    parsePlanFrontMatter,
    type PlanFrontMatter,
} from "./format.ts";
import { PlanAccessMismatchError } from "./store-errors.ts";
import { readControllerRecord } from "./workflow-controller-access.ts";

/** Child statuses that end a child's own workflow. */
const FINISHED_CHILD_STATUSES = new Set(["validated", "verified", "user_verified", "closed_without_verification"]);

/** One child as the Epic sees it. */
export interface EpicChildDelivery {
    name: string;
    planId?: PlanFrontMatter["planId"];
    order?: number;
    status: PlanFrontMatter["status"];
    /** Publication to the chosen target or a direct user decision is confirmed. */
    settled: boolean;
    /** An unstarted repair from an earlier integration gate run. */
    openRepairDraft: boolean;
    /** The commits this child delivered to the Epic branch. */
    delivery?: { from: string; to: string };
    independentTarget?: string;
}

/** Where an Epic with a branch stands. */
export interface EpicDeliveryState {
    epicPlanName: string;
    epicPlanId?: PlanFrontMatter["planId"];
    branch: string;
    /** The ref that holds the Epic's published state. */
    ref: string;
    head: string | null;
    children: EpicChildDelivery[];
    /** Every included child is settled, and there is at least one. */
    allSettled: boolean;
}

interface GitResult {
    success: boolean;
    stdout: string;
    stderr: string;
}

async function runGitResult(cwd: string, args: string[]): Promise<GitResult> {
    const output = await captureForegroundProcess("git", { cwd, args });
    return {
        success: output.success,
        stdout: new TextDecoder().decode(output.stdout),
        stderr: new TextDecoder().decode(output.stderr),
    };
}

async function refCommit(primaryRoot: string, ref: string): Promise<string | null> {
    const result = await captureForegroundProcess("git", {
        cwd: primaryRoot,
        args: ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`],
        env: { GIT_NO_LAZY_FETCH: "1" },
    });
    return result.success ? new TextDecoder().decode(result.stdout).trim() : null;
}

export async function resolveEpicBranch(
    primaryRoot: string,
    attrs: Partial<PlanFrontMatter> | undefined,
): Promise<string> {
    const target = attrs?.targetBranch?.trim();
    return target ? await resolveTargetBranchName(primaryRoot, target) : "";
}

async function canonicalEpicRef(primaryRoot: string, branch: string): Promise<string> {
    return (await refCommit(primaryRoot, `refs/remotes/origin/${branch}`))
        ? `refs/remotes/origin/${branch}`
        : `refs/heads/${branch}`;
}

async function isContained(primaryRoot: string, commit: string, ref: string): Promise<boolean> {
    return (
        await captureForegroundProcess("git", {
            cwd: primaryRoot,
            args: ["merge-base", "--is-ancestor", commit, ref],
            env: { GIT_NO_LAZY_FETCH: "1" },
        })
    ).success;
}

/**
 * Settle direct user decisions and verify delivery against the branch that owns it.
 * Pending publication does not settle a child.
 */
async function isChildSettled(
    primaryRoot: string,
    head: string | null,
    child: { path: string; attrs: PlanFrontMatter; publicationCommits?: string[] },
    independentTarget: string | undefined,
    independentTargets: IndependentTargetProof,
): Promise<boolean> {
    const status = child.attrs.status;
    // Passive reads leave a legacy validated document unconfirmed (reviewed).
    // Its recorded commit can still prove delivery to the owning target.
    if (!FINISHED_CHILD_STATUSES.has(status) && status !== "reviewed") return false;
    if (status === "user_verified" || status === "closed_without_verification") return true;
    const evidence = child.attrs.deliveryEvidence;
    if (child.attrs.inheritEpicTargetBranch === false) {
        if (!child.attrs.planId || !independentTarget || evidence?.mode !== "worktree_merge") return false;
        const commits = child.publicationCommits ?? checkoutEpicBranches.childPublicationCommits(child.attrs);
        if (independentTargets === "verify") {
            return (await inspectTargetCommits(primaryRoot, independentTarget, commits)).kind === "contained";
        }
        const upstream = await resolvePublicationUpstream(primaryRoot, independentTarget).catch(() => undefined);
        if (upstream === undefined) return false;
        const ref = upstream ? `refs/remotes/${upstream.remote}/${upstream.branch}` : `refs/heads/${independentTarget}`;
        const target = await refCommit(primaryRoot, ref);
        return Boolean(
            target &&
            (await checkoutEpicBranches.isChildPublishedAtCommit(primaryRoot, target, child.attrs, false, commits)),
        );
    }
    if (!head) return false;
    return await checkoutEpicBranches.isChildPublishedAtCommit(
        primaryRoot,
        head,
        child.attrs,
        FINISHED_CHILD_STATUSES.has(status) && child.path.startsWith(`${head}:`),
        child.publicationCommits,
    );
}

/** Resolve the owner of an independently routed child before reading its delivery receipt. */
async function readIndependentChildForIntegration(
    documentRoot: string,
    name: string,
    epicPlanName: string,
    planId: PlanFrontMatter["planId"],
) {
    if (!planId) return;
    try {
        const { plan, missingExecutionCheckout } = await checkoutPlanLocations.inspect(documentRoot, name);
        if (
            !missingExecutionCheckout &&
            plan?.attrs.planId === planId &&
            plan.attrs.parentPlan === epicPlanName &&
            plan.attrs.inheritEpicTargetBranch === false
        ) {
            return {
                ...plan,
                attrs: checkoutEpicBranches.childPublicationAttrs(
                    parsePlanFrontMatter(plan.markdown).attrs,
                    plan.attrs,
                ),
            };
        }
    } catch (error) {
        if (!(error instanceof PlanAccessMismatchError)) throw error;
    }
}

/** Whether a child name belongs to the integration gate repair family. */
export function isIntegrationRepairChild(name: string): boolean {
    return name.includes("repair-integration-findings");
}

/**
 * Read locally available child delivery and branch evidence. A ready retained Epic can
 * use its default branch once every child has settled independently.
 */
export async function readEpicDeliveryState(
    projectRoot: string,
    epicPlanName: string,
): Promise<EpicDeliveryState | null> {
    return (await observeEpicDelivery(projectRoot, epicPlanName, "local")).state;
}

type IndependentTargetProof = "local" | "verify";

interface EpicDeliveryObservation {
    state: EpicDeliveryState | null;
    branchEpicMissing?: boolean;
    targetConflict?: string;
}

/** Resolve the owned family and prove delivery using local or fresh independent target evidence. */
export async function observeEpicDelivery(
    projectRoot: string,
    epicPlanName: string,
    independentTargets: IndependentTargetProof,
): Promise<EpicDeliveryObservation> {
    if (!(await isGitRepository(projectRoot))) return { state: null };
    if (!checkoutPlanAccess.capture()) {
        const selection = await checkoutPlanAccess.select(projectRoot, epicPlanName);
        if (selection)
            return await checkoutPlanAccess.withAccess(projectRoot, selection, () =>
                observeEpicDelivery(projectRoot, epicPlanName, independentTargets),
            );
    }
    const primaryRoot = projects.checkout.primaryRoot(projectRoot);
    const location = await checkoutPlanLocations.inspect(projectRoot, epicPlanName);
    const epic = location.plan;
    if (!epic || epic.attrs.classification !== "PROJECT" || epic.attrs.type === "sequence") return { state: null };
    const canonical = checkoutPlanAccess.hasCanonicalAccess();
    const namedBranch = await resolveEpicBranch(primaryRoot, epic.attrs);
    const branch = namedBranch || defaultEpicBranchName(epicPlanName);
    const ref = await canonicalEpicRef(primaryRoot, branch);
    const head = await refCommit(primaryRoot, ref);
    const pendingRetainedBranch = !canonical && !namedBranch && !head;
    if (
        pendingRetainedBranch &&
        (epic.attrs.status !== "ready_for_work" || epic.attrs.epicCompletionMode === "done_enough")
    )
        return { state: null };

    const retainedFamily = canonical
        ? undefined
        : await checkoutEpicBranches.inspectRetainedFamily(
              location.documentRoot,
              epicPlanName,
              head ? { branch, head } : undefined,
          );
    if (
        !canonical &&
        (!retainedFamily ||
            retainedFamily.revision !== epic.revision ||
            retainedFamily.targetOwned === false ||
            (head && !retainedFamily.targetOwned))
    )
        return {
            state: null,
            branchEpicMissing: retainedFamily?.targetEpicMissing,
            targetConflict: retainedFamily?.targetConflict,
        };
    const included = (
        retainedFamily?.children ?? (await checkoutPlanDocuments.open(location.documentRoot).children(epicPlanName))
    )
        .filter((child) => isPlannedChangeClassification(child.attrs.classification))
        .sort(compareChildPlansByOrder);
    if (pendingRetainedBranch && included.some(({ attrs }) => attrs.inheritEpicTargetBranch !== false))
        return { state: null };
    const children = await Promise.all(
        included.map(async (child) => {
            const documentName =
                "documentName" in child && typeof child.documentName === "string" ? child.documentName : child.name;
            // A registered planning document or local closure can be newer than the branch draft.
            if (isIntegrationRepairChild(child.name)) {
                const childLocation = await checkoutPlanLocations.inspect(location.documentRoot, documentName);
                const registeredDocument = childLocation.documentRoot !== location.documentRoot;
                const localClosure =
                    child.attrs.status === "draft" &&
                    childLocation.plan?.attrs.status === "closed_without_verification";
                if (
                    childLocation.plan &&
                    childLocation.plan.attrs.planId === child.attrs.planId &&
                    childLocation.plan.attrs.parentPlan === epicPlanName &&
                    (registeredDocument || localClosure)
                )
                    child = {
                        ...child,
                        ...childLocation.plan,
                        publicationCommits: checkoutEpicBranches.childPublicationCommits(
                            parsePlanFrontMatter(childLocation.plan.markdown).attrs,
                            childLocation.plan.attrs,
                        ),
                    };
            }
            if (child.attrs.inheritEpicTargetBranch === false) {
                const owner = await readIndependentChildForIntegration(
                    location.documentRoot,
                    documentName,
                    epicPlanName,
                    child.attrs.planId,
                );
                if (!owner) {
                    return {
                        name: child.name,
                        planId: child.attrs.planId,
                        order: child.attrs.order,
                        status: child.attrs.status,
                        settled: false,
                        openRepairDraft: false,
                    };
                }
                child = {
                    ...child,
                    ...owner,
                    publicationCommits: checkoutEpicBranches.childPublicationCommits(
                        parsePlanFrontMatter(owner.markdown).attrs,
                        owner.attrs,
                    ),
                };
            }
            const evidence = child.attrs.deliveryEvidence;
            const independentTarget =
                child.attrs.inheritEpicTargetBranch === false && evidence?.mode === "worktree_merge"
                    ? await resolveTargetBranchName(primaryRoot, evidence.targetBranch)
                    : undefined;
            const delivery =
                (!independentTarget || independentTarget === branch) &&
                evidence?.mode === "worktree_merge" &&
                evidence.executionCommit &&
                evidence.targetHeadBeforeMerge
                    ? { from: evidence.targetHeadBeforeMerge, to: evidence.executionCommit }
                    : undefined;
            return {
                name: child.name,
                planId: child.attrs.planId,
                order: child.attrs.order,
                status: child.attrs.status,
                settled: await isChildSettled(primaryRoot, head, child, independentTarget, independentTargets),
                openRepairDraft: isIntegrationRepairChild(child.name) && child.attrs.status === "draft",
                ...(delivery ? { delivery } : {}),
                ...(independentTarget && independentTarget !== branch ? { independentTarget } : {}),
            };
        }),
    );
    const allSettled = children.length > 0 && children.every(({ settled }) => settled);
    if (pendingRetainedBranch && !allSettled) return { state: null };
    return {
        state: {
            epicPlanName,
            epicPlanId: epic.attrs.planId,
            branch,
            ref,
            head,
            children,
            allSettled,
        },
    };
}

export async function reviewedEpicPublication(
    primaryRoot: string,
    { branch, ref, head }: Pick<EpicDeliveryState, "branch" | "ref" | "head">,
    attrs: PlanFrontMatter,
    epicPlanName: string,
): Promise<"published" | "pending" | "stale"> {
    const commit = attrs.validatedCommit;
    if (!commit || !head) return "pending";
    const unchanged =
        head === commit ||
        ((await isContained(primaryRoot, commit, ref)) &&
            (
                await runGitResult(primaryRoot, [
                    "diff",
                    "--quiet",
                    commit,
                    head,
                    "--",
                    ".",
                    `:(exclude)docs/plans/${epicPlanName}.md`,
                ])
            ).success);
    if (!unchanged) return "stale";
    const target = attrs.epicDeliveryTargetBranch;
    if (target && target !== branch) {
        const observation = await inspectTargetCommit(primaryRoot, target, commit);
        if (observation.kind === "unavailable") throw new Error(observation.reason);
        if (observation.kind === "contained") return "published";
    }
    return "pending";
}

/** Verify final publication on named reload using the same authority as reconciliation. */
export async function observeReviewedEpicDelivery(
    projectRoot: string,
    epicPlanName: string,
    attrs: PlanFrontMatter,
): Promise<"published" | "pending" | "stale"> {
    const primaryRoot = projects.checkout.primaryRoot(projectRoot);
    if (!(await isGitRepository(primaryRoot))) return "pending";
    const branch =
        (await resolveEpicBranch(primaryRoot, attrs)) ||
        (checkoutPlanAccess.hasCanonicalAccess() ? defaultEpicBranchName(epicPlanName) : "");
    if (!branch) return "pending";
    const ref = await canonicalEpicRef(primaryRoot, branch);
    const head = await refCommit(primaryRoot, ref);
    if (!checkoutPlanAccess.hasCanonicalAccess() && head) {
        const family = await checkoutEpicBranches.inspectRetainedFamily(projectRoot, epicPlanName, { branch, head });
        if (!family?.targetOwned || family.planId !== attrs.planId) return "pending";
    }
    return await reviewedEpicPublication(primaryRoot, { branch, ref, head }, attrs, epicPlanName);
}

/** Read the persisted integration ledger together with its compare-and-set revision. */
export async function readEpicIntegrationReview(cwd: string, planName: string, planId: PlanFrontMatter["planId"]) {
    const record = await readControllerRecord(cwd, { planName, planId });
    return { review: record?.state.epicIntegrationReview, revision: record?.revision || 0 };
}

export async function resolveEpicDeliveryTarget(primaryRoot: string, epicBranch: string): Promise<string | undefined> {
    const remote = await runGitResult(primaryRoot, ["symbolic-ref", "--quiet", "refs/remotes/origin/HEAD"]);
    const named = remote.success ? remote.stdout.trim().replace(/^refs\/remotes\/origin\//, "") : "";
    for (const branch of [...new Set([named, "main", "master"].filter(Boolean))]) {
        if (
            branch !== epicBranch &&
            ((await refCommit(primaryRoot, `refs/heads/${branch}`)) ||
                (await refCommit(primaryRoot, `refs/remotes/origin/${branch}`)))
        )
            return branch;
    }
    return undefined;
}
