import { realpath } from "node:fs/promises";
import { checkoutWorkflowPreparation } from "./checkout-workflow-preparation.ts";
import { checkoutPlanLocations } from "./checkout-plan-locations.ts";
import type { LoadedPlan } from "./project-plan-catalog.ts";
import { checkoutPlanDocuments } from "./checkout-plan-documents.ts";
import { AUTHORITY_ONLY_LIFECYCLE_DECISIONS } from "./lifecycle.ts";
import { currentPackageProject, currentPackageSelection } from "./project-workflow-scope.ts";
import { projectPlanFiles } from "./project-plan-files.ts";
import { samePackagePublicationReference } from "./publication-copies.ts";
import { isGitRepository } from "@runwield/project-runtime/git-probe";
import { projects, type ProjectStoreIdentity } from "@runwield/projects";
import { packageWorkflowLocks } from "./lifecycle-metadata.ts";
import { plans, type PlanFrontMatter, type PlanId } from "./index.ts";
import { packageWorkflowRevision } from "./package-storage.ts";
import { PlanAccessMismatchError, StalePlanWriteError } from "./store-errors.ts";
import type { RetainedExecutionDocument } from "./retained-execution.ts";
import {
    buildStalePlanStatusMessage,
    type PlanEvent,
    type PlanStatus,
    type PlanEventDetails,
    type ProjectPlanLifecycleResult,
} from "./lifecycle.ts";
import { checkoutPlanAccess, type PlanAccess } from "./checkout-access.ts";

import { selectedPackage, commitPackageWorkflowMetadata, updatePackageWorkflowMetadata } from "./lifecycle-metadata.ts";

import { getPlanDocumentRoot } from "./checkout-plan-read.ts";
import {
    prepareControllerMetadata,
    updatePlanFrontMatter,
    updateRetainedPlanFrontMatter,
} from "./checkout-plan-writes.ts";
import {
    isPlannedChangeClassification,
    isProjectPlan,
    getDeclaredPlanStatus,
    isPlanDependencySatisfiedStatus,
    normalizeDeliveryEvidence,
    normalizeExecutionMode,
    parsePlanFrontMatter,
} from "./format.ts";
import { SHARED_PLAN_LOCK_REPAIR, SharedPlanLockError } from "./collaboration-lock.ts";
import { runPlanLifecycleEventTransition, type TransitionFailure } from "./checkout-transitions.ts";
import { type TransitionResource } from "./checkout-locks.ts";
import { hasRetainedCheckoutSource } from "./retained-checkout.ts";
import { findCompletionSiblings, prepareCompletionSiblings } from "./checkout-completion-family.ts";

export interface RecordPlanEventRequest {
    cwd: string;
    planName: string;
    event: PlanEvent;
    currentStatus?: PlanStatus;
    details?: PlanEventDetails;
    expectedRevision?: string;
    requireExactRevision?: boolean;
    expectedPlanId?: string;
    packageSelection?: PlanAccess;
}
interface RetainedProjectEventSource {
    owner: ProjectStoreIdentity;
    document: RetainedExecutionDocument;
}
interface ParentCompletion extends Omit<RecordPlanEventRequest, "currentStatus"> {
    updatedAttrs: PlanFrontMatter;
}
interface PlanEventCommit {
    attrs: PlanFrontMatter;
    lifecycle?: ProjectPlanLifecycleResult;
}
interface AppliedEvent extends PlanEventCommit {
    details: PlanEventDetails;
}
interface CompletionChild {
    name: string;
    revision: string | undefined;
    attrs: PlanFrontMatter;
}
export interface StageValidationRequest {
    projectRoot: string;
    executionCwd: string;
    planName: string;
    details?: PlanEventDetails;
}
export interface ValidationPassedStagingResult {
    attrs: PlanFrontMatter;
    planPaths: string[];
}
export class PlanLifecycleTransitionError extends Error {
    readonly transition: TransitionFailure;
    readonly status: TransitionFailure["status"];
    readonly recoveryActions: TransitionFailure["recoveryActions"];
    constructor(transition: TransitionFailure, message?: string) {
        super(message || transition.message || `Plan Lifecycle transition ${transition.operation} did not commit.`);
        this.name = "PlanLifecycleTransitionError";
        this.transition = transition;
        this.status = transition.status;
        this.recoveryActions = transition.recoveryActions || [];
    }
}
/** @param {import('@runwield/plans').PlanFrontMatter} attrs */
function hasModeAppropriateDeliveryEvidence(attrs: PlanFrontMatter) {
    if (!isPlannedChangeClassification(attrs.classification)) return true;
    const executionMode = normalizeExecutionMode(attrs.executionMode);
    const deliveryEvidence = normalizeDeliveryEvidence(attrs.deliveryEvidence);
    if (!executionMode || !deliveryEvidence) return false;
    if (executionMode === "worktree") return deliveryEvidence.mode === "worktree_merge";
    if (executionMode === "non_git_in_place") return deliveryEvidence.mode === "non_git_in_place";
    return false;
}

/** Keep Git-backed package Epics eligible for integration before the default branch exists. */
async function requiresEpicIntegration(cwd: string, attrs: Partial<PlanFrontMatter>): Promise<boolean> {
    if (attrs.type === "sequence") return false;
    if (attrs.targetBranch?.trim()) return true;
    return Boolean(currentPackageSelection() && (await isGitRepository(cwd)));
}

/**
 * @param {Object} opts
 * @param {string} opts.cwd
 * @param {string} opts.planName
 * @param {PlanEvent} opts.event
 * @param {import('@runwield/plans').PlanFrontMatter} opts.updatedAttrs
 * @param {PlanEventDetails} [opts.details]
 * @returns {Promise<void>}
 */
async function advanceParentEpicWhenAllChildrenVerified({
    cwd,
    planName,
    event,
    updatedAttrs,
    details = {},
}: ParentCompletion): Promise<void> {
    if (event !== "validation_passed" && event !== "manual_user_verified") return;
    if (isProjectPlan(updatedAttrs)) return;

    const parentPlanName = typeof updatedAttrs.parentPlan === "string" ? updatedAttrs.parentPlan : "";
    if (!parentPlanName) return;

    const parent = await checkoutPlanDocuments.open(cwd).load(parentPlanName);
    if (!parent || !isProjectPlan(parent.attrs)) return;
    if (isPlanDependencySatisfiedStatus(parent.attrs.status)) return;
    if (parent.attrs.status !== "ready_for_work") return;
    if (await requiresEpicIntegration(cwd, parent.attrs)) return;

    const children = await findCompletionSiblings(cwd, parentPlanName);
    if (!children.length) return;
    if (
        children.some(
            (child) =>
                !isPlanDependencySatisfiedStatus(child.attrs.status) ||
                (child.attrs.status === "verified" && !hasModeAppropriateDeliveryEvidence(child.attrs)),
        )
    )
        return;

    await recordPlanEvent({
        cwd,
        planName: parentPlanName,
        event: "epic_done_enough",
        currentStatus: "ready_for_work",
        details: {
            triageMeta: parent.attrs,
            epicDoneEnoughSummary: `All ${children.length} child plans are completed after ${planName}.`,
            now: details.now,
        },
    });
}

async function packageEventWorkflow(planName: string, event: PlanEvent) {
    const owner = currentPackageProject();
    if (!owner) throw new Error("Package lifecycle requires an admitted Plan owner.");
    return await projectPlanFiles.forOwner(owner).prepareLifecycleEvidence(planName, currentPackageSelection(), event);
}

function isAuthorityOnlyLifecycleDecision(event: string) {
    return AUTHORITY_ONLY_LIFECYCLE_DECISIONS.some((allowed) => allowed === event);
}
export async function recordPlanEvent(request: RecordPlanEventRequest): Promise<PlanFrontMatter> {
    return (await recordPlanEventCommit(request)).attrs;
}

export async function recordProjectPlanEvent(
    request: RecordPlanEventRequest & { expectedPlanId: PlanId },
    retainedSource?: RetainedProjectEventSource,
): Promise<ProjectPlanLifecycleResult> {
    const { lifecycle } = await recordPlanEventCommit(request, request.expectedPlanId, retainedSource);
    if (!lifecycle) throw new Error("Lifecycle event did not return its committed Plan revision.");
    return lifecycle;
}

async function recordPlanEventCommit(
    {
        cwd,
        planName,
        event,
        currentStatus,
        details = {},
        expectedRevision,
        requireExactRevision,
        expectedPlanId,
        packageSelection,
    }: RecordPlanEventRequest,
    resultPlanId?: PlanId,
    retainedSource?: RetainedProjectEventSource,
): Promise<PlanEventCommit> {
    const commit = async (attrs: PlanFrontMatter): Promise<PlanEventCommit> => {
        if (resultPlanId === undefined) return { attrs };
        const saved = await selectedPackage({ planId: resultPlanId });
        return { attrs, lifecycle: { planId: resultPlanId, revision: packageWorkflowRevision(saved) } };
    };

    const retained = hasRetainedCheckoutSource(cwd);
    if (expectedPlanId && !retained && !packageSelection && !currentPackageSelection())
        return await checkoutPlanAccess.withWorkflow(
            cwd,
            planName,
            () =>
                recordPlanEventCommit(
                    {
                        cwd,
                        planName,
                        event,
                        currentStatus,
                        details,
                        expectedRevision,
                        requireExactRevision,
                        expectedPlanId,
                    },
                    resultPlanId,
                    retainedSource,
                ),
            expectedPlanId,
        );
    if (!packageSelection && !currentPackageSelection())
        packageSelection = await checkoutPlanAccess.select(cwd, planName);
    if (packageSelection)
        return await checkoutPlanAccess.withAccess(
            cwd,
            packageSelection,
            () =>
                recordPlanEventCommit(
                    {
                        cwd,
                        planName,
                        event,
                        currentStatus,
                        details,
                        expectedRevision,
                        requireExactRevision,
                        expectedPlanId,
                    },
                    resultPlanId,
                    retainedSource,
                ),
            planName,
        );
    if (retainedSource && !retained) throw new PlanAccessMismatchError("The retained Plan lifecycle source changed.");
    if (expectedPlanId !== undefined && !retained && currentPackageSelection()?.planId !== expectedPlanId)
        throw new Error("Lifecycle event source changed Plan ID.");
    if (projects.home.current()) {
        if (
            !isAuthorityOnlyLifecycleDecision(event) &&
            ![
                "review_approved",
                "review_feedback",
                "hold_reset_to_draft",
                "readiness_passed",
                "epic_readiness_passed",
            ].includes(event)
        )
            throw new Error("This lifecycle event requires execution-host evidence.");
        return await packageWorkflowLocks([planName], async () => {
            const before = await checkoutPlanDocuments.open(cwd).load(planName);
            if (!before) throw new Error("Plan is unavailable.");
            if (expectedRevision && before.revision !== expectedRevision)
                throw new StalePlanWriteError(expectedRevision, before.revision);
            if (currentStatus && before.attrs.status !== currentStatus) throw new Error("Plan status changed.");
            const updates = plans.lifecycle.changesFor(event, before.attrs.status, {
                ...details,
                triageMeta: before.attrs,
            });
            const workflow = await packageEventWorkflow(planName, event);
            if (resultPlanId) {
                const revision = await commitPackageWorkflowMetadata(
                    planName,
                    updates,
                    before.revision,
                    workflow,
                    event === "review_approved" ? "approved" : undefined,
                );
                return { attrs: { ...before.attrs, ...updates }, lifecycle: { planId: resultPlanId, revision } };
            }
            const attrs = await updatePackageWorkflowMetadata(
                planName,
                updates,
                before.revision,
                workflow,
                event === "review_approved" ? "approved" : undefined,
            );
            return { attrs };
        });
    }
    if (currentPackageSelection() && event === "validation_passed") {
        const selected = await selectedPackage(planName);
        const receipt = selected.metadata.workflow?.delivery;
        if (!details.pendingPublication && !receipt)
            throw new Error("Package completion requires applicable publication evidence.");
        if (receipt && !details.pendingPublication) {
            const { readPlanPackagePublication } = await import("./package-storage.ts");
            const selection = currentPackageSelection();
            if (!selection) throw new Error("Package completion requires explicit admission.");
            const retained = await readPlanPackagePublication(selection.identity, receipt.source);
            if (
                selected.metadata.workflow?.attempt ||
                selected.metadata.definition.status !== "verified" ||
                !samePackagePublicationReference(selected.metadata.workflow?.publication, receipt.source) ||
                receipt.validatedCommit !== retained.validatedCommit ||
                receipt.targetBranch !== retained.targetBranch
            )
                throw new Error("A historical package receipt cannot complete another execution.");
        }
    }
    // An imported live attempt already has a verified checkout, identity and registry entry.
    // Its controller must prepare against the caller's observed generation inside the transaction.
    if (!retainedSource) await checkoutWorkflowPreparation.prepareWorkflow(cwd, planName);
    // The caller's project root locates the controller, not necessarily the Plan.
    // Resolve once before the transaction, then keep that document locked even
    // if the event retires its execution attempt.
    const reopenedReview =
        retained && event === "review_reopened" && expectedPlanId && expectedRevision
            ? await checkoutPlanLocations.inspect(cwd, planName)
            : undefined;
    // Group review can reopen a child from its registered parent's checkout.
    const groupReopen =
        reopenedReview?.parentDocument &&
        reopenedReview.planningNotStarted &&
        (await realpath(reopenedReview.documentRoot)) === (await realpath(cwd))
            ? reopenedReview
            : undefined;
    const location = groupReopen ?? (await checkoutPlanLocations.resolve(cwd, planName));
    if (expectedPlanId !== undefined && location.plan?.attrs.planId !== expectedPlanId)
        throw new Error("Lifecycle event source changed Plan ID.");
    cwd = location.documentRoot;

    async function prepareRetainedProjectDocument(beforePlan: LoadedPlan): Promise<LoadedPlan> {
        if (!retainedSource || !resultPlanId) return beforePlan;
        const { owner, document } = retainedSource;
        const { retained } = await projectPlanFiles.forOwner(owner).selectLifecycleSource(resultPlanId);
        if (!retained?.checkout || beforePlan.path !== document.path || retained.path !== document.path)
            throw new PlanAccessMismatchError("The retained Plan lifecycle source changed.");

        // The transaction has already checked the document against the original bytes.
        // Use its accepted body revision here while keeping the original source and controller.
        const controllerRevision = document.controllerRevision ?? 0;
        const expected = document.projectRevisionFor(beforePlan.revision, controllerRevision);
        if (retained.projectRevision !== expected || (beforePlan.controllerRevision ?? 0) !== controllerRevision)
            throw new StalePlanWriteError(document.projectRevision, retained.projectRevision);
        const raw = parsePlanFrontMatter(beforePlan.markdown).attrs;
        const prepared = await prepareControllerMetadata(beforePlan.path, raw, controllerRevision);
        return { ...beforePlan, ...prepared };
    }

    async function commitRetainedEvent(
        beforePlan: LoadedPlan,
        updates: Partial<PlanFrontMatter>,
        recoveryAttrs: Partial<PlanFrontMatter>,
    ): Promise<PlanEventCommit> {
        const { attrs, revision, controllerRevision } = await updateRetainedPlanFrontMatter(
            cwd,
            planName,
            updates,
            recoveryAttrs,
            {
                expectedRevision: beforePlan.revision,
                expectedPlanId,
                expectedControllerRevision: retainedSource ? beforePlan.controllerRevision : undefined,
            },
        );
        if (!resultPlanId) return { attrs };
        const committedRevision = retainedSource?.document.projectRevisionFor(revision, controllerRevision) ?? revision;
        return { attrs, lifecycle: { planId: resultPlanId, revision: committedRevision } };
    }

    const applyChildEvent = async (beforePlan: LoadedPlan | null): Promise<AppliedEvent> => {
        if (!beforePlan) throw new Error(`Plan not found: ${planName}`);
        if (expectedPlanId && beforePlan.attrs.planId !== expectedPlanId)
            throw new Error("Lifecycle event source changed Plan ID.");
        if ((requireExactRevision || groupReopen) && expectedRevision && beforePlan.revision !== expectedRevision) {
            throw new StalePlanWriteError(expectedRevision, beforePlan.revision);
        }
        if (groupReopen) {
            const registered = await checkoutPlanLocations.inspect(cwd, planName);
            if (!registered.parentDocument || registered.documentRoot !== groupReopen.documentRoot)
                throw new Error("The Sequence child no longer belongs to its registered review checkout.");
        }
        if (retainedSource) beforePlan = await prepareRetainedProjectDocument(beforePlan);
        const canonicalStatus = beforePlan.attrs.status;
        if (currentStatus && currentStatus !== canonicalStatus) {
            throw new Error(buildStalePlanStatusMessage(planName, currentStatus, canonicalStatus));
        }
        const canonicalDetails = {
            ...details,
            // Authority-sensitive lifecycle facts (status, classification,
            // hierarchy, identity, worktree attempt, target ref) come from the
            // canonical Plan bytes read under the Plan lock. Caller metadata may
            // carry auxiliary fields such as timestamps or reports, but must not
            // override locked Plan front matter.
            triageMeta: { ...(details.triageMeta || {}), ...beforePlan.attrs },
        };
        const updates = plans.lifecycle.changesFor(event, canonicalStatus, canonicalDetails);
        if (currentPackageSelection()) {
            const workflow = await packageEventWorkflow(planName, event);
            const integration = event === "epic_publication_confirmed" ? workflow.integration : undefined;
            const integrated = integration?.inputs.find((input) => input.planId === beforePlan.attrs.planId);
            if (integration && !integrated) throw new Error("Epic integration evidence omits its Plan input.");
            const attrs = await updatePackageWorkflowMetadata(
                planName,
                updates,
                beforePlan.revision,
                workflow,
                event === "review_approved" ? "approved" : integrated ? { delivered: integrated } : undefined,
            );
            return { ...(await commit(attrs)), details: canonicalDetails };
        }
        if (event === "review_approved") updates.retainedReviewApprovalId = crypto.randomUUID();
        return {
            ...(await commitRetainedEvent(beforePlan, updates, canonicalDetails.triageMeta)),
            details: canonicalDetails,
        };
    };
    const run = async () => {
        const transition = await runPlanLifecycleEventTransition({
            projectRoot: cwd,
            planName,
            event,
            expectedRevision,
            record: async ({ beforePlan }) => await applyChildEvent(beforePlan),
        });
        if (transition.status !== "committed") {
            throw new PlanLifecycleTransitionError(
                transition,
                transition.message || `Plan Lifecycle transition ${event} did not commit for ${planName}.`,
            );
        }
        const value = transition.value;
        await advanceParentEpicWhenAllChildrenVerified({
            cwd,
            planName,
            event,
            updatedAttrs: value.attrs,
            details: value.details,
        });
        return value;
    };
    try {
        if (event === "validation_passed" || event === "manual_user_verified") {
            const preflightPlan = await checkoutPlanDocuments.open(cwd).load(planName);
            const parentPlanName =
                preflightPlan &&
                !isProjectPlan(preflightPlan.attrs) &&
                typeof preflightPlan.attrs.parentPlan === "string"
                    ? preflightPlan.attrs.parentPlan
                    : "";
            if (parentPlanName) await checkoutWorkflowPreparation.prepareWorkflow(cwd, parentPlanName);
            const siblings = parentPlanName
                ? await prepareCompletionSiblings(cwd, parentPlanName, retainedSource ? planName : undefined)
                : [];
            const siblingPaths = new Map(siblings.map((child) => [child.name, child.path]));
            const resources: TransitionResource[] = [
                { kind: "catalog", root: location.registryRoot },
                { kind: "plan", id: planName },
                ...(parentPlanName ? [{ kind: "plan" as const, id: parentPlanName }] : []),
                ...siblings
                    .filter((child) => child.name !== planName && !child.path.includes(":docs/plans/"))
                    .map((child) => ({
                        kind: "plan" as const,
                        id: child.name,
                        root: currentPackageSelection() ? cwd : getPlanDocumentRoot(child.path),
                    })),
            ];
            const transition = await runPlanLifecycleEventTransition({
                projectRoot: cwd,
                planName,
                event,
                resources,
                expectedRevision,
                record: async ({ beforePlan }) => {
                    if (!beforePlan) throw new Error(`Plan not found: ${planName}`);
                    if (retainedSource) beforePlan = await prepareRetainedProjectDocument(beforePlan);
                    const canonicalStatus = beforePlan.attrs.status;
                    if (currentStatus && currentStatus !== canonicalStatus) {
                        throw new Error(buildStalePlanStatusMessage(planName, currentStatus, canonicalStatus));
                    }
                    const canonicalDetails = {
                        ...details,
                        triageMeta: { ...(details.triageMeta || {}), ...beforePlan.attrs },
                    };
                    const childUpdates = plans.lifecycle.changesFor(event, canonicalStatus, canonicalDetails);
                    const childParentPlanName =
                        typeof beforePlan.attrs.parentPlan === "string" ? beforePlan.attrs.parentPlan : "";
                    if (childParentPlanName !== parentPlanName) {
                        throw new Error(`Plan hierarchy changed while applying ${event} for ${planName}.`);
                    }

                    let childrenBeforeWrite: CompletionChild[] = [];
                    let lockedParent: LoadedPlan | null = null;
                    let parentUpdates: Partial<PlanFrontMatter> | null = null;
                    if (parentPlanName && !isProjectPlan(beforePlan.attrs)) {
                        const lockedSiblings = await findCompletionSiblings(cwd, parentPlanName);
                        if (
                            lockedSiblings.length !== siblings.length ||
                            lockedSiblings.some((child) => siblingPaths.get(child.name) !== child.path)
                        ) {
                            throw new Error(`Child Plan set changed while applying ${event} for ${planName}.`);
                        }
                        lockedParent = await checkoutPlanDocuments.open(cwd).load(parentPlanName);
                        childrenBeforeWrite = await Promise.all(
                            lockedSiblings.map(async (child) => {
                                if (child.name === planName) {
                                    return { name: planName, revision: beforePlan.revision, attrs: beforePlan.attrs };
                                }
                                // A target-branch snapshot has no editable document or local Plan lock.
                                if (child.path.includes(":docs/plans/")) {
                                    return { name: child.name, revision: undefined, attrs: child.attrs };
                                }
                                const lockedChild = await checkoutPlanDocuments
                                    .open(currentPackageSelection() ? cwd : getPlanDocumentRoot(child.path))
                                    .load(child.name);
                                if (!lockedChild) throw new Error(`Child Plan disappeared: ${child.name}`);
                                return { name: child.name, revision: lockedChild.revision, attrs: lockedChild.attrs };
                            }),
                        );
                        if (
                            lockedParent &&
                            isProjectPlan(lockedParent.attrs) &&
                            lockedParent.attrs.status === "ready_for_work" &&
                            !(await requiresEpicIntegration(location.registryRoot, lockedParent.attrs))
                        ) {
                            const projectedChildren = childrenBeforeWrite.map((child) =>
                                child.name === planName
                                    ? { ...child, attrs: { ...child.attrs, ...childUpdates } }
                                    : child,
                            );
                            const allChildrenDone =
                                projectedChildren.length > 0 &&
                                projectedChildren.every(
                                    (child) =>
                                        (isPlanDependencySatisfiedStatus(child.attrs.status) ||
                                            (details.pendingPublication &&
                                                child.name === planName &&
                                                child.attrs.status === "reviewed")) &&
                                        (child.attrs.status !== "verified" ||
                                            hasModeAppropriateDeliveryEvidence(child.attrs)),
                                );
                            if (allChildrenDone) {
                                const parentDetails = {
                                    triageMeta: lockedParent.attrs,
                                    epicDoneEnoughSummary: `All ${projectedChildren.length} child plans are completed after ${planName}.`,
                                    now: details.now,
                                };
                                parentUpdates = plans.lifecycle.changesFor(
                                    "epic_done_enough",
                                    "ready_for_work",
                                    parentDetails,
                                );
                                parentUpdates.status = details.pendingPublication ? "reviewed" : "verified";
                            }
                        }
                    }

                    let child;
                    try {
                        const options = { expectedRevision: beforePlan.revision, expectedPlanId };
                        if (retained && resultPlanId) {
                            child = await commitRetainedEvent(beforePlan, childUpdates, canonicalDetails.triageMeta);
                        } else {
                            child = await commit(
                                await updatePlanFrontMatter(
                                    cwd,
                                    planName,
                                    childUpdates,
                                    canonicalDetails.triageMeta,
                                    options,
                                ),
                            );
                        }
                        if (parentUpdates && lockedParent) {
                            await updatePlanFrontMatter(cwd, parentPlanName, parentUpdates, lockedParent.attrs, {
                                expectedRevision: lockedParent.revision,
                            });
                        }
                    } catch (error) {
                        // Do not blindly restore the child bytes after a parent-write
                        // failure. The child write is CAS-protected, but a later read
                        // of the current child revision does not prove no unmanaged
                        // editor/Git change happened after our write. Leave the
                        // semantic transition journal to drive explicit recovery.
                        throw error;
                    }
                    return { ...child, details: canonicalDetails };
                },
            });
            if (transition.status !== "committed") {
                throw new PlanLifecycleTransitionError(
                    transition,
                    transition.message || `Plan Lifecycle transition ${event} did not commit for ${planName}.`,
                );
            }
            return transition.value;
        }
        return await run();
    } catch (error) {
        if (error instanceof SharedPlanLockError) {
            throw new SharedPlanLockError(error.collaboration, {
                reason: "Lifecycle status changes must use the collaboration workflow.",
                repair: SHARED_PLAN_LOCK_REPAIR,
            });
        }
        throw error;
    }
}

/**
 * @typedef {Object} ValidationPassedStagingResult
 * @property {import('@runwield/plans').PlanFrontMatter} attrs
 * @property {string[]} planPaths
 */

/**
 * Record validation_passed in the authoritative execution-worktree Plan. A
 * previously validated copy is returned unchanged so publication retries keep
 * its original evidence and never dirty the Plan again.
 *
 * @param {Object} opts
 * @param {string} opts.projectRoot
 * @param {string} opts.executionCwd
 * @param {string} opts.planName
 * @param {PlanEventDetails} [opts.details]
 * @returns {Promise<ValidationPassedStagingResult>}
 */
export async function stageValidationPassedInExecutionWorktree({
    projectRoot: _projectRoot,
    executionCwd,
    planName,
    details = {},
}: StageValidationRequest): Promise<ValidationPassedStagingResult> {
    await checkoutWorkflowPreparation.prepareWorkflow(executionCwd, planName);
    const planPath = `docs/plans/${planName}.md`;
    const executionPlan = await checkoutPlanDocuments.open(executionCwd).load(planName);
    if (!executionPlan) throw new Error(`Plan not found in its execution worktree: ${planName}`);
    if (executionPlan.attrs.status !== "reviewed" && executionPlan.attrs.status !== "validated") {
        throw new Error(`Cannot prepare publication for ${planName} at "${executionPlan.attrs.status}".`);
    }

    const prepared =
        executionPlan.attrs.status === "reviewed" &&
        Boolean(executionPlan.attrs.validatedAt && executionPlan.attrs.deliveryEvidence);
    const attrs = prepared
        ? executionPlan.attrs
        : executionPlan.attrs.status === "reviewed"
          ? await recordPlanEvent({
                cwd: executionCwd,
                planName,
                event: "validation_passed",
                currentStatus: "reviewed",
                details: {
                    ...details,
                    triageMeta: executionPlan.attrs,
                    pendingPublication: true,
                    cleanupMergedWorktrees: false,
                    ...(getDeclaredPlanStatus(executionPlan.markdown) === "validated" && executionPlan.attrs.validatedAt
                        ? { now: () => new Date(String(executionPlan.attrs.validatedAt)) }
                        : {}),
                },
            })
          : await updatePlanFrontMatter(executionCwd, planName, { status: "reviewed" }, executionPlan.attrs, {
                expectedRevision: executionPlan.revision,
            });
    const planPaths = [planPath];
    if (attrs.parentPlan) {
        const parent = await checkoutPlanDocuments.open(executionCwd).load(attrs.parentPlan);
        if (parent?.attrs.status === "reviewed" && parent.attrs.epicCompletionMode === "done_enough") {
            planPaths.push(`docs/plans/${attrs.parentPlan}.md`);
        }
    }
    return { attrs, planPaths };
}
