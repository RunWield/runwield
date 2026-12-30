/**
 * Validate a composed Epic at its observed branch head and drive the lifecycle
 * transitions, reviewer rounds, and repair Plans. Plans supplies delivery evidence.
 * The live host supplies project checks, reviewer turns, and user interactions.
 */
import { tmpdir } from "node:os";
import { mkdtemp, rm as fsRm } from "node:fs/promises";
import { join } from "node:path";
import { agentRegistry } from "@runwield/agents";
import { approvalHash, openPlanStore, planRevision, type Plan } from "@runwield/plan-store";
import { isComplete, PlanStatuses, type PlanStatus } from "@runwield/plan-lifecycle";
import { projectGit, projects } from "@runwield/projects";
import { gitContains, verifyPublication } from "./publication-receipt.ts";
import { publicationUpstream } from "./publication-target.ts";
import { epicRepairSourceKey } from "./epic-child-policy.ts";
import {
    formatScenarioTable,
    scenarioSummary,
    type DeliveryReport,
    type DeliveryReportRow,
} from "./delivery-report.ts";
import {
    claimedScenarios,
    collectScenarioEvidence,
    type ScenarioClaim,
    type ScenarioEvidence,
} from "./scenario-evidence.ts";
import { applyOwnerDecisions, isOwnerClosed } from "./review-ledger.ts";
import { renderFindingDecisions, renderPlanDeviations, type PlanDeviationSource } from "./plan-deviation-context.ts";
import { workflowValidationCommand } from "./validation-command.ts";
import { planTriage, type ReviewLedger, type TriageMeta } from "./state.ts";
import { getCustomSetting, getExactProjectCustomSetting } from "@runwield/pi-ai/settings";
import {
    captureForegroundProcess,
    processOutput,
    PROCESS_STREAM_OUTPUT_LIMIT_BYTES,
    spawnForegroundShell,
} from "@runwield/resources/process";
import {
    ReviewInspection,
    applyRoundFindings,
    normalizeLedger,
    openItems,
    renderOpenItems,
    renderResolvedItems,
    unaccountedOpenItems,
} from "./state.ts";
import { getCodeReviewMode } from "./review-settings.ts";
import { ValidationInteractionTypes } from "./decisions.ts";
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
    status?: TriageMeta["status"];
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
    | ({ commit: string; epic: Pick<Plan, "id" | "name"> } & (
          { kind: "passed" } | { kind: "findings"; reportPath: string; repairChild: EpicContinuationResolution }
      ))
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

interface EpicDeliveryState {
    branch: string;
    head: string;
    base: string;
    epic: Plan;
    children: Array<
        PlanDeviationSource & {
            id: string;
            status: string;
            claims: ScenarioClaim[];
            settled: boolean;
            independentTarget?: string;
            delivery?: { from: string; to: string };
        }
    >;
}

/** Check child delivery without starting work or changing a branch. */
export async function reconcileEpicDelivery(cwd: string, name: string): Promise<EpicReconcileResult> {
    const unavailable = { state: null, gateReady: false, gateRetryReady: false };
    const project = projects.inspect(cwd);
    if (!project) return unavailable;
    const { plans } = openPlanStore(project);
    const epic = await plans.get(name);
    const saved = epic.state.execution;
    if (epic.archived || epic.type !== "epic" || saved?.mode !== "worktree") return unavailable;
    const tree = await projectGit.worktree(project, epic.id);
    if (!tree || tree.branch !== tree.ownedBranch) return unavailable;
    const head = await projectGit.branchHead(project.root, tree.branch);
    const entries = (await plans.list()).filter((entry) => entry.parentId === epic.id);
    const children: EpicDeliveryState["children"] = [];
    for (const entry of entries) {
        const child = await plans.get(entry.id);
        const { publication, execution, status } = child.state;
        const delivery =
            publication.status === "published" && execution?.mode === "worktree"
                ? { from: execution.baseCommit, to: publication.commit }
                : undefined;
        const independentTarget =
            publication.status === "published" && publication.landingBranch !== tree.branch
                ? publication.landingBranch
                : undefined;
        const settled =
            status === PlanStatuses.CLOSED_WITHOUT_VERIFICATION ||
            (isComplete(status) &&
                (!delivery || !!independentTarget || (await gitContains(project.root, delivery.to, head))));
        children.push({
            name: child.name,
            id: child.id,
            status,
            claims: claimedScenarios(child.body, child.name),
            deviations: child.state.deviations,
            settled,
            delivery,
            independentTarget,
        });
    }
    const gateReady =
        new Set<PlanStatus>([PlanStatuses.IN_PROGRESS, PlanStatuses.IMPLEMENTED]).has(epic.state.status) &&
        children.length > 0 &&
        children.every((child) => child.settled) &&
        epic.state.approvedHash === approvalHash(epic.body);
    return {
        state: { branch: tree.branch, head, base: saved.baseCommit, epic, children },
        status: epic.state.status,
        gateReady,
        gateRetryReady: gateReady,
    };
}

export async function confirmReviewedEpicDelivery(
    cwd: string,
    name: string,
    confirmTakeover?: (owner: string) => Promise<boolean>,
) {
    const project = projects.inspect(cwd);
    if (!project) return false;
    const { plans } = openPlanStore(project);
    const plan = await plans.get(name);
    const execution = plan.state.execution;
    if (
        plan.type !== "epic" ||
        plan.archived ||
        plan.state.status !== PlanStatuses.REVIEWED ||
        plan.state.approvedHash !== approvalHash(plan.body) ||
        execution?.mode !== "worktree" ||
        !execution.implementationCommit
    )
        return false;
    const landingBranch = execution.baseBranch;
    const commit = execution.implementationCommit;
    const delivery = async () => {
        const remote = await publicationUpstream(project.root, landingBranch, landingBranch);
        const publication = { status: "published" as const, landingBranch, commit, ...(remote && { remote }) };
        return (await verifyPublication(project, publication)) ? publication : undefined;
    };
    if (!(await delivery())) return false;
    const writer = await plans.lock(plan.id, "Epic delivery", confirmTakeover);
    try {
        // The target can change while the user decides whether to take over.
        const publication = await delivery();
        if (!publication) return false;
        const published = await plans.advance(
            writer,
            { type: "publication", outcome: publication },
            planRevision(plan),
        );
        await plans.advance(writer, { type: "verify", at: new Date().toISOString() }, planRevision(published));
        return true;
    } finally {
        await plans.unlock(writer);
    }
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
    state: EpicDeliveryState,
    checksSummary: string,
    childFiles: string,
    scenarios: ScenarioEvidence,
    ownerDecisions: string,
    deviations: string,
): string {
    return [
        `You are reviewing the assembled Epic ${state.epic.name} on its branch ${state.branch} at ${state.head}.`,
        "",
        "### Project Checks",
        "",
        checksSummary,
        "",
        "### Delivered Children and Their Files",
        "",
        childFiles || childListing(state),
        "",
        ...(scenarios.rows.length ? ["## Scenario evidence", "", formatScenarioTable(scenarios.rows), ""] : []),
        ...(ownerDecisions ? ["### Owner Finding Decisions", "", ownerDecisions, ""] : []),
        ...(deviations ? ["### Plan Deviations", "", deviations, ""] : []),
        "### Epic",
        "",
        "The Objective and Verification Plan are the requirements. The `### Integration Notes` section, when present, lists",
        "places to look that the reviewers of individual children left for you.",
        "",
        state.epic.body,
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
            if (omitted.length) {
                prompt = `${request}\n\nAccount for every open finding: ${omitted.join(", ")}. Report each existing ID as fix_confirmed or fix_rejected with evidence. Do not restart discovery.`;
                continue;
            }
            return { kind: "completed", outcome: session.reviewOutcome };
        }
        prompt = `${request}\n\nYou have not called review_complete yet. Finish this review now by calling review_complete with your decision. Do not restart the review — use what you have already inspected.`;
    }
    return { kind: "paused", reason: "The integration reviewer finished without reporting a decision." };
}

/** Offer or require Code Review of the whole Epic, per the `codereview` setting. */
async function runGateCodeReview(
    port: EpicGateHost,
    primaryRoot: string,
    epicPlanName: string,
    epicMarkdown: string,
    epicAttrs: TriageMeta,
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
    const rejected = outcome.findings.filter((finding) => !finding.resolved);
    const ownerClosedIds = new Set(ledger.items.filter(isOwnerClosed).map(({ id }) => id));
    const rejectedOnlyOwnerClosed = rejected.length > 0 && rejected.every(({ id }) => id && ownerClosedIds.has(id));
    if (!outcome.approved && findings.length === 0 && !rejectedOnlyOwnerClosed) {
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

interface EpicReview {
    round: number;
    ledger: ReviewLedger;
    checkedCommit: string;
    approvedHash?: string;
}

function readEpicReview(epic: Plan) {
    const saved: EpicReview | undefined = epic.validationCheckpoint ? JSON.parse(epic.validationCheckpoint) : undefined;
    const round = (saved?.round ?? 0) + 1;
    const ledger = applyOwnerDecisions(normalizeLedger(saved?.ledger), epic.state.findingDecisions, round);
    return { saved, round, ledger };
}

export function openEpicFindings(epic: Plan) {
    return openItems(readEpicReview(epic).ledger);
}

function codeReviewReportRow(review?: Awaited<ReturnType<typeof runGateCodeReview>>): DeliveryReportRow {
    const label = "Code Review";
    switch (review?.kind) {
        case "approved":
            return { label, outcome: "Approved", detail: "Approved by the user.", tone: "success" };
        case "changes_requested":
            return { label, outcome: "Changes requested", detail: review.finding.detail, tone: "warning" };
        case "paused":
            return { label, outcome: "Paused", detail: review.reason, tone: "neutral" };
        case "skipped":
            return { label, outcome: "Skipped", detail: "Skipped by the user.", tone: "neutral" };
        case "not_required":
            return {
                label,
                outcome: "Not required",
                detail: "The Project does not require Code Review.",
                tone: "neutral",
            };
        default:
            return { label, outcome: "Not run", detail: "The gate did not reach Code Review.", tone: "neutral" };
    }
}

export async function runEpicIntegrationGate(
    options: RunEpicIntegrationGateOptions,
): Promise<EpicIntegrationGateResult> {
    const { projectRoot, epicPlanName, host } = options;
    const project = projects.inspect(projectRoot);
    const { state, gateReady } = await reconcileEpicDelivery(projectRoot, epicPlanName);
    if (!state || !gateReady || !project)
        return { kind: "not_ready", reason: "The Epic needs an approved body and settled children." };
    const { plans } = openPlanStore(project);
    const { epic, head, base, branch } = state;
    const writer = await plans.lock(epic.id, "Epic integration");
    try {
        let current = await plans.checkWriter(writer);
        if (planRevision(current) !== planRevision(epic)) throw new Error("The Epic changed. Run the check again.");
        if (current.state.status === PlanStatuses.IN_PROGRESS)
            current = await plans.advance(writer, { type: "implement", commit: head }, planRevision(current));
        const { saved, round, ledger } = readEpicReview(current);
        const repairReview = saved?.approvedHash === current.state.approvedHash ? saved : undefined;
        const ownerDecisions = renderFindingDecisions(current.state.findingDecisions);
        const deviations = renderPlanDeviations([
            { name: epic.name, deviations: current.state.deviations },
            ...state.children,
        ]);
        return await withGateCheckout<EpicIntegrationGateResult>(project.root, head, async (path) => {
            await prepareGateCheckout(path, host);
            const diffText = await runGit(project.root, ["diff", "--no-ext-diff", base, head]);
            const checks = await runGateChecks(options, path);
            if (checks.result.kind === "canceled") return { kind: "paused", reason: "Project checks canceled." };
            if (checks.result.kind === "operational_failure")
                return { kind: "paused", reason: checks.result.failure.message };
            const check = checks.result;
            const skipped = check.kind === "skipped";
            const checksSummary = skipped
                ? "Project checks did not run because Mechanical Validation is off."
                : checks.finding
                  ? `${checks.finding.title}. ${checks.finding.detail}`
                  : "Project checks passed.";
            const scenarios = await collectScenarioEvidence({
                cwd: path,
                commit: head,
                claimed: [...claimedScenarios(epic.body, "Epic"), ...state.children.flatMap((child) => child.claims)],
                suitePassed: check.kind === "completed" && check.check.coverage === "full" && !checks.finding,
                resultsPath: workflowValidationCommand.resultsPath(path),
                runStartedAt: check.kind === "completed" ? check.runStartedAt : undefined,
            });
            const prompt = buildIntegrationReviewRequest(
                state,
                checksSummary,
                await filesByChild(project.root, state),
                scenarios,
                ownerDecisions,
                deviations,
            );
            const saveReport = (
                review: Omit<DeliveryReportRow, "label">,
                human?: Awaited<ReturnType<typeof runGateCodeReview>>,
            ) => {
                const report: DeliveryReport = {
                    version: 1,
                    planId: epic.id,
                    planName: epic.name,
                    heading: "Integration Gate Report",
                    checkedCommit: head,
                    rows: [
                        {
                            label: "Project checks",
                            outcome: skipped ? "Skipped" : checks.finding ? "Failed" : "Passed",
                            detail: checksSummary,
                            tone: skipped ? "neutral" : checks.finding ? "warning" : "success",
                        },
                        { label: `Integration review (round ${round})`, ...review },
                        ...(ownerDecisions
                            ? [
                                  {
                                      label: "Owner Finding Decisions",
                                      outcome: "Recorded",
                                      detail: ownerDecisions,
                                      tone: "neutral" as const,
                                  },
                              ]
                            : []),
                        ...(deviations
                            ? [
                                  {
                                      label: "Plan Deviations",
                                      outcome: "Confirmed",
                                      detail: deviations,
                                      tone: "neutral" as const,
                                  },
                              ]
                            : []),
                        codeReviewReportRow(human),
                        scenarioSummary(scenarios),
                    ],
                    scenarios: scenarios.rows,
                    artifacts: [],
                    settings:
                        human && "mode" in human ? `codereview = ${human.mode}` : "No Code Review decision recorded.",
                    workRecordFailed: false,
                };
                return plans.saveDeliveryReport(writer, JSON.stringify(report), planRevision(current));
            };
            const review = await runIntegrationReview(
                host,
                path,
                diffText,
                [prompt, renderOpenItems(ledger), renderResolvedItems(ledger)].join("\n"),
                ledger,
                repairReview ? "integration_verify" : "integration",
                repairReview
                    ? await runGit(project.root, ["diff", "--no-ext-diff", repairReview.checkedCommit, head])
                    : undefined,
            );
            if (review.kind === "paused") {
                await saveReport({ outcome: "Paused", detail: review.reason, tone: "neutral" });
                return review;
            }
            const updated = applyRoundFindings(ledger, review.outcome.findings, round).ledger;
            const integrationFindings = reviewFindings(updated, review.outcome);
            const findings = [...(checks.finding ? [checks.finding] : []), ...integrationFindings];
            const human = !findings.length
                ? await runGateCodeReview(
                      host,
                      project.root,
                      epic.name,
                      epic.body,
                      planTriage(epic),
                      diffText,
                      path,
                      branch,
                  )
                : undefined;
            current = await saveReport(
                integrationFindings.length
                    ? { outcome: "Findings", detail: renderFindings(integrationFindings), tone: "warning" }
                    : { outcome: "Passed", detail: "No open integration findings.", tone: "success" },
                human,
            );
            if (human?.kind === "paused") return human;
            if (human?.kind === "changes_requested") findings.push(human.finding);
            const latest = await reconcileEpicDelivery(project.root, epic.id);
            if (
                !latest.gateReady ||
                latest.state?.head !== head ||
                JSON.stringify(latest.state.children) !== JSON.stringify(state.children)
            )
                return {
                    kind: "paused",
                    reason: "The Epic branch or children changed during review. Run the gate again.",
                };
            const checkpoint = JSON.stringify({
                round,
                ledger: updated,
                checkedCommit: head,
                approvedHash: current.state.approvedHash,
            });
            current = await plans.saveValidationCheckpoint(writer, checkpoint, planRevision(current));
            if (findings.length) {
                const report = renderReport(epic.name, state, base, findings);
                const repair = await plans.import({
                    parentId: epic.id,
                    name: "integration-repair-" + round,
                    body: report,
                    sourceKey: epicRepairSourceKey(epic.id, head, approvalHash(report)),
                    settings: { targetBranch: branch },
                });
                return {
                    kind: "findings",
                    commit: head,
                    epic: { id: epic.id, name: epic.name },
                    reportPath: "plans/" + repair.id,
                    repairChild: {
                        kind: "plan",
                        parentPlanName: epic.name,
                        completedPlanName: epic.name,
                        childPlanName: repair.name,
                        childAttrs: planTriage(repair),
                        childStatus: repair.state.status,
                    },
                };
            }
            current = await plans.advance(
                writer,
                { type: "validation", outcome: { status: "passed" } },
                planRevision(current),
            );
            await plans.advance(writer, { type: "review_epic", commit: head }, planRevision(current));
            return { kind: "passed", commit: head, epic: { id: epic.id, name: epic.name } };
        });
    } catch (error) {
        return { kind: "paused", reason: error instanceof Error ? error.message : String(error) };
    } finally {
        await plans.unlock(writer).catch((error: Error) => {
            if (error.message !== "Plan lock lost") throw error;
        });
    }
}
