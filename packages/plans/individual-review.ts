import {
    recordCommittedCheckoutTransition,
    type CommittedCheckoutTransition,
} from "@runwield/workflow-metrics-journal/checkout-transition";
import { checkoutWorkflowPreparation } from "./checkout-workflow-preparation.ts";
import { checkoutPlanLocations } from "./checkout-plan-locations.ts";
import { checkoutPlanDocuments } from "./checkout-plan-documents.ts";
import { checkoutPlanAccess, type PlanAccess } from "./checkout-access.ts";
import { recordPlanEvent } from "./checkout-lifecycle-events.ts";
import { loadPlanActionEvidence } from "./workflow-action-observations.ts";
import { resolve } from "node:path";
import { readCheckoutWorktree } from "@runwield/project-runtime/retained-worktrees";
import { withOrderedTransitionResources, type TransitionResource } from "./checkout-locks.ts";
import { readCheckoutPlan, readCheckoutPlanFile, storedCheckoutPlanPath } from "./checkout-plan-read.ts";
import { restoreOwnPlanWrite } from "./checkout-rollback.ts";
import { writeRetainedPlanMarkdown } from "./checkout-markdown.ts";
import { assertSharedPlanWriteAllowed, SharedPlanLockError } from "./collaboration-lock.ts";
import {
    pickControllerState,
    stripRuntimeFields,
    WORKTREE_CONTEXT_FIELDS,
    type WorkflowControllerState,
} from "./controller-state.ts";
import type { PlanFrontMatter } from "./document.ts";
import {
    getPlanRevisionForText,
    injectFrontMatter,
    mergeFrontMatterText,
    parsePlanFrontMatter,
    type PlanExecutionPolicy,
    type PlanTextLoaded,
    planDocumentMarkdown,
    projectPlanType,
    splitPlanMarkdownBody,
} from "./format.ts";
import {
    buildPlanEventUpdates,
    isPlanReviewableWithoutReopen,
    reopensReviewOnEdit,
    samePlanWorktreeExpectation,
    type PlanApprovalAction,
    type SharedPlanReviewDecision,
} from "./lifecycle.ts";
import { loadPackageWorkflowPlan, updatePackageWorkflowMetadata } from "./lifecycle-metadata.ts";
import {
    sameReviewControllerEvidence,
    retainedApprovalControllerEvidence,
    type IndividualReviewSource,
    type SharedPlanReviewEvidence,
} from "./live-review.ts";
import {
    captureBatchOperation,
    hasRetainedReviewCommit,
    runReceiptedOperation,
    type BatchOperationIntent,
    projectPlanReviewApproval,
    readPendingRetainedReview,
    retainPlanReviewOperationResult,
    type RetainedReviewCommit,
    type SharedPlanReviewActionResult,
} from "./operation-receipts.ts";
import type { PackageWorkflowInput } from "./package-storage.ts";
import type { LoadedPlan } from "./project-plan-catalog.ts";
import { projectPlanDocuments } from "./project-plan-documents.ts";
import { projectPlanFiles } from "./project-plan-files.ts";
import { currentPackageSelection } from "./project-workflow-scope.ts";
import { resolvePlanQuestions } from "./questions.ts";
import { reviewSourceStillMatches } from "./review-markdown.ts";
import {
    activeTransitionIds,
    compactError,
    listTransitionRecoveryRecords,
    planAction,
    planEffectsAreSettled,
    removeJournal,
    retireCommittedTransition,
    runPackagePlanReviewDecisionTransition,
    unresolvedTransitionMessage,
    withActiveTransition,
    writeJournal,
} from "./transition-journal.ts";
import { controllerStatesEqual, readControllerRecord, writeControllerState } from "./workflow-controller.ts";

export interface IndividualReviewDecisionOptions extends IndividualReviewSource {
    operationId?: string;
    decision: SharedPlanReviewDecision;
}

/** Describes how a retained individual review can resume a pending write. */
export interface RetainedReviewReplayEvidence {
    /** Require an existing pending write for this decision to proceed. */
    required: boolean;
    /** The caller refreshed the displayed source, so replay can accept a changed checkout path. */
    refreshed: boolean;
}

type ApprovedExecutionPolicy = Pick<PlanExecutionPolicy, "executionAgent" | "collaborationRecommendation">;

interface IndividualReviewDecision {
    decision: SharedPlanReviewDecision;
    approved: boolean;
    conversationTurn: boolean;
    canonicalClassification: "PROJECT" | "PLANNED_CHANGE";
    trustedWorkKind?: PlanFrontMatter["workKind"];
    approvedPolicy: ApprovedExecutionPolicy | null;
}

function readApprovedExecutionPolicy(decision: SharedPlanReviewDecision): ApprovedExecutionPolicy | null {
    const executionAgent = decision.executionAgent;
    const collaborationRecommendation = decision.collaborationRecommendation;
    if (executionAgent !== "engineer" && executionAgent !== "frontend-engineer") return null;
    if (collaborationRecommendation !== "autonomous" && collaborationRecommendation !== "pair") return null;
    return { executionAgent, collaborationRecommendation };
}

function reviewRejected(message: string): SharedPlanReviewActionResult {
    return { approved: false, feedback: message, cancellationReason: "stale_plan_review" };
}

function validatedClassification(
    classification: PlanFrontMatter["classification"] | undefined,
): "PROJECT" | "PLANNED_CHANGE" | null {
    if (classification === "PROJECT" || classification === "PLANNED_CHANGE") return classification;
    return null;
}

function approvalActionAllowed(classification: "PROJECT" | "PLANNED_CHANGE", action: PlanApprovalAction | undefined) {
    if (!action) return false;
    if (action === "later") return true;
    if (classification === "PROJECT") return action === "decompose";
    return action === "run";
}

export function reviewedPlanStateStillMatches(current: PlanFrontMatter, reviewed: PlanFrontMatter): boolean {
    return (
        current.status === reviewed.status &&
        WORKTREE_CONTEXT_FIELDS.every((field) => (current[field] ?? null) === (reviewed[field] ?? null)) &&
        sameReviewControllerEvidence(current, reviewed)
    );
}

type ObservedReviewEvidence =
    | {
          kind: "success";
          evidence: Pick<SharedPlanReviewEvidence, "planId" | "status" | "worktree"> & { planName: string };
      }
    | { kind: "recovery_required"; message: string; entryIds: string[] }
    | { kind: "refresh_required" | "invalid_action" | "activation_unavailable"; message: string };

function reviewEvidenceIssue(
    planName: string,
    previous: SharedPlanReviewEvidence,
    observed: ObservedReviewEvidence,
): SharedPlanReviewActionResult | null {
    if (observed.kind === "recovery_required") {
        return {
            approved: false,
            feedback: observed.message,
            recoveryRequired: { message: observed.message, entryIds: observed.entryIds },
        };
    }
    if (observed.kind !== "success") return reviewRejected(observed.message);
    if (observed.evidence.planName !== planName || observed.evidence.planId !== previous.planId)
        return reviewRejected("Live review Plan evidence does not match this Plan. Reload the Plan and review again.");
    if (observed.evidence.status !== previous.status)
        return reviewRejected("Plan Status changed after review opened. Reload the Plan and review again.");
    if (!samePlanWorktreeExpectation(observed.evidence.worktree, previous.worktree))
        return reviewRejected("Plan worktree evidence changed after review opened. Reload the Plan and review again.");
    return null;
}

interface ReviewLocation {
    documentRoot: string;
    plan: LoadedPlan | null;
}

/** Rebind an earlier primary display to the admitted source only if its reviewed meaning still matches. */
function selectIndividualReviewSource(
    source: IndividualReviewDecisionOptions,
    location: ReviewLocation,
    packaged: boolean,
) {
    const { plan } = location;
    if (!plan) return { source };
    if (resolve(plan.path) === resolve(source.planPath)) return { source: { ...source, cwd: location.documentRoot } };
    if (resolve(storedCheckoutPlanPath(source.cwd, source.planName)) !== resolve(source.planPath)) return { source };
    const reviewedBody = packaged ? source.planWithFrontMatter : splitPlanMarkdownBody(source.planWithFrontMatter).body;
    if (
        ((source.reviewEvidence || source.expectedControllerRevision !== undefined) &&
            !reviewedPlanStateStillMatches(plan.attrs, source.originalAttrs)) ||
        !reviewSourceStillMatches(plan, source.originalAttrs, reviewedBody)
    )
        return {
            rejection: reviewRejected(
                "Review is out of date. The Plan changed while this review was open. Reload this review, then send your decision again.",
            ),
        };
    return {
        source: {
            ...source,
            cwd: location.documentRoot,
            planPath: plan.path,
            planWithFrontMatter: plan.markdown,
            planRevision: plan.revision,
            originalAttrs: plan.attrs,
        },
    };
}

interface IndividualReviewDecisionValidation {
    kind: "valid";
    review: IndividualReviewDecision;
}

function validateIndividualReviewDecision(
    {
        decision,
        trustedClassification,
        trustedWorkKind,
        expectedSessionId,
        reviewEvidence,
    }: IndividualReviewDecisionOptions,
    currentAttrs: PlanFrontMatter,
): IndividualReviewDecisionValidation | SharedPlanReviewActionResult {
    try {
        if (projectPlanType(currentAttrs) === "sequence") {
            return reviewRejected("Review the Sequence and every child together through plan_written.");
        }
    } catch (error) {
        return reviewRejected(error instanceof Error ? error.message : String(error));
    }
    const conversationTurn = decision.conversationTurn === true;
    const approved = !conversationTurn && decision.approved === true;
    const canonicalClassification = validatedClassification(trustedClassification);
    if (!canonicalClassification) return reviewRejected("Plan review classification is not supported.");
    if (expectedSessionId && reviewEvidence?.runwieldSessionId !== expectedSessionId) {
        return reviewRejected(
            "Live review Session evidence does not match this Session. Reload the Plan and review again.",
        );
    }
    if (approved && !approvalActionAllowed(canonicalClassification, decision.approvalAction)) {
        return reviewRejected("Plan review approval action is not supported for this Plan.");
    }
    const approvedPolicy = readApprovedExecutionPolicy(decision);
    if (
        approved &&
        decision.approvalAction === "run" &&
        canonicalClassification === "PLANNED_CHANGE" &&
        !approvedPolicy
    ) {
        return reviewRejected("Plan review execution policy is not valid.");
    }
    return {
        kind: "valid",
        review: { decision, approved, conversationTurn, canonicalClassification, trustedWorkKind, approvedPolicy },
    };
}

function reviewMarkdown(decision: SharedPlanReviewDecision, originalMarkdown: string, approved: boolean): string {
    const text = typeof decision.plan === "string" ? decision.plan : originalMarkdown;
    return approved ? resolvePlanQuestions(text, decision.questionAnswers) : text;
}

function packageReviewResult({ approved, conversationTurn, decision }: IndividualReviewDecision) {
    return {
        approved,
        ...(conversationTurn ? { conversationTurn: true } : {}),
        feedback: decision.feedback,
        approvalAction: decision.approvalAction,
    };
}

interface PackageReviewDecisionSource {
    planName: string;
    originalAttrs: PlanFrontMatter;
    packageInput: PackageWorkflowInput;
    reviewEvidence?: SharedPlanReviewEvidence;
}

/** Commit an individual decision within its package transaction. */
async function applyPackageReviewDecision(
    projectRoot: string,
    source: PackageReviewDecisionSource,
    review: IndividualReviewDecision,
) {
    return await runPackagePlanReviewDecisionTransition({
        projectRoot,
        planName: source.planName,
        approved: review.approved,
        decide: ({ beforePlan }) => writePackageReviewDecision(source, beforePlan, review),
    });
}

async function writePackageReviewDecision(
    { planName, originalAttrs, packageInput, reviewEvidence }: PackageReviewDecisionSource,
    beforePlan: LoadedPlan | null,
    review: IndividualReviewDecision,
) {
    const selection = currentPackageSelection();
    if (!selection) throw new Error("Package authority requires explicit admission.");
    const files = projectPlanFiles.forOwner(selection.identity);
    const { approved, conversationTurn, decision, canonicalClassification, trustedWorkKind, approvedPolicy } = review;
    const result = packageReviewResult(review);
    const committedResult = async (): Promise<SharedPlanReviewActionResult> => {
        const current = await files.readWorkflow(planName, selection);
        return {
            ...result,
            revision: current.revision,
            ...(approved && { planAttrs: projectPlanReviewApproval(current.attrs) }),
        };
    };
    if (!beforePlan || beforePlan.attrs.status !== originalAttrs.status)
        throw new Error("Plan Status changed after review opened.");
    const workflowMatches = packageInput.reviewWorkflowRevision
        ? packageInput.reviewWorkflowRevision === (await files.reviewWorkflowRevision(planName, selection))
        : !reviewEvidence || (await files.legacyReviewInputStillMatches(planName, selection, packageInput));
    if (!reviewedPlanStateStillMatches(beforePlan.attrs, originalAttrs) || !workflowMatches)
        throw new Error("Plan changed after review opened. Refresh the review before deciding.");
    await files.assertReviewInput(planName, selection, packageInput, { kind: "markdown" });
    const current = await files.select(planName, selection);
    if (current.metadata.archive && !current.metadata.archive.restoredAt)
        throw new Error("This Plan package is archived.");
    assertSharedPlanWriteAllowed(await files.readController(current));
    const text = reviewMarkdown(decision, beforePlan.markdown, approved);
    if (conversationTurn) {
        retainPlanReviewOperationResult(result);
        await projectPlanDocuments
            .forOwner(selection.identity)
            .savePlanDocument(current.metadata.planId, "context.md", beforePlan.revision, text);
        return await committedResult();
    }

    const nextAttrs = {
        ...beforePlan.attrs,
        classification: canonicalClassification,
        ...(trustedWorkKind ? { workKind: trustedWorkKind } : {}),
        ...(approved && approvedPolicy ? approvedPolicy : {}),
    };
    if (canonicalClassification === "PROJECT") {
        nextAttrs.executionAgent = undefined;
        nextAttrs.collaborationRecommendation = undefined;
        nextAttrs.frontend = undefined;
    }
    if (!isPlanReviewableWithoutReopen(nextAttrs.status))
        Object.assign(nextAttrs, buildPlanEventUpdates("review_reopened", nextAttrs.status, { triageMeta: nextAttrs }));
    Object.assign(
        nextAttrs,
        buildPlanEventUpdates(approved ? "review_approved" : "review_feedback", nextAttrs.status, {
            triageMeta: nextAttrs,
            failureReason: decision.feedback,
        }),
    );
    const nextDefinition = {
        ...current.metadata.definition,
        classification: canonicalClassification,
        ...(trustedWorkKind ? { workKind: trustedWorkKind } : {}),
        ...(approved && approvedPolicy ? approvedPolicy : {}),
        status: nextAttrs.status!,
    };
    if (canonicalClassification === "PROJECT") {
        delete nextDefinition.executionAgent;
        delete nextDefinition.collaborationRecommendation;
    }
    const retained = await files.captureReviewInput(planName, selection, nextDefinition, text);
    await files.assertReviewInput(planName, selection, packageInput, { kind: "markdown" });
    await updatePackageWorkflowMetadata(
        planName,
        nextAttrs,
        beforePlan.revision,
        { review: approved ? retained : undefined, readiness: undefined },
        approved ? "approved" : undefined,
        {
            text,
            input: retained,
            result: { ...result, ...(approved && { planAttrs: projectPlanReviewApproval(nextAttrs) }) },
        },
    );
    return await committedResult();
}

function prepareRetainedReviewMarkdown(
    planWithFrontMatter: string,
    originalAttrs: PlanFrontMatter,
    { decision, approved, canonicalClassification, trustedWorkKind, approvedPolicy }: IndividualReviewDecision,
) {
    let reviewedPlan = reviewMarkdown(decision, planWithFrontMatter, approved);
    const canonicalReviewOverrides = {
        planId: originalAttrs.planId,
        classification: canonicalClassification,
        type: originalAttrs.type,
        ...(trustedWorkKind ? { workKind: trustedWorkKind } : {}),
    };
    if (canonicalClassification === "PROJECT") {
        Object.assign(canonicalReviewOverrides, {
            executionAgent: null,
            collaborationRecommendation: null,
            frontend: null,
        });
    } else if (approved && approvedPolicy) {
        Object.assign(canonicalReviewOverrides, {
            executionAgent: approvedPolicy.executionAgent,
            collaborationRecommendation: approvedPolicy.collaborationRecommendation,
            frontend: null,
        });
    }
    reviewedPlan = injectFrontMatter(reviewedPlan, canonicalReviewOverrides);
    const reviewedAttrs = parsePlanFrontMatter(reviewedPlan).attrs;
    const reviewBaseBody = splitPlanMarkdownBody(planWithFrontMatter).body;
    const meaningChanged = !reviewSourceStillMatches(
        { attrs: reviewedAttrs, body: splitPlanMarkdownBody(reviewedPlan).body },
        originalAttrs,
        reviewBaseBody,
    );
    const revisionCancelsApproval = meaningChanged && reopensReviewOnEdit(originalAttrs.status);
    const reopenWorktreeId = isPlanReviewableWithoutReopen(originalAttrs.status)
        ? undefined
        : (originalAttrs.worktreeId ?? undefined);
    return { reviewedPlan, reviewedAttrs, reviewBaseBody, revisionCancelsApproval, reopenWorktreeId };
}

function applyRetainedReviewMarkdown(
    beforePlan: LoadedPlan,
    { reviewedPlan, reviewedAttrs, revisionCancelsApproval }: ReturnType<typeof prepareRetainedReviewMarkdown>,
    { decision, approved, conversationTurn }: IndividualReviewDecision,
) {
    let nextMarkdown = reviewedPlan;
    let nextAttrs = { ...beforePlan.attrs, ...stripRuntimeFields(reviewedAttrs) };
    let status = beforePlan.attrs.status;
    if ((!conversationTurn && !isPlanReviewableWithoutReopen(status)) || revisionCancelsApproval) {
        const reopenUpdates = buildPlanEventUpdates("review_reopened", status, {
            triageMeta: nextAttrs,
        });
        nextMarkdown = injectFrontMatter(nextMarkdown, reopenUpdates);
        nextAttrs = { ...nextAttrs, ...reopenUpdates };
        status = "draft";
    }
    if (!conversationTurn) {
        const event = approved ? "review_approved" : "review_feedback";
        const eventUpdates = buildPlanEventUpdates(event, status, {
            triageMeta: nextAttrs,
            failureReason: decision.feedback,
        });
        nextMarkdown = injectFrontMatter(nextMarkdown, eventUpdates);
        nextAttrs = { ...nextAttrs, ...eventUpdates };
    }
    const decisionResult = {
        approved,
        ...(conversationTurn && { conversationTurn: true }),
        feedback: decision.feedback,
        ...(decision.approvalAction && { approvalAction: decision.approvalAction }),
    };
    return { nextMarkdown, nextAttrs, decisionResult };
}

/** Record a conversation turn without rewriting an unchanged document. */
function retainUnchangedReviewConversation(
    current: PlanTextLoaded | null,
    originalAttrs: PlanFrontMatter,
    source: { markdown: string; revision: string },
    feedback: string | undefined,
): SharedPlanReviewActionResult {
    if (
        !current ||
        !reviewedPlanStateStillMatches(current.attrs, originalAttrs) ||
        (current.revision !== source.revision &&
            !reviewSourceStillMatches(current, originalAttrs, splitPlanMarkdownBody(source.markdown).body))
    )
        return reviewRejected("Plan changed while review was open. Reload the Plan and review again.");
    const result = { approved: false, conversationTurn: true, feedback, revision: current.revision };
    retainPlanReviewOperationResult(result);
    return result;
}

export class StaleRetainedReviewWriteError extends Error {}

function assertRetainedReviewSource(
    proof: RetainedReviewCommit,
    current: LoadedPlan | null,
): asserts current is LoadedPlan {
    if (
        !current ||
        current.attrs.planId !== proof.planId ||
        resolve(current.path) !== resolve(proof.path) ||
        ![proof.beforeRevision, proof.afterRevision].includes(current.revision)
    )
        throw new StaleRetainedReviewWriteError(
            "The reviewed Plan changed outside the decision. Current edits were preserved.",
        );
}

/** Apply only the recorded document and controller generations when settling a retained decision. */
async function writeRetainedReviewProof(documentRoot: string, proof: RetainedReviewCommit, current: LoadedPlan) {
    assertRetainedReviewSource(proof, current);
    const identity = { planName: proof.planName, planId: proof.planId };
    const controller = await readControllerRecord(documentRoot, identity);
    const revision = controller?.revision || 0;
    const controllerState = controller?.state || {};
    const equals = proof.beforeController ? sameReviewControllerEvidence : controllerStatesEqual;
    const alreadyWritten =
        equals(controllerState, proof.controllerState) &&
        JSON.stringify(controller?.recovery) === JSON.stringify(proof.controllerRecovery);
    const stagedSourceStillCurrent =
        proof.beforeController &&
        sameReviewControllerEvidence(controllerState, proof.beforeController.state) &&
        JSON.stringify(controller?.recovery) === JSON.stringify(proof.beforeController.recovery);
    const compatible = proof.beforeController
        ? alreadyWritten || stagedSourceStillCurrent
        : revision === proof.controllerRevision || (alreadyWritten && revision === proof.controllerRevision + 1);
    if (!compatible)
        throw new StaleRetainedReviewWriteError(
            "The Plan controller changed after review. Current edits were preserved.",
        );
    if (current.revision !== proof.afterRevision)
        await writeRetainedPlanMarkdown(current.path, proof.markdown, proof.beforeRevision);
    if (!alreadyWritten) {
        const clears = Object.fromEntries(Object.keys(controllerState).map((field) => [field, undefined]));
        const after = { ...proof.controllerState };
        if (proof.beforeController) {
            const before = proof.beforeController.state;
            if (controllerState.updatedAt !== before.updatedAt) after.updatedAt = controllerState.updatedAt;
            if (controllerState.collaborationSyncedAt !== before.collaborationSyncedAt)
                after.collaborationSyncedAt = controllerState.collaborationSyncedAt;
            if (
                after.validationCheckpoint &&
                controllerState.validationCheckpoint &&
                sameReviewControllerEvidence(
                    { validationCheckpoint: controllerState.validationCheckpoint },
                    { validationCheckpoint: after.validationCheckpoint },
                )
            )
                after.validationCheckpoint = controllerState.validationCheckpoint;
        }
        await writeControllerState(
            documentRoot,
            identity,
            { ...clears, ...after },
            {
                expectedRevision: revision,
                recovery: proof.controllerRecovery ?? null,
            },
        );
    }
}

/** Stage exact checkout bytes before either write and finish the same writes on replay. */
export async function settleRetainedReviewExecutionWrite(
    cwd: string,
    planName: string,
    expectedRevision?: string,
    prepared?: Pick<RetainedReviewCommit, "markdown" | "controllerState">,
) {
    if (!captureBatchOperation()) throw new Error("Execution start requires its saved review operation.");
    const current = await readCheckoutPlan(cwd, planName);
    if (current.kind !== "loaded" || !current.attrs.planId)
        throw new StaleRetainedReviewWriteError("The retained execution Plan is unavailable.");
    const pending = readPendingRetainedReview()?.retained;
    if (pending) {
        await writeRetainedReviewProof(cwd, pending, current);
        return pending.afterRevision;
    }
    if (
        !prepared ||
        current.revision !== expectedRevision ||
        current.attrs.status !== "ready_for_work" ||
        prepared.controllerState.retainedReviewExecution?.controllerRevision !== current.controllerRevision + 1
    )
        throw new StaleRetainedReviewWriteError("The accepted Plan changed before execution started.");
    const planId = current.attrs.planId;
    const controller = await readControllerRecord(cwd, { planName, planId });
    const afterRevision = await getPlanRevisionForText(prepared.markdown);
    const controllerState = { ...controller?.state, ...prepared.controllerState };
    const execution = controllerState.retainedReviewExecution!;
    controllerState.retainedReviewExecution = {
        ...execution,
        controllerEvidence: retainedExecutionControllerEvidence(controllerState),
    };
    const proof: RetainedReviewCommit = {
        path: current.path,
        planName,
        planId,
        beforeRevision: current.revision,
        afterRevision,
        markdown: prepared.markdown,
        controllerRevision: current.controllerRevision,
        beforeController: { state: controller?.state || {}, recovery: controller?.recovery },
        controllerState,
    };
    retainPlanReviewOperationResult({ approved: true, revision: afterRevision }, proof);
    await writeRetainedReviewProof(cwd, proof, current);
    return afterRevision;
}

function retainedExecutionControllerEvidence({
    retainedReviewExecution: _execution,
    ...source
}: WorkflowControllerState) {
    return retainedApprovalControllerEvidence(source);
}

/** Confirm the approved in-place start across later bookkeeping writes. */
export function retainedExecutionControllerStillCurrent(source: WorkflowControllerState, controllerRevision?: number) {
    const execution = source.retainedReviewExecution;
    return Boolean(
        execution &&
        (execution.controllerEvidence
            ? execution.controllerEvidence === retainedExecutionControllerEvidence(source)
            : execution.controllerRevision === controllerRevision),
    );
}

/** Finish an interrupted review whose admitted Markdown write reached its after revision. */
export async function recoverRetainedIndividualReviewReceipt(
    cwd: string,
    directory: string,
    intent: BatchOperationIntent,
) {
    if (!hasRetainedReviewCommit(directory, intent.operationId)) return;
    const unaccepted = new Error("Retained review did not write its accepted Plan.");
    try {
        await runReceiptedOperation(directory, intent.operationId, intent.digest, intent.planId, async () => {
            const proof = readPendingRetainedReview()?.retained;
            if (!proof || proof.planId !== intent.planId || proof.beforeRevision === proof.afterRevision)
                throw unaccepted;
            return await withOrderedTransitionResources(
                cwd,
                reviewLockResources(proof.planName, proof.worktreeId),
                async () => {
                    const current = await readCheckoutPlan(cwd, proof.planName);
                    if (current.kind !== "loaded" || current.revision !== proof.afterRevision) throw unaccepted;
                    await writeRetainedReviewProof(cwd, proof, current);
                    return { revision: proof.afterRevision };
                },
            );
        });
    } catch (error) {
        if (error !== unaccepted) throw error;
    }
}

interface RetainedApprovalReadiness {
    cwd: string;
    planName: string;
    planId: string;
    revision: string;
    event: "readiness_passed" | "epic_readiness_passed";
    accepted: RetainedReviewCommit;
}

/** Keep checkout readiness tied to the exact accepted controller generation. */
export async function verifyRetainedApprovalController(cwd: string, proof: RetainedReviewCommit) {
    const { planName, planId, controllerRevision, controllerState, controllerRecovery } = proof;
    const controller = await readControllerRecord(cwd, { planName, planId });
    const revision = controller?.revision ?? 0;
    const anchored = controllerState.retainedReviewApprovalId || controllerState.retainedReviewExecution;
    const matches = anchored ? sameReviewControllerEvidence : controllerStatesEqual;
    if (
        (!anchored && revision !== controllerRevision && revision !== controllerRevision + 1) ||
        !matches(controller?.state || {}, controllerState) ||
        JSON.stringify(controller?.recovery) !== JSON.stringify(controllerRecovery)
    )
        throw new StaleRetainedReviewWriteError("The reviewed Plan's controller changed.");
    return revision;
}

/** Retain the exact next checkout state before changing either the document or the controller. */
export async function commitRetainedApprovalReadiness({
    cwd,
    planName,
    planId,
    revision,
    event,
    accepted,
}: RetainedApprovalReadiness) {
    if (!captureBatchOperation()) throw new Error("Readiness requires its acceptance operation.");
    return await withOrderedTransitionResources(cwd, [{ kind: "plan", id: planName }], async () => {
        const current = await readCheckoutPlan(cwd, planName);
        if (current.kind !== "loaded" || current.attrs.planId !== planId)
            throw new StaleRetainedReviewWriteError("The approved Plan is unavailable.");
        const pending = readPendingRetainedReview()?.retained;
        if (pending) {
            await writeRetainedReviewProof(cwd, pending, current);
            return { revision: pending.afterRevision };
        }
        if (current.revision !== revision || current.attrs.status !== "approved")
            throw new StaleRetainedReviewWriteError("The Plan changed after approval.");
        assertRetainedReviewSource(accepted, current);
        await verifyRetainedApprovalController(cwd, accepted);
        assertSharedPlanWriteAllowed(current.attrs);
        const updates = buildPlanEventUpdates(event, "approved", { triageMeta: current.attrs });
        const { status, userVerificationNote, closedWithoutVerificationReason, closedWithoutVerificationAt } = updates;
        const markdown = planDocumentMarkdown(
            mergeFrontMatterText(current.markdown, {
                status,
                userVerificationNote,
                closedWithoutVerificationReason,
                closedWithoutVerificationAt,
            }),
        );
        const controller = await readControllerRecord(cwd, { planName, planId });
        if (controller?.state.updatedAt) updates.updatedAt = controller.state.updatedAt;
        const proof: RetainedReviewCommit = {
            path: current.path,
            planId,
            planName,
            beforeRevision: revision,
            afterRevision: await getPlanRevisionForText(markdown),
            markdown,
            controllerRevision: current.controllerRevision,
            beforeController: { state: controller?.state || {}, recovery: controller?.recovery },
            controllerState: { ...controller?.state, ...pickControllerState(updates) },
            controllerRecovery: controller?.recovery,
        };
        retainPlanReviewOperationResult({ approved: true, revision: proof.afterRevision }, proof);
        await writeRetainedReviewProof(cwd, proof, current);
        return { revision: proof.afterRevision };
    });
}

type RetainedReviewDecisionSource = Pick<
    IndividualReviewSource,
    "cwd" | "planName" | "planPath" | "planRevision" | "originalAttrs" | "reviewEvidence"
>;

interface PreparedRetainedReviewCommit {
    result: SharedPlanReviewActionResult;
    proof?: RetainedReviewCommit;
}

/** Save the decision or retain its exact recovery proof before either write. */
async function writeRetainedReviewDecision(
    { cwd, planName, planPath, planRevision, originalAttrs, reviewEvidence }: RetainedReviewDecisionSource,
    beforePlan: LoadedPlan | null,
    prepared: ReturnType<typeof prepareRetainedReviewMarkdown>,
    review: IndividualReviewDecision,
): Promise<PreparedRetainedReviewCommit> {
    const { reopenWorktreeId, reviewBaseBody } = prepared;
    if (
        !beforePlan ||
        resolve(beforePlan.path) !== resolve(planPath) ||
        beforePlan.attrs.planId !== originalAttrs.planId
    )
        throw new StaleRetainedReviewWriteError("The reviewed Plan document is no longer the selected source.");
    if (
        !reviewedPlanStateStillMatches(beforePlan.attrs, originalAttrs) ||
        (beforePlan.revision !== planRevision && !reviewSourceStillMatches(beforePlan, originalAttrs, reviewBaseBody))
    ) {
        throw new StaleRetainedReviewWriteError(
            "Plan changed after review opened; reload the review before applying this decision.",
        );
    }
    const { nextMarkdown, nextAttrs, decisionResult } = applyRetainedReviewMarkdown(beforePlan, prepared, review);
    const identity = { planName, planId: beforePlan.attrs.planId };
    const operation = captureBatchOperation();
    const updates = pickControllerState(nextAttrs);
    if (review.approved) updates.retainedReviewApprovalId = operation?.operationId ?? crypto.randomUUID();
    const decision = {
        ...decisionResult,
        ...(review.approved && { planAttrs: projectPlanReviewApproval(nextAttrs) }),
    };
    if (operation && identity.planId) {
        const controller = await readControllerRecord(cwd, identity);
        const markdown = planDocumentMarkdown(nextMarkdown);
        const revision = await getPlanRevisionForText(markdown);
        const proof: RetainedReviewCommit = {
            path: beforePlan.path,
            planId: identity.planId,
            planName,
            beforeRevision: beforePlan.revision,
            afterRevision: revision,
            markdown,
            controllerRevision: beforePlan.controllerRevision,
            beforeController: { state: controller?.state || {}, recovery: controller?.recovery },
            controllerState: { ...controller?.state, ...updates },
            controllerRecovery: reopenWorktreeId ? undefined : controller?.recovery,
            worktreeId: reopenWorktreeId,
            reviewEvidence,
        };
        const result = { ...decision, revision };
        retainPlanReviewOperationResult(result, proof);
        return { result, proof };
    }
    await writeControllerState(cwd, identity, updates, {
        expectedRevision: beforePlan.controllerRevision,
        ...(reopenWorktreeId ? { recovery: null } : {}),
    });
    const revision = await writeRetainedPlanMarkdown(beforePlan.path, nextMarkdown, beforePlan.revision);
    return { result: { ...decision, revision } };
}

function reviewLockResources(planName: string, worktreeId?: string): TransitionResource[] {
    return [{ kind: "plan", id: planName }, ...(worktreeId ? [{ kind: "attempt" as const, id: worktreeId }] : [])];
}

async function finishRetainedReviewWrite(
    cwd: string,
    proof: RetainedReviewCommit,
    evidence: SharedPlanReviewEvidence | undefined,
) {
    const { documentRoot, plan } = await checkoutPlanLocations.inspect(cwd, proof.planName);
    const planPath = plan?.path;
    const checked = planPath ? await readCheckoutPlanFile(planPath) : null;
    const current = checked?.kind === "loaded" ? checked : null;
    assertRetainedReviewSource(proof, current);
    if (current.revision === proof.beforeRevision && evidence) {
        const issue = reviewEvidenceIssue(proof.planName, evidence, await loadPlanActionEvidence(cwd, evidence.planId));
        if (issue) throw new StaleRetainedReviewWriteError(issue.feedback);
    }
    await writeRetainedReviewProof(documentRoot, proof, current);
}

/** Resume an already-staged decision under the original Plan and attempt locks. */
async function resumeRetainedIndividualReview(
    cwd: string,
    source: IndividualReviewSource,
    refreshed: boolean,
): Promise<SharedPlanReviewActionResult | undefined> {
    const pending = readPendingRetainedReview();
    const proof = pending?.retained;
    if (!proof || !pending) return undefined;
    if (
        proof.planId !== source.originalAttrs.planId ||
        proof.planName !== source.planName ||
        (!refreshed && resolve(proof.path) !== resolve(source.planPath))
    )
        throw new Error("Retained review write belongs to a different Plan source.");
    return await withOrderedTransitionResources(
        cwd,
        reviewLockResources(proof.planName, proof.worktreeId),
        async () => {
            await finishRetainedReviewWrite(cwd, proof, proof.reviewEvidence ?? source.reviewEvidence);
            return pending.result;
        },
    );
}

interface RetainedReviewTransitionCommit extends Omit<CommittedCheckoutTransition, "planName"> {
    projectRoot: string;
}

interface IndividualReviewOutcome {
    result: SharedPlanReviewActionResult;
    commit?: RetainedReviewTransitionCommit;
}

async function reviewAttemptBefore(cwd: string, id: string) {
    const entry = await readCheckoutWorktree(cwd, id).catch(() => null);
    return {
        id,
        entry: entry && {
            planName: entry.planName,
            planId: entry.planId,
            path: entry.path,
            branch: entry.branch,
            status: entry.status,
            baseCommit: entry.baseCommit,
            baseBranch: entry.baseBranch,
            executionBaselineTree: entry.executionBaselineTree,
            updatedAt: entry.updatedAt,
        },
    };
}

async function runRetainedReviewTransition(
    source: RetainedReviewDecisionSource,
    prepared: ReturnType<typeof prepareRetainedReviewMarkdown>,
    review: IndividualReviewDecision,
): Promise<IndividualReviewOutcome> {
    const { cwd, planName } = source;
    const attemptId = prepared.reopenWorktreeId;
    const transitionId = crypto.randomUUID();
    const operation = review.approved ? "plan_review_approved" : "plan_review_feedback";
    const resources = reviewLockResources(planName, attemptId);
    const fallback = "Plan changed while review was open. Reload the Plan and review again.";
    return await withActiveTransition(transitionId, () =>
        withOrderedTransitionResources(cwd, resources, async () => {
            const checked = await readCheckoutPlan(cwd, planName);
            if (checked.kind !== "loaded" && checked.kind !== "not_found") {
                const message = "error" in checked ? checked.error.message : checked.message;
                return { result: reviewRejected(message) };
            }
            const beforePlan = checked.kind === "loaded" ? checked : null;
            const conflict = (await listTransitionRecoveryRecords(cwd)).find(
                (record) =>
                    !activeTransitionIds().has(String(record.transitionId || "")) &&
                    (record.planName === planName ||
                        (Array.isArray(record.resources) &&
                            record.resources.some(
                                (resource) =>
                                    (resource?.kind === "plan" && resource.id === planName) ||
                                    (attemptId && resource?.kind === "attempt" && resource.id === attemptId),
                            ))),
            );
            if (conflict) return { result: reviewRejected(unresolvedTransitionMessage(conflict, operation, planName)) };

            const before = beforePlan
                ? { revision: beforePlan.revision, controllerState: pickControllerState(beforePlan.attrs) }
                : { missing: true };
            const snapshot = beforePlan
                ? { path: beforePlan.path, planId: beforePlan.attrs.planId, status: beforePlan.attrs.status, ...before }
                : before;
            const beforeFacts = attemptId
                ? { plan: snapshot, worktreeRegistry: [await reviewAttemptBefore(cwd, attemptId)] }
                : undefined;
            const writeState = <State>(state: string, fields: State) =>
                writeJournal(cwd, transitionId, {
                    version: 1,
                    transitionId,
                    operation,
                    planName,
                    state,
                    ...(beforeFacts && {
                        resources,
                        beforeFacts,
                        completedEffects: [],
                        intendedPostconditions: {},
                        updatedAt: new Date().toISOString(),
                    }),
                    ...fields,
                });
            await writeState("prepared", {
                preparedAt: new Date().toISOString(),
                ...(beforeFacts ? {} : { before: snapshot }),
            });
            let result: SharedPlanReviewActionResult;
            try {
                await writeState("applying", beforeFacts ? {} : { before, updatedAt: new Date().toISOString() });
                ({ result } = await writeRetainedReviewDecision(source, beforePlan, prepared, review));
                if (beforeFacts) {
                    await writeState("verifying", { proof: result });
                    const after = await readCheckoutPlan(cwd, planName);
                    if (after.kind !== "loaded" && after.kind !== "not_found")
                        throw "error" in after ? after.error : new Error(after.message);
                    const afterFacts = {
                        plan:
                            after.kind === "loaded"
                                ? { path: after.path, revision: after.revision, status: after.attrs.status }
                                : { missing: true },
                    };
                    await writeState("committed", { committedAt: new Date().toISOString(), proof: result, afterFacts });
                } else {
                    await writeState("committed", { committedAt: new Date().toISOString() });
                }
            } catch (error) {
                if (error instanceof SharedPlanLockError) throw error;
                const message = compactError(error) || fallback;
                const checkedAfter = await readCheckoutPlan(cwd, planName).catch(() => null);
                const current = checkedAfter?.kind === "loaded" ? checkedAfter : null;
                const currentPlanRevision = current?.revision;
                const settled = planEffectsAreSettled(beforePlan, current);
                if (
                    settled ||
                    (!beforePlan && !attemptId) ||
                    (beforePlan &&
                        (await restoreOwnPlanWrite({
                            projectRoot: cwd,
                            planName,
                            beforePlan,
                            currentRevision: currentPlanRevision,
                        })))
                ) {
                    await removeJournal(cwd, transitionId);
                    return { result: reviewRejected(message) };
                }
                await writeState("needs_recovery", {
                    error: message,
                    uncertainty: "plan_bytes_changed",
                    ...(!beforeFacts && { beforeFacts: { plan: before } }),
                    currentPlanRevision,
                    recoveryActions: planAction(planName),
                    updatedAt: new Date().toISOString(),
                });
                return {
                    result: {
                        ...reviewRejected(message),
                        recoveryRequired: { message, entryIds: [transitionId] },
                    },
                };
            }
            await retireCommittedTransition(cwd, transitionId);
            return {
                result,
                commit: { projectRoot: cwd, operation, transitionId, planId: beforePlan?.attrs.planId, attemptId },
            };
        }),
    );
}

/** Apply a fresh retained review under the same concrete locks as its receipt replay. */
async function applyRetainedCheckoutReview(
    displayed: IndividualReviewDecisionOptions,
    replay?: RetainedReviewReplayEvidence,
): Promise<IndividualReviewOutcome> {
    if (replay) {
        const resumed = await resumeRetainedIndividualReview(displayed.cwd, displayed, replay.refreshed);
        if (resumed) return { result: resumed };
        if (replay.required)
            return {
                result: reviewRejected(
                    "Live review source is missing or out of date. Reload the Plan and review again.",
                ),
            };
    }
    await checkoutWorkflowPreparation.prepareWorkflow(displayed.cwd, displayed.planName);
    const admittedLocation = await checkoutPlanLocations.resolve(displayed.cwd, displayed.planName);
    const { documentRoot } = admittedLocation;
    const admittedPath = admittedLocation.plan?.path;
    const admitted = admittedPath ? await readCheckoutPlanFile(admittedPath) : null;
    const location: ReviewLocation = { documentRoot, plan: admitted?.kind === "loaded" ? admitted : null };
    const selected = selectIndividualReviewSource(displayed, location, false);
    if (selected.rejection) return { result: selected.rejection };
    const { source } = selected;
    const checked = validateIndividualReviewDecision(source, location.plan?.attrs ?? source.originalAttrs);
    if (!("kind" in checked)) return { result: checked };
    const { review } = checked;
    const { cwd, planName, planPath, planWithFrontMatter, planRevision, originalAttrs, reviewEvidence, decision } =
        source;
    if (reviewEvidence) {
        const issue = reviewEvidenceIssue(
            planName,
            reviewEvidence,
            await loadPlanActionEvidence(cwd, reviewEvidence.planId),
        );
        if (issue) return { result: issue };
    }
    if (review.conversationTurn && (typeof decision.plan !== "string" || decision.plan === planWithFrontMatter)) {
        const current = await readCheckoutPlanFile(planPath);
        return {
            result: retainUnchangedReviewConversation(
                current.kind === "loaded" ? current : null,
                originalAttrs,
                { markdown: planWithFrontMatter, revision: planRevision },
                decision.feedback,
            ),
        };
    }
    const prepared = prepareRetainedReviewMarkdown(planWithFrontMatter, originalAttrs, review);
    if (resolve(storedCheckoutPlanPath(cwd, planName)) !== resolve(planPath))
        return { result: reviewRejected("The selected review document is no longer the Plan's saved source.") };
    if (!captureBatchOperation()) return await runRetainedReviewTransition(source, prepared, review);
    return await withOrderedTransitionResources(
        cwd,
        reviewLockResources(planName, prepared.reopenWorktreeId),
        async () => {
            const checked = await readCheckoutPlan(cwd, planName);
            const { result, proof } = await writeRetainedReviewDecision(
                source,
                checked.kind === "loaded" ? checked : null,
                prepared,
                review,
            );
            if (proof) await finishRetainedReviewWrite(cwd, proof, reviewEvidence);
            return { result };
        },
    );
}

function reviewTransitionRejected(
    transition: { status: string; message?: string; transitionId?: string },
    fallback: string,
): SharedPlanReviewActionResult {
    const message = transition.message || fallback;
    return {
        ...reviewRejected(message),
        ...(transition.status === "needs_recovery" &&
            transition.transitionId && {
                recoveryRequired: { message, entryIds: [transition.transitionId] },
            }),
    };
}

/** Verify the displayed individual decision and commit it through the admitted storage owner. */
async function commitIndividualReview(
    options: IndividualReviewDecisionOptions,
    replay?: RetainedReviewReplayEvidence,
): Promise<IndividualReviewOutcome> {
    if (!currentPackageSelection()) return await applyRetainedCheckoutReview(options, replay);
    const { cwd, planName } = options;
    const plan = await loadPackageWorkflowPlan(planName);
    const selected = selectIndividualReviewSource(options, { documentRoot: cwd, plan }, true);
    if (selected.rejection) return { result: selected.rejection };
    const { source } = selected;
    const checked = validateIndividualReviewDecision(source, plan.attrs);
    if (!("kind" in checked)) return { result: checked };
    const { packageInput, originalAttrs, reviewEvidence } = source;
    if (reviewEvidence) {
        const issue = reviewEvidenceIssue(
            planName,
            reviewEvidence,
            await loadPlanActionEvidence(cwd, reviewEvidence.planId),
        );
        if (issue) return { result: issue };
    }
    if (!packageInput) return { result: reviewRejected("Package review requires the complete retained input.") };
    const transition = await applyPackageReviewDecision(
        cwd,
        { planName, originalAttrs, packageInput, reviewEvidence },
        checked.review,
    );
    if (transition.status !== "committed")
        return { result: reviewTransitionRejected(transition, "Package review changed.") };
    return {
        result: transition.value,
        commit: {
            projectRoot: cwd,
            transitionId: transition.transitionId,
            operation: transition.operation,
            planId: transition.planId,
        },
    };
}

/**
 * Apply the displayed review and record a new commit before returning its handoff.
 *
 * @param options - The displayed Plan and review decision.
 * @param replay - Evidence for resuming a pending retained review write.
 * @returns The review result and any handoff or recovery details.
 */
async function applyIndividualReview(
    options: IndividualReviewDecisionOptions,
    replay?: RetainedReviewReplayEvidence,
): Promise<SharedPlanReviewActionResult> {
    const { result, commit } = await commitIndividualReview(options, replay);
    if (commit)
        await recordCommittedCheckoutTransition(commit.projectRoot, {
            planName: options.planName,
            operation: commit.operation,
            transitionId: commit.transitionId,
            planId: commit.planId,
            attemptId: commit.attemptId,
        });
    return result;
}

interface SharedPlanReviewActionOptions extends IndividualReviewDecisionOptions {
    packageSelection?: PlanAccess;
    retainedReplay?: RetainedReviewReplayEvidence;
}

export async function applySharedPlanReviewDecision(
    options: SharedPlanReviewActionOptions,
): Promise<SharedPlanReviewActionResult> {
    if (!options.packageSelection && !currentPackageSelection()) {
        const selection = await checkoutPlanAccess.select(options.cwd, options.planName);
        if (selection) return await applySharedPlanReviewDecision({ ...options, packageSelection: selection });
    }
    if (options.packageSelection)
        return await checkoutPlanAccess.withAccess(
            options.cwd,
            options.packageSelection,
            () => applyIndividualReview(options, options.retainedReplay),
            options.planName,
        );
    return await applyIndividualReview(options, options.retainedReplay);
}
/** Bind approval, readiness and the returned revision under the same owner locks. */
export async function applyPlanReviewForExecution(options: SharedPlanReviewActionOptions) {
    return await withOrderedTransitionResources(
        options.cwd,
        [{ kind: "catalog" }, { kind: "plan", id: options.planName }],
        async () => {
            const applied = await applySharedPlanReviewDecision(options);
            if (applied.cancellationReason || applied.recoveryRequired)
                throw new Error(applied.feedback || "The Plan changed. Reload this review.");
            if (!applied.approved) return { ...applied, approvalControllerRevision: undefined };
            await recordPlanEvent({
                cwd: options.cwd,
                planName: options.planName,
                event: "readiness_passed",
                currentStatus: "approved",
                expectedRevision: applied.revision,
            });
            const ready = await checkoutPlanDocuments.open(options.cwd).load(options.planName);
            if (!ready) throw new Error(`Plan not found: ${options.planName}`);
            return { ...applied, approvalControllerRevision: ready.controllerRevision };
        },
    );
}
