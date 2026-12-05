import { checkoutWorkflowPreparation } from "@runwield/plans/checkout-workflow-preparation";
import { checkoutPlanUpdates } from "@runwield/plans/checkout-plan-updates";
import { checkoutPlanLocations } from "@runwield/plans/checkout-plan-locations";
import { checkoutPlanDocuments } from "@runwield/plans/checkout-plan-documents";
import { projects } from "@runwield/projects";
import { checkoutPlanAccess } from "@runwield/plans/checkout-access";
import { enterProjectRuntime } from "@runwield/project-runtime/layout";

import { REVIEW_DIFF_FORMAT_ARGS } from "@runwield/project-runtime/git-snapshot";
import { tmpdir } from "node:os";
import { mkdtemp } from "node:fs/promises";
import {
    captureForegroundProcess,
    processOutput,
    PROCESS_STREAM_OUTPUT_LIMIT_BYTES,
    spawnForegroundShell,
} from "@runwield/resources/process";
import { rm as fsRm } from "node:fs/promises";
/**
 * @module shared/workflow/epic-integration
 * How an Epic with its own branch finishes.
 *
 * An Epic is `implemented` when every included child is delivered to the Epic
 * branch — its delivered commit is contained in the branch — not when every
 * child merely shows a finished status. The integration gate then checks the
 * exact Epic branch head as one change: the project's checks, an integration
 * review of the whole Epic diff, and Code Review per the `codereview` setting.
 * A pass marks the Epic `reviewed`; findings become a draft repair child that
 * Planner picks up like any other child. RunWield never merges the Epic branch
 * into the primary branch.
 */

import { join } from "node:path";
import { checkoutPlanning } from "@runwield/plans/checkout-planning";
import { compareChildPlansByOrder, parsePlanFrontMatter, isPlannedChangeClassification } from "@runwield/plans/format";
import { saveChildFeaturePlans } from "../../plan-store/index.ts";
import type { PlanFrontMatter } from "@runwield/plans";
import { agentRegistry } from "@runwield/agents";
import { inspectTargetCommit } from "@runwield/project-runtime/publication-git";
import { isGitRepository } from "@runwield/project-runtime/git-probe";
import { getCodeReviewMode } from "../settings.ts";
import { getCustomSetting, getExactProjectCustomSetting } from "@runwield/pi-ai/settings";
import { workflowEpicArtifacts } from "@runwield/plans/workflow-epic-artifacts";
import type { HostedSession } from "@runwield/session-runtime/host";
import { applyWorkflowPlanEvent } from "../../plan-store/project-lifecycle.ts";

import { findTargetBranchPlansByParent } from "@runwield/plans/project-plan-catalog";
import { checkoutEpicBranches } from "@runwield/plans/checkout-epic-branches";
import { checkoutPlanningTarget } from "@runwield/plans/planning-target";
import { defaultEpicBranchName } from "@runwield/plans/epic-branch";
import type { LocalCIPort } from "@runwield/session-runtime/mechanical-validation";
import { createValidationSessionPort, type SemanticReviewPort } from "./validation-session-adapter.ts";
import {
    ReviewInspection,
    applyRoundFindings,
    claimReviewFixes,
    createLedger,
    normalizeLedger,
    openItems,
    renderOpenItems,
    renderResolvedItems,
    unaccountedOpenItems,
} from "@runwield/workflow/state";
import type { ReviewLedger, EpicIntegrationReviewState } from "@runwield/plans/controller-state";
import { readEpicIntegrationReview } from "../../plan-store/index.ts";
import { StaleControllerWriteError } from "@runwield/plans/store-errors";
import { SEMANTIC_REVIEW_CYCLES } from "@runwield/workflow/decisions";
import { formatCodeReviewAnnotations, normalizeHumanReview } from "./validation-human-review.ts";
import type {
    EpicContinuationResolution,
    ReviewerRoundMode,
    ValidationLocalCIResult,
    ValidationReviewData,
    ValidationReviewOutcome,
} from "@runwield/workflow/host-contract";
import { ValidationInteractionTypes } from "@runwield/workflow/decisions";
import { type ValidationSessionPort } from "./validation-types.ts";

import type { WorkRecordMnemotecaPort } from "@runwield/plans/work-record-mnemoteca";

/** Preserve the selected draft after Workflow creates the retained planning checkout. */
async function preparePlanRepairDraft(projectRoot: string, name: string) {
    const draft = await checkoutWorkflowPreparation.observeRepairDraft(projectRoot, name);
    if (!draft.location.planningNotStarted) return draft.location;
    const writable = await checkoutPlanning.prepareSession({ projectRoot, planName: name });
    return await draft.preserve(writable);
}

/** Child statuses that end a child's own workflow. */
const FINISHED_CHILD_STATUSES = new Set(["validated", "verified", "user_verified", "closed_without_verification"]);

/** Reviewer attempts before the gate pauses on a reviewer that never reports. */
const MAX_REVIEWER_ATTEMPTS = 3;

/** Characters of check output kept in the report; the end of the output carries the failure. */
const CHECK_OUTPUT_TAIL = 6000;

/** One child as the Epic sees it. */
export interface EpicChildDelivery {
    name: string;
    order?: number;
    status: string;
    /** The child's work is in the Epic branch, or the user closed or accepted it. */
    settled: boolean;
    /** An unstarted repair from an earlier integration gate run. */
    openRepairDraft: boolean;
    /** The commits this child delivered, when its delivery evidence records them. */
    delivery?: { from: string; to: string };
}

/** Where an Epic with a branch stands. */
export interface EpicDeliveryState {
    epicPlanName: string;
    branch: string;
    /** The ref that holds the Epic's published state. */
    ref: string;
    head: string | null;
    children: EpicChildDelivery[];
    /** Every included child is settled, and there is at least one. */
    allSettled: boolean;
}

/** What reconciliation found and changed. */
export interface EpicReconcileResult {
    state: EpicDeliveryState | null;
    /** The Epic status after reconciliation. */
    status?: PlanFrontMatter["status"];
    /** The Epic is `implemented` with every child settled: the integration gate should run. */
    gateReady: boolean;
    /** Only unstarted integration repair drafts prevent strict readiness. */
    gateRetryReady: boolean;
}

/** What one integration gate run decided. */
export type EpicIntegrationGateResult =
    | { kind: "not_ready"; reason: string }
    | { kind: "passed"; commit: string }
    | { kind: "findings"; commit: string; reportPath: string; repairChild: EpicContinuationResolution }
    | { kind: "paused"; reason: string };

/** What the integration gate needs for one run. */
export interface RunEpicIntegrationGateOptions {
    hostedSession: HostedSession;
    projectRoot: string;
    epicPlanName: string;
    /** Agent turns: the integration reviewer runs through this boundary. */
    semanticReviewPort: SemanticReviewPort;
    /** The project's checks, which run as a subprocess. */
    localCIPort: LocalCIPort;
    /** The Work Record store, which receives the Epic's record when the gate passes. */
    workRecordMnemotecaPort: WorkRecordMnemotecaPort;
}

interface GateFinding {
    id?: string;
    source: "checks" | "integration_review" | "code_review";
    title: string;
    detail: string;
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

async function runGit(cwd: string, args: string[]): Promise<string> {
    const result = await runGitResult(cwd, args);
    if (!result.success) throw new Error(`git ${args.join(" ")} failed: ${result.stderr || result.stdout}`.trim());
    return result.stdout;
}

async function refCommit(primaryRoot: string, ref: string): Promise<string | null> {
    const result = await runGitResult(primaryRoot, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]);
    return result.success ? result.stdout.trim() : null;
}

function epicBranchOf(attrs: Partial<PlanFrontMatter> | undefined): string {
    return typeof attrs?.targetBranch === "string" ? attrs.targetBranch.trim().replace(/^origin\//, "") : "";
}

async function canonicalEpicRef(primaryRoot: string, branch: string): Promise<string> {
    return (await refCommit(primaryRoot, `refs/remotes/origin/${branch}`))
        ? `refs/remotes/origin/${branch}`
        : `refs/heads/${branch}`;
}

async function isContained(primaryRoot: string, commit: string, ref: string): Promise<boolean> {
    return (await runGitResult(primaryRoot, ["merge-base", "--is-ancestor", commit, ref])).success;
}

/**
 * Whether a child's work is in the Epic branch. A child the user closed or
 * accepted directly is settled by that decision; a validated child counts only
 * once its delivered commit is contained in the branch, so pending publication
 * does not count.
 */
async function isChildSettled(
    primaryRoot: string,
    ref: string,
    head: string,
    child: { path: string; attrs: PlanFrontMatter },
): Promise<boolean> {
    const status = child.attrs.status;
    // Passive reads leave a legacy validated document unconfirmed (reviewed).
    // Its recorded commit can still prove delivery to this exact Epic head.
    if (!FINISHED_CHILD_STATUSES.has(status) && status !== "reviewed") return false;
    if (status === "user_verified" || status === "closed_without_verification") return true;
    const evidence = child.attrs.deliveryEvidence;
    if (evidence?.mode === "non_git_in_place") return true;
    if (evidence?.mode === "worktree_merge" && evidence.executionCommit) {
        return await isContained(primaryRoot, evidence.executionCommit, ref);
    }
    // A finished child document read from the Epic branch head itself was published there.
    return child.path.startsWith(`${head}:`);
}

/** Whether a child name belongs to the integration gate repair family. */
export function isIntegrationRepairChild(name: string): boolean {
    return name.includes("repair-integration-findings");
}

/**
 * Read where an Epic with a branch stands: each child's delivery and the branch
 * head. Returns null for an Epic without a branch or outside Git.
 */
export async function readEpicDeliveryState(
    projectRoot: string,
    epicPlanName: string,
): Promise<EpicDeliveryState | null> {
    if (!(await isGitRepository(projectRoot))) return null;
    const primaryRoot = projects.checkout.primaryRoot(projectRoot);
    const location = await checkoutPlanLocations.inspect(primaryRoot, epicPlanName);
    const epic = location.plan;
    if (!epic || epic.attrs.classification !== "PROJECT" || epic.attrs.type === "sequence") return null;
    const canonical = checkoutPlanAccess.hasCanonicalAccess();
    const namedBranch = epicBranchOf(epic.attrs);
    const branch = namedBranch || (canonical ? defaultEpicBranchName(epicPlanName) : "");
    if (!branch) return null;
    const ref = await canonicalEpicRef(primaryRoot, branch);
    const head = await refCommit(primaryRoot, ref);
    if (!head) {
        if (!namedBranch) return null;
        return { epicPlanName, branch, ref, head: null, children: [], allSettled: false };
    }

    const family = new Map<string, { name: string; path: string; attrs: PlanFrontMatter }>();
    if (!canonical) {
        for (const child of await findTargetBranchPlansByParent(primaryRoot, branch, epicPlanName)) {
            family.set(child.name, child as { name: string; path: string; attrs: PlanFrontMatter });
        }
    }
    // Drafts not yet on the branch are still part of the Epic and are not delivered.
    for (const child of await checkoutPlanDocuments.open(location.documentRoot).children(epicPlanName)) {
        if (!family.has(child.name)) family.set(child.name, child);
    }
    const included = [...family.values()]
        .filter((child) => isPlannedChangeClassification(child.attrs.classification))
        .sort(compareChildPlansByOrder);
    const children = await Promise.all(
        included.map(async (child) => {
            // A registered planning document or local closure can be newer than the branch draft.
            if (isIntegrationRepairChild(child.name)) {
                const location = await checkoutPlanLocations.inspect(primaryRoot, child.name);
                const registeredDocument = location.documentRoot !== primaryRoot;
                const localClosure =
                    child.attrs.status === "draft" && location.plan?.attrs.status === "closed_without_verification";
                if (location.plan && (registeredDocument || localClosure)) child = { ...child, ...location.plan };
            }
            const evidence = child.attrs.deliveryEvidence;
            const delivery =
                evidence?.mode === "worktree_merge" && evidence.executionCommit && evidence.targetHeadBeforeMerge
                    ? { from: evidence.targetHeadBeforeMerge, to: evidence.executionCommit }
                    : undefined;
            return {
                name: child.name,
                order: child.attrs.order,
                status: child.attrs.status,
                settled: await isChildSettled(primaryRoot, ref, head, child),
                openRepairDraft: isIntegrationRepairChild(child.name) && child.attrs.status === "draft",
                ...(delivery ? { delivery } : {}),
            };
        }),
    );
    return {
        epicPlanName,
        branch,
        ref,
        head,
        children,
        allSettled: children.length > 0 && children.every((child) => child.settled),
    };
}

async function reviewedEpicPublication(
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

async function recordEpicPublication(primaryRoot: string, epicPlanName: string, attrs: PlanFrontMatter) {
    return await applyWorkflowPlanEvent({
        cwd: primaryRoot,
        planName: epicPlanName,
        event: "epic_publication_confirmed",
        currentStatus: "reviewed",
        details: { triageMeta: attrs },
    });
}

/** A named reload can confirm delivery without preparing the branch or the children's worktrees. */
export async function confirmReviewedEpicDelivery(projectRoot: string, epicPlanName: string, attrs: PlanFrontMatter) {
    if (
        attrs.classification !== "PROJECT" ||
        attrs.type === "sequence" ||
        attrs.status !== "reviewed" ||
        attrs.epicCompletionMode === "done_enough" ||
        !attrs.validatedCommit ||
        !attrs.epicDeliveryTargetBranch
    )
        return;
    const primaryRoot = projects.checkout.primaryRoot(projectRoot);
    const branch =
        epicBranchOf(attrs) || (checkoutPlanAccess.hasCanonicalAccess() ? defaultEpicBranchName(epicPlanName) : "");
    if (!branch) return;
    const ref = await canonicalEpicRef(primaryRoot, branch);
    const head = await refCommit(primaryRoot, ref);
    if ((await reviewedEpicPublication(primaryRoot, { branch, ref, head }, attrs, epicPlanName)) !== "published")
        return;
    return await recordEpicPublication(primaryRoot, epicPlanName, attrs);
}

/**
 * Bring an Epic's status in line with its branch:
 *
 * - `ready_for_work` with every child settled becomes `implemented`.
 * - `reviewed` by the gate whose branch has moved since becomes `implemented`
 *   again: the old pass proves an older commit.
 *
 * Call after child delivery and before an explicit integration gate run.
 */
export async function reconcileEpicDelivery(projectRoot: string, epicPlanName: string): Promise<EpicReconcileResult> {
    if (!checkoutPlanAccess.capture()) {
        const selection = await checkoutPlanAccess.select(projectRoot, epicPlanName);
        if (selection)
            return await checkoutPlanAccess.withAccess(projectRoot, selection, () =>
                reconcileEpicDelivery(projectRoot, epicPlanName),
            );
    }
    const prepared = await checkoutWorkflowPreparation.prepareWorkflow(projectRoot, epicPlanName);
    const branch = epicBranchOf(prepared.plan?.attrs);
    if (!checkoutPlanAccess.hasCanonicalAccess() && branch && (await isGitRepository(projectRoot))) {
        await checkoutPlanningTarget.prepareChildren(projectRoot, branch, epicPlanName);
        for (const child of await checkoutPlanDocuments.open(prepared.documentRoot).children(epicPlanName)) {
            await checkoutWorkflowPreparation.prepareWorkflow(projectRoot, child.name);
        }
    }
    const state = await readEpicDeliveryState(projectRoot, epicPlanName);
    if (!state) return { state: null, gateReady: false, gateRetryReady: false };
    const primaryRoot = projects.checkout.primaryRoot(projectRoot);
    const epic = (await checkoutPlanLocations.resolve(primaryRoot, epicPlanName)).plan;
    if (!epic) return { state, gateReady: false, gateRetryReady: false };
    let status = epic.attrs.status;

    if (status === "ready_for_work" && state.allSettled) {
        const attrs = await applyWorkflowPlanEvent({
            cwd: primaryRoot,
            planName: epicPlanName,
            event: "epic_children_delivered",
            currentStatus: "ready_for_work",
            details: { triageMeta: epic.attrs },
        });
        status = attrs.status;
    } else if (
        (status === "reviewed" || status === "validated") &&
        epic.attrs.epicCompletionMode !== "done_enough" &&
        typeof epic.attrs.validatedCommit === "string" &&
        state.head
    ) {
        const proof = await reviewedEpicPublication(primaryRoot, state, epic.attrs, epicPlanName);
        if (proof === "published") {
            const attrs = await recordEpicPublication(primaryRoot, epicPlanName, epic.attrs);
            return { state, status: attrs.status, gateReady: false, gateRetryReady: false };
        }
        if (proof === "pending") return { state, status, gateReady: false, gateRetryReady: false };
        const attrs = await applyWorkflowPlanEvent({
            cwd: primaryRoot,
            planName: epicPlanName,
            event: "epic_integration_stale",
            currentStatus: status,
            details: { triageMeta: epic.attrs },
        });
        status = attrs.status;
    }
    return {
        state,
        status,
        gateReady: status === "implemented" && state.allSettled,
        gateRetryReady:
            status === "implemented" &&
            state.children.some((child) => !child.settled) &&
            state.children.every((child) => child.settled || child.openRepairDraft),
    };
}

async function epicDeliveryTarget(primaryRoot: string, epicBranch: string): Promise<string | undefined> {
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

/** The commit the Epic diff starts from: the recorded branch base, or where the branch left the primary branch. */
async function resolveEpicDiffBase(primaryRoot: string, epic: PlanFrontMatter, head: string): Promise<string> {
    if (typeof epic.epicBaseCommit === "string" && (await refCommit(primaryRoot, epic.epicBaseCommit))) {
        return epic.epicBaseCommit;
    }
    const remoteHead = await runGitResult(primaryRoot, ["symbolic-ref", "--quiet", "refs/remotes/origin/HEAD"]);
    const candidates = [remoteHead.success ? remoteHead.stdout.trim() : "", "refs/heads/main", "refs/heads/master"];
    for (const candidate of candidates.filter(Boolean)) {
        if (!(await refCommit(primaryRoot, candidate))) continue;
        const base = await runGitResult(primaryRoot, ["merge-base", head, candidate]);
        if (base.success && base.stdout.trim()) return base.stdout.trim();
    }
    throw new Error("Cannot find where the Epic branch started. Record epicBaseCommit on the Epic and retry.");
}

function tail(text: string): string {
    return text.length > CHECK_OUTPUT_TAIL ? `…\n${text.slice(-CHECK_OUTPUT_TAIL)}` : text;
}

/** Run the project's checks on the exact Epic commit. */
async function runGateChecks(
    options: RunEpicIntegrationGateOptions,
    checkoutPath: string,
): Promise<{ result: ValidationLocalCIResult; finding: GateFinding | null }> {
    const result = await options.localCIPort.run({
        hostedSession: options.hostedSession,
        cwd: checkoutPath,
    });
    if (result.kind === "completed" && result.exitCode === 0 && !result.timedOut) return { result, finding: null };
    if (result.kind !== "completed") return { result, finding: null };
    return {
        result,
        finding: {
            source: "checks",
            title: result.timedOut
                ? "Project checks timed out on the Epic branch"
                : "Project checks fail on the Epic branch",
            detail: `Exit code ${result.exitCode}.\n\n\`\`\`text\n${tail(result.output.trim())}\n\`\`\``,
        },
    };
}

function childListing(state: EpicDeliveryState): string {
    return state.children.map((child) => `- ${child.name} (${child.status})`).join("\n");
}

/** Which files each delivered child changed, so the reviewer can find the seams between children. */
async function filesByChild(primaryRoot: string, state: EpicDeliveryState): Promise<string> {
    const sections: string[] = [];
    for (const child of state.children) {
        if (!child.delivery) {
            sections.push(`- ${child.name} (${child.status}): files not recorded`);
            continue;
        }
        const changed = await runGitResult(primaryRoot, [
            "diff",
            "--name-only",
            child.delivery.from,
            child.delivery.to,
        ]);
        const files = changed.success ? changed.stdout.split("\n").filter(Boolean) : [];
        sections.push(`- ${child.name} (${child.status}): ${files.length ? files.join(", ") : "no file changes"}`);
    }
    return sections.join("\n");
}

function buildIntegrationReviewRequest(
    epicPlanName: string,
    epicMarkdown: string,
    state: EpicDeliveryState,
    checksSummary: string,
    childFiles: string,
): string {
    return [
        `You are reviewing the assembled Epic ${epicPlanName} on its branch ${state.branch} at ${state.head}.`,
        "",
        "### Project Checks",
        "",
        checksSummary,
        "",
        "### Delivered Children and Their Files",
        "",
        childFiles || childListing(state),
        "",
        "### Epic",
        "",
        "The Objective and Verification Plan are the requirements. The `### Integration Notes` section, when present, lists",
        "places to look that the reviewers of individual children left for you.",
        "The `### Child Plan Deviations` section, when present, lists user-confirmed replacements from child execution.",
        "",
        epicMarkdown,
    ].join("\n");
}

/** Run the integration review over the whole Epic diff. */
async function runIntegrationReview(
    port: ValidationSessionPort,
    checkoutPath: string,
    diffText: string,
    request: string,
    ledger: ReviewLedger,
    mode: ReviewerRoundMode,
    repairDiff?: string,
): Promise<{ kind: "completed"; outcome: ValidationReviewOutcome } | { kind: "paused"; reason: string }> {
    // Integration reads are selective; an empty inspection keeps that policy.
    const review: ValidationReviewData = {
        fullDiff: diffText,
        repairDiff: repairDiff || "",
        hasRepairScope: repairDiff !== undefined,
        requiredScope: mode === "integration_verify" ? "repair" : "full",
        inspection: new ReviewInspection([]),
    };
    const controllerRequestId = `request:${crypto.randomUUID()}`;
    let prompt = request;
    for (let attempt = 1; attempt <= MAX_REVIEWER_ATTEMPTS; attempt++) {
        const session = await port.runIsolatedAgentSession({
            kind: "reviewer",
            agentName: agentRegistry.ids.primary.REVIEWER,
            userRequest: prompt,
            cwd: checkoutPath,
            reviewerMode: mode,
            controllerRequestId,
            review,
            ledger,
        });
        if (session.outcome === "operational_failure") {
            return { kind: "paused", reason: session.failure.message };
        }
        if (session.reviewOutcome) {
            const omitted = unaccountedOpenItems(ledger, session.reviewOutcome.findings);
            if (mode === "integration_verify" && omitted.length) {
                prompt = `Account for every open finding: ${omitted.join(", ")}. Report each existing ID as fix_confirmed or fix_rejected with evidence. Do not restart discovery.`;
                continue;
            }
            return { kind: "completed", outcome: session.reviewOutcome };
        }
        prompt =
            "You have not called review_complete yet. Finish this review now by calling review_complete with your decision. Do not restart the review — use what you have already inspected.";
    }
    return { kind: "paused", reason: "The integration reviewer finished without reporting a decision." };
}

/** Offer or require Code Review of the whole Epic, per the `codereview` setting. */
async function runGateCodeReview(
    port: ValidationSessionPort,
    primaryRoot: string,
    epicPlanName: string,
    epicMarkdown: string,
    epicAttrs: PlanFrontMatter,
    diffText: string,
    checkoutPath: string,
    branch: string,
    takeover = false,
): Promise<
    | { kind: "approved" | "not_required" | "skipped"; mode: "none" | "ask" | "always" }
    | { kind: "changes_requested"; mode: "ask" | "always"; finding: GateFinding }
    | { kind: "paused"; reason: string }
> {
    const mode = takeover ? "always" : getCodeReviewMode(primaryRoot);
    if (mode === "none") return { kind: "not_required", mode };
    if (mode === "ask") {
        const offer = await port.requestInteraction({
            type: ValidationInteractionTypes.SELECT,
            prompt: `The integration gate passed for ${epicPlanName}. Review the whole Epic before it is marked reviewed?`,
            options: [
                { value: "open", label: "Open code review" },
                { value: "skip", label: "Skip code review" },
            ],
        });
        if (offer.outcome !== "selected") {
            return { kind: "paused", reason: "Code Review of the Epic is still waiting for your decision." };
        }
        if (offer.value === "skip") return { kind: "skipped", mode };
    }
    const response = await port.requestInteraction({
        type: ValidationInteractionTypes.CODE_REVIEW,
        prompt: `Review the assembled Epic ${epicPlanName}.`,
        _meta: {
            planName: epicPlanName,
            planTitle:
                epicMarkdown
                    .split(/\r?\n/)
                    .find((line) => /^#\s+\S/.test(line))
                    ?.replace(/^#\s+/, "") || epicPlanName,
            planContent: epicMarkdown,
            planAttrs: epicAttrs,
            diffText,
            targetBranch: branch,
            executionCwd: checkoutPath,
        },
    });
    const review = normalizeHumanReview(response);
    if (review.approved) return { kind: "approved", mode };
    const annotations = formatCodeReviewAnnotations(review.annotations);
    const feedback = [review.feedback.trim(), annotations ? `Annotations:\n${annotations}` : ""]
        .filter(Boolean)
        .join("\n\n");
    if (!feedback) {
        return {
            kind: "paused",
            reason: "The Epic code review closed without an approval or notes. Load the Epic to review it again.",
        };
    }
    return {
        kind: "changes_requested",
        mode,
        finding: { source: "code_review", title: "Code Review requested changes", detail: feedback },
    };
}

function renderFindings(findings: GateFinding[]): string {
    const labels: Record<GateFinding["source"], string> = {
        checks: "Project checks",
        integration_review: "Integration review",
        code_review: "Code Review",
    };
    return findings
        .map((finding, index) =>
            [
                `### ${finding.id || index + 1}. ${finding.title}`,
                "",
                `Source: ${labels[finding.source]}`,
                "",
                finding.detail,
            ].join("\n"),
        )
        .join("\n\n");
}

function renderReport(epicPlanName: string, state: EpicDeliveryState, base: string, findings: GateFinding[]): string {
    return [
        `# Integration Gate Report: ${epicPlanName}`,
        "",
        `RunWield checked the Epic branch \`${state.branch}\` at \`${state.head}\`, diffed from \`${base}\`.`,
        "",
        "## Delivered Children",
        "",
        childListing(state),
        "",
        "## Findings",
        "",
        renderFindings(findings),
        "",
    ].join("\n");
}

function reviewFindings(ledger: ReviewLedger, outcome: ValidationReviewOutcome): GateFinding[] {
    const findings: GateFinding[] = openItems(ledger).map((item) => ({
        id: item.id,
        source: "integration_review",
        title: item.title,
        detail: [
            `Requirement: ${item.requirement}`,
            "",
            `Evidence: ${item.evidence}`,
            ...(item.rejectionReason ? ["", `Fix rejected because: ${item.rejectionReason}`] : []),
        ].join("\n"),
    }));
    if (!outcome.approved && findings.length === 0) {
        findings.push({
            source: "integration_review",
            title: "Integration review requested changes",
            detail: outcome.feedback || "The reviewer did not approve the Epic.",
        });
    }
    return findings;
}

/** Replace the Findings section without treating fenced check output as document headings. */
function replaceRepairFindings(markdown: string, findings: GateFinding[]): string {
    let fence = "";
    let start = -1;
    let end = markdown.length;
    for (const match of markdown.matchAll(/[^\n]*(?:\n|$)/g)) {
        const line = match[0].replace(/\r?\n$/, "");
        const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
        if (fence) {
            if (marker && marker[1][0] === fence[0] && marker[1].length >= fence.length && !marker[2].trim()) {
                fence = "";
            }
            continue;
        }
        if (marker) {
            fence = marker[1];
            continue;
        }
        if (start < 0) {
            if (line === "## Findings") start = match.index;
        } else if (line.startsWith("## ")) {
            end = match.index;
            break;
        }
    }
    if (start < 0) return markdown;
    return markdown.slice(0, start) + `## Findings\n\n${renderFindings(findings)}\n\n` + markdown.slice(end);
}

function repairContext(state: EpicDeliveryState): string {
    return `The integration gate checked the Epic branch \`${state.branch}\` at \`${state.head}\` and found the problems below.`;
}

/** Add a draft repair child that carries the gate's findings to Planner. */
async function addRepairChild(
    documentRoot: string,
    epicPlanName: string,
    state: EpicDeliveryState,
    reportRelativePath: string,
    findings: GateFinding[],
): Promise<EpicContinuationResolution> {
    const siblings = await checkoutPlanDocuments.open(documentRoot).children(epicPlanName);
    const highestOrder = Math.max(
        0,
        ...state.children.map((child) => child.order ?? 0),
        ...siblings.map((child) => (typeof child.attrs.order === "number" ? child.attrs.order : 0)),
    );
    const repairNumber =
        Math.max(
            0,
            ...[...state.children, ...siblings].map((child) => {
                const match = child.name.match(/\/(?:\d{2,}-)?repair-integration-findings(?:-(\d+))?$/);
                return match ? Number(match[1] || 1) : 0;
            }),
        ) + 1;
    const title = repairNumber === 1 ? "Repair integration findings" : `Repair integration findings ${repairNumber}`;
    const content = [
        `# ${title}`,
        "",
        "## Context",
        "",
        repairContext(state),
        `The full report is \`${reportRelativePath}\`. This draft was created by RunWield; plan the repair from these`,
        "findings and the Epic. After this child is delivered, the integration gate verifies these findings and checks the repair for regressions.",
        "",
        "## Objective",
        "",
        "Resolve every finding below on the Epic branch.",
        "",
        "## Findings",
        "",
        renderFindings(findings),
        "",
    ].join("\n");
    const [written] = await saveChildFeaturePlans(documentRoot, epicPlanName, [
        {
            title,
            summary: `Repair ${findings.length} integration finding(s) on ${state.branch}.`,
            affectedPaths: [],
            dependencies: [],
            content,
            order: highestOrder + 1,
            targetBranch: state.branch,
            workKind: "BUG_FIX",
        },
    ]);
    const child = await checkoutPlanDocuments.open(documentRoot).load(written.name);
    if (!child) throw new Error(`Repair child was not saved: ${written.name}`);
    return {
        kind: "plan",
        completedPlanName: epicPlanName,
        parentPlanName: epicPlanName,
        childPlanName: written.name,
        childStatus: child.attrs.status,
        childSummary: child.attrs.summary || title,
        childAttrs: child.attrs,
    };
}

/** Give a branch draft a writable document without losing a saved checkout copy. */

/** A temporary detached checkout of the exact Epic commit, owned and removed by the gate. */
async function withGateCheckout<T>(primaryRoot: string, commit: string, run: (path: string) => Promise<T>): Promise<T> {
    const parent = await mkdtemp(join(tmpdir(), "wld-epic-gate-"));
    const path = join(parent, "checkout");
    await runGit(primaryRoot, ["worktree", "add", "--detach", path, commit]);
    try {
        await enterProjectRuntime(path);
        return await run(path);
    } finally {
        await runGitResult(primaryRoot, ["worktree", "remove", "--force", "--force", path]);
        await runGitResult(primaryRoot, ["worktree", "prune"]);
        await fsRm(parent, { recursive: true }).catch(() => {});
    }
}

/** Prepare disposable gate dependencies without execution lifecycle receipts or settings writes. */
async function prepareGateCheckout(
    session: HostedSession,
    checkoutPath: string,
    port: ValidationSessionPort,
): Promise<void> {
    const interactionId = `epic-gate-setup:${crypto.randomUUID()}`;
    const controller = new AbortController();
    session.addActiveInteraction(interactionId, { abortController: controller });
    try {
        port.emitStatus("Preparing Epic gate submodules.", "info");
        const submodules = await captureForegroundProcess("git", {
            cwd: checkoutPath,
            args: ["submodule", "update", "--init", "--recursive"],
            signal: controller.signal,
        });
        if (!submodules.success) {
            throw new Error(`Epic gate submodule setup failed: ${new TextDecoder().decode(submodules.stderr)}`);
        }
        const exact = getExactProjectCustomSetting("worktree_setup_command", checkoutPath);
        const configured =
            typeof exact === "string" ? exact : getCustomSetting("worktree_setup_command", "project", checkoutPath);
        const command = typeof configured === "string" ? configured.trim() : "";
        if (!command) return;
        port.emitStatus(`Preparing Epic gate dependencies: ${command}`, "info");
        const process = spawnForegroundShell({ command, cwd: checkoutPath, signal: controller.signal });
        const [outcome, stdout, stderr] = await Promise.all([
            process.done,
            processOutput.captureTail(process.stdout, PROCESS_STREAM_OUTPUT_LIMIT_BYTES),
            processOutput.captureTail(process.stderr, PROCESS_STREAM_OUTPUT_LIMIT_BYTES),
        ]);
        const output = processOutput.formatTails(stdout, stderr).trim();
        if (output) port.emitStatus(output, "info");
        if (controller.signal.aborted || outcome.terminatedBy !== null || outcome.exitCode !== 0) {
            throw new Error(`Epic gate setup did not complete (exit ${outcome.exitCode}).\n${output}`);
        }
    } finally {
        session.removeActiveInteraction(interactionId);
    }
}

/**
 * Run the integration gate on the exact Epic branch head.
 *
 * The gate runs for an `implemented` Epic whose children are settled or unstarted gate repair drafts.
 * Checks and the integration review both run so one report carries everything;
 * Code Review is offered only when both pass.
 */
export async function runEpicIntegrationGate(
    options: RunEpicIntegrationGateOptions,
): Promise<EpicIntegrationGateResult> {
    const { hostedSession, epicPlanName } = options;
    const primaryRoot = projects.checkout.primaryRoot(options.projectRoot);
    if (!checkoutPlanAccess.capture()) {
        const selection = await checkoutPlanAccess.select(primaryRoot, epicPlanName);
        if (selection)
            return await checkoutPlanAccess.withAccess(primaryRoot, selection, () => runEpicIntegrationGate(options));
    }
    const reconciled = await reconcileEpicDelivery(primaryRoot, epicPlanName);
    const state = reconciled.state;
    if (!state || (!reconciled.gateReady && !reconciled.gateRetryReady) || !state.head) {
        return { kind: "not_ready", reason: "Not every child of the Epic is delivered to the Epic branch yet." };
    }
    const location = await checkoutPlanLocations.resolve(primaryRoot, epicPlanName);
    const epic = location.plan;
    if (!epic) return { kind: "not_ready", reason: `Epic not found: ${epicPlanName}` };
    const head = state.head;
    const base = await resolveEpicDiffBase(primaryRoot, epic.attrs, head);
    const port = createValidationSessionPort(hostedSession, { semanticReviewPort: options.semanticReviewPort });
    port.emitStatus(
        `Running the integration gate for ${epicPlanName} on ${state.branch} at ${head.slice(0, 12)}.`,
        "info",
    );

    const integrationReview = await readEpicIntegrationReview(primaryRoot, epicPlanName, epic.attrs.planId);
    const saved = integrationReview.review;
    const round = (saved?.round ?? state.children.filter((child) => isIntegrationRepairChild(child.name)).length) + 1;
    let ledger = saved ? normalizeLedger(saved.ledger) : createLedger();
    if (saved && saved.checkedCommit !== head) ledger = claimReviewFixes(ledger);
    const mode = saved ? "integration_verify" : "integration";

    const result = await withGateCheckout(
        primaryRoot,
        head,
        async (checkoutPath): Promise<EpicIntegrationGateResult> => {
            // Review the requirements committed with this exact Epic head, not a primary copy.
            const reviewEpic = await checkoutPlanDocuments.open(checkoutPath).load(epicPlanName);
            if (!reviewEpic)
                return { kind: "paused", reason: `Epic document is missing from the checked branch: ${epicPlanName}` };
            try {
                await prepareGateCheckout(hostedSession, checkoutPath, port);
            } catch (error) {
                return { kind: "paused", reason: error instanceof Error ? error.message : String(error) };
            }
            const diffText = await runGit(primaryRoot, ["diff", ...REVIEW_DIFF_FORMAT_ARGS, base, head]);
            const repairDiff = saved
                ? await runGit(primaryRoot, ["diff", ...REVIEW_DIFF_FORMAT_ARGS, saved.checkedCommit, head])
                : undefined;
            const checks = await runGateChecks(options, checkoutPath);
            if (checks.result.kind === "canceled")
                return { kind: "paused", reason: "The project checks were canceled." };
            if (checks.result.kind === "operational_failure")
                return { kind: "paused", reason: checks.result.failure.message };
            const checksSummary = checks.finding
                ? `The project checks FAILED on this commit.\n\n${checks.finding.detail}`
                : "The project checks passed on this commit.";
            port.emitStatus(
                saved
                    ? `Verifying earlier integration findings (round ${round}).`
                    : `Running the full integration review (round ${round}).`,
                "info",
            );
            const request = buildIntegrationReviewRequest(
                epicPlanName,
                reviewEpic.markdown,
                state,
                checksSummary,
                await filesByChild(primaryRoot, state),
            );
            const review = await runIntegrationReview(
                port,
                checkoutPath,
                diffText,
                saved
                    ? [
                          request,
                          "### Open Integration Findings",
                          renderOpenItems(ledger),
                          "### Resolved Integration Findings",
                          renderResolvedItems(ledger),
                          `Verify the findings and repair diff from ${saved.checkedCommit} to ${head}; do not repeat discovery.`,
                      ].join("\n\n")
                    : request,
                ledger,
                mode,
                repairDiff,
            );
            if (review.kind === "paused") return review;
            const current = (await checkoutPlanLocations.resolve(primaryRoot, epicPlanName)).plan;
            if (!current || current.attrs.status !== "implemented") {
                return { kind: "not_ready", reason: "The Epic changed while the integration gate ran." };
            }
            if ((await refCommit(primaryRoot, state.ref)) !== head) {
                return {
                    kind: "not_ready",
                    reason: "The Epic branch moved while the integration gate ran; run it again.",
                };
            }
            const repairDrafts = [];
            for (const child of state.children.filter((child) => child.openRepairDraft)) {
                const location = await checkoutPlanLocations.inspect(primaryRoot, child.name);
                if (!location.plan || location.plan.attrs.status !== "draft") {
                    return {
                        kind: "not_ready",
                        reason: `Repair child ${child.name} changed while the integration gate ran.`,
                    };
                }
                repairDrafts.push({ name: child.name, ...location, plan: location.plan });
            }
            repairDrafts.sort((a, b) =>
                compareChildPlansByOrder({ name: a.name, attrs: a.plan.attrs }, { name: b.name, attrs: b.plan.attrs }),
            );

            ledger = applyRoundFindings(ledger, review.outcome.findings, round).ledger;
            const reviewState: EpicIntegrationReviewState = { round, ledger, checkedCommit: head };
            try {
                await checkoutPlanUpdates.saveEpicIntegrationReview(location.documentRoot, epicPlanName, reviewState, {
                    expectedPlanId: current.attrs.planId,
                    expectedRevision: current.revision,
                    expectedControllerRevision: integrationReview.revision,
                });
            } catch (error) {
                if (!(error instanceof StaleControllerWriteError)) throw error;
                return {
                    kind: "not_ready",
                    reason: "The Epic review state advanced while this review ran; reload it.",
                };
            }
            const findings = [...(checks.finding ? [checks.finding] : []), ...reviewFindings(ledger, review.outcome)];
            const artifacts = await workflowEpicArtifacts(location.documentRoot, epicPlanName);
            const reportRelativePath = artifacts.integrationReportPath;
            if (findings.length) {
                await artifacts.saveIntegrationReport(renderReport(epicPlanName, state, base, findings));
                await applyWorkflowPlanEvent({
                    cwd: primaryRoot,
                    planName: epicPlanName,
                    event: "epic_integration_failed",
                    currentStatus: "implemented",
                    details: {
                        triageMeta: current.attrs,
                        failureReason: `The integration gate found ${findings.length} problem(s) on ${state.branch}.`,
                        integrationReport: reportRelativePath,
                    },
                });
            }
            let takeover = false;
            if (findings.length && round >= SEMANTIC_REVIEW_CYCLES) {
                const response = await port.requestInteraction({
                    type: ValidationInteractionTypes.SELECT,
                    prompt: `Integration review found ${findings.length} open finding(s) after ${round} gate reviews. What next?`,
                    options: [
                        { value: "repair", label: "Plan another repair" },
                        ...(!checks.finding ? [{ value: "code_review", label: "Let me review the Epic" }] : []),
                        { value: "stop", label: "Stop" },
                    ],
                });
                takeover = response.outcome === "selected" && response.value === "code_review" && !checks.finding;
                if (!takeover && !(response.outcome === "selected" && response.value === "repair")) {
                    return {
                        kind: "paused",
                        reason: `Integration review needs your decision: ${findings.map((finding) => finding.id || finding.title).join(", ")}. Report: ${reportRelativePath}.`,
                    };
                }
            }
            // Normal Code Review follows an AI pass; takeover is explicitly the user's decision over open findings.
            const codeReview =
                !findings.length || takeover
                    ? await runGateCodeReview(
                          port,
                          primaryRoot,
                          epicPlanName,
                          reviewEpic.markdown,
                          reviewEpic.attrs,
                          diffText,
                          checkoutPath,
                          state.branch,
                          takeover,
                      )
                    : null;
            if (codeReview?.kind === "paused") return codeReview;
            // A human interaction can outlive the checked branch head too.
            const latest = (await checkoutPlanLocations.resolve(primaryRoot, epicPlanName)).plan;
            if (
                latest?.attrs.status !== "implemented" ||
                JSON.stringify(latest.attrs.epicIntegrationReview) !== JSON.stringify(reviewState) ||
                (await refCommit(primaryRoot, state.ref)) !== head
            ) {
                return { kind: "not_ready", reason: "The Epic changed while awaiting a decision; run the gate again." };
            }
            if (codeReview && codeReview.kind !== "changes_requested") {
                const reviewedAt = codeReview.kind === "approved" ? new Date().toISOString() : null;
                if (takeover) {
                    reviewState.userTakeoverAt = reviewedAt;
                    await checkoutPlanUpdates.saveEpicIntegrationReview(
                        location.documentRoot,
                        epicPlanName,
                        reviewState,
                        {
                            expectedPlanId: latest.attrs.planId,
                            expectedRevision: latest.revision,
                        },
                    );
                }
                await applyWorkflowPlanEvent({
                    cwd: primaryRoot,
                    planName: epicPlanName,
                    event: "epic_integration_passed",
                    currentStatus: "implemented",
                    details: {
                        triageMeta: latest.attrs,
                        integrationCommit: head,
                        epicDeliveryTargetBranch:
                            latest.attrs.epicDeliveryTargetBranch ||
                            (await epicDeliveryTarget(primaryRoot, state.branch)),
                        humanReviewMode: codeReview.mode,
                        humanReviewDecision: codeReview.kind,
                        humanReviewedAt: reviewedAt,
                    },
                });
                for (const draft of repairDrafts) {
                    // Branch snapshots need a writable, registered document before lifecycle writes.
                    if (draft.planningNotStarted) await preparePlanRepairDraft(primaryRoot, draft.name);
                    await applyWorkflowPlanEvent({
                        cwd: primaryRoot,
                        planName: draft.name,
                        event: "manual_closed_without_verification",
                        currentStatus: "draft",
                        details: {
                            closedWithoutVerificationReason: `The integration gate passed on ${state.branch} at ${head} after a retry; these findings no longer apply.`,
                        },
                    });
                }

                port.emitStatus(
                    takeover
                        ? `${epicPlanName} is reviewed by your Code Review approval. The integration review did not approve; its findings remain in the ledger.`
                        : `${epicPlanName} is reviewed: the integration gate passed on ${state.branch} at ${head.slice(0, 12)}. Merge the Epic branch or open a pull request when you are ready.`,
                    "success",
                );
                port.emitStatus(
                    "The Epic remains reviewed until its checked work reaches the final target branch. Its Work Record is generated after that delivery.",
                    "info",
                );
                return { kind: "passed", commit: head };
            }
            if (codeReview?.kind === "changes_requested") {
                findings.push(codeReview.finding);
                await artifacts.saveIntegrationReport(renderReport(epicPlanName, state, base, findings));
                await applyWorkflowPlanEvent({
                    cwd: primaryRoot,
                    planName: epicPlanName,
                    event: "epic_integration_failed",
                    currentStatus: "implemented",
                    details: {
                        triageMeta: latest.attrs,
                        failureReason: "Code Review requested changes.",
                        integrationReport: reportRelativePath,
                    },
                });
            }
            const newestDraft = repairDrafts.at(-1);
            let repairChild: EpicContinuationResolution;
            if (newestDraft) {
                const writable = newestDraft.planningNotStarted
                    ? await preparePlanRepairDraft(primaryRoot, newestDraft.name)
                    : newestDraft;
                const draft = writable.plan;
                if (!draft) throw new Error(`Repair child not found: ${newestDraft.name}`);
                const markdown = replaceRepairFindings(
                    draft.markdown.replace(
                        /(^The integration gate checked the Epic branch `[^`\r\n]+` at `)[^`\r\n]+(`)/m,
                        (_match, prefix: string, suffix: string) => `${prefix}${state.head}${suffix}`,
                    ),
                    findings,
                );
                await checkoutPlanUpdates.saveProse(
                    writable.documentRoot,
                    newestDraft.name,
                    parsePlanFrontMatter(markdown).body,
                    draft.revision,
                );
                repairChild = {
                    kind: "plan",
                    completedPlanName: epicPlanName,
                    parentPlanName: epicPlanName,
                    childPlanName: newestDraft.name,
                    childStatus: draft.attrs.status,
                    childSummary: draft.attrs.summary,
                    childAttrs: draft.attrs,
                };
            } else {
                repairChild = await addRepairChild(
                    location.documentRoot,
                    epicPlanName,
                    state,
                    reportRelativePath,
                    findings,
                );
            }
            if (!checkoutPlanAccess.hasCanonicalAccess()) await checkoutEpicBranches.prepare(primaryRoot, epicPlanName);
            port.emitStatus(
                `The integration gate found ${findings.length} problem(s) in ${epicPlanName}. RunWield ${newestDraft ? "updated" : "added"} the repair child ${repairChild.childPlanName}; Planner starts from the findings.`,
                "warning",
            );
            return { kind: "findings", commit: head, reportPath: reportRelativePath, repairChild };
        },
    );
    if (result.kind === "paused") {
        port.emitStatus(`The integration gate for ${epicPlanName} paused: ${result.reason}`, "warning");
    }
    return result;
}
