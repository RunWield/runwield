import {
    AcceptedPlanReviewSupersededError,
    checkoutPlanApproval,
    type PlanReviewOperationReference,
} from "@runwield/plans/checkout-plan-review";
import { checkoutWorkflowPreparation } from "@runwield/plans/checkout-workflow-preparation";
import { ensurePlanIdentity } from "@runwield/plans/checkout-plan-identity";
import { workflowExecutionPreferences } from "./execution-preferences.ts";

import { checkoutPlanUpdates } from "@runwield/plans/checkout-plan-updates";
import { checkoutPlanLocations } from "@runwield/plans/checkout-plan-locations";
import { checkoutPlanDocuments } from "@runwield/plans/checkout-plan-documents";

import { projects } from "@runwield/projects";

import { checkoutPlanAccess } from "@runwield/plans/checkout-access";

import type { PlanAccess } from "@runwield/plans/checkout-access";
import type { PlanFrontMatter } from "@runwield/plans";
import type { PlanStatus } from "@runwield/plans/lifecycle";
import type { ActiveExecutionWorkflow } from "./state.ts";
import type { ExecutionPreparationHost } from "./host-contract.ts";

import { prepareWorktreeRegistry } from "@runwield/plans/checkout-worktree-registry";

import { workflowExecutionSetup } from "./execution-setup.ts";
import { isMissingExecutableError, captureForegroundProcess } from "@runwield/resources/process";
import { CLI_BIN } from "@runwield/resources/cli-name";
import { readExecutionPlanSource } from "./execution-plan-source.ts";

import { effectiveDeliveryBranch } from "./publication.ts";
import {
    defaultPlanBranchName,
    ensurePlanBranch,
    isStandalonePlannedChange,
    shouldAdoptPlanBranch,
} from "./plan-branch.ts";
import { checkoutEpicBranches } from "@runwield/plans/checkout-epic-branches";
import { probeGitRepository } from "@runwield/project-runtime/git-probe";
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
import {
    checkoutExecutionDocuments,
    type LoadedCanonicalExecutionPlanSource,
} from "@runwield/plans/checkout-execution-documents";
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
import { workflowMetrics } from "./metrics.ts";
import { runExecutionPreparationTransition } from "@runwield/plans/checkout-transitions";
import { transitionRecovery } from "@runwield/plans/transition-recovery";
import { executionRoles } from "./execution-roles.ts";
import { ensureRunWieldOwnedGitignoreBlock } from "@runwield/project-runtime/owned-paths";
import { checkoutPlanning } from "@runwield/plans/checkout-planning";

function normalizeExecutionTargetBranch(value: string | undefined) {
    if (typeof value !== "string") return undefined;
    const target = value.trim();
    return target && target !== "HEAD" ? target : undefined;
}

async function addRunWieldOwnedGitignoreBlock(projectRoot: string, host?: ExecutionPreparationHost) {
    const reconciliation = await ensureRunWieldOwnedGitignoreBlock(projectRoot);
    for (const warning of reconciliation.warnings) {
        host?.emitStatus(warning.message, "warning");
    }
}

async function runCymbalIndexForExecutionWorktree(host: ExecutionPreparationHost | undefined, worktreePath: string) {
    emitIndexingExecutionWorktree(host);
    let output;
    try {
        output = await captureForegroundProcess("cymbal", { args: ["index", "."], cwd: worktreePath });
    } catch (error) {
        if (error instanceof Error && isMissingExecutableError(error)) {
            emitExecutionWorktreeIndexWarning(host, "the cymbal executable was not found.");
            return;
        }
        throw error;
    }
    if (output.code === 0) return;
    const decoder = new TextDecoder();
    const stderr = decoder.decode(output.stderr).trim();
    const stdout = decoder.decode(output.stdout).trim();
    emitExecutionWorktreeIndexWarning(host, stderr || stdout || `cymbal exited with code ${output.code}.`);
}

const NON_GIT_EXECUTION_CANCELED =
    "Plan execution canceled because Git is not available and in-place execution was not approved.";

async function confirmNonGitFeaturePlanExecution(
    host: ExecutionPreparationHost | undefined,
    projectRoot: string,
): Promise<boolean> {
    if (!host) throw new TypeError("Starting a non-Git Plan without saved consent requires an interactive host.");
    const response = await host.requestInteraction({
        type: "select",
        prompt: "Git is not available for this project. RunWield recommends using Git so Plan execution can run in an isolated Worktree with diff-based review and merge-back. Proceeding will modify the current files directly and skip Git-only isolation/recovery.",
        options: [
            { value: "proceed", label: "Proceed in current files and remember for planned Plan work" },
            { value: "cancel", label: "Cancel execution" },
        ],
    });
    if (response.outcome !== "selected" || response.value !== "proceed") return false;
    workflowExecutionPreferences.rememberNonGitConsent(projectRoot, "featurePlan");
    return true;
}

/**
 * @param {string | undefined} reusableBaseBranch
 * @param {string | undefined} targetBranch
 */
function assertReusableWorktreeTargetMatches(reusableBaseBranch: string | undefined, targetBranch: string | undefined) {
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

async function materializeEpicPlanFamily(
    projectRoot: string,
    executionCwd: string,
    planName: string,
    planAttrs: PlanFrontMatter,
    existingOnly = false,
) {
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
        source?.attrs.status === "ready_for_work"
            ? entries.find(
                  (entry) =>
                      entry.planId === source.attrs.planId &&
                      entry.status === "active" &&
                      !entry.executionBaselineTree &&
                      records.some((record) => {
                          if (record.operation !== "execution_preparation" || record.planName !== planName)
                              return false;
                          const before = record.beforeFacts?.plan;
                          if (before?.revision !== source.revision || before?.status !== "ready_for_work") return false;
                          const effects = record.completedEffects || [];
                          if (
                              effects.some(
                                  (effect) =>
                                      !["git_worktree_created", "worktree_registry_settled"].includes(effect.effect),
                              )
                          )
                              return false;
                          return (
                              effects.some(
                                  (effect) =>
                                      entry.id === effect.proof?.worktreeId && entry.path === effect.proof?.path,
                              ) ||
                              (!effects.length &&
                                  record.beforeFacts?.worktreeRegistry?.some(
                                      (worktree) => worktree.id === entry.id && !worktree.entry,
                                  ))
                          );
                      }),
              )
            : undefined;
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
    triageMeta?: Partial<PlanFrontMatter>;
    currentStatus?: PlanStatus;
    cwd?: string;
    existingExecution?: ActiveExecutionWorkflow | null;
    host?: ExecutionPreparationHost;
    collaborationStyle?: "autonomous" | "pair";
    collaborationRecommendation?: "autonomous" | "pair";
    now?: () => number;
}

/** Prepare execution through the shared policy with either a Session or durable carrier inputs.
 * @param {ExecutionStartOptions} opts
 * @returns {Promise<ActiveExecutionWorkflow>}
 */
export async function startActiveExecutionWorkflow(options: ExecutionStartOptions): Promise<ActiveExecutionWorkflow> {
    options.host?.assertLive();
    const cwd = options.cwd || options.host?.cwd;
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
        const gitProbe = await probeGitRepository(projectRoot);
        if (
            !gitProbe.ok &&
            !workflowExecutionPreferences.hasNonGitConsent(projectRoot, "featurePlan") &&
            !(await confirmNonGitFeaturePlanExecution(options.host, projectRoot))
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
    return await checkoutPlanAccess.withExecution(
        cwd,
        options.planName,
        () =>
            checkoutWorkflowPreparation.withExecutionAdmission(cwd, options.planName, () =>
                startActiveExecutionWorkflowInScope(options),
            ),
        options.expectedPlanId,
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
    host,
    cwd = host?.cwd,
    existingExecution = host?.getActiveWorkflow(),
    collaborationStyle = "autonomous",
    collaborationRecommendation = "autonomous",
    now = Date.now,
}: ExecutionStartOptions): Promise<ActiveExecutionWorkflow> {
    host?.assertLive();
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
    const planIdentity =
        typeof triageMeta.planId === "string" && triageMeta.planId
            ? { id: triageMeta.planId }
            : await ensurePlanIdentity(sourceLocation.documentRoot, planName);
    const stablePlanId = "planId" in planIdentity ? planIdentity.planId : planIdentity.id;
    const effectiveTriageMeta = { ...triageMeta, planId: stablePlanId };
    host?.setWorkflowContext({ planName, triageMeta: effectiveTriageMeta });
    const recordExecutionAssociation = (reviewAttemptId?: string) =>
        host?.recordPlanAssociation({
            planId: stablePlanId,
            planName,
            purpose: "execution",
            reviewOperationId,
            reviewAttemptId,
        });
    if (!reviewOperationId) recordExecutionAssociation();
    let executionAgent = executionRoles.planPolicyOwner(effectiveTriageMeta);
    const collaborationState = {
        collaborationStyle,
        collaborationRecommendation,
        pairCheckpointCount: 0,
    };
    emitPreparingExecutionTarget(host);
    const gitProbe = await probeGitRepository(projectRoot);
    if (!gitProbe.ok) {
        if (
            !workflowExecutionPreferences.hasNonGitConsent(projectRoot, "featurePlan") &&
            (sequenceReview || !(await confirmNonGitFeaturePlanExecution(host, projectRoot)))
        ) {
            throw new Error(NON_GIT_EXECUTION_CANCELED);
        }
        emitPreparingInPlaceExecution(host);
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
            if (canonicalPlan.attrs.status === "ready_for_work") emitUpdatingPlanStatusToInProgress(host);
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
            await workflowMetrics.recording.record(
                {
                    category: "execution",
                    event: "non_git_in_place_execution_started",
                    planName,
                    details: { gitState: gitProbe.state },
                },
                projectRoot,
            );
            await workflowExecutionSetup.complete(activeWorkflow.executionCwd);
            host?.setActiveWorkflow(activeWorkflow);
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
                    executionMode: "non_git_in_place" as const,
                    nonGitInPlace: true,
                    ...(inPlaceAttemptId && { inPlaceAttemptId }),
                    ...(await checkoutPlanAccess.captureExecutionContext(planName)),
                };
                if (needsExecutionStartedEvent) {
                    emitUpdatingPlanStatusToInProgress(host);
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
                await workflowMetrics.recording.record(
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
        host?.setActiveWorkflow(activeWorkflow);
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
    const activeReusable = await findReusableCheckoutWorktree({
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
        const recordedTarget = deliveryBranch || recordedImplicitLanding;
        const requestedTarget = recordedTarget
            ? await resolveTargetBranchName(projectRoot, recordedTarget)
            : await resolveCurrentCheckoutBranch(projectRoot);
        assertReusableWorktreeTargetMatches(reusable.baseBranch, requestedTarget);
    }
    const reusablePlanSource = reusable ? await checkoutExecutionDocuments.inspect(reusable.path, planName) : null;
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
        reusablePlanSource && planAuthorityRoot === reusable?.path
            ? reusablePlanSource
            : await checkoutExecutionDocuments.inspect(planAuthorityRoot, planName);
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
        host?.setWorkflowContext({ planName, triageMeta: effectiveTriageMeta });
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
        if (target)
            assertReusableWorktreeTargetMatches(
                reusable.baseBranch,
                await resolveTargetBranchName(projectRoot, target),
            );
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
        ? normalizeExecutionTargetBranch(reusable.baseBranch) || (await resolveCurrentCheckoutBranch(projectRoot))
        : adoptPlanBranch
          ? defaultPlanBranchName(planName)
          : deliveryBranch || (await resolveCurrentCheckoutBranch(projectRoot));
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
    if (!authorityStatus) throw new Error(`Plan ${planName} has no recorded lifecycle status.`);
    const reusableBaseRef = reusable && (reusable.baseCommit || reusable.baseTree);
    const reusableHasExecutionChanges =
        reusable &&
        reusableBaseRef &&
        (await hasExecutionChangesSince({
            worktreePath: reusable.path,
            baseRef: reusableBaseRef,
            includeWorkingTree: true,
        }));
    const reusableHasPreparationCheckpoint =
        reusable &&
        reusableBaseRef &&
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
    let lockedCanonicalPlanSource: LoadedCanonicalExecutionPlanSource | undefined;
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
            let canonicalPlanSource = await readExecutionPlanSource(planAuthorityRoot, planName, {
                snapshot: beforePlan,
                retainedApproval:
                    expectedRevision && !checkoutPlanAccess.hasCanonicalAccess()
                        ? { revision: expectedRevision, planId: expectedPlanId }
                        : undefined,
            });
            if (!checkoutPlanAccess.hasCanonicalAccess() && !reusable && standalone) {
                if (!beforePlan) throw new Error(`Plan not found: ${planName}`);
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
                // The checked definition write replaced the original snapshot under this lock.
                canonicalPlanSource = await readExecutionPlanSource(planAuthorityRoot, planName, {
                    snapshot: null,
                    missingMessage: `Cannot reload recorded delivery branch for ${planName}.`,
                });
            }
            lockedCanonicalPlanSource = canonicalPlanSource;
            const reusedWorktree = Boolean(reusable);
            let preparationCommit: string | undefined;
            let worktree;
            if (reusable) {
                const attached = await attempt.inspectGit();
                if (attached.kind !== "attached") {
                    throw new Error(
                        attached.kind === "unattached" ? attached.reason : "The execution worktree is missing.",
                    );
                }
                worktree = reusable;
                emitReusingExecutionWorktree(host, {
                    worktreeBranch: worktree.branch,
                    baseBranch: worktree.baseBranch,
                });
                await markEffect("git_worktree_reused", {
                    worktreeId: worktree.id,
                    path: worktree.path,
                    branch: worktree.branch,
                });
            } else {
                const implicitTargetBranch = deliveryBranch || (await resolveCurrentCheckoutBranch(projectRoot));
                const targetPreparation = implicitTargetBranch
                    ? await prepareTargetBranchRef(projectRoot, implicitTargetBranch)
                    : { baseRef: "HEAD", baseBranch: "HEAD" };
                const baseRef = retainedIndependentChild
                    ? await checkoutExecutionDocuments.resolveIndependentBase(
                          projectRoot,
                          planName,
                          stablePlanId,
                          targetPreparation.baseRef,
                      )
                    : targetPreparation.baseRef;
                emitCreatingExecutionWorktree(host, targetPreparation.baseBranch || targetPreparation.baseRef);
                host?.assertLive();
                await addRunWieldOwnedGitignoreBlock(projectRoot, host);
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
                await addRunWieldOwnedGitignoreBlock(worktree.path, host);
                emitCreatedExecutionWorktree(host, {
                    worktreeBranch: worktree.branch,
                    baseBranch: worktree.baseBranch || worktree.baseRef,
                });
                await runCymbalIndexForExecutionWorktree(host, worktree.path);
                await markEffect("worktree_registry_settled", {
                    worktreeId: worktree.id,
                    path: worktree.path,
                    branch: worktree.branch,
                    status: worktree.status,
                });
            }
            if (reusable) await addRunWieldOwnedGitignoreBlock(worktree.path, host);
            const worktreeBaseBranch = worktree.baseBranch === "HEAD" ? undefined : worktree.baseBranch;
            emitMaterializingPlanInExecutionWorktree(host);
            const planFile = checkoutPlanAccess.hasCanonicalAccess()
                ? { kind: "present" as const, relativePath: undefined }
                : await checkoutExecutionDocuments.materialize({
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
            if (planFile.kind === "restored") emitRestoredPlanInExecutionWorktree(host);
            if (planFile.kind === "reconciled") emitReconciledPlanInExecutionWorktree(host);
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
            let relatedPlanPaths: string[] = [];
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
            const materializedPlanPaths = planFile.relativePath
                ? [planFile.relativePath, ...relatedPlanPaths]
                : relatedPlanPaths;
            if (needsPreparationCheckpoint) {
                await workflowExecutionSetup.prepare(worktree.path, {
                    materializedPlanPaths,
                    interaction: host?.setupInteraction,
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
                    : await captureWorktreeTree(worktree.path, materializedPlanPaths));
            const workflow = {
                planName,
                triageMeta: effectiveTriageMeta,
                executionAgent,
                executionStarted: false,
                ...collaborationState,
                ...(await checkoutPlanAccess.captureExecutionContext(planName)),
                executionMode: "worktree" as const,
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
                emitUpdatingPlanStatusToInProgress(host);
                if (planFile.relativePath)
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
            await workflowMetrics.recording.record(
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
    host?.setActiveWorkflow(activeWorkflow);
    return activeWorkflow;
}
