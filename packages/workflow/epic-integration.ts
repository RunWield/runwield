/**
 * Validate a composed Epic at its observed branch head and drive the lifecycle
 * transitions, reviewer rounds, and repair Plans. Plans supplies delivery evidence.
 * The live host supplies project checks, reviewer turns, and user interactions.
 */
import { tmpdir } from "node:os";
import { mkdtemp, rm as fsRm } from "node:fs/promises";
import { join } from "node:path";
import { agentRegistry } from "@runwield/agents";
import { checkoutPlanUpdates } from "@runwield/plans/checkout-plan-updates";
import { checkoutPlanLocations } from "@runwield/plans/checkout-plan-locations";
import { checkoutPlanDocuments } from "@runwield/plans/checkout-plan-documents";
import { checkoutPlanAccess } from "@runwield/plans/checkout-access";
import { checkoutWorkflowPreparation } from "@runwield/plans/checkout-workflow-preparation";
import { checkoutEpicDecomposition } from "@runwield/plans/checkout-epic-decomposition";
import { checkoutEpicBranches } from "@runwield/plans/checkout-epic-branches";
import { checkoutPlanningTarget } from "@runwield/plans/planning-target";
import { checkoutPlanLifecycle } from "@runwield/plans/project-lifecycle";
import { compareChildPlansByOrder } from "@runwield/plans/format";
import type { PlanFrontMatter } from "@runwield/plans";
import {
    isIntegrationRepairChild,
    observeEpicDelivery,
    observeReviewedEpicDelivery,
    readEpicIntegrationReview,
    resolveEpicBranch,
    resolveEpicDeliveryTarget,
    reviewedEpicPublication,
    type EpicDeliveryState,
} from "@runwield/plans/checkout-epic-delivery";
import type { ReviewLedger, EpicIntegrationReviewState } from "@runwield/plans/controller-state";
import { StaleControllerWriteError } from "@runwield/plans/store-errors";
import { workflowEpicArtifacts } from "@runwield/plans/workflow-epic-artifacts";
import { getCustomSetting, getExactProjectCustomSetting } from "@runwield/pi-ai/settings";
import { REVIEW_DIFF_FORMAT_ARGS } from "@runwield/project-runtime/git-snapshot";
import { isGitRepository } from "@runwield/project-runtime/git-probe";
import { enterProjectRuntime } from "@runwield/project-runtime/layout";
import { projects } from "@runwield/projects";
import {
    captureForegroundProcess,
    processOutput,
    PROCESS_STREAM_OUTPUT_LIMIT_BYTES,
    spawnForegroundShell,
} from "@runwield/resources/process";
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
} from "./state.ts";
import { getCodeReviewMode } from "./review-settings.ts";
import { SEMANTIC_REVIEW_CYCLES, ValidationInteractionTypes } from "./decisions.ts";
import { formatCodeReviewAnnotations, normalizeHumanReview } from "./validation-human-review.ts";
import type {
    EpicContinuationResolution,
    IsolatedAgentSessionOutcome,
    IsolatedAgentSessionRequest,
    ReviewerRoundMode,
    ValidationLocalCIPort,
    ValidationLocalCIResult,
    ValidationReviewData,
    ValidationReviewOutcome,
} from "./host-contract.ts";
import type { LiveValidationSessionPort } from "./validation-types.ts";

/** Reviewer attempts before the gate pauses on a reviewer that never reports. */
const MAX_REVIEWER_ATTEMPTS = 3;

/** Characters of check output kept in the report; the end of the output carries the failure. */
const CHECK_OUTPUT_TAIL = 6000;

/** What reconciliation found and changed. */
export interface EpicReconcileResult {
    state: EpicDeliveryState | null;
    /** The Epic status after reconciliation. */
    status?: PlanFrontMatter["status"];
    /** The Epic is `implemented` with every child settled: the integration gate should run. */
    gateReady: boolean;
    /** Only unstarted integration repair drafts prevent strict readiness. */
    gateRetryReady: boolean;
    /** The retained branch exists but its Epic requirements are absent at the checked commit. */
    branchEpicMissing?: boolean;
    targetConflict?: string;
}

/** What one integration gate run decided. */
export type EpicIntegrationGateResult =
    | { kind: "not_ready"; reason: string }
    | { kind: "passed"; commit: string }
    | { kind: "findings"; commit: string; reportPath: string; repairChild: EpicContinuationResolution }
    | { kind: "paused"; reason: string };

/** Existing validation host operations used by the composed Epic gate. */
export interface EpicGateHost extends Pick<
    LiveValidationSessionPort,
    "emitStatus" | "registerActiveInteraction" | "unregisterActiveInteraction" | "requestInteraction"
> {
    runReviewer(
        request: Extract<IsolatedAgentSessionRequest, { kind: "reviewer" }>,
    ): Promise<Extract<IsolatedAgentSessionOutcome, { kind: "reviewer" }>>;
}

/** The saved Epic and host capabilities for checking one published branch head. */
export interface RunEpicIntegrationGateOptions {
    projectRoot: string;
    epicPlanName: string;
    host: EpicGateHost;
    localCI: ValidationLocalCIPort;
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
    const result = await captureForegroundProcess("git", {
        cwd: primaryRoot,
        args: ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`],
        env: { GIT_NO_LAZY_FETCH: "1" },
    });
    return result.success ? new TextDecoder().decode(result.stdout).trim() : null;
}

async function recordEpicPublication(documentRoot: string, epicPlanName: string, attrs: PlanFrontMatter) {
    return await checkoutPlanLifecycle.applyWorkflowEvent({
        cwd: documentRoot,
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
    if ((await observeReviewedEpicDelivery(projectRoot, epicPlanName, attrs)) === "published")
        return await recordEpicPublication(projectRoot, epicPlanName, attrs);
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
    const branch = (await isGitRepository(projectRoot))
        ? await resolveEpicBranch(projectRoot, prepared.plan?.attrs)
        : "";
    if (!checkoutPlanAccess.hasCanonicalAccess() && branch) {
        await checkoutPlanningTarget.prepareSnapshot(projects.checkout.primaryRoot(projectRoot), branch);
    }
    let observation = await observeEpicDelivery(projectRoot, epicPlanName, "verify");
    let { state } = observation;
    if (!checkoutPlanAccess.hasCanonicalAccess() && state?.head) {
        for (const child of state.children) {
            // A settled anonymous child already has committed evidence. Assigning an ID now
            // would replace that generation and invalidate its link to the checked branch.
            if (child.settled && !child.planId) continue;
            await checkoutWorkflowPreparation.prepareWorkflow(prepared.documentRoot, child.name);
        }
        observation = await observeEpicDelivery(projectRoot, epicPlanName, "verify");
        state = observation.state;
    }
    if (state?.allSettled && !state.head && prepared.plan?.attrs.status === "ready_for_work") {
        const landing = await checkoutEpicBranches.prepare(prepared.documentRoot, epicPlanName);
        if (landing.kind === "ready") {
            observation = await observeEpicDelivery(projectRoot, epicPlanName, "verify");
            state = observation.state;
        }
    }
    if (!state)
        return {
            state: null,
            gateReady: false,
            gateRetryReady: false,
            ...(observation.branchEpicMissing ? { branchEpicMissing: true } : {}),
            ...(observation.targetConflict ? { targetConflict: observation.targetConflict } : {}),
        };
    const primaryRoot = projects.checkout.primaryRoot(projectRoot);
    const epic = (await checkoutPlanLocations.resolve(prepared.documentRoot, epicPlanName)).plan;
    if (!epic || epic.attrs.planId !== state.epicPlanId) return { state, gateReady: false, gateRetryReady: false };
    let status = epic.attrs.status;

    if (status === "ready_for_work" && state.head && state.allSettled) {
        const attrs = await checkoutPlanLifecycle.applyWorkflowEvent({
            cwd: prepared.documentRoot,
            planName: epicPlanName,
            event: "epic_children_delivered",
            currentStatus: "ready_for_work",
            expectedPlanId: state.epicPlanId,
            expectedRevision: epic.revision,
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
            const attrs = await recordEpicPublication(prepared.documentRoot, epicPlanName, epic.attrs);
            return { state, status: attrs.status, gateReady: false, gateRetryReady: false };
        }
        if (proof === "pending") return { state, status, gateReady: false, gateRetryReady: false };
        const attrs = await checkoutPlanLifecycle.applyWorkflowEvent({
            cwd: prepared.documentRoot,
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
        gateReady: status === "implemented" && Boolean(state.head) && state.allSettled,
        gateRetryReady:
            status === "implemented" &&
            Boolean(state.head) &&
            state.children.some((child) => !child.settled) &&
            state.children.every((child) => child.settled || child.openRepairDraft),
    };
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
    const result = await options.localCI.run({ cwd: checkoutPath });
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
        if (child.independentTarget) {
            sections.push(`- ${child.name} (${child.status}): independent target ${child.independentTarget}`);
            continue;
        }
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
    port: EpicGateHost,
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
        const session = await port.runReviewer({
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
    port: EpicGateHost,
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
async function prepareGateCheckout(checkoutPath: string, port: EpicGateHost): Promise<void> {
    const interactionId = `epic-gate-setup:${crypto.randomUUID()}`;
    const controller = new AbortController();
    port.registerActiveInteraction(interactionId, controller);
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
        port.unregisterActiveInteraction(interactionId);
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
    const { host: port, epicPlanName, projectRoot } = options;
    const primaryRoot = projects.checkout.primaryRoot(projectRoot);
    if (!checkoutPlanAccess.capture()) {
        const selection = await checkoutPlanAccess.select(projectRoot, epicPlanName);
        if (selection)
            return await checkoutPlanAccess.withAccess(projectRoot, selection, () => runEpicIntegrationGate(options));
    }
    const reconciled = await reconcileEpicDelivery(projectRoot, epicPlanName);
    const state = reconciled.state;
    if (reconciled.branchEpicMissing)
        return { kind: "paused", reason: `Epic document is missing from the checked branch: ${epicPlanName}` };
    if (reconciled.targetConflict) return { kind: "not_ready", reason: reconciled.targetConflict };
    if (!state || (!reconciled.gateReady && !reconciled.gateRetryReady) || !state.head) {
        return { kind: "not_ready", reason: "Not every child of the Epic is delivered to the Epic branch yet." };
    }
    const location = await checkoutPlanLocations.resolve(projectRoot, epicPlanName);
    const epic = location.plan;
    if (!epic || epic.attrs.planId !== state.epicPlanId)
        return { kind: "not_ready", reason: `The saved Epic changed: ${epicPlanName}` };
    const head = state.head;
    if ((await refCommit(primaryRoot, state.ref)) !== head)
        return { kind: "not_ready", reason: "The Epic branch changed before the integration gate started." };
    const base = await resolveEpicDiffBase(primaryRoot, epic.attrs, head);
    port.emitStatus(
        `Running the integration gate for ${epicPlanName} on ${state.branch} at ${head.slice(0, 12)}.`,
        "info",
    );

    const integrationReview = await readEpicIntegrationReview(location.documentRoot, epicPlanName, epic.attrs.planId);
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
                await prepareGateCheckout(checkoutPath, port);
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
            const current = (await checkoutPlanLocations.resolve(location.documentRoot, epicPlanName)).plan;
            if (
                !current ||
                current.attrs.status !== "implemented" ||
                current.attrs.planId !== epic.attrs.planId ||
                current.revision !== epic.revision
            ) {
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
                const draft = await checkoutEpicDecomposition.observeRepairDraft(
                    location.documentRoot,
                    epicPlanName,
                    child.name,
                );
                if (!draft) {
                    return {
                        kind: "not_ready",
                        reason: `Repair child ${child.name} changed while the integration gate ran.`,
                    };
                }
                repairDrafts.push(draft);
            }
            repairDrafts.sort((a, b) =>
                compareChildPlansByOrder({ name: a.name, attrs: a }, { name: b.name, attrs: b }),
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
                await checkoutPlanLifecycle.applyWorkflowEvent({
                    cwd: location.documentRoot,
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
            const latest = (await checkoutPlanLocations.resolve(location.documentRoot, epicPlanName)).plan;
            if (
                latest?.attrs.status !== "implemented" ||
                JSON.stringify(latest.attrs.epicIntegrationReview) !== JSON.stringify(reviewState) ||
                (await refCommit(primaryRoot, state.ref)) !== head
            ) {
                return { kind: "not_ready", reason: "The Epic changed while awaiting a decision; run the gate again." };
            }
            if (codeReview && codeReview.kind !== "changes_requested") {
                const changedDraft = await checkoutEpicDecomposition.closeRepairDrafts(
                    location.documentRoot,
                    epicPlanName,
                    repairDrafts,
                    `The integration gate passed on ${state.branch} at ${head} after a retry; these findings no longer apply.`,
                );
                if (changedDraft) {
                    return {
                        kind: "not_ready",
                        reason: `Repair child ${changedDraft} changed while awaiting a decision. Run the gate again.`,
                    };
                }
                const beforePass = (await checkoutPlanLocations.resolve(location.documentRoot, epicPlanName)).plan;
                if (
                    beforePass?.attrs.planId !== latest.attrs.planId ||
                    beforePass?.revision !== latest.revision ||
                    JSON.stringify(beforePass?.attrs.epicIntegrationReview) !== JSON.stringify(reviewState) ||
                    (await refCommit(primaryRoot, state.ref)) !== head
                ) {
                    return { kind: "not_ready", reason: "The Epic changed before completing the gate. Run it again." };
                }
                const reviewedAt = codeReview.kind === "approved" ? new Date().toISOString() : null;
                let passRevision = latest.revision;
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
                    const accepted = (await checkoutPlanLocations.resolve(location.documentRoot, epicPlanName)).plan;
                    if (
                        !accepted ||
                        accepted.attrs.planId !== latest.attrs.planId ||
                        accepted.body !== latest.body ||
                        JSON.stringify(accepted.attrs.epicIntegrationReview) !== JSON.stringify(reviewState)
                    )
                        return {
                            kind: "not_ready",
                            reason: "The Epic changed before completing the gate. Run it again.",
                        };
                    passRevision = accepted.revision;
                }
                await checkoutPlanLifecycle.applyWorkflowEvent({
                    cwd: location.documentRoot,
                    planName: epicPlanName,
                    event: "epic_integration_passed",
                    currentStatus: "implemented",
                    expectedPlanId: latest.attrs.planId,
                    expectedRevision: passRevision,
                    details: {
                        triageMeta: latest.attrs,
                        integrationCommit: head,
                        epicDeliveryTargetBranch:
                            latest.attrs.epicDeliveryTargetBranch ||
                            (await resolveEpicDeliveryTarget(primaryRoot, state.branch)),
                        humanReviewMode: codeReview.mode,
                        humanReviewDecision: codeReview.kind,
                        humanReviewedAt: reviewedAt,
                    },
                });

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
                await checkoutPlanLifecycle.applyWorkflowEvent({
                    cwd: location.documentRoot,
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
            const written = await checkoutEpicDecomposition.writeRepairDraft(location.documentRoot, epicPlanName, {
                branch: state.branch,
                commit: head,
                reportPath: reportRelativePath,
                findingCount: findings.length,
                findingsMarkdown: renderFindings(findings),
                existing: newestDraft,
                observedChildren: state.children,
            });
            const repairChild: EpicContinuationResolution = {
                kind: "plan",
                completedPlanName: epicPlanName,
                parentPlanName: epicPlanName,
                childPlanName: written.name,
                childStatus: written.attrs.status,
                childSummary: written.attrs.summary,
                childAttrs: written.attrs,
            };
            if (written.branch?.kind === "failed") port.emitStatus(written.branch.message, "warning");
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
