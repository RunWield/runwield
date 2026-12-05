// @ts-nocheck: Callback parameters and result shapes are implicit.
import {
    AcceptedPlanReviewSupersededError,
    checkoutPlanApproval,
    type PlanReviewOperationReference,
} from "@runwield/plans/checkout-plan-review";
import { checkoutWorkflowPreparation } from "@runwield/plans/checkout-workflow-preparation";
import { ensurePlanIdentity } from "@runwield/plans/checkout-plan-identity";
import { workflowExecutionPreferences } from "@runwield/workflow/execution-preferences";

import { checkoutPlanUpdates } from "@runwield/plans/checkout-plan-updates";
import { checkoutPlanLocations } from "@runwield/plans/checkout-plan-locations";
import { checkoutPlanDocuments } from "@runwield/plans/checkout-plan-documents";

import { projects } from "@runwield/projects";

import { checkoutPlanAccess } from "@runwield/plans/checkout-access";

import { type PlanAccess } from "@runwield/plans/checkout-access";

import { prepareWorktreeRegistry } from "@runwield/plans/checkout-worktree-registry";

import { workflowExecutionSetup } from "@runwield/workflow/execution-setup";
import { sessionExecutionSetupInteraction } from "@runwield/session-runtime/execution-setup";
import { isMissingExecutableError, captureForegroundProcess } from "@runwield/resources/process";
import { CLI_BIN } from "../../constants.ts";
import { getPlanFrontMatterRevisionForText, getPlanRevisionForText } from "@runwield/plans/format";

import { effectiveDeliveryBranch } from "@runwield/workflow/publication";
import {
    defaultPlanBranchName,
    ensurePlanBranch,
    isStandalonePlannedChange,
    shouldAdoptPlanBranch,
} from "./plan-branch.ts";
import { checkoutEpicBranches } from "@runwield/plans/checkout-epic-branches";
import { probeGitRepository } from "@runwield/project-runtime/git-probe";
import { requestHostedSessionInteraction, emitSystemStatus, type HostedSession } from "@runwield/session-runtime/host";
import { RuntimeInteractionTypes } from "@runwield/session-runtime/interactions";
import {
    hasExecutionChangesSince,
    hasOnlyExecutionPreparationChangesSince,
    prepareTargetBranchRef,
    resolveCurrentCheckoutBranch,
    resolveRepositoryDefaultBranch,
    resolveTargetBranchName,
} from "@runwield/project-runtime/retained-worktree-git";
import {
    findReusableCheckoutWorktree,
    openHostCheckoutWorktrees,
    readCheckoutWorktrees,
    requireWorktreePlanId,
} from "@runwield/project-runtime/retained-worktrees";
import { captureWorktreeTree } from "@runwield/project-runtime/git-snapshot";
import { checkoutExecutionDocuments } from "@runwield/plans/checkout-execution-documents";
import {
    emitCreatedExecutionWorktree,
    emitCreatingExecutionWorktree,
    emitExecutionWorktreeIndexWarning,
    emitIndexingExecutionWorktree,
    emitMaterializingPlanInExecutionWorktree,
    emitPreparingExecutionTarget,
    emitPreparingInPlaceExecution,
    emitReconciledPlanInExecutionWorktree,
    emitRestoredPlanInExecutionWorktree,
    emitReusingExecutionWorktree,
    emitUpdatingPlanStatusToInProgress,
} from "./execution-preparation-progress.ts";
import { checkoutPlanLifecycle } from "@runwield/plans/project-lifecycle";
import { buildPlanEventUpdates } from "@runwield/plans/lifecycle";
import { workflowMetrics, type WorkflowMetricV1Input, type WorkflowMetricResult } from "@runwield/workflow/metrics";
import { runExecutionPreparationTransition } from "@runwield/plans/checkout-transitions";
import { transitionRecovery } from "@runwield/plans/transition-recovery";
import { executionRoles } from "@runwield/workflow/decisions";
import { ensureRunWieldOwnedGitignoreBlock } from "@runwield/project-runtime/owned-paths";
import { checkoutPlanning } from "@runwield/plans/checkout-planning";

export function normalizeExecutionTargetBranch(value) {
    if (typeof value !== "string") return undefined;
    const target = value.trim();
    return target && target !== "HEAD" ? target : undefined;
}

async function addRunWieldOwnedGitignoreBlock(projectRoot, hostedSession) {
    const reconciliation = await ensureRunWieldOwnedGitignoreBlock(projectRoot);
    for (const warning of reconciliation.warnings) {
        emitSystemStatus(hostedSession, warning.message, { header: "RunWield", level: "warning" });
    }
}

async function runCymbalIndexForExecutionWorktree(hostedSession, worktreePath) {
    emitIndexingExecutionWorktree(hostedSession);
    let output;
    try {
        output = await captureForegroundProcess("cymbal", { args: ["index", "."], cwd: worktreePath });
    } catch (error) {
        if (error instanceof Error && isMissingExecutableError(error)) {
            emitExecutionWorktreeIndexWarning(hostedSession, "the cymbal executable was not found.");
            return;
        }
        throw error;
    }
    if (output.code === 0) return;
    const decoder = new TextDecoder();
    const stderr = decoder.decode(output.stderr).trim();
    const stdout = decoder.decode(output.stdout).trim();
    emitExecutionWorktreeIndexWarning(hostedSession, stderr || stdout || `cymbal exited with code ${output.code}.`);
}

const NON_GIT_EXECUTION_CANCELED =
    "Plan execution canceled because Git is not available and in-place execution was not approved.";

async function confirmNonGitFeaturePlanExecution(
    hostedSession: HostedSession | undefined,
    projectRoot: string,
): Promise<boolean> {
    const response = await requestHostedSessionInteraction(
        hostedSession,
        {
            type: RuntimeInteractionTypes.SELECT,
            prompt: "Git is not available for this project. RunWield recommends using Git so Plan execution can run in an isolated Worktree with diff-based review and merge-back. Proceeding will modify the current files directly and skip Git-only isolation/recovery.",
            options: [
                { value: "proceed", label: "Proceed in current files and remember for planned Plan work" },
                { value: "cancel", label: "Cancel execution" },
            ],
        },
        undefined,
        hostedSession?.getManagedOperationCapability?.() || null,
    );
    if (response.outcome !== "selected" || response.value !== "proceed") return false;
    workflowExecutionPreferences.rememberNonGitConsent(projectRoot, "featurePlan");
    return true;
}

/**
 * @param {string | undefined} reusableBaseBranch
 * @param {string | undefined} targetBranch
 */
export function assertReusableWorktreeTargetMatches(reusableBaseBranch, targetBranch) {
    const reusableTarget = normalizeExecutionTargetBranch(reusableBaseBranch);
    const planTarget = normalizeExecutionTargetBranch(targetBranch);
    if (reusableTarget !== planTarget) {
        throw new Error(
            `Existing execution worktree targets ${reusableTarget || "HEAD/current checkout"}, but plan targets ${
                planTarget || "HEAD/current checkout"
            }. Aborting before Engineer starts.`,
        );
    }
}

/**
 * The environment `startActiveExecutionWorkflow` reaches for.
 *
 * Required, every one. The previous shape was `ports?.name || name`, which let a
 * caller replace one collaborator while production silently fell back to the
 * import for the rest — an override bag with a different noun on it. Required
 * members mean the substitution is made at the call site, where it is visible,
 * and this module never chooses.
 */
export interface ExecutionStartPorts {
    findReusableWorktree: typeof findReusableCheckoutWorktree;
    resolveCurrentCheckoutBranch: typeof resolveCurrentCheckoutBranch;
    resolveTargetBranchName: typeof resolveTargetBranchName;
    loadCanonicalExecutionPlanSource: typeof checkoutExecutionDocuments.inspect;
    recordWorkflowMetric(metric: WorkflowMetricV1Input, cwd: string): Promise<WorkflowMetricResult>;
    probeGitRepository: typeof probeGitRepository;
    now: () => number;
}

/** The real environment. Construct once at the edge and pass it down. */
export function createExecutionStartPorts(): ExecutionStartPorts {
    return {
        findReusableWorktree: findReusableCheckoutWorktree,
        resolveCurrentCheckoutBranch,
        resolveTargetBranchName,
        loadCanonicalExecutionPlanSource: checkoutExecutionDocuments.inspect,
        recordWorkflowMetric: workflowMetrics.recording.record,
        probeGitRepository,
        now: () => Date.now(),
    };
}

async function materializeEpicPlanFamily(projectRoot, executionCwd, planName, planAttrs, existingOnly = false) {
    const parentPlan = typeof planAttrs.parentPlan === "string" ? planAttrs.parentPlan.trim() : "";
    if (!parentPlan) return [];
    const materializedPaths = [];
    const relatedPlanNames = [
        parentPlan,
        ...(await checkoutPlanDocuments.open(projectRoot).children(parentPlan)).map((plan) => plan.name),
    ];
    for (const relatedPlanName of new Set(relatedPlanNames)) {
        if (relatedPlanName === planName) continue;
        const source = await checkoutExecutionDocuments.inspect(projectRoot, relatedPlanName);
        // Reused child worktrees need only carry the family documents they
        // already contain. The parent may still live in its own planning worktree.
        if (existingOnly && source.kind === "absent") continue;
        if (source.kind !== "loaded") {
            throw new Error(`Cannot prepare related Plan ${source.relativePath}: ${source.reason || source.kind}`);
        }
        const result = await checkoutExecutionDocuments.materialize({
            executionCwd,
            planName: relatedPlanName,
            canonicalSource: source,
            // The fetched target is authoritative for already-published relatives.
            // Primary-checkout copies can be stale because publication deliberately
            // never moves or rewrites that checkout. Only restore family Plans that
            // are absent from the target; never reconcile an existing parent or
            // sibling backwards from the primary checkout.
            reconcileFromCanonical: false,
        });
        if (result.kind !== "present" && result.kind !== "restored" && result.kind !== "reconciled") {
            throw new Error(`Cannot prepare related Plan ${result.relativePath}: ${result.reason || result.kind}`);
        }
        materializedPaths.push(result.relativePath);
    }
    return materializedPaths;
}

interface ExecutionPreparationLocationOptions {
    readOnly?: boolean;
    expectedPlanId?: string;
}

/** Reconcile the source authority before the registry can select an incomplete worktree. */
export async function reconcileExecutionPreparationLocation(
    cwd: string,
    planName: string,
    options: ExecutionPreparationLocationOptions = {},
) {
    const projectRoot = projects.checkout.primaryRoot(cwd);
    await prepareWorktreeRegistry(projectRoot);
    const records = await transitionRecovery.list(projectRoot);
    const source = await checkoutPlanDocuments
        .open(cwd)
        .load(planName)
        .catch(() => null);
    if (options.expectedPlanId && source && source.attrs.planId !== options.expectedPlanId) {
        throw new Error("Workflow belongs to a different Plan.");
    }
    const entries = await readCheckoutWorktrees(projectRoot);
    // Only an interrupted first preparation can use the approved source when its
    // selected worktree has no document yet. A worker's later deletion cannot.
    const unmaterialized =
        source?.attrs.status === "ready_for_work" &&
        entries.find(
            (entry) =>
                entry.planId === source.attrs.planId &&
                entry.status === "active" &&
                !entry.executionBaselineTree &&
                records.some((record) => {
                    if (record.operation !== "execution_preparation" || record.planName !== planName) return false;
                    const before = record.beforeFacts?.plan;
                    if (before?.revision !== source.revision || before?.status !== "ready_for_work") return false;
                    const effects = record.completedEffects || [];
                    if (
                        effects.some(
                            (effect) => !["git_worktree_created", "worktree_registry_settled"].includes(effect.effect),
                        )
                    )
                        return false;
                    return (
                        effects.some(
                            (effect) => entry.id === effect.proof?.worktreeId && entry.path === effect.proof?.path,
                        ) ||
                        (!effects.length &&
                            record.beforeFacts?.worktreeRegistry?.some(
                                (worktree) => worktree.id === entry.id && !worktree.entry,
                            ))
                    );
                }),
        );
    if (unmaterialized?.creationContext) {
        const attempt = (await openHostCheckoutWorktrees(projectRoot)).forAttempt(unmaterialized.id);
        const recovered = await attempt.recover();
        if (recovered.kind !== "recovered" && recovered.kind !== "unchanged")
            throw new Error(
                recovered.kind === "blocked" ? recovered.reason : "The saved execution checkout is missing.",
            );
    }
    const healed = await transitionRecovery.reconcile(projectRoot, {
        planName,
        evidenceProjectRoot: projectRoot,
        apply: !unmaterialized,
    });
    if (!unmaterialized && healed.remaining.some((entry) => !entry.resolvable)) {
        throw new Error(
            `RunWield still cannot confirm an interrupted execution setup for ${planName}. The execution files are safe.`,
        );
    }
    if (unmaterialized) {
        return {
            registryRoot: projectRoot,
            documentRoot: cwd,
            plan: source,
            resumeInterruptedPreparation: true,
        };
    }
    await checkoutWorkflowPreparation.prepareWorkflow(projectRoot, planName);
    return options.readOnly
        ? await checkoutPlanLocations.inspect(cwd, planName)
        : await checkoutPlanLocations.resolve(cwd, planName);
}

export interface ExecutionStartOptions {
    packageSelection?: PlanAccess;
    planName: string;
    expectedPlanId?: string;
    expectedRevision?: string;
    expectedControllerEvidence?: string;
    reviewOperationId?: string;
    sequenceReview?: PlanReviewOperationReference;
    triageMeta?: Partial<import("@runwield/plans").PlanFrontMatter>;
    currentStatus?: import("@runwield/plans/lifecycle").PlanStatus;
    cwd?: string;
    existingExecution?: import("@runwield/workflow/state").ActiveExecutionWorkflow | null;
    hostedSession?: import("@runwield/session-runtime/host").HostedSession;
    collaborationStyle?: "autonomous" | "pair";
    collaborationRecommendation?: "autonomous" | "pair";
    ports: ExecutionStartPorts;
}

/** Prepare execution through the shared policy with either a Session or durable carrier inputs.
 * @param {ExecutionStartOptions} opts
 * @returns {Promise<import("@runwield/workflow/state").ActiveExecutionWorkflow>}
 */
export async function startActiveExecutionWorkflow(
    options: ExecutionStartOptions,
): Promise<import("@runwield/workflow/state").ActiveExecutionWorkflow> {
    options.hostedSession?.getManagedOperationCapability?.()?.assertLive();
    const cwd = options.cwd || options.hostedSession?.cwd;
    if (!cwd) throw new Error("Execution requires its launch directory.");
    if (!options.packageSelection && !checkoutPlanAccess.capture()) {
        const selection = await checkoutPlanAccess.select(cwd, options.planName, options.expectedPlanId);
        if (selection) return await startActiveExecutionWorkflow({ ...options, packageSelection: selection });
    }
    if (options.packageSelection)
        return await checkoutPlanAccess.withAccess(
            cwd,
            options.packageSelection,
            () => startActiveExecutionWorkflow({ ...options, packageSelection: undefined }),
            options.planName,
        );
    if (options.sequenceReview) {
        const projectRoot = projects.checkout.primaryRoot(cwd);
        const gitProbe = await options.ports.probeGitRepository(projectRoot);
        if (
            !gitProbe.ok &&
            !workflowExecutionPreferences.hasNonGitConsent(projectRoot, "featurePlan") &&
            !(await confirmNonGitFeaturePlanExecution(options.hostedSession, projectRoot))
        ) {
            throw new Error(NON_GIT_EXECUTION_CANCELED);
        }
        return await checkoutPlanApproval.withSequenceExecutionApproval(cwd, options.sequenceReview, (evidence) => {
            if (evidence.planId !== options.expectedPlanId || evidence.planName !== options.planName)
                throw new AcceptedPlanReviewSupersededError();
            return checkoutWorkflowPreparation.withExecutionAdmission(cwd, options.planName, () =>
                startActiveExecutionWorkflowInScope({
                    ...options,
                    expectedRevision: evidence.revision,
                    expectedControllerEvidence: evidence.controllerEvidence,
                    reviewOperationId: evidence.reviewOperationId,
                    sequenceReview: options.sequenceReview,
                }),
            );
        });
    }
    return await checkoutWorkflowPreparation.withExecutionAdmission(cwd, options.planName, () =>
        startActiveExecutionWorkflowInScope(options),
    );
}
async function startActiveExecutionWorkflowInScope({
    planName,
    expectedPlanId,
    expectedRevision: reviewedRevision,
    expectedControllerEvidence,
    reviewOperationId,
    sequenceReview,
    triageMeta = {},
    currentStatus,
    hostedSession,
    cwd = hostedSession?.cwd,
    existingExecution = hostedSession?.getActiveExecutionWorkflow?.(),
    collaborationStyle = "autonomous",
    collaborationRecommendation = "autonomous",
    ports,
}: ExecutionStartOptions): Promise<import("@runwield/workflow/state").ActiveExecutionWorkflow> {
    hostedSession?.getManagedOperationCapability?.()?.assertLive();
    if (!cwd) throw new Error("startActiveExecutionWorkflow: cwd is required");
    const projectRoot = projects.checkout.primaryRoot(cwd);
    let expectedRevision = reviewedRevision;
    let sourceLocation = await reconcileExecutionPreparationLocation(cwd, planName, { readOnly: true });
    if (!sourceLocation.resumeInterruptedPreparation && !checkoutPlanAccess.hasCanonicalAccess()) {
        const prepared = await checkoutPlanning.prepareSession({ projectRoot: cwd, planName, expectedRevision });
        if (expectedRevision && prepared.plan) expectedRevision = prepared.plan.revision;
        sourceLocation = await reconcileExecutionPreparationLocation(cwd, planName);
    }
    if (sourceLocation.archived) {
        throw new Error(`This Plan is archived. Run wld plans archive restore ${planName} before executing it.`);
    }
    if (expectedPlanId && (sourceLocation.plan?.attrs.planId || triageMeta.planId) !== expectedPlanId) {
        throw new Error("Workflow belongs to a different Plan.");
    }
    if (expectedRevision && sourceLocation.plan?.revision !== expectedRevision) {
        throw new Error("Plan revision changed after approval. Open the saved Plan before starting execution.");
    }
    if (sourceLocation.plan) {
        triageMeta = sourceLocation.plan.attrs;
        currentStatus = sourceLocation.plan.attrs.status;
    } else if (!currentStatus) {
        throw new Error(`Plan not found: ${planName}`);
    }
    if (currentStatus === "approved") {
        triageMeta = await checkoutPlanLifecycle.applyWorkflowEvent({
            cwd: sourceLocation.documentRoot,
            planName,
            event: "readiness_passed",
            currentStatus,
            details: { triageMeta },
        });
        currentStatus = triageMeta.status;
    }
    const findReusable = ports.findReusableWorktree;
    // Worktree policy and the Plan restore are RunWield's own: they stay imported so a
    // test cannot stand in for them. Producing their failure modes takes a real
    // repository — a branch whose tree has `docs` as a file blocks the restore.
    const prepareTarget = prepareTargetBranchRef;
    const resolveCurrentBranch = ports.resolveCurrentCheckoutBranch;
    const resolveTarget = ports.resolveTargetBranchName;
    const captureTree = captureWorktreeTree;
    const loadCanonicalPlanSource = ports.loadCanonicalExecutionPlanSource;
    const ensurePlanFile = checkoutExecutionDocuments.materialize;
    const recordWorkflowMetricFn = ports.recordWorkflowMetric;
    const probeGit = ports.probeGitRepository;
    const now = ports.now;
    // Plan identity is durable state, so it is never sourced from an injected seam.
    // This used to fall back to a synthetic `test-plan:<name>` id whenever `ports`
    // was non-empty, which any production caller passing a single real dep tripped:
    // the Plan got `test-plan:<name>` as its durable id, ensurePlanIdentity() never
    // ran, and the backfill the Plan still needed happened later inside the
    // execution transaction — rewriting Front Matter the transaction had already
    // snapshotted, then aborting the run. Tests that need a fixed id pass
    // `triageMeta.planId`; everything else gets the real one.
    const planIdentity =
        typeof triageMeta.planId === "string" && triageMeta.planId
            ? { id: triageMeta.planId }
            : await ensurePlanIdentity(sourceLocation.documentRoot, planName);
    const stablePlanId = "planId" in planIdentity ? planIdentity.planId : planIdentity.id;
    const effectiveTriageMeta = { ...triageMeta, planId: stablePlanId };
    hostedSession?.setWorkflowExecutionContext?.({ planName, triageMeta: effectiveTriageMeta });
    const recordExecutionAssociation = (reviewAttemptId?: string) => {
        if (hostedSession?.getManagedOperationCapability?.()) {
            hostedSession.recordPlanAssociation({
                planId: stablePlanId,
                planName,
                purpose: "execution",
                reviewOperationId,
                reviewAttemptId,
            });
        }
    };
    if (!reviewOperationId) recordExecutionAssociation();
    let executionAgent = executionRoles.planPolicyOwner(effectiveTriageMeta);
    const collaborationState = {
        collaborationStyle,
        collaborationRecommendation,
        pairCheckpointCount: 0,
    };
    emitPreparingExecutionTarget(hostedSession);
    const gitProbe = await probeGit(projectRoot);
    if (!gitProbe.ok) {
        if (
            !workflowExecutionPreferences.hasNonGitConsent(projectRoot, "featurePlan") &&
            (sequenceReview || !(await confirmNonGitFeaturePlanExecution(hostedSession, projectRoot)))
        ) {
            throw new Error(NON_GIT_EXECUTION_CANCELED);
        }
        emitPreparingInPlaceExecution(hostedSession);
        const suggestedAttemptId =
            triageMeta.worktreeId ||
            reviewOperationId ||
            (!checkoutPlanAccess.hasCanonicalAccess() &&
                (triageMeta.inPlaceAttemptId || triageMeta.retainedReviewExecution?.attemptId)) ||
            undefined;
        if (reviewOperationId) recordExecutionAssociation(suggestedAttemptId);
        const attemptId = await checkoutWorkflowPreparation.reserveExecution(planName, {
            suggestedAttemptId,
            executionMode: "non_git_in_place",
            expectedRevision,
        });
        if (reviewOperationId && attemptId !== suggestedAttemptId)
            throw new Error("A different attempt already owns this Plan.");
        const canonicalPlan = await checkoutPlanDocuments.open(projectRoot).load(planName);
        if (!canonicalPlan) throw new Error(`Plan not found: ${planName}`);
        if (reviewOperationId && !checkoutPlanAccess.hasCanonicalAccess()) {
            if (!expectedRevision) throw new Error("In-place execution requires its approved Plan revision.");
            if (canonicalPlan.attrs.status === "ready_for_work") emitUpdatingPlanStatusToInProgress(hostedSession);
            await checkoutPlanApproval.finishRetainedExecutionStart({
                cwd: projectRoot,
                planName,
                planId: stablePlanId,
                expectedRevision,
                expectedControllerEvidence,
                reviewOperationId,
                attemptId,
            });
            const activeWorkflow = {
                planName,
                triageMeta: effectiveTriageMeta,
                executionAgent,
                executionStarted: true,
                executionAttemptStartedAtMs: now(),
                ...collaborationState,
                projectRoot,
                executionCwd: projectRoot,
                executionMode: "non_git_in_place" as const,
                nonGitInPlace: true,
                inPlaceAttemptId: attemptId,
            };
            await recordWorkflowMetricFn(
                {
                    category: "execution",
                    event: "non_git_in_place_execution_started",
                    planName,
                    details: { gitState: gitProbe.state },
                },
                projectRoot,
            );
            await workflowExecutionSetup.complete(activeWorkflow.executionCwd);
            hostedSession?.setActiveExecutionWorkflow(activeWorkflow);
            return activeWorkflow;
        }
        await transitionRecovery.reconcile(projectRoot, { planName, evidenceProjectRoot: projectRoot });
        const needsExecutionStartedEvent = canonicalPlan.attrs.status !== "in_progress";
        const transition = await runExecutionPreparationTransition({
            projectRoot,
            planName,
            planId: stablePlanId,
            worktreeId: attemptId,
            expectedRevision: canonicalPlan?.revision,
            expectedPlanEvent: needsExecutionStartedEvent,
            prepare: async ({ beforePlan, markEffect }) => {
                if (
                    expectedControllerEvidence &&
                    (!beforePlan ||
                        checkoutPlanApproval.controllerEvidenceFor(beforePlan.attrs) !== expectedControllerEvidence)
                )
                    throw new Error(
                        "Plan controller changed after approval. Open the saved Plan before starting execution.",
                    );
                if (
                    expectedRevision &&
                    !checkoutPlanAccess.hasCanonicalAccess() &&
                    (beforePlan?.revision !== expectedRevision || beforePlan.attrs.planId !== expectedPlanId)
                )
                    throw new Error(
                        "Plan revision changed after approval. Open the saved Plan before starting execution.",
                    );
                const canonical = checkoutPlanAccess.hasCanonicalAccess();
                const inPlaceAttemptId = canonical
                    ? undefined
                    : beforePlan?.attrs.inPlaceAttemptId ||
                      beforePlan?.attrs.retainedReviewExecution?.attemptId ||
                      attemptId;
                if (
                    !needsExecutionStartedEvent &&
                    !canonical &&
                    beforePlan &&
                    inPlaceAttemptId &&
                    !beforePlan.attrs.inPlaceAttemptId &&
                    !beforePlan.attrs.retainedReviewExecution
                ) {
                    await checkoutPlanApproval.establishRetainedInPlaceAttempt(
                        projectRoot,
                        planName,
                        stablePlanId,
                        inPlaceAttemptId,
                        beforePlan.revision,
                        beforePlan.controllerRevision,
                    );
                }
                const workflow = {
                    planName,
                    triageMeta: effectiveTriageMeta,
                    executionAgent,
                    executionStarted: false,
                    ...collaborationState,
                    projectRoot,
                    executionCwd: projectRoot,
                    executionMode: /** @type {const} */ "non_git_in_place",
                    nonGitInPlace: true,
                    ...(inPlaceAttemptId && { inPlaceAttemptId }),
                    ...(await checkoutPlanAccess.captureExecutionContext(planName)),
                };
                if (needsExecutionStartedEvent) {
                    emitUpdatingPlanStatusToInProgress(hostedSession);
                    await checkoutPlanLifecycle.applyWorkflowEvent({
                        cwd: projectRoot,
                        planName,
                        event: "execution_started",
                        currentStatus,
                        details: {
                            triageMeta: effectiveTriageMeta,
                            nonGitInPlace: true,
                            executionMode: "non_git_in_place",
                            inPlaceAttemptId,
                        },
                    });
                    await markEffect("plan_event_recorded", { planName, event: "execution_started" });
                }
                const activeWorkflow = { ...workflow, executionStarted: true, executionAttemptStartedAtMs: now() };
                await recordWorkflowMetricFn(
                    {
                        category: "execution",
                        event: "non_git_in_place_execution_started",
                        planName,
                        details: { gitState: gitProbe.state },
                    },
                    projectRoot,
                );
                return activeWorkflow;
            },
            verifyPreparation: (workflow) => {
                if (!workflow || typeof workflow !== "object") {
                    throw new Error(`Non-Git execution preparation for ${planName} did not return workflow evidence.`);
                }
                if (workflow.planName !== planName || workflow.executionMode !== "non_git_in_place") {
                    throw new Error(
                        `Non-Git execution preparation returned incompatible workflow evidence for ${planName}.`,
                    );
                }
                if (workflow.executionCwd !== projectRoot || workflow.projectRoot !== projectRoot) {
                    throw new Error(
                        `Non-Git execution preparation returned an unexpected execution context for ${planName}.`,
                    );
                }
                return { planName, executionMode: "non_git_in_place", projectRoot };
            },
        });
        if (transition.status !== "committed") {
            throw new Error(transition.message || `Non-Git execution preparation did not commit for ${planName}.`);
        }
        const activeWorkflow = transition.value;
        await workflowExecutionSetup.complete(activeWorkflow.executionCwd);
        hostedSession?.setActiveExecutionWorkflow(activeWorkflow);
        return activeWorkflow;
    }
    let targetBranch = normalizeExecutionTargetBranch(triageMeta.targetBranch);
    let deliveryBranch = effectiveDeliveryBranch(triageMeta);
    const hasRecordedWorktree = Boolean(
        triageMeta.worktreeId ||
        triageMeta.worktreePath ||
        triageMeta.worktreeBranch ||
        triageMeta.executionBaselineTree,
    );
    const startsFresh = triageMeta.worktreeStatus === "abandoned" && !hasRecordedWorktree;
    const cachedWorkflow = existingExecution;
    const existing =
        !startsFresh && cachedWorkflow?.planName === planName && cachedWorkflow.worktreeId === triageMeta.worktreeId
            ? cachedWorkflow
            : null;
    // The registry owns attempt identity. Review status or missing projected
    // metadata must not turn existing implementation into a fresh worktree.
    // Explicitly abandoned attempts are excluded by the registry lookup.
    const activeReusable = await findReusable({
        projectRoot,
        planName,
        planId: stablePlanId,
        worktreeId: triageMeta.worktreeId || undefined,
    });
    const planningReusable = !activeReusable
        ? (await readCheckoutWorktrees(projectRoot)).find(
              (entry) => entry.planId === stablePlanId && entry.planName === planName && entry.status === "planning",
          ) || null
        : null;
    const reusable = activeReusable || planningReusable;
    const recordedImplicitLanding =
        !deliveryBranch &&
        (triageMeta.inheritEpicTargetBranch === false ||
            (checkoutPlanAccess.hasCanonicalAccess() && triageMeta.parentPlan))
            ? reusable?.baseBranch
            : undefined;
    if (reusable) {
        const requestedTarget =
            deliveryBranch || recordedImplicitLanding
                ? await resolveTarget(projectRoot, deliveryBranch || recordedImplicitLanding)
                : await resolveCurrentBranch(projectRoot);
        assertReusableWorktreeTargetMatches(reusable.baseBranch, requestedTarget);
    }
    const reusablePlanSource = reusable ? await loadCanonicalPlanSource(reusable.path, planName) : null;
    const planAuthorityRoot =
        reusable && reusablePlanSource?.kind === "loaded" ? reusable.path : sourceLocation.documentRoot;
    if (reusable && planAuthorityRoot === reusable.path) {
        const healed = await transitionRecovery.reconcile(planAuthorityRoot, {
            planName,
            evidenceProjectRoot: projectRoot,
        });
        if (healed.remaining.length > 0) {
            throw new Error(
                `RunWield still cannot confirm an interrupted execution setup for ${planName}. ` +
                    "The execution files are safe. Load this Plan again to review the remaining recovery evidence.",
            );
        }
    }
    const preflightCanonicalPlanSource =
        planAuthorityRoot === reusable?.path
            ? reusablePlanSource
            : await loadCanonicalPlanSource(planAuthorityRoot, planName);
    const canonicalPlanForRevision = await checkoutPlanDocuments
        .open(planAuthorityRoot)
        .load(planName)
        .catch(() => null);
    if (preflightCanonicalPlanSource.kind !== "loaded") {
        throw new Error(
            `Cannot load execution Plan ${preflightCanonicalPlanSource.relativePath}: ${
                preflightCanonicalPlanSource.reason || preflightCanonicalPlanSource.kind
            }`,
        );
    }
    if (reusable) {
        Object.assign(effectiveTriageMeta, preflightCanonicalPlanSource.attrs, { planId: stablePlanId });
        executionAgent = executionRoles.planPolicyOwner(effectiveTriageMeta);
        hostedSession?.setWorkflowExecutionContext?.({ planName, triageMeta: effectiveTriageMeta });
        if (!reviewOperationId) recordExecutionAssociation();
    }
    targetBranch = normalizeExecutionTargetBranch(preflightCanonicalPlanSource.attrs.targetBranch);
    const standalone = isStandalonePlannedChange(preflightCanonicalPlanSource.attrs);
    const optsOutOfEpicTarget = preflightCanonicalPlanSource.attrs.inheritEpicTargetBranch === false;
    const retainedIndependentChild = !checkoutPlanAccess.hasCanonicalAccess() && optsOutOfEpicTarget;
    if (reusable && retainedIndependentChild) {
        if (preflightCanonicalPlanSource.attrs.planId !== stablePlanId)
            throw new Error("The execution directory contains a different Plan. Your files have not been changed.");
        const target = effectiveDeliveryBranch(preflightCanonicalPlanSource.attrs);
        if (target) assertReusableWorktreeTargetMatches(reusable.baseBranch, await resolveTarget(projectRoot, target));
    }
    if (!reusable && (standalone || optsOutOfEpicTarget) && !targetBranch) {
        targetBranch = await resolveRepositoryDefaultBranch(projectRoot);
    }
    deliveryBranch = effectiveDeliveryBranch(preflightCanonicalPlanSource.attrs);
    const parentPlan = preflightCanonicalPlanSource.attrs.parentPlan;
    const freshEpicLanding =
        !reusable && !deliveryBranch && parentPlan && checkoutPlanAccess.hasCanonicalAccess() && !optsOutOfEpicTarget
            ? await checkoutEpicBranches.resolveChildExecutionTarget(projectRoot, parentPlan)
            : undefined;
    deliveryBranch ||= recordedImplicitLanding || freshEpicLanding || targetBranch;
    // Existing attempts retain their recorded landing across setting changes.
    const adoptPlanBranch =
        !checkoutPlanAccess.hasCanonicalAccess() &&
        !reusable &&
        shouldAdoptPlanBranch(projectRoot, preflightCanonicalPlanSource.attrs);
    const resolvedTargetBranch = reusable
        ? normalizeExecutionTargetBranch(reusable.baseBranch) || (await resolveCurrentBranch(projectRoot))
        : adoptPlanBranch
          ? defaultPlanBranchName(planName)
          : deliveryBranch || (await resolveCurrentBranch(projectRoot));
    const suggestedAttemptId = reusable?.id || triageMeta.worktreeId || reviewOperationId;
    if (reviewOperationId) recordExecutionAssociation(suggestedAttemptId);
    const attemptId = await checkoutWorkflowPreparation.reserveExecution(planName, {
        targetBranch: resolvedTargetBranch,
        suggestedAttemptId,
        expectedRevision,
    });
    if (reviewOperationId && attemptId !== suggestedAttemptId)
        throw new Error("A different attempt already owns this Plan.");
    const worktrees = await openHostCheckoutWorktrees(projectRoot);
    const attempt = worktrees.forAttempt(attemptId);
    const worktreePlanId = requireWorktreePlanId(stablePlanId);
    const authorityStatus = canonicalPlanForRevision?.attrs.status || currentStatus;
    const reusableBaseRef = reusable && (reusable.baseCommit || reusable.baseTree);
    const reusableHasExecutionChanges =
        Boolean(reusable && reusableBaseRef) &&
        (await hasExecutionChangesSince({
            worktreePath: reusable.path,
            baseRef: reusableBaseRef,
            includeWorkingTree: true,
        }));
    const reusableHasPreparationCheckpoint =
        Boolean(reusable && reusableBaseRef) &&
        (await hasOnlyExecutionPreparationChangesSince({
            worktreePath: reusable.path,
            baseRef: reusableBaseRef,
        }));
    const setupStatus = reusable ? await workflowExecutionSetup.reconcileRetry(reusable.path) : null;
    const unfinishedSetup = setupStatus !== null && setupStatus !== "prepared";
    const continuingReusableWorktree =
        !unfinishedSetup &&
        Boolean(reusable) &&
        (authorityStatus === "in_progress" || reusableHasExecutionChanges || reusableHasPreparationCheckpoint);
    const needsPreparationCheckpoint = !continuingReusableWorktree || !reusableHasExecutionChanges;
    const needsExecutionStartedEvent = authorityStatus !== "in_progress";
    /** @type {Extract<Awaited<ReturnType<typeof checkoutExecutionDocuments.inspect>>, {kind:"loaded"}> | undefined} */
    let lockedCanonicalPlanSource;
    // Reconcile cross-worktree planning edits before acquiring the active Plan's
    // transition lock, so simultaneous sibling starts cannot lock each other out.
    const editedSiblingPaths =
        !optsOutOfEpicTarget && reusable && needsPreparationCheckpoint
            ? await checkoutPlanning.reconcileSiblingScopes({ checkoutRoot: reusable.path, planName })
            : [];
    const transition = await runExecutionPreparationTransition({
        // Lock the approved source document. A fresh execution directory does
        // not exist yet; a reopened Plan can still live in its retired directory.
        projectRoot: planAuthorityRoot,
        planName,
        planId: stablePlanId,
        worktreeId: attemptId,
        targetRef: resolvedTargetBranch || targetBranch || undefined,
        expectedRevision: checkoutPlanAccess.hasCanonicalAccess()
            ? (await checkoutPlanDocuments.open(planAuthorityRoot).load(planName))?.revision
            : canonicalPlanForRevision?.revision,
        expectedPlanEvent: needsExecutionStartedEvent,
        resumeInterrupted: sourceLocation.resumeInterruptedPreparation === true,
        prepare: async ({ beforePlan, markEffect, registerRollback }) => {
            if (
                expectedControllerEvidence &&
                (!beforePlan ||
                    checkoutPlanApproval.controllerEvidenceFor(beforePlan.attrs) !== expectedControllerEvidence)
            )
                throw new Error(
                    "Plan controller changed after approval. Open the saved Plan before starting execution.",
                );
            let canonicalPlanSource = await loadCanonicalPlanSource(planAuthorityRoot, planName);
            if (canonicalPlanSource.kind !== "loaded") {
                throw new Error(
                    `Cannot load canonical Project Plan ${canonicalPlanSource.relativePath}: ${
                        canonicalPlanSource.reason || canonicalPlanSource.kind
                    }`,
                );
            }
            // The Plan is read twice under the same lock: once as the transition's
            // locked snapshot, once here as the source that will be materialized into
            // the worktree. Those must agree, or execution runs against metadata the
            // lifecycle checks never saw.
            //
            // Compare Front Matter, not whole-file bytes: RunWield owns Front Matter
            // and the user owns the body, so a body edit between the two reads is
            // legitimate and must not abort a valid run. This is the same
            // ownership-scoped comparison the transition layer uses for its
            // preconditions — one primitive, not a second list of fields to keep in
            // sync with the first.
            if (
                expectedRevision &&
                !checkoutPlanAccess.hasCanonicalAccess() &&
                (beforePlan?.revision !== expectedRevision ||
                    beforePlan.attrs.planId !== expectedPlanId ||
                    canonicalPlanSource.attrs.planId !== expectedPlanId ||
                    (await getPlanRevisionForText(canonicalPlanSource.markdown)) !== expectedRevision)
            )
                throw new Error("Plan revision changed after approval. Open the saved Plan before starting execution.");
            const canonicalFrontMatterRevision = await getPlanFrontMatterRevisionForText(canonicalPlanSource.markdown);
            if (
                beforePlan &&
                beforePlan.frontMatterRevision &&
                beforePlan.frontMatterRevision !== canonicalFrontMatterRevision
            ) {
                throw new Error(
                    `Plan ${planName} had its front matter change while preparing execution; reload the Plan and start execution again.`,
                );
            }
            if (!checkoutPlanAccess.hasCanonicalAccess() && !reusable && standalone) {
                if (adoptPlanBranch) {
                    deliveryBranch = (await ensurePlanBranch({ projectRoot, planName, sourceBranch: targetBranch }))
                        .branch;
                }
                await checkoutPlanUpdates.saveDefinition(
                    planAuthorityRoot,
                    planName,
                    { targetBranch, deliveryBranch },
                    { expectedPlanId: beforePlan.attrs.planId, expectedRevision: beforePlan.revision },
                );
                Object.assign(effectiveTriageMeta, { targetBranch, deliveryBranch });
                canonicalPlanSource = await loadCanonicalPlanSource(planAuthorityRoot, planName);
                if (canonicalPlanSource.kind !== "loaded") {
                    throw new Error(`Cannot reload recorded delivery branch for ${planName}.`);
                }
            }
            lockedCanonicalPlanSource = canonicalPlanSource;
            const reusedWorktree = Boolean(reusable);
            let preparationCommit;
            let worktree;
            if (reusable) {
                const attached = await attempt.inspectGit();
                if (attached.kind !== "attached") {
                    throw new Error(
                        attached.kind === "unattached" ? attached.reason : "The execution worktree is missing.",
                    );
                }
                worktree = reusable;
                emitReusingExecutionWorktree(hostedSession, {
                    worktreeBranch: worktree.branch,
                    baseBranch: worktree.baseBranch,
                });
                await markEffect("git_worktree_reused", {
                    worktreeId: worktree.id,
                    path: worktree.path,
                    branch: worktree.branch,
                });
            } else {
                const implicitTargetBranch = deliveryBranch || (await resolveCurrentBranch(projectRoot));
                const targetPreparation = implicitTargetBranch
                    ? await prepareTarget(projectRoot, implicitTargetBranch)
                    : { baseRef: "HEAD", baseBranch: "HEAD" };
                const baseRef = retainedIndependentChild
                    ? await checkoutExecutionDocuments.resolveIndependentBase(
                          projectRoot,
                          planName,
                          stablePlanId,
                          targetPreparation.baseRef,
                      )
                    : targetPreparation.baseRef;
                emitCreatingExecutionWorktree(hostedSession, targetPreparation.baseBranch || targetPreparation.baseRef);
                hostedSession?.getManagedOperationCapability?.()?.assertLive();
                await addRunWieldOwnedGitignoreBlock(projectRoot, hostedSession);
                registerRollback("remove_clean_created_worktree_and_registry_entry", async () => {
                    const created = await attempt.read();
                    if (!created) return;
                    // Setup commands can leave valuable output even on failure.
                    if (await workflowExecutionSetup.readStatus(created.path)) {
                        await attempt.recordOutcome({ planId: worktreePlanId, status: "execution_failed" });
                        return;
                    }
                    const result = await attempt.cleanup({
                        kind: "preparation_failed",
                        planId: worktreePlanId,
                        ownedPreparationCommit: preparationCommit,
                    });
                    if (result.worktree === "blocked") {
                        await attempt.recordOutcome({
                            planId: worktreePlanId,
                            status: "execution_failed",
                            expectedStatus: "active",
                        });
                        throw new Error(result.details.join("\n"));
                    }
                });
                worktree = await attempt.prepare({
                    planId: worktreePlanId,
                    planName,
                    purpose: "execution",
                    targetBranch: targetPreparation.baseBranch,
                    baseRef,
                    ...(retainedIndependentChild ? { targetRef: targetPreparation.baseRef } : {}),
                });
                await markEffect("git_worktree_created", {
                    worktreeId: worktree.id,
                    path: worktree.path,
                    branch: worktree.branch,
                    baseRef: worktree.baseRef,
                    baseCommit: worktree.baseCommit,
                });
                await addRunWieldOwnedGitignoreBlock(worktree.path, hostedSession);
                emitCreatedExecutionWorktree(hostedSession, {
                    worktreeBranch: worktree.branch,
                    baseBranch: worktree.baseBranch || worktree.baseRef,
                });
                await runCymbalIndexForExecutionWorktree(hostedSession, worktree.path);
                await markEffect("worktree_registry_settled", {
                    worktreeId: worktree.id,
                    path: worktree.path,
                    branch: worktree.branch,
                    status: worktree.status,
                });
            }
            if (reusable) await addRunWieldOwnedGitignoreBlock(worktree.path, hostedSession);
            const worktreeBaseBranch = worktree.baseBranch === "HEAD" ? undefined : worktree.baseBranch;
            emitMaterializingPlanInExecutionWorktree(hostedSession);
            const planFile = checkoutPlanAccess.hasCanonicalAccess()
                ? { kind: "present", path: canonicalPlanSource.path, relativePath: undefined }
                : await ensurePlanFile({
                      executionCwd: worktree.path,
                      planName,
                      canonicalSource: canonicalPlanSource,
                      reconcileFromCanonical: !continuingReusableWorktree && !retainedIndependentChild,
                      // Before the first Engineer turn, the locked primary Plan is the
                      // complete authority. A new worktree starts from the target branch,
                      // whose committed Plan may be older than a just-approved revision.
                      // Once execution begins, the execution copy becomes authoritative and
                      // this replacement is deliberately disabled.
                      replaceFromCanonical: !continuingReusableWorktree,
                  });
            if (planFile.kind === "restored") emitRestoredPlanInExecutionWorktree(hostedSession);
            if (planFile.kind === "reconciled") emitReconciledPlanInExecutionWorktree(hostedSession);
            if (planFile.kind !== "present" && planFile.kind !== "restored" && planFile.kind !== "reconciled") {
                const preparationError = new Error(
                    `Cannot prepare execution worktree Plan file ${planFile.relativePath}: ${
                        planFile.reason || planFile.kind
                    }`,
                );
                throw new Error(
                    reusedWorktree
                        ? `${preparationError.message}; the existing execution worktree was left at ${worktree.path}.`
                        : `${preparationError.message}; no Agent work began.`,
                );
            }
            let relatedPlanPaths = [];
            if (needsPreparationCheckpoint && !checkoutPlanAccess.hasCanonicalAccess() && !optsOutOfEpicTarget) {
                // A reused planning worktree can contain parent and sibling edits
                // too. Include the same family on initial preparation and retry;
                // materialization preserves every already-present Plan verbatim.
                relatedPlanPaths = await materializeEpicPlanFamily(
                    planAuthorityRoot,
                    worktree.path,
                    planName,
                    canonicalPlanSource.attrs,
                    reusedWorktree,
                );
            }
            const materializedPlanPaths = [planFile.relativePath, ...relatedPlanPaths];
            if (needsPreparationCheckpoint) {
                await workflowExecutionSetup.prepare(worktree.path, {
                    materializedPlanPaths,
                    interaction: hostedSession ? sessionExecutionSetupInteraction(hostedSession) : undefined,
                });
            }
            const executionPlan = await checkoutPlanDocuments.open(worktree.path).load(planName);
            if (!executionPlan) throw new Error(`Plan not found in its execution worktree: ${planName}`);
            // The registry pins the baseline before preparation invokes any Git hook.
            // A retry must keep that tree even if the setup receipt is still unfinished.
            // For resumed implementation, check that older baselines do not hide code.
            const pinnedBaselineTree = worktree.executionBaselineTree;
            const resumedSessionBaselineTree =
                existing?.planName === planName && existing.executionCwd === worktree.path
                    ? existing.baselineTree
                    : undefined;
            const recordedBaselineTree =
                pinnedBaselineTree ||
                (continuingReusableWorktree ? resumedSessionBaselineTree || worktree.baseTree : undefined);
            const recordedBaselineContainsExecution = Boolean(
                continuingReusableWorktree &&
                recordedBaselineTree &&
                "baseTree" in worktree &&
                typeof worktree.baseTree === "string" &&
                (await hasExecutionChangesSince({
                    worktreePath: worktree.path,
                    baseRef: worktree.baseTree,
                    targetRef: recordedBaselineTree,
                })),
            );
            const safeRecordedBaselineTree = recordedBaselineContainsExecution ? undefined : recordedBaselineTree;
            const baselineTree =
                safeRecordedBaselineTree ||
                (continuingReusableWorktree && "baseTree" in worktree && typeof worktree.baseTree === "string"
                    ? worktree.baseTree
                    : await captureTree(worktree.path, materializedPlanPaths));
            const workflow = {
                planName,
                triageMeta: effectiveTriageMeta,
                executionAgent,
                executionStarted: false,
                ...collaborationState,
                ...(await checkoutPlanAccess.captureExecutionContext(planName)),
                executionMode: /** @type {const} */ "worktree",
                baselineTree,
                projectRoot,
                executionCwd: worktree.path,
                worktreeId: worktree.id,
                worktreeBranch: worktree.branch,
                worktreeBaseBranch,
                worktreeBaseRef:
                    "baseRef" in worktree && typeof worktree.baseRef === "string" ? worktree.baseRef : undefined,
                worktreeBaseCommit:
                    "baseCommit" in worktree && typeof worktree.baseCommit === "string"
                        ? worktree.baseCommit
                        : undefined,
            };
            if (worktree.id) {
                if (reusable?.status === "planning") {
                    registerRollback("restore_planning_registry_entry", async () => {
                        await attempt.recordOutcome({
                            planId: worktreePlanId,
                            status: "planning",
                            expectedStatus: "active",
                            expectedExecutionBaselineTree: baselineTree,
                        });
                    });
                    await attempt.prepare({
                        planId: worktreePlanId,
                        planName,
                        purpose: "execution",
                        targetBranch: reusable.baseBranch,
                        baseRef: reusable.baseRef,
                        executionBaselineTree: baselineTree,
                    });
                }
                if (
                    worktree.status !== "planning" &&
                    pinnedBaselineTree &&
                    recordedBaselineContainsExecution &&
                    baselineTree === worktree.baseTree &&
                    pinnedBaselineTree !== baselineTree
                ) {
                    // Older restarts could pin a tree that already contained the
                    // implementation. Repair that observed registry value before
                    // resuming, using the immutable worktree creation tree.
                    await attempt.recordOutcome({
                        planId: worktreePlanId,
                        status: worktree.status,
                        expectedStatus: worktree.status,
                        expectedExecutionBaselineTree: pinnedBaselineTree,
                        executionBaselineTree: baselineTree,
                    });
                }
                await attempt.recordOutcome({
                    planId: worktreePlanId,
                    status: "active",
                    executionBaselineTree: baselineTree,
                });
                await markEffect("worktree_registry_updated", {
                    worktreeId: worktree.id,
                    status: "active",
                    executionBaselineTree: baselineTree,
                });
            }
            if (needsExecutionStartedEvent) {
                emitUpdatingPlanStatusToInProgress(hostedSession);
                if (!checkoutPlanAccess.hasCanonicalAccess())
                    await workflowExecutionSetup.recordLifecycle(
                        worktree.path,
                        planFile.relativePath,
                        buildPlanEventUpdates("execution_started", authorityStatus, {
                            triageMeta: executionPlan.attrs,
                            executionBaselineTree: baselineTree,
                            worktreeId: worktree.id,
                            worktreePath: worktree.path,
                            worktreeBranch: worktree.branch,
                            worktreeBaseBranch,
                            worktreeStatus: "active",
                        }),
                    );
                await checkoutPlanLifecycle.applyWorkflowEvent({
                    cwd: worktree.path,
                    planName,
                    event: "execution_started",
                    currentStatus: authorityStatus,
                    details: {
                        triageMeta: effectiveTriageMeta,
                        executionBaselineTree: baselineTree,
                        worktreeId: worktree.id,
                        worktreePath: worktree.path,
                        worktreeBranch: worktree.branch,
                        worktreeBaseBranch,
                        worktreeStatus: "active",
                    },
                });
                await markEffect("plan_event_recorded", {
                    planName,
                    event: "execution_started",
                    worktreeId: worktree.id,
                });
            }
            if (needsPreparationCheckpoint) {
                // Sibling drafts Planner reshaped while planning this child travel with it.
                if (!optsOutOfEpicTarget) {
                    relatedPlanPaths = [
                        ...relatedPlanPaths,
                        ...(reusedWorktree
                            ? editedSiblingPaths
                            : await checkoutPlanning.reconcileSiblingScopes({ checkoutRoot: worktree.path, planName })),
                    ];
                }
                const preparationToken = await workflowExecutionSetup.recordCheckpoint(
                    worktree.path,
                    materializedPlanPaths,
                );
                const preparation = await attempt.checkpoint({
                    phase: "preparation",
                    planId: worktreePlanId,
                    preparationToken,
                    planRelativePath: planFile.relativePath,
                    relatedPlanPaths,
                });
                preparationCommit = preparation.commit;
                await markEffect("execution_preparation_checkpoint_settled", {
                    preparationCommit,
                    worktreeId: worktree.id,
                    worktreeBranch: worktree.branch,
                });
            }
            const activeWorkflow = { ...workflow, executionStarted: true, executionAttemptStartedAtMs: now() };
            await recordWorkflowMetricFn(
                {
                    category: "execution",
                    event: "worktree_prepared",
                    planName,
                    details: {
                        reusedWorktree,
                        worktreeStatus: "active",
                        hasBranch: Boolean(worktree.branch),
                        hasBaseBranch: Boolean(worktreeBaseBranch),
                        hasBaselineTree: Boolean(baselineTree),
                        planFileMaterialized: planFile.kind === "restored",
                        planFileReconciled: planFile.kind === "reconciled",
                    },
                },
                projectRoot,
            );
            return activeWorkflow;
        },
        verifyPreparation: async (workflow) => {
            if (!workflow || typeof workflow !== "object") {
                throw new Error(`Execution preparation for ${planName} did not return workflow evidence.`);
            }
            if (workflow.planName !== planName || workflow.executionMode !== "worktree") {
                throw new Error(`Execution preparation returned incompatible workflow evidence for ${planName}.`);
            }
            if (workflow.worktreeId !== attemptId) {
                throw new Error(
                    `Execution preparation attempt mismatch for ${planName}: expected ${attemptId}, found ${workflow.worktreeId}.`,
                );
            }
            if (!workflow.executionCwd || !workflow.worktreeBranch || !workflow.baselineTree) {
                throw new Error(
                    `Execution preparation for ${planName} is missing worktree, branch, or baseline proof.`,
                );
            }
            {
                const git = await attempt.inspectGit();
                if (git.kind !== "attached") {
                    throw new Error(
                        `Execution preparation worktree is not attached for ${planName}: ${workflow.executionCwd}`,
                    );
                }
            }
            {
                const registryEntry = await attempt.read();
                if (!registryEntry) {
                    throw new Error(
                        `Execution preparation registry entry is missing for attempt ${workflow.worktreeId}.`,
                    );
                }
                if (
                    registryEntry.planName !== planName ||
                    registryEntry.path !== workflow.executionCwd ||
                    registryEntry.branch !== workflow.worktreeBranch ||
                    registryEntry.status !== "active" ||
                    registryEntry.executionBaselineTree !== workflow.baselineTree
                ) {
                    throw new Error(
                        `Execution preparation registry entry does not match prepared workflow ${workflow.worktreeId}.`,
                    );
                }
            }
            {
                const worktreePlan = await checkoutPlanDocuments.open(workflow.executionCwd).load(planName);
                if (!worktreePlan) {
                    throw new Error(`Execution preparation did not materialize Plan file for ${planName}.`);
                }
                if (worktreePlan.attrs.planId && worktreePlan.attrs.planId !== stablePlanId) {
                    throw new Error(`Execution preparation Plan ID mismatch for ${planName}.`);
                }
                if (!lockedCanonicalPlanSource) {
                    throw new Error(
                        `Execution preparation did not retain locked canonical Plan evidence for ${planName}.`,
                    );
                }
                const expectedWorktreeStatus = needsExecutionStartedEvent
                    ? "in_progress"
                    : lockedCanonicalPlanSource.attrs.status;
                if (
                    worktreePlan.attrs.classification !== lockedCanonicalPlanSource.attrs.classification ||
                    worktreePlan.attrs.status !== expectedWorktreeStatus
                ) {
                    throw new Error(
                        `RunWield could not synchronize the execution copy of Plan "${planName}". ` +
                            `Your Plan and worktree were preserved. Retry with \`${CLI_BIN} load-plan ${planName}\`; ` +
                            `if it still cannot start, run \`${CLI_BIN} plans doctor --repair\` and retry.`,
                    );
                }
            }
            return {
                planName,
                worktreeId: workflow.worktreeId,
                worktreeBranch: workflow.worktreeBranch,
                worktreeBaseBranch: workflow.worktreeBaseBranch,
                baselineTree: workflow.baselineTree,
                planRevision: (await checkoutPlanDocuments.open(workflow.executionCwd).load(planName))?.revision,
            };
        },
    });
    if (transition.status !== "committed") {
        throw new Error(transition.message || `Execution preparation did not commit for ${planName}.`);
    }
    const activeWorkflow = transition.value;
    await workflowExecutionSetup.complete(activeWorkflow.executionCwd);
    hostedSession?.setActiveExecutionWorkflow(activeWorkflow);
    return activeWorkflow;
}
