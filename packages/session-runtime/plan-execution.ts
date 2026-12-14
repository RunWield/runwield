import { SAVED_APPROVAL_CHANGED, checkoutPlanApproval } from "@runwield/plans/checkout-plan-review";
import { checkoutPlanDocuments } from "@runwield/plans/checkout-plan-documents";
import type { ActiveExecutionWorkflow } from "@runwield/workflow";
import type { RecoveryWorktreeContext } from "@runwield/plans/checkout-recovery-source";
import { openCheckoutWorkflow } from "@runwield/workflow/checkout";
/**
 * @module @runwield/session-runtime/plan-execution
 * Driving a Plan from approved through execution to validation.
 *
 * The Readiness Gate, the post-execution checkpoint, and the repair loop that
 * sits between them. Lifecycle writes go through the Plan lifecycle; this module
 * decides *when* they happen, never how they are persisted.
 */

import { isPlannedChangeClassification, resolvePlanExecutionPolicy, isProjectPlan } from "@runwield/plans/format";
import { isInValidation } from "@runwield/plans/lifecycle";

import { isGitRepositoryRequiredError } from "@runwield/project-runtime/git-probe";
import { checkoutPlanLifecycle } from "@runwield/plans/project-lifecycle";

import { listCommitsTouchingPathsSince } from "@runwield/project-runtime/git-snapshot";
import {
    type ExecutionContextCandidate,
    type ResolvedValidationContext,
    workflowValidationContext,
} from "@runwield/workflow/validation-execution-context";
import {
    buildPlanRecoveryUserMessage,
    buildValidationRecoveryNotice,
    buildValidationUserMessage,
    decidePostExecution,
    executionRoles,
    type PostExecutionReport,
    type WorkflowDecision,
} from "@runwield/workflow/decisions";
import type { PlanFrontMatter } from "@runwield/plans";
import type { RuntimeInteractionOption } from "./interactions.ts";
import type {
    RuntimeExecutePlanOptions,
    RuntimeSlicerOptions,
    RuntimeValidationOptions,
    RuntimeValidationResult,
} from "./runtime/workflow-options.ts";

export interface PlanWorkflowPresentation {
    appendSystemMessage(message: string, isError?: boolean, header?: string): void;
    promptSelect(title: string, options: RuntimeInteractionOption[]): Promise<string | null>;
}

export interface PlanExecutionSession {
    readonly cwd: string;
    activateForPlan(planName: string): Promise<void>;
    setActiveExecutionWorkflow(workflow: ActiveExecutionWorkflow): Promise<void>;
    runValidation(options: RuntimeValidationOptions): Promise<RuntimeValidationResult | null>;
}

interface PlanExecutionRunner extends PlanExecutionSession {
    executePlan(options: RuntimeExecutePlanOptions): Promise<RuntimeValidationResult>;
}

interface PostPlanningSession extends PlanExecutionRunner {
    runSlicerAgent(options: RuntimeSlicerOptions): Promise<{ ok: boolean }>;
}

type ExecutionResult = RuntimeValidationResult & Partial<PostExecutionReport> & { completionReport?: string };

export function postExecutionReport(
    result: ExecutionResult | null | undefined,
): PostExecutionReport | null | undefined {
    return (
        result && {
            ...result,
            executionComplete: result.executionComplete === true,
            repairRequired: result.repairRequired === true,
        }
    );
}

type CompletedExecutionContext = ExecutionContextCandidate &
    Pick<ActiveExecutionWorkflow, "inPlaceAttemptId" | "packageAttemptId" | "packageSelection" | "packageInput">;

export type ValidationStartResult = boolean | RuntimeValidationResult;

/** The execution workflow the session is told about when execution starts. */
export interface ExecutionWorkflowState {
    planName: string;
    triageMeta: PlanFrontMatter;
    executionAgent: "engineer" | "frontend-engineer";
    projectRoot: string;
    executionStarted: boolean;
    executionMode?: "worktree" | "non_git_in_place";
    executionCwd?: string;
    baselineTree?: string;
    worktreeId?: string;
    worktreeBranch?: string;
    worktreeBaseBranch?: string;
    worktreeBaseRef?: string;
    worktreeBaseCommit?: string;
    inPlaceAttemptId?: string;
    packageSelection?: import("@runwield/plans/checkout-access").PlanAccess;
    packageAttemptId?: string;
    packageInput?: import("@runwield/plans/store").PackageWorkflowInput;
    nonGitInPlace?: boolean;
}

/** A Plan loaded far enough to execute. */
export interface ExecutablePlan {
    planName: string;
    body: string;
    markdown?: string;
    attrs: PlanFrontMatter;
}

export interface ConfirmAffectedPathChangesOptions {
    projectRoot: string;
    planName: string;
    triageMeta: Partial<PlanFrontMatter>;
    uiAPI: PlanWorkflowPresentation;
}

export interface ValidatePostExecutionDecisionOptions {
    executionDecision: WorkflowDecision;
    executionResult: ExecutionResult | null | undefined;
    fallbackPlanContent: string;
    session: PlanExecutionSession;
    uiAPI?: PlanWorkflowPresentation;
}

export interface ExecutePostPlanningDecisionOptions {
    decision: WorkflowDecision;
    fallbackPlanContent: string;
    uiAPI: PlanWorkflowPresentation;
    session: PostPlanningSession;
}

export interface ExecuteReadyPlanOptions {
    projectRoot: string;
    plan: ExecutablePlan;
    agentName: string;
    uiAPI: PlanWorkflowPresentation;
    session: PlanExecutionRunner;
    affectedPathsAlreadyConfirmed?: boolean;
}

/**
 * Warn when affected paths have changed after the plan timestamp, and confirm
 * before execution starts.
 *
 */
export async function confirmAffectedPathChangesBeforeExecution({
    projectRoot,
    planName,
    triageMeta,
    uiAPI,
}: ConfirmAffectedPathChangesOptions): Promise<boolean> {
    const affectedPaths = Array.isArray(triageMeta.affectedPaths) ? triageMeta.affectedPaths : [];
    const timestamp = triageMeta.updatedAt || triageMeta.createdAt;
    if (!timestamp || affectedPaths.length === 0) return true;

    let commits = [];
    try {
        commits = await listCommitsTouchingPathsSince(projectRoot, timestamp, affectedPaths);
    } catch (error) {
        if (isGitRepositoryRequiredError(error)) {
            uiAPI.appendSystemMessage(
                "Skipping affected path history check because this project is not a Git repository.",
                false,
                "RunWield",
            );
            return true;
        }
        const message = error instanceof Error ? error.message : String(error);
        uiAPI.appendSystemMessage(
            `Could not check affected path history before execution: ${message}`,
            true,
            "RunWield",
        );
        return true;
    }

    if (commits.length === 0) return true;

    const timestampLabel = triageMeta.updatedAt ? "updatedAt" : "createdAt";
    uiAPI.appendSystemMessage(
        [
            `Heads up: ${commits.length} commit(s) touched affected paths since this plan's ${timestampLabel} (${timestamp}).`,
            "",
            "Affected paths:",
            ...affectedPaths.map((path) => `  - ${path}`),
            "",
            "Commits:",
            ...formatCommitHeadsUp(commits),
        ].join("\n"),
        true,
        "RunWield",
    );

    const answer = await uiAPI.promptSelect(`Proceed with execution for "${planName}" anyway?`, [
        { value: "proceed", label: "Proceed with execution" },
        { value: "cancel", label: "Cancel" },
    ]);
    if (answer === "proceed") return true;
    uiAPI.appendSystemMessage("Execution canceled.", false, "RunWield");
    return false;
}

export async function validateCompletedExecution(
    executionResult: ExecutionResult | null | undefined,
    planName: string,
    fallbackPlanContent: string,
    triageMeta: PlanFrontMatter,
    worktreeContext: RecoveryWorktreeContext | null,
    session: PlanExecutionSession,
    uiAPI?: PlanWorkflowPresentation,
): Promise<ValidationStartResult> {
    const projectRoot = session.cwd;
    if (!executionResult?.executionComplete) return false;
    const returnedExecutionContext: CompletedExecutionContext | undefined = executionResult.executionContext;
    const returnedExecutionCwd = returnedExecutionContext?.executionCwd;
    const authorityRoot =
        typeof returnedExecutionCwd === "string" && returnedExecutionCwd
            ? returnedExecutionCwd
            : worktreeContext?.path ||
              (triageMeta.executionMode === "worktree" && triageMeta.worktreePath
                  ? triageMeta.worktreePath
                  : projectRoot);
    let planContent = fallbackPlanContent;
    let effectiveMeta = triageMeta;
    let latestPlan = null;
    try {
        latestPlan = await checkoutPlanDocuments.open(authorityRoot).load(planName);
        planContent = latestPlan?.markdown || latestPlan?.body || fallbackPlanContent;
        if (latestPlan?.attrs) effectiveMeta = latestPlan.attrs;
    } catch {
        // Keep fallback content in tests or if the plan was removed.
    }
    const policy = resolvePlanExecutionPolicy(effectiveMeta);
    if (!policy.ok) {
        if (uiAPI) {
            uiAPI.appendSystemMessage(
                buildPlanRecoveryUserMessage({ kind: "invalid_policy", action: "validate", planName }),
                true,
                "RunWield",
            );
            return false;
        }
        throw new Error(policy.error);
    }
    const explicitContext = returnedExecutionContext || {
        planName,
        triageMeta: effectiveMeta,
        executionMode: effectiveMeta.executionMode,
        baselineTree:
            effectiveMeta.executionBaselineTree ||
            worktreeContext?.executionBaselineTree ||
            worktreeContext?.baseTree ||
            worktreeContext?.baseCommit,
        worktreeId: worktreeContext?.id || effectiveMeta.worktreeId,
        worktreeBranch: worktreeContext?.branch || effectiveMeta.worktreeBranch,
        worktreeBaseBranch: worktreeContext?.baseBranch || effectiveMeta.worktreeBaseBranch,
        worktreeBaseRef: worktreeContext?.baseRef,
        worktreeBaseCommit: worktreeContext?.baseCommit,
        executionCwd: worktreeContext?.path || effectiveMeta.worktreePath,
        nonGitInPlace: effectiveMeta.executionMode === "non_git_in_place",
    };
    const buildWorkflow = (context: ExecutionContextCandidate | ResolvedValidationContext): ExecutionWorkflowState => {
        const workflow: ExecutionWorkflowState = {
            planName,
            triageMeta: effectiveMeta,
            executionAgent: policy.policy.executionAgent as "engineer" | "frontend-engineer",
            executionMode: context.executionMode as ExecutionWorkflowState["executionMode"],
            projectRoot,
            executionCwd: typeof context.executionCwd === "string" ? context.executionCwd : undefined,
            executionStarted: true,
        };
        if (context.executionMode === "non_git_in_place") workflow.nonGitInPlace = true;
        if (returnedExecutionContext?.inPlaceAttemptId)
            workflow.inPlaceAttemptId = returnedExecutionContext.inPlaceAttemptId;
        if (returnedExecutionContext?.packageAttemptId)
            workflow.packageAttemptId = returnedExecutionContext.packageAttemptId;
        if (returnedExecutionContext?.packageSelection)
            workflow.packageSelection = returnedExecutionContext.packageSelection;
        if (returnedExecutionContext?.packageInput) workflow.packageInput = returnedExecutionContext.packageInput;
        if (context.executionMode === "worktree") {
            workflow.baselineTree = typeof context.baselineTree === "string" ? context.baselineTree : undefined;
            workflow.worktreeId = typeof context.worktreeId === "string" ? context.worktreeId : undefined;
            workflow.worktreeBranch = typeof context.worktreeBranch === "string" ? context.worktreeBranch : undefined;
            workflow.worktreeBaseBranch =
                typeof context.worktreeBaseBranch === "string" ? context.worktreeBaseBranch : undefined;
            workflow.worktreeBaseRef =
                typeof context.worktreeBaseRef === "string" ? context.worktreeBaseRef : undefined;
            workflow.worktreeBaseCommit =
                typeof context.worktreeBaseCommit === "string" ? context.worktreeBaseCommit : undefined;
        }
        return workflow;
    };
    const initialWorkflow = buildWorkflow(explicitContext);
    const needsImplementationCheckpoint =
        isPlannedChangeClassification(effectiveMeta.classification) &&
        !isInValidation(effectiveMeta.status) &&
        effectiveMeta.status !== "verified" &&
        effectiveMeta.status !== "user_verified";
    if (needsImplementationCheckpoint) {
        const completionReport = executionResult.completionReport;
        // The Session is claimed only once validation work actually starts;
        // every blocked check above returns without renaming anything. The
        // operation is one-shot, so callers that already continued work (and
        // activated then) pay nothing here.
        try {
            const workflow = await openCheckoutWorkflow({
                cwd: projectRoot,
                planName,
                planId: effectiveMeta.planId,
            });
            const attempt = await workflow.resumeSavedAttempt({
                workflow: returnedExecutionContext ? initialWorkflow : undefined,
            });
            await session.activateForPlan(planName);
            await session.setActiveExecutionWorkflow(initialWorkflow);
            await attempt.acceptCompletion({
                executionReport: typeof completionReport === "string" ? completionReport : undefined,
            });
        } catch (error) {
            console.error("[RunWield] implementation_checkpoint_failed", error);
            if (uiAPI) {
                uiAPI.appendSystemMessage(
                    buildValidationUserMessage({ kind: "implementation_checkpoint_failed" }),
                    true,
                    "RunWield",
                );
                return false;
            }
            throw error;
        }
        try {
            latestPlan = await checkoutPlanDocuments.open(authorityRoot).load(planName);
            planContent = latestPlan?.markdown || latestPlan?.body || fallbackPlanContent;
            if (latestPlan?.attrs) effectiveMeta = latestPlan.attrs;
        } catch {
            // Keep the pre-checkpoint content/metadata in tests or if the Plan was removed.
        }
    }
    const resolution = await workflowValidationContext.resolve({
        projectRoot,
        planName,
        triageMeta: effectiveMeta,
        explicitContext,
    });
    if (resolution.kind === "blocked") {
        if (uiAPI) {
            uiAPI.appendSystemMessage(`Validation blocked: ${resolution.message}`, false, "RunWield");
            return false;
        }
        throw new Error(resolution.message);
    }
    if (resolution.restoredPlanFile && uiAPI) {
        uiAPI.appendSystemMessage(
            `Restored missing execution worktree Plan file from the canonical Project Plan: ${resolution.restoredPlanFile.relativePath}. Continuing Workflow Validation.`,
            false,
            "RunWield",
        );
    }
    for (const notice of resolution.selfHealNotices || []) {
        if (uiAPI) uiAPI.appendSystemMessage(buildValidationRecoveryNotice(notice), false, "RunWield");
    }
    const resolvedContext = resolution.context;
    const workflow = buildWorkflow(resolvedContext);
    // Same claim point as the checkpoint branch: only once the blocked checks
    // are behind us and the Workflow Validation run begins.
    await session.activateForPlan(planName);
    await session.setActiveExecutionWorkflow(workflow);
    const validationResult = await session.runValidation({
        planName,
        planContent,
        triageMeta: effectiveMeta,
        executionContext: workflow,
    });
    return validationResult || true;
}

export async function validatePostExecutionDecision({
    executionDecision,
    executionResult,
    fallbackPlanContent,

    session,
    uiAPI,
}: ValidatePostExecutionDecisionOptions): Promise<ValidationStartResult> {
    if (executionDecision.kind !== "run_validation") return false;

    const planName = executionDecision.payload.planName as string;
    const triageMeta = executionDecision.payload.triageMeta as PlanFrontMatter;

    return await validateCompletedExecution(
        executionResult,
        planName,
        fallbackPlanContent,
        triageMeta,

        null,
        session,
        uiAPI,
    );
}

/**
 * Execute an approved post-planning decision and run validation when execution
 * completes. Returns true when the decision was handled as execution.
 *
 */
export async function executePostPlanningDecision({
    decision,
    fallbackPlanContent,
    uiAPI,

    session,
}: ExecutePostPlanningDecisionOptions): Promise<boolean | "verified"> {
    const projectRoot = session.cwd;
    if (decision.kind === "start_slicer") {
        await session.runSlicerAgent({
            planName: /** @type {string} */ decision.payload.planName,
            triageMeta: /** @type {import('@runwield/plans').PlanFrontMatter} */ decision.payload.triageMeta,
            reviewFeedback: /** @type {string | undefined} */ decision.payload.reviewFeedback,
            reviewImages:
                /** @type {Array<{base64: string, mimeType: string}> | undefined} */ decision.payload.reviewImages,
            decompositionApproval: decision.payload.decompositionApproval,
        });
        return true;
    }
    if (decision.kind !== "execute_plan") return false;

    const planName = decision.payload.planName as string;
    const triageMeta = decision.payload.triageMeta as PlanFrontMatter;
    const confirmed = await confirmAffectedPathChangesBeforeExecution({
        projectRoot,
        planName,
        triageMeta,
        uiAPI,
    });
    if (!confirmed) return true;

    const approval = decision.payload.approval;
    const approvalEvidence =
        approval && (await checkoutPlanApproval.readExecutionEvidence(projectRoot, planName, approval));
    if (approval && !approvalEvidence) {
        uiAPI.appendSystemMessage(SAVED_APPROVAL_CHANGED, true, "RunWield");
        return true;
    }
    const execRes = await session.executePlan({
        planName,
        triageMeta,
        approvalEvidence,
        reviewFeedback: decision.payload.reviewFeedback as string | undefined,
        reviewImages: decision.payload.reviewImages,
    });
    const executionDecision = decidePostExecution(postExecutionReport(execRes), {
        planName,
        triageMeta,
        executionAgentName: executionRoles.recoverPolicyOwner(triageMeta),
    });
    const validationResult = await validatePostExecutionDecision({
        executionDecision,
        executionResult: execRes,
        fallbackPlanContent,

        session,
        uiAPI,
    });
    return validationResult && typeof validationResult === "object" && validationResult.kind === "verified"
        ? "verified"
        : true;
}

export function shouldKeepPlanningAgentActive(decision: WorkflowDecision): boolean {
    return decision.kind === "stay_with_agent" || decision.kind === "start_slicer" || decision.kind === "halt";
}

export function validatePlanExecutionPolicyForReadiness(
    plan: { attrs: PlanFrontMatter },
    uiAPI: PlanWorkflowPresentation,
): boolean {
    const policy = resolvePlanExecutionPolicy(plan.attrs);
    if (!policy.ok && policy.reason !== "project_epic") {
        uiAPI.appendSystemMessage(`Plan policy invalid: ${policy.error}`, true, "RunWield");
        return false;
    }
    return true;
}

/**
 * Run the Readiness Gate for an approved Plan.
 *
 */
export async function prepareApprovedPlanForWork(
    projectRoot: string,
    plan: { planName: string; path?: string; attrs: PlanFrontMatter; revision?: string },
    uiAPI: PlanWorkflowPresentation,
): Promise<boolean> {
    if (!validatePlanExecutionPolicyForReadiness(plan, uiAPI)) return false;
    const observed = await checkoutPlanLifecycle.observe(projectRoot, plan);
    if (isProjectPlan(plan.attrs)) {
        await checkoutPlanLifecycle.applyObservedEvent(projectRoot, observed, "epic_readiness_passed");
        plan.attrs.status = "ready_for_decomposition";
        uiAPI.appendSystemMessage(
            `PROJECT Epic ready for decomposition or child plan selection: ${plan.planName}`,
            false,
            "RunWield",
        );
        return false;
    }

    const readiness = await checkoutPlanLifecycle.commitObservedEvent(projectRoot, observed, "readiness_passed");
    plan.revision = readiness.revision;
    plan.attrs.status = "ready_for_work";
    plan.attrs.planId = readiness.planId;
    return true;
}

/**
 * Execute a ready Plan and run validation if execution completes.
 *
 */
export async function executeReadyPlanWithRepair({
    projectRoot,
    plan,
    agentName,

    session,
    uiAPI,
    affectedPathsAlreadyConfirmed = false,
}: ExecuteReadyPlanOptions): Promise<ValidationStartResult> {
    const confirmed =
        affectedPathsAlreadyConfirmed ||
        (await confirmAffectedPathChangesBeforeExecution({
            projectRoot,
            planName: plan.planName,
            triageMeta: plan.attrs,
            uiAPI,
        }));
    if (!confirmed) return false;

    // The final execution confirmation is behind us. Claim the managed Session
    // name immediately before Agent execution starts.
    await session.activateForPlan(plan.planName);
    const execRes = await session.executePlan({
        planName: plan.planName,
        triageMeta: plan.attrs,
    });
    const policy = resolvePlanExecutionPolicy(plan.attrs);
    const executionOwner = policy.ok ? policy.policy.executionAgent : agentName;
    const executionDecision = decidePostExecution(postExecutionReport(execRes), {
        planName: plan.planName,
        triageMeta: /** @type {import("@runwield/workflow/state").TriageMeta} */ plan.attrs,
        executionAgentName: executionOwner,
    });
    return await validatePostExecutionDecision({
        executionDecision,
        executionResult: execRes,
        fallbackPlanContent: plan.markdown || plan.body || "",

        session,
        uiAPI,
    });
}

/** One commit in the "these paths changed since the Plan was written" warning. */
export interface CommitHeadsUp {
    hash: string;
    date: string;
    subject: string;
}

/** Render the commit list shown before execution starts, capped for readability. */
export function formatCommitHeadsUp(commits: CommitHeadsUp[]): string[] {
    const maxVisible = 12;
    const visible = commits
        .slice(0, maxVisible)
        .map((commit) => `  - ${commit.hash} ${commit.date} ${commit.subject}`.trimEnd());
    if (commits.length > maxVisible) {
        visible.push(`  - ...and ${commits.length - maxVisible} more`);
    }
    return visible;
}
