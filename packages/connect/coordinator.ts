import {
    AcceptedPlanReviewSupersededError,
    checkoutPlanApproval,
    checkoutPlanReview,
    type AcceptedPlanReadiness,
    type AcceptedPlanReview,
    type PlanReviewOperationReference,
    type ReadySequenceMember,
} from "@runwield/plans/checkout-plan-review";
import { workflowExecutionPreferences } from "@runwield/workflow/execution-preferences";

import { checkoutPlanLocations } from "@runwield/plans/checkout-plan-locations";
import { checkoutPlanDocuments } from "@runwield/plans/checkout-plan-documents";
import { workRecordIndex } from "@runwield/plans/work-record-index";
import { openCheckoutWorkflow } from "@runwield/workflow/checkout";
import { WorkflowAttemptChangedError, type ReadWorkflowProgressOptions } from "@runwield/workflow";
import { PlanAccessMismatchError } from "@runwield/plans/checkout-access";
import { PlanNotFoundError } from "@runwield/plans/store-errors";

import {
    createPlanReviewSubmission,
    planReviewDocumentRevision,
    preparePlanReviewVersion,
    prepareSequenceReviewPresentation,
    prepareSequenceReviewVersion,
} from "@runwield/plans/retained-plan-review";
import { checkoutPlanAccess } from "@runwield/plans/checkout-access";

import {
    withPlanSubmission,
    type PlanSubmissionDocument,
    type PlanSubmissionOptions,
    type SubmittedPlanVersion,
} from "@runwield/plans/checkout-plan-submission";

import type {
    PlanReviewVersion,
    ReviewImageDecision,
    SequenceReviewDecision,
    SequenceReviewPresentation,
    SharedPlanReviewDecision,
} from "@runwield/plans/lifecycle";

import { formatWorkRecordReadResult } from "@runwield/plans/work-record-result-format";
import { SYSTEM_WORK_RECORD_MNEMOTECA_PORT } from "@runwield/plans/work-record-mnemoteca";

/**
 * @module @runwield/connect
 * The Attached Workflow Coordinator: a sibling runtime to `SessionRuntime` (ADR-014).
 *
 * Each operation is one short step: load the Attached Workflow Record, check it, make
 * at most one change, save, return. Nothing lives in process memory, so a fresh Core
 * process continues where the last one stopped. The coordinator never starts a model
 * turn and never stores a host transcript.
 *
 * Operations cover activation, Triage, Plan submission, execution handoff, and completion.
 * PLANNED_CHANGE hands the host the Planner role. IDEATION and INQUIRY close only
 * their routing record with a conversational role handoff; other intents remain unsupported.
 */

import { getHomeDir } from "@runwield/resources/home";
import { prepareAttachedPlanning, resolvePlanningSelection } from "@runwield/workflow/attached-planning";
import { resolveCodexRoleSettings } from "./codex-role-settings.ts";
import { readTextPage } from "@runwield/workflow/review";
import { stat as fsStat } from "node:fs/promises";
import { captureForegroundProcess } from "@runwield/resources/process";
import { probeGitRepository } from "@runwield/project-runtime/git-probe";
import { readCheckoutWorktree } from "@runwield/project-runtime/retained-worktrees";
import { recordedExecutionAttemptId } from "@runwield/workflow/state";
import { projects } from "@runwield/projects";
import { readPlanActionWorktreeEvidence } from "@runwield/project-runtime/retained-registry";
import { createHash } from "node:crypto";
import { isAbsolute, join, relative } from "node:path";
import { plans, type PlanFrontMatter } from "@runwield/plans";
import {
    canonicalizeStoredPlanName,
    compareChildPlansByOrder,
    getPlanRevisionForText,
    isPlannedChangeClassification,
    isSequencePlan,
    isHiddenPlanName,
    resolveSiblingChildPlanDependencyStates,
    resolvePlanExecutionPolicy,
    assertNotReservedEpicArtifactPlanName,
} from "@runwield/plans/format";

import { resolveProjectRuntimeLayout } from "@runwield/project-runtime/layout";
import { runWieldGitignoreNeedsUpdate } from "@runwield/project-runtime/owned-paths";
import { VERSION } from "@runwield/resources/version";

import { isAnsweredPlanReview } from "@runwield/session-runtime/plan-review-recovery";
import { epicChildOrderProblem } from "@runwield/workflow/epic-child-order";

import { loadReviewFeedbackImagePaths } from "@runwield/plans/review-images";
import type { TriageOutcome } from "@runwield/tools";
import { routeAttachedTriage } from "@runwield/workflow/routing";
import {
    type AttachedActionReadEnvelope,
    type AttachedReadOperationName,
    type AttachedLifecycleOperationName,
    isAttachedReadOperation,
    parseAttachedActionReadInput,
    parseAttachedRoleReadInput,
    ATTACHED_CONVERSATION_CONTRACT_VERSION,
    type AttachedRoleReadResult,
    type ReviewReplyEnvelope,
    parseReviewReplyInput,
    type ActivateEnvelope,
    ATTACHED_OPERATIONS,
    ATTACHED_IMPLEMENTER_CONTRACT_VERSION,
    ATTACHED_PLANNER_CONTRACT_VERSION,
    ATTACHED_TRIAGE_CONTRACT_VERSION,
    type AttachedExecution,
    type AttachedHostRole,
    type AttachedJsonValue,
    type AttachedNextAction,
    type AttachedOperationName,
    type AttachedOperationResult,
    type AttachedPlanReference,
    type AttachedRejection,
    type AttachedRejectionCode,
    type AttachedReviewOutcome,
    type AttachedWorkflowView,
    MAX_ATTACHED_INPUT_BYTES,
    parseActivateInput,
    parseOpenSequenceReviewInput,
    type OpenSequenceReviewEnvelope,
    parseStartPlanningInput,
    type StartPlanningEnvelope,
    parsePlanWrittenInput,
    parseStartExecutionInput,
    parseStatusInput,
    parseTaskCompletedInput,
    parseTriageReportInput,
    type PlanWrittenEnvelope,
    type PlanWrittenPayload,
    type ProjectMovedRecovery,
    type StartExecutionEnvelope,
    type StatusEnvelope,
    type TaskCompletedEnvelope,
    type TriageReportEnvelope,
    type WorkflowOperationEnvelope,
    type AttachedValidationEnvelope,
    parseValidationInput,
} from "@runwield/workflow/attached-operations";
import {
    attachedWorkflowBelongsToLocation,
    attachedWorkflowIdFor,
    checkAttachedOperation,
    currentAttachedProjectRoot,
    scrubAttachedChat,
    withoutAttachedChat,
    attachedValidationHolderSettled,
    type AttachedWorkflowLocation,
    type AttachedWorkflowRecord,
    type AttachedReviewSubmission,
    loadAttachedWorkflowRecord,
    loadLatestAttachedWorkflowRecord,
    locateAttachedWorkflows,
    settleAttachedValidationHolder,
    transactAttachedWorkflowRecord,
    writeAttachedWorkflowRecord,
} from "@runwield/workflow/attached-record-store";
import { getLockHostname, isLockHolderGone } from "@runwield/resources/locks";
import {
    type HostValidationReport,
    type VerifiedHostValidationResult,
    sameHostIdentity,
    ValidationHostRejected,
} from "@runwield/workflow/host-contract";
import { readReviewDiff, type ReviewDiffTexts } from "@runwield/workflow/review";
import { resolveAttachedRoleInstructions } from "./role-instructions.ts";
import { attachedHost, type AttachedHostId } from "./hosts.ts";
import { agentRegistry } from "@runwield/agents";
import { assessCompatibility, isBlockingCompatibility } from "./compatibility.ts";
import { parseHostEvidence } from "@runwield/workflow/attached-operations";

import process from "node:process";
/**
 * @module @runwield/connect
 * The Attached Workflow Coordinator: a sibling runtime to `SessionRuntime` (ADR-014).
 *
 * Each operation is one short step: load the Attached Workflow Record, check it, make
 * at most one change, save, return. Nothing lives in process memory, so a fresh Core
 * process continues where the last one stopped. The coordinator never starts a model
 * turn and never stores a host transcript.
 *
 * Operations cover activation, Triage, Plan submission, execution handoff, and completion.
 * PLANNED_CHANGE hands the host the Planner role. IDEATION and INQUIRY close only
 * their routing record with a conversational role handoff; other intents remain unsupported.
 */

/** Browser answers admitted by the Connect coordinator. */
export interface AttachedReviewDecision extends SharedPlanReviewDecision, SequenceReviewDecision, ReviewImageDecision {
    exit?: boolean;
    canceled?: boolean;
}

type Decision = { result: AttachedOperationResult; next?: AttachedWorkflowRecord };
type Decide = (current: AttachedWorkflowRecord) => Promise<Decision>;
type RecordChanges = Pick<AttachedWorkflowRecord, "state" | "pendingAction"> & Partial<AttachedWorkflowRecord>;

/** Repository paths that `plan_written` creates when it first enters the project runtime. */
async function projectSetupFor(projectRoot: string): Promise<string[]> {
    const internalPath = relative(projectRoot, resolveProjectRuntimeLayout(projectRoot).primary.internalRoot);
    const setup: string[] = [];
    const insideRepository = !internalPath.startsWith("..") && !isAbsolute(internalPath);
    if (
        insideRepository &&
        !(await fsStat(join(projectRoot, internalPath)).then(
            () => true,
            () => false,
        ))
    ) {
        setup.push(`${internalPath}/`);
    }
    if (await runWieldGitignoreNeedsUpdate(projectRoot)) setup.push(".gitignore");
    return setup;
}

/** Status and admission use the same durable ownership evidence, without reclaiming it. */
async function validationOperationIsActive(record: AttachedWorkflowRecord): Promise<boolean> {
    const holder = record.validation?.holder;
    return Boolean(
        holder &&
        !(await attachedValidationHolderSettled(locateAttachedWorkflows(currentAttachedProjectRoot(record)), holder)) &&
        !(await isLockHolderGone(JSON.stringify(holder))),
    );
}

function attachedAttemptRoot(record: AttachedWorkflowRecord) {
    const root = record.execution?.projectRoot;
    return root && root !== record.projectRoot ? root : currentAttachedProjectRoot(record);
}

function openAttachedPlanWorkflow(record: AttachedWorkflowRecord, cwd = currentAttachedProjectRoot(record)) {
    if (!record.plan) throw new Error("The Plan is missing.");
    return openCheckoutWorkflow({
        cwd,
        planName: record.plan.planName,
        planId: record.plan.planId,
    });
}

async function reopenAttachedAttempt(record: AttachedWorkflowRecord) {
    return (await openAttachedPlanWorkflow(record)).resumeSavedAttempt({
        workflow: record.execution,
        reviewOperationId: record.review?.approvalOperationId,
    });
}

async function readAttachedAttemptProgress(
    record: AttachedWorkflowRecord,
    options?: Pick<ReadWorkflowProgressOptions, "confirmDelivery">,
) {
    const attemptId = recordedExecutionAttemptId(record.execution);
    const retainedReviewOperationId =
        !attemptId && record.execution?.executionMode === "non_git_in_place"
            ? record.review?.approvalOperationId
            : undefined;
    if (record.execution && !attemptId && !retainedReviewOperationId) return undefined;
    const currentRoot = currentAttachedProjectRoot(record);
    const cwd = options?.confirmDelivery ? attachedAttemptRoot(record) : currentRoot;
    if (cwd !== currentRoot) {
        const current = projects.checkout.inspect(currentRoot);
        const attempt = projects.checkout.inspect(cwd);
        if (
            current.kind !== "existing" ||
            attempt.kind !== "existing" ||
            current.identity.projectId !== attempt.identity.projectId ||
            current.identity.executionAccountHome !== attempt.identity.executionAccountHome ||
            current.identity.personalOwner.kind !== attempt.identity.personalOwner.kind ||
            current.identity.personalOwner.identity !== attempt.identity.personalOwner.identity
        )
            return undefined;
    }
    try {
        return await (
            await openAttachedPlanWorkflow(record, cwd)
        ).readProgress({
            ...options,
            attemptId,
            retainedReviewOperationId,
        });
    } catch (error) {
        if (error instanceof WorkflowAttemptChangedError) return undefined;
        throw error;
    }
}

/** Read the saved worktree even after Core clears its reservation during delivery cleanup. */
async function readAttachedRegisteredWorktree(record: AttachedWorkflowRecord) {
    const execution = record.execution;
    const attemptId = recordedExecutionAttemptId(execution);
    if (!attemptId || execution?.executionMode === "non_git_in_place") return null;
    return await readCheckoutWorktree(attachedAttemptRoot(record), attemptId);
}

/** Distinguish a lost Attached start receipt from an attempt started through another flow. */
async function hasSequenceExecutionReservation(record: AttachedWorkflowRecord, attrs?: PlanFrontMatter) {
    const operationId = record.review?.approvalOperationId;
    if (!record.sequence || !record.plan || !operationId) return false;
    if (attrs?.retainedReviewExecution?.reviewOperationId === operationId) return true;
    const cwd = currentAttachedProjectRoot(record);
    return (
        (await checkoutPlanAccess.readExecutionAttemptId(cwd, record.plan.planId)) === operationId ||
        (await readAttachedAttemptProgress(record))?.attemptId === operationId
    );
}

async function nextActionFor(record: AttachedWorkflowRecord): Promise<AttachedNextAction> {
    const pending = record.pendingAction;
    if (record.state === "validating") {
        if (await validationOperationIsActive(record)) {
            const progress = record.plan ? (await readAttachedAttemptProgress(record))?.validation : undefined;
            return {
                kind: "validation_running",
                operationId: record.validation?.operationId,
                operation: record.validation?.operation,
                startedAt: record.validation?.holder?.startedAt,
                ...(progress && {
                    progress: { phase: progress.phase, checkpointState: progress.state, updatedAt: progress.updatedAt },
                }),
                guidance: "Core validation is active. Wait for the current call; inspect status for progress.",
            };
        }
        if (
            record.validation?.request &&
            record.validation.actionId &&
            !record.validation.resume &&
            !record.validation.operationId
        ) {
            const request = record.validation.request;
            if (request.kind === "recorder") return { kind: "recorder", actionId: record.validation.actionId, request };
            if (request.kind === "decision" && request.interaction.type === "code_review") {
                return {
                    kind: "code_review",
                    actionId: record.validation.actionId,
                    request,
                    ...(record.validation.chat?.turns.find((turn) => turn.reply === undefined) && {
                        chat: record.validation.chat.turns.find((turn) => turn.reply === undefined),
                    }),
                };
            }
            return { kind: "validation", actionId: record.validation.actionId, request };
        }
        return {
            kind: "validation_recovery",
            guidance: record.validation?.reason || "Call start_validation to resume Core validation.",
            resultKind: record.validation?.resultKind,
            recovery: record.validation?.recovery,
        };
    }
    if (record.state === "reviewed" && record.plan) {
        return {
            kind: "validation_recovery",
            guidance: "Call start_validation to continue delivery.",
        };
    }
    if (record.state === "triaging" && pending) return { kind: "triage", ...pending };
    if (record.state === "awaiting_planning" && pending) {
        const location = record.plan
            ? await checkoutPlanLocations.inspect(currentAttachedProjectRoot(record), record.plan.planName, {
                  loadFromTarget: true,
              })
            : null;
        const planningRequired = record.planningActionId !== pending.actionId || Boolean(location?.planningNotStarted);
        const ready = !planningRequired && (!record.plan || location?.plan?.attrs.planId === record.plan.planId);
        return {
            kind: "plan",
            ...pending,
            projectSetup: await projectSetupFor(currentAttachedProjectRoot(record)),
            planningRequired: !ready,
            ...(record.plan && { planName: record.plan.planName, planId: record.plan.planId }),
            ...(ready && {
                planningCwd: location?.documentRoot || currentAttachedProjectRoot(record),
                ...(record.plan && {
                    planPath: location!.plan!.path,
                }),
            }),
        };
    }
    if (record.state === "awaiting_review" && record.plan && record.review) {
        return {
            kind: "review",
            round: record.review.round,
            planName: record.plan.planName,
            ...(record.review.chat?.turns.find((turn) => turn.reply === undefined) && {
                chat: record.review.chat.turns.find((turn) => turn.reply === undefined),
            }),
        };
    }
    if (record.state === "plan_ready" && record.plan) {
        if (
            record.review?.outcome?.approvalAction !== "run" ||
            record.review.approvalControllerRevision === undefined
        ) {
            return {
                kind: "plan_saved",
                planName: record.plan.planName,
                guidance: record.sequence
                    ? "The Sequence is saved. Open its grouped review again to decide whether to start its first child."
                    : "The Plan is Ready For Work, saved for later. Use the host's RunWield implementation entrypoint to start it.",
            };
        }
        return {
            kind: "plan_ready",
            planName: record.plan.planName,
            guidance: "The Plan is ready for work. Call start_execution now, then dispatch a fresh host worker.",
        };
    }
    if (record.state === "awaiting_consent" && record.pendingConsent) {
        return {
            kind: "consent",
            actionId: record.pendingConsent.actionId,
            consentKind: record.pendingConsent.kind,
            disclosure: record.pendingConsent.disclosure,
        };
    }
    if (record.state === "implementing" && record.execution && record.plan && pending) {
        const projectRoot = currentAttachedProjectRoot(record);
        const executionCwd = record.execution.executionCwd || projectRoot;
        const packagePlan = await checkoutPlanDocuments.open(projectRoot).evidenceById(record.plan.planId);
        return {
            kind: "implementation",
            ...pending,
            planName: record.plan.planName,
            planPath: packagePlan.path,
            planRevision: packagePlan.revision,
            documentAccess:
                "Read the canonical Plan with read_plan using this workflowId and actionId. Core supplies its text and revision without host filesystem access. Follow every page; do not create a repository copy or link.",
            executionCwd,
            executionMode: record.execution.executionMode || "worktree",
            worktreeBranch: record.execution.worktreeBranch,
            disclosure:
                record.execution.executionMode === "worktree"
                    ? "RunWield prepared this isolated worktree and branch. The invoking checkout is preserved except the RunWield-owned .gitignore block."
                    : "With recorded consent, implementation edits current files directly without Git isolation/recovery.",
        };
    }
    if (record.state === "implemented" && record.plan) {
        return {
            kind: "implemented",
            planName: record.plan.planName,
            guidance:
                (record.execution?.executionMode === "worktree"
                    ? "Core saved the implementation Git checkpoint and completed the registry entry. "
                    : "Implementation is recorded in the consented current directory. ") +
                "Call start_validation now. Publication remains pending. This is not Verified.",
        };
    }
    if (record.closure?.reason === "role_handoff") {
        return { kind: "role_handoff", role: record.closure.role };
    }
    if (record.closure?.reason === "delivered" && record.plan) {
        return {
            kind: "delivered",
            planName: record.plan.planName,
            workRecord: record.closure.workRecord,
            completionMode: record.closure.completionMode || "publication",
            guidance: `${
                record.closure.completionMode === "in_place"
                    ? "Consented in-place completion is proven; no Git publication is claimed."
                    : "Publication is proven."
            } Work Record supersession proposals are deferred; use wld wr supersede. Suggest manual checks from the Plan in the host conversation; do not save those checks.`,
        };
    }
    return record.closure?.reason === "plan_advanced_in_core" || record.closure?.reason === "sequence_review_finished"
        ? { kind: "return_to_host", ...record.closure }
        : { kind: "return_to_host", reason: "unsupported_in_preview" };
}

/** Project the canonical Plan position without writing an Attached record. */
async function reconcilePlanPosition(record: AttachedWorkflowRecord): Promise<AttachedWorkflowRecord> {
    const holder = record.validation?.holder;
    // Core can publish and prune the registry before the active call saves its Attached receipt.
    // Neither delivery nor Core-advance projection may take that call's claimed revision.
    if (
        holder &&
        !(await attachedValidationHolderSettled(locateAttachedWorkflows(currentAttachedProjectRoot(record)), holder)) &&
        !(await isLockHolderGone(JSON.stringify(holder)))
    )
        return record;
    if (
        !record.plan ||
        ![
            "awaiting_review",
            "plan_ready",
            "awaiting_consent",
            "implementing",
            "implemented",
            "validating",
            "reviewed",
        ].includes(record.state)
    )
        return record;
    // The Sequence container remains the review authority until a decision names a child.
    // An already saved container can legitimately be Ready For Work while its new review is pending.
    if (record.sequence?.parent.planId === record.plan.planId) return record;
    const canSettleValidation = record.state === "validating" || record.state === "reviewed";
    const documents = checkoutPlanDocuments.open(currentAttachedProjectRoot(record));
    const plan = await documents.evidenceById(record.plan.planId).catch((error) => {
        if (error instanceof PlanNotFoundError) return null;
        throw error;
    });
    const archived = plan
        ? Boolean(plan.attrs.archivedAt)
        : Boolean(await documents.archived(record.plan.planId, true));
    if (!plan && !archived) {
        if (record.execution) return record;
        throw new PlanNotFoundError(record.plan.planId);
    }
    const status = archived ? "archived" : plan?.attrs.status;
    if (canSettleValidation && status === "verified" && record.execution) {
        const registered = await readAttachedRegisteredWorktree(record);
        if (
            registered &&
            (registered.planId !== record.plan.planId ||
                (registered.status !== "planning" && registered.status !== "abandoned"))
        )
            return record;

        const progress = await readAttachedAttemptProgress(record, { confirmDelivery: true });
        const delivery = progress?.confirmedDelivery;
        if (!registered && delivery?.completionMode === "publication") {
            return {
                ...record,
                state: "closed",
                pendingAction: null,
                validation: null,
                closure: {
                    reason: "delivered",
                    completionMode: delivery.completionMode,
                    workRecord: delivery.workRecord,
                },
            };
        }
        // Keep the exact attempt open when Core still needs to prove or settle delivery.
        const attemptId = recordedExecutionAttemptId(record.execution);
        if (
            (progress &&
                (progress.publication !== "none" || plan?.attrs.deliveryEvidence?.mode === "non_git_in_place")) ||
            (attemptId && plan?.attrs.publicationObservation?.attemptId === attemptId)
        )
            return record;
    }
    const request = record.validation?.request;
    if (
        record.state === "validating" &&
        request?.kind === "decision" &&
        request.interaction.type === "code_review" &&
        !record.validation?.resume &&
        !record.validation?.holder
    ) {
        const saved = (await readAttachedAttemptProgress(record))?.pendingAction;
        if (saved?.kind !== "decision" || !sameHostIdentity(saved.identity, request.identity))
            return {
                ...record,
                validation: {
                    coverage: [],
                    reason: "The Code Review changed in Core. Call start_validation to restore the current wait.",
                },
            };
    }

    if (record.state === "validating" && ["implemented", "validated_ci", "reviewed"].includes(status || "")) {
        return record;
    }
    if (record.state === "reviewed" && status === "reviewed") return record;
    if (
        status === "in_progress" &&
        (record.execution || record.state === "plan_ready" || record.state === "awaiting_consent")
    )
        return record;
    // Core's validation phase reads back as status "implemented" plus a
    // validationPhase marker; a semantic or delivery phase means Core already
    // accepted the implementation, so it advances past this preview's scope.
    const advancedIntoValidation =
        plan?.attrs.validationPhase === "semantic" || plan?.attrs.validationPhase === "delivery";
    if (status === "implemented" && record.execution && !advancedIntoValidation) {
        // A lifecycle event alone is not acceptance: Core may still owe the Git
        // checkpoint and registry settlement. Keep the issued action for retry.
        if (record.execution.executionMode === "worktree") {
            const entry = await readAttachedRegisteredWorktree(record);
            if (entry?.planId !== record.plan.planId || entry.status !== "completed") return record;
        }
        return record.state === "implemented" ? record : { ...record, state: "implemented", pendingAction: null };
    }
    if (status === "approved" || status === "ready_for_work" || status === "ready_for_decomposition") {
        // A later Core approval must not inherit an earlier Attached Approve & Run.
        // This is only a projection; status never changes the saved round or Plan.
        const parentId = plans.identity.parse(record.sequence?.parent.planId);
        const approvalOperationId = record.review?.approvalOperationId;
        const sequenceAuthority =
            parentId && approvalOperationId
                ? await readAttachedSequenceApproval(currentAttachedProjectRoot(record), {
                      planId: parentId,
                      operationId: approvalOperationId,
                  })
                : undefined;
        if (
            record.review &&
            (parentId && approvalOperationId
                ? sequenceAuthority?.evidence.planId !== record.plan.planId
                : (record.review.approvalControllerEvidence
                      ? !plan ||
                        record.review.approvalControllerEvidence !==
                            checkoutPlanApproval.controllerEvidenceFor(plan.attrs)
                      : record.review.approvalControllerRevision !== undefined &&
                        record.review.approvalControllerRevision !== plan?.controllerRevision) ||
                  (record.review.approvalRevision !== undefined &&
                      record.review.approvalRevision !== plan?.revision)) &&
            !(await hasSequenceExecutionReservation(record, plan?.attrs))
        ) {
            record = {
                ...record,
                review: {
                    ...record.review,
                    approvalControllerRevision: undefined,
                    approvalRevision: undefined,
                    approvalControllerEvidence: undefined,
                    approvalOperationId: undefined,
                },
            };
        }
        if (record.state === "awaiting_consent" || record.state === "implementing") return record;
        return record.state === "plan_ready" ? record : { ...record, state: "plan_ready", pendingAction: null };
    }
    if (status === "draft") {
        if (record.state === "awaiting_review") return record;
        if (record.sequence) {
            return {
                ...record,
                state: "closed",
                pendingConsent: null,
                pendingAction: null,
                closure: {
                    reason: "sequence_review_finished",
                    message: "The approved child changed. Open the saved Sequence to review it again.",
                },
            };
        }
        return {
            ...record,
            state: "awaiting_planning",
            pendingAction: {
                actionId: `${record.review?.actionId ?? record.workflowId}:core-feedback`,
                role: "planner",
                contractVersion: ATTACHED_PLANNER_CONTRACT_VERSION,
                note: "The Plan changed in Core. Read the Plan Events before revising and submitting it again.",
            },
        };
    }
    if (
        record.state === "implementing" &&
        !advancedIntoValidation &&
        ![
            // "reviewed" is the current vocabulary for completed code review;
            // the validated_* names are retained for records written before it.
            "reviewed",
            "validated_ci",
            "reviewed",
            "validated",
            "verified",
            "user_verified",
            "closed_without_verification",
            "archived",
        ].includes(status || "")
    )
        return record;
    return {
        ...record,
        state: "closed",
        pendingAction: null,
        closure: {
            reason: "plan_advanced_in_core",
            message: `The Plan advanced in Core to ${status}. No Attached browser review is pending.`,
        },
    };
}

async function viewOf(
    record: AttachedWorkflowRecord,
    recovery: ProjectMovedRecovery | null = null,
): Promise<AttachedWorkflowView> {
    return await projectedViewOf(recovery ? record : await reconcilePlanPosition(record), recovery);
}

function presentAttachedReview({
    documentRevision: _displayed,
    submission: _submission,
    approvalRevision: _approvalRevision,
    approvalControllerEvidence: _approvalControllerEvidence,
    approvalOperationId: _approvalOperationId,
    ...round
}: NonNullable<AttachedWorkflowRecord["review"]>) {
    return round;
}

async function nextAttachedSequenceChild(record: AttachedWorkflowRecord): Promise<AttachedPlanReference | undefined> {
    if (
        !record.sequence ||
        !record.plan ||
        record.closure?.reason !== "delivered" ||
        record.closure.completionMode !== "publication"
    )
        return;
    const { documentRoot, plan, archived } = await checkoutPlanLocations.inspect(
        currentAttachedProjectRoot(record),
        record.sequence.parent.planName,
    );
    if (archived) return;
    if (!plan || plan.readAvailability?.kind === "pending") throw new Error("The Sequence catalog is unavailable.");
    if (
        plan.attrs.planId !== record.sequence.parent.planId ||
        !isSequencePlan(plan.attrs) ||
        plan.attrs.status !== "ready_for_work"
    )
        return;
    const members = await checkoutPlanDocuments.open(documentRoot).children(record.sequence.parent.planName);
    if (members.some(({ readAvailability }) => readAvailability?.kind === "pending"))
        throw new Error("The Sequence catalog is unavailable.");
    const children = members
        .filter(({ attrs }) => isPlannedChangeClassification(attrs.classification))
        .map((child) =>
            child.attrs.planId === record.plan?.planId
                ? { ...child, attrs: { ...child.attrs, status: "verified" as const } }
                : child,
        )
        .sort(compareChildPlansByOrder);
    if (epicChildOrderProblem(children)) return;
    const next = children.find(
        ({ attrs }) =>
            !["validated", "verified", "user_verified", "closed_without_verification"].includes(attrs.status),
    );
    if (!next?.attrs.planId || !["draft", "approved", "ready_for_work"].includes(next.attrs.status)) return;
    if (
        resolveSiblingChildPlanDependencyStates(
            record.sequence.parent.planName,
            next.attrs.dependencies || [],
            children,
        ).some(({ state }) => state !== "verified" && state !== "user_verified")
    )
        return;
    return { planId: next.attrs.planId, planName: next.name };
}

/** Render one projection without reopening reconciliation during the same status read. */
async function projectedViewOf(
    record: AttachedWorkflowRecord,
    recovery: ProjectMovedRecovery | null = null,
): Promise<AttachedWorkflowView> {
    let nextAction = await nextActionFor(record);
    // A catalog interruption cannot hold up the completed child's delivery receipt.
    let nextChild: AttachedPlanReference | undefined;
    if (!recovery && nextAction.kind === "delivered") {
        try {
            nextChild = await nextAttachedSequenceChild(record);
            if (nextChild) {
                nextAction.guidance += ` Next in the Sequence: ${nextChild.planName}. Ask the user to make a separate decision before starting that child.`;
            }
        } catch {
            nextAction = {
                kind: "validation_recovery",
                retryWith: "status",
                guidance:
                    "Publication is proven. Retry status to read the next saved Sequence step when the Plan catalog is available.",
            };
        }
    }
    return {
        workflowId: record.workflowId,
        originHost: record.evidence.host,
        requestSummary: summarizeAttachedRequest(record.request.text),
        revision: record.revision,
        state: record.state,
        nextAction,
        triageOutcome: record.triageOutcome,
        plan: record.plan,
        ...(record.sequence && { sequence: { ...record.sequence, ...(nextChild && { nextChild }) } }),
        review: record.review ? presentAttachedReview(record.review) : null,
        execution: record.execution,
        pendingConsent: record.pendingConsent,
        closure: record.closure,
        recovery,
    };
}

async function rejected(
    operation: AttachedOperationName,
    rejection: AttachedRejection,
    record?: AttachedWorkflowRecord,
): Promise<AttachedOperationResult> {
    return { ok: false, operation, rejection, ...(record ? { workflow: await viewOf(record) } : {}) };
}

function rejection(code: AttachedRejectionCode, message: string): AttachedRejection {
    return { code, message };
}

function movedRecovery(location: AttachedWorkflowLocation, record: AttachedWorkflowRecord): ProjectMovedRecovery {
    return { case: "project_moved", recordedProjectRoot: record.projectRoot, currentProjectRoot: location.projectRoot };
}

/** Save `decision.next`; on a lost race, decide again against the record that won. */
async function commit(
    location: AttachedWorkflowLocation,
    operation: AttachedOperationName,
    expectedRevision: number | null,
    decision: Decision,
    decide: Decide,
): Promise<AttachedOperationResult> {
    if (!decision.next) return decision.result;
    const written = await writeAttachedWorkflowRecord(location, decision.next, expectedRevision);
    if (written.status === "written") return decision.result;
    if (written.status === "busy") {
        return await rejected(
            operation,
            rejection("workflow_busy", "Another RunWield process holds this workflow. Retry."),
        );
    }
    if (!written.current) {
        return await rejected(operation, rejection("workflow_not_found", "The workflow no longer exists."));
    }
    return (await decide(written.current)).result;
}

async function checkWorkflowOperation(
    operation: AttachedOperationName,
    envelope: WorkflowOperationEnvelope<{ actionId: string }>,
    current: AttachedWorkflowRecord,
    pendingState: AttachedWorkflowRecord["state"],
): Promise<Decision | null> {
    const check = checkAttachedOperation(current, envelope, pendingState);
    if (check.kind === "replay") return { result: check.result };
    if (check.kind === "rejected") return { result: await rejected(operation, check.rejection, current) };
    return null;
}

/** The next revision with `changes` applied and this operation's result saved for replay. */
async function accept(
    operation: AttachedOperationName,
    envelope: WorkflowOperationEnvelope<{ actionId?: string }>,
    current: AttachedWorkflowRecord,
    changes: RecordChanges,
): Promise<Decision> {
    const now = new Date().toISOString();
    const next = scrubAttachedChat({ ...current, ...changes, revision: current.revision + 1, updatedAt: now });
    const result: AttachedOperationResult = { ok: true, operation, workflow: await viewOf(next) };
    next.acceptedOperations = {
        ...next.acceptedOperations,
        [envelope.operationId]: {
            result: withoutAttachedChat(result),
            evidence: { ...envelope.evidence, coreVersion: VERSION },
            acceptedAt: now,
        },
    };
    return { result, next };
}

/** Load the record an operation names, or the rejection that ends the operation. */
async function loadForOperation(
    operation: AttachedOperationName,
    location: AttachedWorkflowLocation,
    workflowId: string,
): Promise<{ record: AttachedWorkflowRecord } | { result: AttachedOperationResult }> {
    const loaded = await loadAttachedWorkflowRecord(location, workflowId);
    if (loaded.status === "missing") {
        return {
            result: await rejected(
                operation,
                rejection("workflow_not_found", "No Attached Workflow has this workflowId."),
            ),
        };
    }
    if (loaded.status === "moved" || !attachedWorkflowBelongsToLocation(location, loaded.record)) {
        return {
            result: await rejected(
                operation,
                rejection("project_moved", `This workflow belongs to ${loaded.record.projectRoot}.`),
            ),
        };
    }
    return { record: loaded.record };
}

export async function activate(envelope: ActivateEnvelope): Promise<AttachedOperationResult> {
    const location = locateAttachedWorkflows(envelope.projectRoot);
    if (location.foreignStorageRoot)
        return await rejected("activate", rejection("project_moved", "Workflow storage belongs to another Project."));
    const workflowId = attachedWorkflowIdFor(
        location.bindings?.[0]?.attachedRoot ?? location.projectRoot,
        envelope.operationId,
    );
    const replay = async (current: AttachedWorkflowRecord): Promise<Decision> => {
        const saved = Object.hasOwn(current.acceptedOperations, envelope.operationId)
            ? current.acceptedOperations[envelope.operationId]
            : undefined;
        return {
            result:
                saved?.result ??
                (await rejected("activate", rejection("revision_conflict", "This workflow already exists."), current)),
        };
    };

    const loaded = await loadAttachedWorkflowRecord(location, workflowId);
    if (loaded.status === "moved")
        return await rejected("activate", rejection("project_moved", "Workflow belongs to another Project."));
    if (loaded.status !== "missing") return (await replay(loaded.record)).result;

    let selectedPlan: AttachedPlanReference | null = null;
    if (envelope.payload.existingPlan) {
        try {
            selectedPlan = (await resolvePlanningSelection(location.projectRoot, envelope.payload.existingPlan)).plan;
        } catch (error) {
            return await rejected(
                "activate",
                rejection("invalid_input", error instanceof Error ? error.message : String(error)),
            );
        }
    }

    const now = new Date().toISOString();
    const compatibility = assessCompatibility(envelope.evidence);
    const evidence = { ...envelope.evidence, coreVersion: VERSION, compatibility };
    const record: AttachedWorkflowRecord = {
        validation: null,
        schemaVersion: 1,
        workflowId,
        revision: 1,
        projectRoot: location.projectRoot,
        request: { text: envelope.payload.requestText, hostRequestId: envelope.payload.hostRequestId },
        evidence,
        state: "triaging",
        pendingAction: {
            actionId: crypto.randomUUID(),
            role: "router",
            contractVersion: ATTACHED_TRIAGE_CONTRACT_VERSION,
        },
        acceptedOperations: {},
        triageOutcome: null,
        plan: selectedPlan,
        review: null,
        execution: null,
        pendingConsent: null,
        closure: null,
        createdAt: now,
        updatedAt: now,
    };
    const result: AttachedOperationResult = {
        ok: true,
        operation: "activate",
        workflow: await viewOf(record),
        compatibility,
    };
    record.acceptedOperations[envelope.operationId] = { result, evidence, acceptedAt: now };
    return await commit(location, "activate", null, { result, next: record }, replay);
}

/** Start an explicitly requested review of an existing Sequence without entering Triage or planning. */
export async function openSequenceReview(envelope: OpenSequenceReviewEnvelope): Promise<AttachedOperationResult> {
    const operation = "open_sequence_review";
    const location = locateAttachedWorkflows(envelope.projectRoot);
    if (location.foreignStorageRoot)
        return await rejected(operation, rejection("project_moved", "Workflow storage belongs to another Project."));
    const workflowId = attachedWorkflowIdFor(
        location.bindings?.[0]?.attachedRoot ?? location.projectRoot,
        `${operation}\n${envelope.operationId}`,
    );
    const replay = async (current: AttachedWorkflowRecord): Promise<Decision> => {
        const saved = Object.hasOwn(current.acceptedOperations, envelope.operationId)
            ? current.acceptedOperations[envelope.operationId]
            : undefined;
        if (
            !saved ||
            current.sequence?.parent.planId !== envelope.payload.planId ||
            attachedHost(saved.evidence.host)?.id !== attachedHost(envelope.evidence.host)?.id
        ) {
            return {
                result: await rejected(
                    operation,
                    rejection("revision_conflict", "This operation already opened a different review."),
                ),
            };
        }
        return { result: saved.result };
    };
    const loaded = await loadAttachedWorkflowRecord(location, workflowId);
    if (loaded.status === "moved")
        return await rejected(operation, rejection("project_moved", "Workflow belongs to another Project."));
    if (loaded.status === "found") return (await replay(loaded.record)).result;

    const projectRoot = envelope.projectRoot;
    let prepared: Awaited<ReturnType<typeof prepareSavedSequenceSelection>>;
    try {
        prepared = await prepareSavedSequenceSelection(projectRoot, envelope.payload.planId);
    } catch (error) {
        return await rejected(
            operation,
            rejection("invalid_input", error instanceof Error ? error.message : String(error)),
        );
    }
    const { parent, plan, displayedVersion } = prepared;
    const documentRevision = planReviewDocumentRevision(displayedVersion);
    if (!documentRevision)
        return await rejected(operation, rejection("invalid_outcome", "The Sequence review is unavailable."));
    const now = new Date().toISOString();
    const compatibility = assessCompatibility(envelope.evidence);
    const evidence = { ...envelope.evidence, coreVersion: VERSION, compatibility };
    const record: AttachedWorkflowRecord = {
        schemaVersion: 1,
        workflowId,
        revision: 1,
        projectRoot: location.projectRoot,
        currentProjectRoot: projectRoot,
        request: { text: `Review saved Sequence ${parent.planName}`, hostRequestId: envelope.operationId },
        evidence,
        state: "awaiting_review",
        pendingAction: null,
        acceptedOperations: {},
        triageOutcome: null,
        plan: parent,
        sequence: { parent },
        review: {
            round: 1,
            actionId: crypto.randomUUID(),
            planRevision: plan.revision,
            controllerRevision: plan.controllerRevision,
            documentRevision,
            waitingReason: "user_decision",
            status: "pending",
        },
        execution: null,
        pendingConsent: null,
        closure: null,
        createdAt: now,
        updatedAt: now,
    };
    const result: AttachedOperationResult = {
        ok: true,
        operation,
        workflow: await projectedViewOf(record),
        compatibility,
    };
    record.acceptedOperations[envelope.operationId] = { result, evidence, acceptedAt: now };
    return await commit(location, operation, null, { result, next: record }, replay);
}

async function prepareSavedSequenceSelection(projectRoot: string, planId: string) {
    const selected = await checkoutPlanDocuments.open(projectRoot).evidenceById(planId);
    if (!selected || selected.planId !== planId || !isSequencePlan(selected.attrs))
        throw new Error("Select the parent Plan ID of a saved Sequence in this Project.");
    const parent = { planId, planName: selected.planName };
    return { parent, ...(await prepareAttachedSequenceReview(projectRoot, parent)) };
}

export async function triageReport(envelope: TriageReportEnvelope): Promise<AttachedOperationResult> {
    const location = locateAttachedWorkflows(envelope.projectRoot);
    const decide = async (current: AttachedWorkflowRecord): Promise<Decision> => {
        const checked = await checkWorkflowOperation("triage_report", envelope, current, "triaging");
        if (checked) return checked;
        const route = routeAttachedTriage(envelope.payload.outcome);
        if (!route) {
            return {
                result: await rejected(
                    "triage_report",
                    rejection(
                        "invalid_outcome",
                        "The Triage outcome needs a valid routingIntent, complexity, and summary.",
                    ),
                    current,
                ),
            };
        }
        const { report: outcome } = route;
        if (route.kind === "role_handoff") {
            return await accept("triage_report", envelope, current, {
                state: "closed",
                pendingAction: null,
                triageOutcome: outcome,
                closure: {
                    reason: "role_handoff",
                    routingIntent: route.routingIntent,
                    role: route.agentName,
                },
            });
        }
        if (route.kind === "unsupported_in_preview") {
            return await accept("triage_report", envelope, current, {
                state: "closed",
                pendingAction: null,
                triageOutcome: outcome,
                closure: { reason: "unsupported_in_preview", routingIntent: outcome.routingIntent },
            });
        }
        return await accept("triage_report", envelope, current, {
            state: "awaiting_planning",
            pendingAction: {
                actionId: crypto.randomUUID(),
                role: route.agentName,
                contractVersion: ATTACHED_PLANNER_CONTRACT_VERSION,
            },
            triageOutcome: outcome,
        });
    };

    const loaded = await loadForOperation("triage_report", location, envelope.workflowId);
    if ("result" in loaded) return loaded.result;
    return await commit(location, "triage_report", loaded.record.revision, await decide(loaded.record), decide);
}

/** Explicit planning entry, including continuation of an older unbound workflow. */
export async function startPlanning(envelope: StartPlanningEnvelope): Promise<AttachedOperationResult> {
    const location = locateAttachedWorkflows(envelope.projectRoot);
    const transaction = await transactAttachedWorkflowRecord<AttachedOperationResult>(
        location,
        envelope.workflowId,
        async (current): Promise<Decision> => {
            if (!current)
                return {
                    result: await rejected(
                        "start_planning",
                        rejection("workflow_not_found", "The workflow no longer exists."),
                    ),
                };
            if (!attachedWorkflowBelongsToLocation(location, current))
                return {
                    result: await rejected(
                        "start_planning",
                        rejection("project_moved", "The project location changed."),
                    ),
                };
            const checked = await checkWorkflowOperation("start_planning", envelope, current, "awaiting_planning");
            if (checked) return checked;
            try {
                const selection = envelope.payload.existingPlan || current.plan;
                if (
                    current.plan &&
                    selection &&
                    (current.plan.planId !== selection.planId ||
                        current.plan.planName !== canonicalizeStoredPlanName(selection.planName).name)
                ) {
                    throw new Error("This workflow is already bound to a different Plan.");
                }
                let plan = current.plan;
                if (selection) {
                    const selected = await resolvePlanningSelection(location.projectRoot, selection);
                    plan =
                        current.planningActionId === envelope.payload.actionId && !selected.location.planningNotStarted
                            ? selected.plan
                            : await prepareAttachedPlanning(location.projectRoot, selected);
                }
                return await accept("start_planning", envelope, current, {
                    state: current.state,
                    pendingAction: current.pendingAction,
                    plan,
                    planningActionId: envelope.payload.actionId,
                });
            } catch (error) {
                return {
                    result: await rejected(
                        "start_planning",
                        rejection("invalid_input", error instanceof Error ? error.message : String(error)),
                        current,
                    ),
                };
            }
        },
    );
    return transaction.status === "busy"
        ? await rejected(
              "start_planning",
              rejection("workflow_busy", "Another RunWield process holds this workflow. Retry."),
          )
        : transaction.result;
}

type PlanSubmission =
    | ({ ok: true; plan: AttachedPlanReference } & Pick<SubmittedPlanVersion, "revision" | "controllerRevision">)
    | { ok: false; message: string };

/**
 * Make the written Plan a RunWield Plan: the Plan file steps of Core's `plan_written`
 * without its Hosted Session or review. Every check runs before the first write, so a
 * rejected submission leaves the Plan file as it was. The Plan stays `draft`.
 */
async function submitPlanDocument(
    projectRoot: string,
    payload: PlanWrittenPayload,
    triage: TriageOutcome,
    expectedPlan: AttachedPlanReference | null,
): Promise<PlanSubmission> {
    try {
        const planName = canonicalizeStoredPlanName(payload.planName).name;
        if (expectedPlan && planName !== expectedPlan.planName) {
            return { ok: false, message: "Submit only the Plan bound to this workflow." };
        }
        assertNotReservedEpicArtifactPlanName(planName);
        if (isHiddenPlanName(planName)) throw new Error(`Plan is archived or hidden: ${planName}`);
        const contextMarkdown = payload.contextMarkdown;
        const submission: PlanSubmissionOptions = {
            expectedPlanId: expectedPlan?.planId,
            requirePlanningStarted: true,
            prepareAuthor:
                contextMarkdown === undefined
                    ? undefined
                    : () => {
                          const policy = resolvePlanExecutionPolicy({
                              ...triage,
                              executionAgent: payload.executionAgent,
                              collaborationRecommendation: payload.collaborationRecommendation,
                          });
                          if (!policy.ok) throw new Error(policy.error);
                          return {
                              contextMarkdown,
                              validationMarkdown: payload.validationMarkdown,
                              expectedRevision: payload.expectedRevision,
                              definition: {
                                  classification: "PLANNED_CHANGE",
                                  summary: triage.summary,
                                  workKind: triage.workKind,
                                  complexity: triage.complexity,
                                  ...payload.definition,
                                  executionAgent: policy.policy.executionAgent,
                                  collaborationRecommendation: policy.policy.collaborationRecommendation,
                              },
                          };
                      },
        };
        const submit = async ({ plan, submitDefinition }: PlanSubmissionDocument): Promise<PlanSubmission> => {
            const updates: Partial<PlanFrontMatter> = {
                classification: triage.classification,
                complexity: triage.complexity,
            };
            if (triage.workKind) updates.workKind = triage.workKind;
            if (payload.executionAgent !== undefined) updates.executionAgent = payload.executionAgent;
            if (payload.collaborationRecommendation !== undefined)
                updates.collaborationRecommendation = payload.collaborationRecommendation;
            const policy = resolvePlanExecutionPolicy({ ...plan.attrs, ...updates });
            if (!policy.ok) {
                return {
                    ok: false,
                    message:
                        `${policy.error} Correct executionAgent or collaborationRecommendation in the call or in ` +
                        `docs/plans/${planName}.md, then call plan_written again.`,
                };
            }

            const submittedPlan = await submitDefinition(updates);
            return {
                ok: true,
                plan: { planId: submittedPlan.planId, planName },
                revision: submittedPlan.revision,
                controllerRevision: submittedPlan.controllerRevision,
            };
        };
        return (
            (await withPlanSubmission(projectRoot, planName, submission, submit)) ?? {
                ok: false,
                message: `docs/plans/${planName}.md not found. Write the Plan first, then call plan_written again.`,
            }
        );
    } catch (error) {
        return { ok: false, message: error instanceof Error ? error.message : String(error) };
    }
}

export async function planWritten(envelope: PlanWrittenEnvelope): Promise<AttachedOperationResult> {
    const location = locateAttachedWorkflows(envelope.projectRoot);
    const loaded = await loadForOperation("plan_written", location, envelope.workflowId);
    if ("result" in loaded) return loaded.result;
    const transaction = await transactAttachedWorkflowRecord<AttachedOperationResult>(
        location,
        envelope.workflowId,
        async (current): Promise<Decision> => {
            if (!current) {
                return {
                    result: await rejected(
                        "plan_written",
                        rejection("workflow_not_found", "The workflow no longer exists."),
                    ),
                };
            }
            current = await reconcilePlanPosition(current);
            const checked = await checkWorkflowOperation("plan_written", envelope, current, "awaiting_planning");
            if (checked) return checked;
            if (!current.triageOutcome) {
                return {
                    result: await rejected(
                        "plan_written",
                        rejection("invalid_outcome", "This workflow has no Triage outcome."),
                        current,
                    ),
                };
            }
            const submitted = await submitPlanDocument(
                currentAttachedProjectRoot(current),
                envelope.payload,
                current.triageOutcome,
                current.plan,
            );
            if (!submitted.ok) {
                return {
                    result: await rejected("plan_written", rejection("invalid_outcome", submitted.message), current),
                };
            }
            return await accept("plan_written", envelope, current, {
                state: "awaiting_review",
                pendingAction: null,
                plan: submitted.plan,
                review: {
                    round: (current.review?.round ?? 0) + 1,
                    actionId: crypto.randomUUID(),
                    planRevision: submitted.revision,
                    controllerRevision: submitted.controllerRevision,
                    waitingReason: "user_decision",
                    status: "pending",
                },
            });
        },
    );
    return transaction.status === "busy"
        ? await rejected(
              "plan_written",
              rejection("workflow_busy", "Another RunWield process holds this workflow. Retry."),
          )
        : transaction.result;
}

const NON_GIT_DISCLOSURE =
    "Git is not available for this project. RunWield recommends Git for isolated worktree execution and diff-based review and merge-back. Proceeding edits current files directly and skips Git-only isolation/recovery. Proceed and remember consent for planned Plan work, or decline?";

/** Prepare through the same Core authority as Session execution; no host model turn. */
export async function startExecution(envelope: StartExecutionEnvelope): Promise<AttachedOperationResult> {
    const location = locateAttachedWorkflows(envelope.projectRoot);
    const loaded = await loadForOperation("start_execution", location, envelope.workflowId);
    if ("result" in loaded) return loaded.result;
    const transaction = await transactAttachedWorkflowRecord<AttachedOperationResult>(
        location,
        envelope.workflowId,
        async (current): Promise<Decision> => {
            if (!current) {
                return {
                    result: await rejected(
                        "start_execution",
                        rejection("workflow_not_found", "The workflow no longer exists."),
                    ),
                };
            }
            const saved = Object.hasOwn(current.acceptedOperations, envelope.operationId)
                ? current.acceptedOperations[envelope.operationId]
                : undefined;
            if (saved) return { result: saved.result };
            const recovered = await recoverAttachedReview(current);
            if (recovered) {
                return {
                    next: recovered,
                    result: await rejected(
                        "start_execution",
                        rejection("revision_conflict", "Review recovery advanced the workflow. Read status and retry."),
                        recovered,
                    ),
                };
            }
            if (current.revision !== envelope.expectedRevision) {
                return {
                    result: await rejected(
                        "start_execution",
                        rejection("revision_conflict", `The workflow is at revision ${current.revision}.`),
                        current,
                    ),
                };
            }
            const runApproval = current.review?.outcome?.approvalAction === "run" ? current.review : undefined;
            let preparationSource;
            try {
                preparationSource = current.plan
                    ? await (await openAttachedPlanWorkflow(current)).reconcilePreparation()
                    : undefined;
                if (preparationSource?.status !== "ready_for_work") {
                    current = await reconcilePlanPosition(current);
                }
            } catch (error) {
                return {
                    result: await rejected(
                        "start_execution",
                        rejection("invalid_outcome", error instanceof Error ? error.message : String(error)),
                        current,
                    ),
                };
            }
            if (current.state !== "plan_ready" && current.state !== "awaiting_consent") {
                return {
                    result: await rejected(
                        "start_execution",
                        rejection(
                            "action_superseded",
                            "Execution requires a ready Plan. Use status to restore an implementing handoff.",
                        ),
                        current,
                    ),
                };
            }
            if (current.state === "awaiting_consent") {
                if (current.pendingConsent?.actionId !== envelope.payload.actionId || !envelope.payload.consent) {
                    return {
                        result: await rejected(
                            "start_execution",
                            rejection("action_superseded", "This consent action is no longer pending."),
                            current,
                        ),
                    };
                }
                if (envelope.payload.consent === "decline") {
                    return await accept("start_execution", envelope, current, {
                        state: "plan_ready",
                        pendingAction: null,
                        pendingConsent: null,
                    });
                }
            } else if (envelope.payload.actionId || envelope.payload.consent) {
                return {
                    result: await rejected(
                        "start_execution",
                        rejection("action_superseded", "No consent action is pending."),
                        current,
                    ),
                };
            }
            try {
                if (!current.plan) throw new Error("This workflow has no Plan.");
                if (
                    current.sequence &&
                    (!runApproval?.approvalOperationId ||
                        !runApproval.approvalRevision ||
                        current.plan.planId === current.sequence.parent.planId)
                )
                    throw new Error("Starting a Sequence child requires its own current Approve & Run decision.");
                const source =
                    preparationSource || (await (await openAttachedPlanWorkflow(current)).reconcilePreparation());
                if (!source.status) throw new Error("The Plan identity no longer matches this workflow.");
                if (source.admission === "unavailable") {
                    throw new Error("Execution requires ready_for_work approval/readiness.");
                }
                const currentSequencePlan = current.sequence
                    ? (await checkoutPlanLocations.inspect(location.projectRoot, current.plan.planName)).plan
                    : undefined;
                const sequenceReservation =
                    current.sequence && (await hasSequenceExecutionReservation(current, currentSequencePlan?.attrs));
                if (
                    current.sequence &&
                    (!currentSequencePlan ||
                        currentSequencePlan.attrs.planId !== current.plan.planId ||
                        (source.admission === "resume" ? !sequenceReservation : source.status !== "ready_for_work"))
                )
                    throw new Error("The Sequence child no longer matches this review's execution authority.");
                // A current attempt may resume after execution was committed and the host lost its receipt.
                const parentId = plans.identity.parse(current.sequence?.parent.planId);
                const sequenceReview =
                    source.admission === "ready" && !sequenceReservation && parentId && runApproval?.approvalOperationId
                        ? { planId: parentId, operationId: runApproval.approvalOperationId }
                        : undefined;
                const authorized = sequenceReview
                    ? await readAttachedSequenceApproval(location.projectRoot, sequenceReview)
                    : undefined;
                const expectedRevision =
                    source.admission === "ready" && !sequenceReservation
                        ? (authorized?.evidence.revision ?? runApproval?.approvalRevision)
                        : undefined;
                if (expectedRevision || sequenceReview) {
                    const { plan } = await checkoutPlanLocations.inspect(location.projectRoot, current.plan.planName);
                    if (
                        (sequenceReview && authorized?.evidence.planId !== current.plan.planId) ||
                        (!sequenceReview &&
                            (!plan ||
                                plan.revision !== expectedRevision ||
                                (runApproval?.approvalControllerEvidence &&
                                    runApproval.approvalControllerEvidence !==
                                        checkoutPlanApproval.controllerEvidenceFor(plan.attrs)) ||
                                (current.sequence &&
                                    !runApproval?.approvalControllerEvidence &&
                                    runApproval?.approvalControllerRevision !== plan.controllerRevision)))
                    ) {
                        const next = {
                            ...current,
                            review: {
                                ...runApproval!,
                                approvalControllerRevision: undefined,
                                approvalRevision: undefined,
                                approvalControllerEvidence: undefined,
                                approvalOperationId: undefined,
                            },
                            revision: current.revision + 1,
                            updatedAt: new Date().toISOString(),
                        };
                        return {
                            next,
                            result: await rejected(
                                "start_execution",
                                rejection(
                                    "action_superseded",
                                    "The Plan changed after Approve & Run. Read status for its current position.",
                                ),
                                next,
                            ),
                        };
                    }
                }
                const git = await probeGitRepository(location.projectRoot);
                if (!["work_tree", "not_git", "git_missing"].includes(git.state)) {
                    throw new Error(git.message || "Git execution is not available.");
                }
                if (
                    git.state !== "work_tree" &&
                    !workflowExecutionPreferences.hasNonGitConsent(location.projectRoot, "featurePlan")
                ) {
                    if (current.state === "awaiting_consent" && envelope.payload.consent === "proceed") {
                        workflowExecutionPreferences.rememberNonGitConsent(location.projectRoot, "featurePlan");
                    } else {
                        return await accept("start_execution", envelope, current, {
                            state: "awaiting_consent",
                            pendingAction: null,
                            pendingConsent: {
                                actionId: crypto.randomUUID(),
                                kind: "non_git_in_place",
                                disclosure: NON_GIT_DISCLOSURE,
                            },
                        });
                    }
                }
                const prepared = (
                    await (
                        await openAttachedPlanWorkflow(current)
                    ).startOrResume({
                        executionCheckout: location.projectRoot,
                        expectedRevision,
                        sequenceReview,
                        reviewOperationId:
                            current.sequence && source.admission === "ready"
                                ? runApproval?.approvalOperationId
                                : undefined,
                        expectedControllerEvidence: expectedRevision
                            ? runApproval?.approvalControllerEvidence
                            : undefined,
                    })
                ).state;
                const issuedPlan = await checkoutPlanDocuments
                    .open(prepared.executionCwd || location.projectRoot)
                    .load(current.plan.planName);
                if (!issuedPlan || issuedPlan.attrs.planId !== current.plan.planId) {
                    throw new Error("The prepared execution Plan identity is missing or changed.");
                }
                const actionId = crypto.randomUUID();
                const execution: AttachedExecution = {
                    ...prepared,
                    actionId,
                    planRevision: issuedPlan.revision,
                    planBodyRevision: await getPlanRevisionForText(issuedPlan.body),
                };
                return await accept("start_execution", envelope, current, {
                    state: "implementing",
                    execution,
                    pendingConsent: null,
                    pendingAction: {
                        actionId,
                        role: prepared.executionAgent,
                        contractVersion: ATTACHED_IMPLEMENTER_CONTRACT_VERSION,
                    },
                });
            } catch (error) {
                if (error instanceof AttachedSequenceApprovalPendingError) throw error;
                return {
                    result: await rejected(
                        "start_execution",
                        rejection(
                            error instanceof AcceptedPlanReviewSupersededError
                                ? "action_superseded"
                                : "invalid_outcome",
                            error instanceof Error ? error.message : String(error),
                        ),
                        current,
                    ),
                };
            }
        },
    );
    return transaction.status === "busy"
        ? await rejected("start_execution", rejection("workflow_busy", "Another process holds this workflow. Retry."))
        : transaction.result;
}

/** Accept only the issued action and live execution evidence, then call Core completion. */
export async function taskCompleted(
    envelope: TaskCompletedEnvelope,
    options?: AttachedOperationOptions,
): Promise<AttachedOperationResult> {
    const location = locateAttachedWorkflows(envelope.projectRoot);
    const loaded = await loadForOperation("task_completed", location, envelope.workflowId);
    if ("result" in loaded) return loaded.result;
    if (
        loaded.record.state === "validating" ||
        (Object.hasOwn(loaded.record.acceptedOperations, envelope.operationId) &&
            loaded.record.acceptedOperations[envelope.operationId].result.operation === "task_completed")
    ) {
        return await runValidationOperation("task_completed", envelope, options);
    }

    const transaction = await transactAttachedWorkflowRecord<AttachedOperationResult>(
        location,
        envelope.workflowId,
        async (current): Promise<Decision> => {
            if (!current) {
                return {
                    result: await rejected(
                        "task_completed",
                        rejection("workflow_not_found", "The workflow no longer exists."),
                    ),
                };
            }
            const checked = await checkWorkflowOperation("task_completed", envelope, current, "implementing");
            if (checked) return checked;
            try {
                const execution = current.execution;
                if (!execution || !current.plan || execution.actionId !== envelope.payload.actionId) {
                    throw new Error("Durable execution authority is missing or superseded.");
                }
                if (execution.executionMode === "worktree") {
                    if (!execution.worktreeId || !execution.executionCwd || !execution.worktreeBranch) {
                        throw new Error("Execution worktree authority is incomplete.");
                    }
                    const entry = await readCheckoutWorktree(location.projectRoot, execution.worktreeId);
                    if (
                        !entry ||
                        entry.planId !== current.plan.planId ||
                        entry.path !== execution.executionCwd ||
                        entry.branch !== execution.worktreeBranch ||
                        !["active", "completed"].includes(entry.status)
                    )
                        throw new Error("The live execution registry no longer matches the issued worktree.");
                    if (!(await fsStat(execution.executionCwd)).isDirectory()) {
                        throw new Error("The execution worktree is missing.");
                    }
                    const liveGit = await probeGitRepository(execution.executionCwd);
                    if (liveGit.state !== "work_tree") {
                        throw new Error("The execution worktree is no longer a Git checkout.");
                    }
                    const branch = await captureForegroundProcess("git", {
                        args: ["symbolic-ref", "--short", "HEAD"],
                        cwd: execution.executionCwd,
                    });
                    if (!branch.success || new TextDecoder().decode(branch.stdout).trim() !== execution.worktreeBranch)
                        throw new Error("The live execution branch no longer matches the issued worktree.");
                }
                const attempt = await reopenAttachedAttempt(current);
                await attempt.acceptCompletion({
                    executionReport: envelope.payload.message,
                    expectedPlanRevision: execution.planRevision,
                    expectedPlanBodyRevision: execution.planBodyRevision,
                });
                return await accept("task_completed", envelope, current, { state: "implemented", pendingAction: null });
            } catch (error) {
                return {
                    result: await rejected(
                        "task_completed",
                        rejection("invalid_outcome", error instanceof Error ? error.message : String(error)),
                        current,
                    ),
                };
            }
        },
    );
    return transaction.status === "busy"
        ? await rejected("task_completed", rejection("workflow_busy", "Another process holds this workflow. Retry."))
        : transaction.result;
}

/** The reviewed document and durable round identity a carrier must present together. */
export interface AttachedReviewPayloadBasis {
    displayedVersion: PlanReviewVersion;
    displayedMarkdown: string;
    review: NonNullable<AttachedWorkflowRecord["review"]>;
    planName: string;
    planPath: string;
    documentRoot: string;
    markdown: string;
    attrs: PlanFrontMatter;
    triageMeta: TriageOutcome | null;
    sequenceDocuments?: SequenceReviewPresentation[];
}

export type AttachedReviewOpenResult =
    { kind: "opened"; basis: AttachedReviewPayloadBasis } | { kind: "not_pending"; workflow: AttachedWorkflowView };

async function prepareAttachedPlanReview(projectRoot: string, planName: string, triage: TriageOutcome | null) {
    const { plan, documentRoot } = await checkoutPlanLocations.inspect(projectRoot, planName);
    if (!plan) return undefined;
    const prepared = await preparePlanReviewVersion(documentRoot, planName, plan.path, {
        expectedRevision: plan.revision,
        triage: triage ?? undefined,
        renderMarkdown: true,
    });
    return { ...prepared, plan, documentRoot };
}

async function prepareAttachedSequenceReview(projectRoot: string, parent: AttachedPlanReference) {
    return await checkoutPlanAccess.withWorkflow(projectRoot, parent.planName, async () => {
        const { plan, documentRoot } = await checkoutPlanLocations.inspect(projectRoot, parent.planName);
        if (!plan || plan.attrs.planId !== parent.planId || !isSequencePlan(plan.attrs))
            throw new Error("The selected Sequence is no longer available.");
        const sequenceDocuments = await prepareSequenceReviewPresentation(documentRoot, parent.planName);
        const displayedVersion = await prepareSequenceReviewVersion(documentRoot, parent.planName, sequenceDocuments);
        if (displayedVersion.planId !== parent.planId) throw new Error("The selected Sequence changed.");
        return { plan, documentRoot, sequenceDocuments, displayedVersion, markdown: sequenceDocuments[0].plan };
    });
}

async function prepareAttachedReview(projectRoot: string, current: AttachedWorkflowRecord) {
    if (!current.plan) return;
    return await (current.sequence
        ? prepareAttachedSequenceReview(projectRoot, current.sequence.parent)
        : prepareAttachedPlanReview(projectRoot, current.plan.planName, current.triageOutcome));
}

/** Pin the actual document revision before any carrier opens or restores a review. */
export async function openAttachedReviewRound(
    projectRoot: string,
    workflowId: string,
): Promise<AttachedReviewOpenResult> {
    const location = locateAttachedWorkflows(projectRoot);
    const transaction = await transactAttachedWorkflowRecord<AttachedReviewOpenResult>(
        location,
        workflowId,
        async (current) => {
            if (!current) throw new Error("workflow_not_found: No Attached Workflow has this workflowId.");
            if (!attachedWorkflowBelongsToLocation(location, current)) {
                throw new Error("project_moved: This workflow belongs elsewhere.");
            }
            const recovered = await recoverAttachedReview(current);
            if (recovered)
                return { result: { kind: "not_pending", workflow: await viewOf(recovered) }, next: recovered };
            const reconciled = await reconcilePlanPosition(current);
            const now = new Date().toISOString();
            if (reconciled !== current) {
                const next = { ...reconciled, revision: current.revision + 1, updatedAt: now };
                return { result: { kind: "not_pending", workflow: await viewOf(next) }, next };
            }
            if (current.state !== "awaiting_review" || current.review?.status !== "pending" || !current.plan) {
                return { result: { kind: "not_pending", workflow: await viewOf(current) } };
            }
            const prepared = await prepareAttachedReview(projectRoot, current);
            if (!prepared) throw new Error(`Plan not found: ${current.plan.planName}`);
            const { plan, documentRoot, displayedVersion, markdown: displayedMarkdown } = prepared;
            const documentRevision = planReviewDocumentRevision(displayedVersion);
            if (!documentRevision) throw new Error("The reviewed Plan is unavailable.");
            const review = {
                ...current.review,
                documentRevision,
                planRevision: plan.revision,
                controllerRevision: plan.controllerRevision,
            };
            const changed = current.review.documentRevision
                ? documentRevision !== current.review.documentRevision
                : review.planRevision !== current.review.planRevision ||
                  review.controllerRevision !== current.review.controllerRevision;
            if (changed) delete review.chat;
            // Capturing the first displayed version keeps the host's pending action revision valid.
            let next: AttachedWorkflowRecord | undefined;
            if (changed) next = { ...current, review, revision: current.revision + 1, updatedAt: now };
            else if (!current.review.documentRevision) next = { ...current, review };
            return {
                result: {
                    kind: "opened",
                    basis: {
                        review,
                        displayedVersion,
                        displayedMarkdown,
                        planName: current.plan.planName,
                        planPath: plan.path,
                        documentRoot,
                        markdown: plan.markdown,
                        attrs: plan.attrs,
                        triageMeta: current.triageOutcome,
                        ...("sequenceDocuments" in prepared && { sequenceDocuments: prepared.sequenceDocuments }),
                    },
                },
                ...(next && { next }),
            };
        },
    );
    if (transaction.status === "busy") {
        throw new Error("workflow_busy: Another RunWield process holds this workflow. Retry.");
    }
    return transaction.result;
}

/** Recover a Recorder submission's rejection after its carrier loses the acknowledgement. */
async function hostRecorderSubmissionError(
    submitted: Extract<HostValidationReport, { kind: "recorder" }> | undefined,
    workRecord: VerifiedHostValidationResult["workRecord"],
): Promise<string | undefined> {
    if (!submitted) return;
    const { parseRecorderSections } = await import("@runwield/plans/work-records");
    try {
        parseRecorderSections(submitted.sections);
    } catch (error) {
        return error instanceof Error ? error.message : String(error);
    }
    return workRecord?.status === "failed" ? workRecord.error : undefined;
}

type AttachedReviewDecisionResult = { outcome: AttachedReviewOutcome } | { rejection: string };

class AttachedSequenceApprovalPendingError extends Error {
    constructor(cause?: Error) {
        super("The Sequence approval is saved. RunWield will retry its execution handoff when status is restored.", {
            cause,
        });
    }
}

/** Preserve the accepted Attached action while its Plan owner verifies the saved execution authority. */
async function readAttachedSequenceApproval(cwd: string, reference: PlanReviewOperationReference) {
    try {
        return await checkoutPlanApproval.readSequenceApprovalByReference(cwd, reference);
    } catch (error) {
        if (!(error instanceof Error)) throw error;
        throw new AttachedSequenceApprovalPendingError(error);
    }
}

function settleAttachedReview(
    current: AttachedWorkflowRecord,
    outcome: AttachedReviewOutcome,
    readiness?: AcceptedPlanReadiness,
): AttachedWorkflowRecord {
    const pendingAction =
        outcome.kind === "approved"
            ? null
            : {
                  actionId: crypto.randomUUID(),
                  role: "planner" as const,
                  contractVersion: ATTACHED_PLANNER_CONTRACT_VERSION,
                  ...(outcome.kind === "canceled"
                      ? {
                            note: "The user canceled the browser review. Return to the user in the host conversation; this workflow remains open.",
                        }
                      : {
                            feedback: outcome.feedback,
                            imagePaths: outcome.imagePaths,
                            note: "Read the feedback before revising. Browser edits are already in the Plan; do not apply them twice.",
                        }),
              };
    return {
        ...current,
        state: outcome.kind === "approved" ? "plan_ready" : "awaiting_planning",
        pendingAction,
        review: {
            ...current.review!,
            submission: undefined,
            status: "applied",
            outcome,
            approvalControllerRevision: readiness?.controllerRevision,
            approvalRevision: readiness?.evidence.revision,
            approvalControllerEvidence: readiness?.controllerEvidence,
        },
        revision: current.revision + 1,
        updatedAt: new Date().toISOString(),
    };
}

function settleAttachedSequenceReview(
    current: AttachedWorkflowRecord,
    outcome: AttachedReviewOutcome,
): AttachedWorkflowRecord {
    const approved = outcome.kind === "approved";
    return {
        ...current,
        state: approved ? "plan_ready" : "closed",
        review: { ...current.review!, submission: undefined, status: "applied", outcome },
        pendingAction: null,
        closure: approved
            ? null
            : {
                  reason: "sequence_review_finished",
                  message:
                      outcome.kind === "feedback"
                          ? "Sequence feedback was saved. Open the saved Sequence when it is ready to review again."
                          : "Sequence review was canceled. Open the saved Sequence to continue reviewing it.",
              },
        revision: current.revision + 1,
        updatedAt: new Date().toISOString(),
    };
}

async function finishAttachedSequenceReview(
    current: AttachedWorkflowRecord,
    outcome: AttachedReviewOutcome,
    documentRoot: string,
    submission: AttachedReviewSubmission,
    applied: AcceptedPlanReview,
): Promise<AttachedWorkflowRecord> {
    const next = settleAttachedSequenceReview(current, outcome);
    if (outcome.approvalAction !== "run") return next;

    // A connected owner can acknowledge the review before this workflow reads its private handoff.
    const result = applied.sequence
        ? applied
        : await checkoutPlanReview.recoverAccepted(documentRoot, submission, current.plan?.planName);
    const sequence = result?.sequence;
    const approval = sequence?.approval;
    if (
        !sequence?.planAttrs ||
        !approval ||
        sequence.planId !== approval.planId ||
        approval.planId === current.plan?.planId
    )
        throw new AttachedSequenceApprovalPendingError();
    const { plan, archived, registryRoot } = await checkoutPlanLocations.inspect(documentRoot, sequence.planName);
    if (archived) return next;
    if (!plan || plan.readAvailability?.kind === "pending") throw new AttachedSequenceApprovalPendingError();
    const registry = await readPlanActionWorktreeEvidence(registryRoot, approval.planId);
    if (registry.kind !== "ok") throw new AttachedSequenceApprovalPendingError();
    if (registry.live) return next;
    const observed: ReadySequenceMember = plan;
    const handoff =
        sequence.approvalReference && current.plan
            ? await checkoutPlanApproval.readSequenceHandoff(documentRoot, current.plan.planName, sequence)
            : undefined;
    if (sequence.approvalReference ? !handoff : !checkoutPlanApproval.isSequenceApprovalCurrent(sequence, observed))
        return next;

    return {
        ...next,
        plan: { planId: sequence.planId, planName: sequence.planName },
        review: {
            ...next.review!,
            approvalControllerRevision: plan.controllerRevision,
            approvalRevision: handoff?.evidence.revision ?? approval.revision,
            approvalControllerEvidence:
                handoff?.evidence.controllerEvidence ?? checkoutPlanApproval.controllerEvidenceFor(plan.attrs),
            approvalOperationId: submission.operationId,
        },
    };
}

async function finishAttachedReview(
    current: AttachedWorkflowRecord,
    documentRoot: string,
    submission: AttachedReviewSubmission,
    applied: AcceptedPlanReview,
) {
    const outcome: AttachedReviewOutcome = applied.approved
        ? { kind: "approved", ...(applied.approvalAction && { approvalAction: applied.approvalAction }) }
        : { kind: "feedback", feedback: applied.feedback ?? "", imagePaths: submission.imagePaths ?? [] };
    if (current.sequence)
        return await finishAttachedSequenceReview(current, outcome, documentRoot, submission, applied);
    try {
        const ready = await checkoutPlanApproval.finishReadiness(
            documentRoot,
            current.plan!.planName,
            applied,
            submission.operationId,
        );
        return settleAttachedReview(current, outcome, ready);
    } catch (error) {
        if (!(error instanceof AcceptedPlanReviewSupersededError)) throw error;
        return settleAttachedReview(current, outcome);
    }
}

/** Replay only the answer accepted by Plans for this round. External approval is a separate projection. */
async function recoverAttachedReview(current: AttachedWorkflowRecord) {
    const submission = current.review?.submission;
    if (
        current.state !== "awaiting_review" ||
        !current.plan ||
        !submission ||
        submission.planId !== current.plan.planId
    )
        return undefined;
    try {
        const { documentRoot } = await checkoutPlanLocations.inspect(
            currentAttachedProjectRoot(current),
            current.plan.planName,
        );
        const accepted = await checkoutPlanReview.recoverAccepted(documentRoot, submission, current.plan.planName);
        return accepted && (await finishAttachedReview(current, documentRoot, submission, accepted));
    } catch (error) {
        if (current.sequence && error instanceof Error && !(error instanceof AttachedSequenceApprovalPendingError))
            throw new AttachedSequenceApprovalPendingError(error);
        throw error;
    }
}

/** Apply a browser decision against its pinned payload, then commit before acknowledgment. */
export async function applyAttachedReviewDecision(
    projectRoot: string,
    workflowId: string,
    round: AttachedReviewPayloadBasis,
    decision: AttachedReviewDecision,
): Promise<AttachedReviewOutcome | { kind: "chat" }> {
    if (checkoutPlanAccess.requiresWorkflow(projectRoot))
        return await checkoutPlanAccess.withWorkflow(projectRoot, round.planName, () =>
            applyAttachedReviewDecision(projectRoot, workflowId, round, decision),
        );
    if (decision.conversationTurn) {
        await saveAttachedReviewChat(projectRoot, workflowId, round.review.actionId, decision, round.displayedVersion);
        return { kind: "chat" };
    }
    const location = locateAttachedWorkflows(projectRoot);
    const transaction = await transactAttachedWorkflowRecord<AttachedReviewDecisionResult>(
        location,
        workflowId,
        async (current, checkpoint) => {
            if (!current) throw new Error("workflow_not_found: No Attached Workflow has this workflowId.");
            if (!attachedWorkflowBelongsToLocation(location, current)) {
                throw new Error("project_moved: This workflow belongs elsewhere.");
            }
            const saved = current.review;
            if (saved?.round !== round.review.round || saved.actionId !== round.review.actionId) {
                throw new Error("action_superseded: This review round is no longer pending.");
            }
            if (saved.status === "applied" && saved.outcome) return { result: { outcome: saved.outcome } };
            if (
                current.state !== "awaiting_review" ||
                (saved.documentRevision
                    ? saved.documentRevision !== planReviewDocumentRevision(round.displayedVersion)
                    : saved.planRevision !== round.review.planRevision ||
                      saved.controllerRevision !== round.review.controllerRevision)
            ) {
                throw new Error("action_superseded: This reviewed document is no longer pending. Reopen the review.");
            }
            const recovered = await recoverAttachedReview(current);
            if (recovered?.review?.outcome) return { result: { outcome: recovered.review.outcome }, next: recovered };
            const reconciled = await reconcilePlanPosition(current);
            if (reconciled !== current) {
                return {
                    result: {
                        rejection:
                            "action_superseded: The Plan advanced in Core. Read status for its current position.",
                    },
                    next: { ...reconciled, revision: current.revision + 1, updatedAt: new Date().toISOString() },
                };
            }
            const canceled = decision.canceled === true || decision.exit === true;
            if (!canceled && !isAnsweredPlanReview(decision)) {
                throw new Error("invalid_outcome: Review has no decision.");
            }
            if (canceled) {
                const outcome: AttachedReviewOutcome = { kind: "canceled" };
                const next = current.sequence
                    ? settleAttachedSequenceReview(current, outcome)
                    : settleAttachedReview(current, outcome);
                return { result: { outcome }, next };
            }
            const reference = createPlanReviewSubmission(round.displayedVersion, decision);
            if (!reference) throw new Error("The reviewed Plan is unavailable.");
            const submission: AttachedReviewSubmission = {
                ...reference,
                ...(decision.approved !== true && {
                    imagePaths: await loadReviewFeedbackImagePaths(decision, round.documentRoot),
                }),
            };
            await checkpoint({
                ...current,
                review: { ...saved, submission },
            });
            const applied = await checkoutPlanReview.accept(
                round.documentRoot,
                round.displayedVersion,
                decision,
                reference,
            );
            if (applied.cancellationReason || applied.recoveryRequired) {
                return {
                    result: { rejection: applied.feedback || "The Plan changed. Reload this review." },
                    ...(applied.cancellationReason && !applied.recoveryRequired && { next: current }),
                };
            }
            const next = await finishAttachedReview(current, round.documentRoot, submission, applied);
            return { result: { outcome: next.review!.outcome! }, next };
        },
    );
    if (transaction.status === "busy") throw new Error("workflow_busy: Another process holds this workflow. Retry.");
    if ("rejection" in transaction.result) throw new Error(transaction.result.rejection);
    return transaction.result.outcome;
}

/** Read the durable conversation behind a Connect review surface. */
export async function readAttachedReviewConversation(projectRoot: string, workflowId: string, kind: "plan" | "code") {
    const loaded = await loadAttachedWorkflowRecord(locateAttachedWorkflows(projectRoot), workflowId);
    const record = loaded.status === "found" ? loaded.record : null;
    if (kind === "plan") {
        return {
            actionId: record?.review?.actionId,
            chat: record?.review?.chat,
            awaitingRevision: record?.review?.status === "revising",
        };
    }
    return {
        actionId: record?.validation?.actionId,
        chat: record?.validation?.chat,
        awaitingRevision:
            record?.state === "validating" &&
            (Boolean(record.validation?.resume) || record.validation?.request?.kind !== "decision"),
    };
}

/** Enqueue browser chat without invoking a Plan or validation decision. */
export async function saveAttachedReviewChat(
    projectRoot: string,
    workflowId: string,
    actionId: string,
    decision: AttachedReviewDecision,
    displayedVersion?: PlanReviewVersion,
): Promise<void> {
    const location = locateAttachedWorkflows(projectRoot);
    const transaction = await transactAttachedWorkflowRecord(location, workflowId, async (current) => {
        if (!current || !attachedWorkflowBelongsToLocation(location, current))
            throw new Error("The Attached workflow cannot be restored.");
        const reconciled = await reconcilePlanPosition(current);
        if (reconciled !== current)
            return {
                result: "The Plan advanced in Core. Read status.",
                next: scrubAttachedChat({
                    ...reconciled,
                    revision: current.revision + 1,
                    updatedAt: new Date().toISOString(),
                }),
            };
        const planRound =
            current.state === "awaiting_review" &&
            current.review?.status === "pending" &&
            current.review.actionId === actionId;
        const codeRound =
            current.state === "validating" &&
            current.validation?.actionId === actionId &&
            current.validation.request?.kind === "decision" &&
            current.validation.request.interaction.type === "code_review" &&
            !current.validation.resume;
        if (!planRound && !codeRound) throw new Error("This review round is no longer pending.");
        if (codeRound && current.validation?.holder)
            throw new Error("Core validation is running. Retry after it returns.");
        if (planRound && current.plan) {
            const shown = displayedVersion && planReviewDocumentRevision(displayedVersion);
            if (!shown || shown !== current.review?.documentRevision)
                throw new Error("The reviewed Plan changed. Reload the review.");
            const latest = await prepareAttachedReview(projectRoot, current);
            if (!latest || shown !== planReviewDocumentRevision(latest.displayedVersion))
                throw new Error("The reviewed Plan changed. Reload the review.");
        }
        const message = decision.feedback?.trim();
        if (!message || message.length > 32768) throw new Error("Chat requires a message of at most 32768 characters.");
        const source = planRound ? current.review! : current.validation!;
        const chat = source.chat ?? { revision: 0, turns: [] };
        const selections: AttachedJsonValue[] = JSON.parse(
            JSON.stringify(
                planRound && current.sequence
                    ? (decision.documents ?? []).flatMap(({ planId, annotations }) =>
                          (annotations ?? []).map((annotation) => ({ ...annotation, planId })),
                      )
                    : (decision.annotations ?? []),
            ),
        );
        const nextChat = {
            ...chat,
            turns: [
                ...chat.turns,
                {
                    turnId: crypto.randomUUID(),
                    message,
                    selections,
                },
            ],
        };
        const next = {
            ...current,
            ...(planRound
                ? { review: { ...current.review!, chat: nextChat } }
                : { validation: { ...current.validation!, chat: nextChat } }),
            revision: current.revision + 1,
            updatedAt: new Date().toISOString(),
        };
        return { result: null, next };
    });
    if (transaction.status === "busy") throw new Error("Another process holds this workflow. Retry.");
    if (transaction.result) throw new Error(transaction.result);
}

type ReviewReplyDecision = Decision & { replayed?: boolean };

/** Only the oldest unanswered turn of the current round can receive a reply. */
async function reviewReply(
    envelope: ReviewReplyEnvelope,
    options?: AttachedOperationOptions,
): Promise<AttachedOperationResult> {
    const location = locateAttachedWorkflows(envelope.projectRoot);
    const transaction = await transactAttachedWorkflowRecord<ReviewReplyDecision>(
        location,
        envelope.workflowId,
        async (current) => {
            if (!current || !attachedWorkflowBelongsToLocation(location, current))
                return {
                    result: {
                        result: await rejected(
                            "review_reply",
                            rejection("workflow_not_found", "The workflow cannot be restored."),
                        ),
                    },
                };
            const saved = Object.hasOwn(current.acceptedOperations, envelope.operationId)
                ? current.acceptedOperations[envelope.operationId]
                : undefined;
            if (saved) return { result: { result: { ...saved.result, operation: "review_reply" }, replayed: true } };
            const reconciled = await reconcilePlanPosition(current);
            if (reconciled !== current)
                return {
                    result: {
                        result: await rejected(
                            "review_reply",
                            rejection("action_superseded", "The Plan advanced in Core."),
                            reconciled,
                        ),
                    },
                    next: scrubAttachedChat({
                        ...reconciled,
                        revision: current.revision + 1,
                        updatedAt: new Date().toISOString(),
                    }),
                };
            if (current.revision !== envelope.expectedRevision)
                return {
                    result: {
                        result: await rejected(
                            "review_reply",
                            rejection("revision_conflict", "Read status and retry with the current revision."),
                            current,
                        ),
                    },
                };
            const planRound = current.state === "awaiting_review" && current.review?.status === "pending";
            const codeRound =
                current.state === "validating" &&
                current.validation?.request?.kind === "decision" &&
                current.validation.request.interaction.type === "code_review" &&
                !current.validation.resume &&
                !current.validation.holder;
            const source = planRound ? current.review : codeRound ? current.validation : null;
            const turn = source?.chat?.turns.find((item) => item.reply === undefined);
            if (!turn || turn.turnId !== envelope.payload.turnId)
                return {
                    result: {
                        result: await rejected(
                            "review_reply",
                            rejection(
                                "action_superseded",
                                "This turn is answered, closed, or not the oldest pending turn.",
                            ),
                            current,
                        ),
                    },
                };
            if (planRound && current.plan) {
                const revision = current.sequence
                    ? await prepareAttachedReview(envelope.projectRoot, current).then(
                          (latest) => latest && planReviewDocumentRevision(latest.displayedVersion),
                      )
                    : (await checkoutPlanLocations.inspect(envelope.projectRoot, current.plan.planName)).plan?.revision;
                const expected = current.sequence ? current.review?.documentRevision : current.review?.planRevision;
                if (!revision || revision !== expected)
                    return {
                        result: {
                            result: await rejected(
                                "review_reply",
                                rejection("action_superseded", "The reviewed Plan changed. Reload the review."),
                                current,
                            ),
                        },
                    };
            }
            // Validation owns code changes. Its compare-and-write claim below rejects a concurrent enqueue, never overwrites it.
            if (codeRound && envelope.payload.change)
                return { result: { result: { ok: true, operation: "review_reply", workflow: await viewOf(current) } } };
            const chat = {
                revision: source!.chat!.revision + 1,
                turns: source!.chat!.turns.map((item) =>
                    item.turnId === turn.turnId ? { ...item, reply: envelope.payload.text } : item,
                ),
            };
            const changes: RecordChanges =
                planRound && !current.sequence && envelope.payload.change
                    ? {
                          state: "awaiting_planning",
                          pendingAction: {
                              actionId: crypto.randomUUID(),
                              role: "planner",
                              contractVersion: ATTACHED_PLANNER_CONTRACT_VERSION,
                              note: `The user requested this Plan change in review chat: ${envelope.payload.change.summary}. Revise the Plan, then call plan_written. No Feedback decision was recorded.`,
                          },
                          review: { ...current.review!, status: "revising", chat: undefined },
                      }
                    : {
                          state: current.state,
                          pendingAction: current.pendingAction,
                          ...(planRound
                              ? { review: { ...current.review!, chat } }
                              : { validation: { ...current.validation!, chat } }),
                      };
            const accepted = await accept("review_reply", { ...envelope, payload: {} }, current, changes);
            return { result: accepted, next: accepted.next };
        },
    );
    if (transaction.status === "busy")
        return await rejected(
            "review_reply",
            rejection("workflow_busy", "Another process holds this workflow. Retry."),
        );
    const decision = transaction.result;
    if (
        !decision.replayed &&
        decision.result.ok &&
        decision.result.workflow.nextAction.kind === "code_review" &&
        envelope.payload.change
    ) {
        const result = await runValidationOperation(
            "validation_decision",
            {
                ...envelope,
                payload: {
                    actionId: decision.result.workflow.nextAction.actionId,
                    answer: { outcome: "feedback", message: envelope.payload.change.summary },
                },
            },
            options,
        );
        return {
            ...result,
            operation: "review_reply",
            ...(result.ok && { reviewReply: { turnId: envelope.payload.turnId, text: envelope.payload.text } }),
        };
    }
    if (decision.result.ok && !decision.result.workflow.sequence && envelope.payload.change)
        decision.result.reviewReply = { turnId: envelope.payload.turnId, text: envelope.payload.text };
    return decision.result;
}

export async function readStatus(
    envelope: StatusEnvelope,
    options?: AttachedOperationOptions,
): Promise<AttachedOperationResult> {
    return await presentAttachedHost(
        envelope.projectRoot,
        await readStatusState(envelope, options),
        envelope.evidence?.host,
    );
}

async function readStatusState(
    envelope: StatusEnvelope,
    options?: AttachedOperationOptions,
): Promise<AttachedOperationResult> {
    if (!getHomeDir())
        return await rejected("status", rejection("home_unavailable", "Set HOME to use Attached workflows."));
    const location = locateAttachedWorkflows(envelope.projectRoot);
    const latest = envelope.workflowId ? null : await loadLatestAttachedWorkflowRecord(location);
    const loaded = envelope.workflowId
        ? await loadAttachedWorkflowRecord(location, envelope.workflowId)
        : latest
          ? { status: "found" as const, record: latest }
          : { status: "missing" as const };
    if (loaded.status === "missing") {
        return await rejected("status", rejection("workflow_not_found", "No Attached Workflow has this workflowId."));
    }
    const recovery =
        loaded.status === "moved" || !attachedWorkflowBelongsToLocation(location, loaded.record)
            ? movedRecovery(location, loaded.record)
            : null;
    const compatibility = envelope.evidence ? assessCompatibility(envelope.evidence) : undefined;
    if (envelope.inspectOnly || (compatibility && isBlockingCompatibility(compatibility))) {
        return {
            ok: true,
            operation: "status",
            compatibility,
            workflow: await projectedViewOf(loaded.record, recovery),
        };
    }
    if (!recovery && loaded.record.state === "awaiting_review" && loaded.record.review?.submission) {
        const settled = await transactAttachedWorkflowRecord(location, loaded.record.workflowId, async (current) => {
            const next =
                current && attachedWorkflowBelongsToLocation(location, current)
                    ? await recoverAttachedReview(current)
                    : undefined;
            return { result: next ?? current, next };
        });
        if (settled.status === "busy") {
            return await rejected(
                "status",
                rejection("workflow_busy", "Another RunWield process holds this workflow. Retry."),
            );
        }
        if (settled.result) {
            return {
                ok: true,
                operation: "status",
                ...(compatibility && { compatibility }),
                workflow: await viewOf(settled.result),
            };
        }
    }
    if (!recovery && loaded.record.state === "reviewed") {
        const continued = await runValidationOperation(
            "start_validation",
            {
                projectRoot: envelope.projectRoot,
                workflowId: loaded.record.workflowId,
                expectedRevision: loaded.record.revision,
                operationId: crypto.randomUUID(),
                evidence: envelope.evidence || loaded.record.evidence,
                payload: {},
            },
            options,
        );
        return { ...continued, operation: "status", ...(continued.ok && compatibility && { compatibility }) };
    }
    const projected = recovery ? loaded.record : await reconcilePlanPosition(loaded.record);
    if (projected.closure?.reason === "delivered" && loaded.record.state !== "closed") {
        const original = loaded.record.validation;
        const operation = original?.operation || "start_validation";
        const operationId = original?.operationId || crypto.randomUUID();
        const decision = await accept(
            operation,
            {
                projectRoot: envelope.projectRoot,
                workflowId: loaded.record.workflowId,
                expectedRevision: loaded.record.revision,
                operationId,
                evidence: original?.evidence || loaded.record.evidence,
                payload: {},
            },
            loaded.record,
            { state: "closed", pendingAction: null, validation: null, closure: projected.closure },
        );
        const recorderError = await hostRecorderSubmissionError(
            original?.resume?.kind === "recorder" ? original.resume : undefined,
            projected.closure.workRecord,
        );
        if (recorderError && decision.next) {
            decision.result = await rejected(operation, rejection("invalid_outcome", recorderError), decision.next);
            decision.next.acceptedOperations[operationId].result = decision.result;
        }
        const settled = await commit(location, operation, loaded.record.revision, decision, async (winner) => ({
            result: { ok: true, operation: "status", workflow: await viewOf(winner) },
        }));
        return { ...settled, operation: "status", ...(settled.ok && compatibility && { compatibility }) };
    }
    if (
        projected !== loaded.record &&
        !recovery &&
        (loaded.record.review?.chat || loaded.record.validation?.chat || loaded.record.state === "validating")
    ) {
        const next = scrubAttachedChat({
            ...projected,
            revision: loaded.record.revision + 1,
            updatedAt: new Date().toISOString(),
        });
        const written = await writeAttachedWorkflowRecord(location, next, loaded.record.revision);
        if (written.status !== "written")
            return await rejected("status", rejection("revision_conflict", "The workflow changed. Retry status."));
        return {
            ok: true,
            operation: "status",
            ...(compatibility && { compatibility }),
            workflow: await projectedViewOf(next),
        };
    }
    return {
        ok: true,
        operation: "status",
        ...(compatibility && { compatibility }),
        workflow: await projectedViewOf(projected, recovery),
    };
}

async function runParsedOperation(
    name: AttachedOperationName,
    projectRoot: string,
    input: AttachedJsonValue | undefined,
    options: AttachedOperationOptions,
): Promise<AttachedOperationResult> {
    if (name === "activate") {
        const parsed = parseActivateInput(projectRoot, input);
        return parsed.ok ? await activate(parsed.envelope) : await rejected(name, parsed.rejection);
    }
    if (name === "open_sequence_review") {
        const parsed = parseOpenSequenceReviewInput(projectRoot, input);
        return parsed.ok ? await openSequenceReview(parsed.envelope) : await rejected(name, parsed.rejection);
    }
    if (name === "start_planning") {
        const parsed = parseStartPlanningInput(projectRoot, input);
        return parsed.ok ? await startPlanning(parsed.envelope) : await rejected(name, parsed.rejection);
    }
    if (name === "triage_report") {
        const parsed = parseTriageReportInput(projectRoot, input);
        return parsed.ok ? await triageReport(parsed.envelope) : await rejected(name, parsed.rejection);
    }
    if (name === "plan_written") {
        const parsed = parsePlanWrittenInput(projectRoot, input);
        return parsed.ok ? await planWritten(parsed.envelope) : await rejected(name, parsed.rejection);
    }
    if (name === "review_reply") {
        const parsed = parseReviewReplyInput(projectRoot, input);
        return parsed.ok ? await reviewReply(parsed.envelope, options) : await rejected(name, parsed.rejection);
    }
    if (name === "start_execution") {
        const parsed = parseStartExecutionInput(projectRoot, input);
        return parsed.ok ? await startExecution(parsed.envelope) : await rejected(name, parsed.rejection);
    }
    if (name === "task_completed") {
        const parsed = parseTaskCompletedInput(projectRoot, input);
        return parsed.ok ? await taskCompleted(parsed.envelope, options) : await rejected(name, parsed.rejection);
    }
    if (
        ["start_validation", "review_diff", "review_complete", "validation_decision", "work_record_completed"].includes(
            name,
        )
    ) {
        const parsed = parseValidationInput(projectRoot, input, name);
        return parsed.ok
            ? await runValidationOperation(name, parsed.envelope, options)
            : await rejected(name, parsed.rejection);
    }
    const parsed = parseStatusInput(projectRoot, input);
    return parsed.ok ? await readStatus(parsed.envelope, options) : await rejected(name, parsed.rejection);
}

function roleForAction(action: AttachedNextAction): AttachedHostRole | undefined {
    if ("role" in action && action.kind !== "role_handoff") return action.role;
    if (action.kind !== "validation" && action.kind !== "recorder") return undefined;
    switch (action.request.kind) {
        case "reviewer":
            return "reviewer";
        case "recorder":
            return "recorder";
        case "repair":
            return "reviewer-feedback-engineer";
        case "decision":
            return undefined;
    }
}

/**
 * Attach the current role instructions when the workflow waits on the host. They are
 * resolved for this response only and never saved, so a replayed result carries the
 * instructions in effect now.
 */
async function withRoleInstructions(
    projectRoot: string,
    result: AttachedOperationResult,
    hostId: AttachedHostId,
): Promise<AttachedOperationResult> {
    result = await presentAttachedHost(projectRoot, result, hostId);
    const action = result.workflow?.nextAction;
    const role = action && roleForAction(action);
    if (!role) return result;
    if ((action?.kind === "validation" || action?.kind === "recorder") && action.request.kind !== "decision") {
        const cwd = action.request.cwd;
        const roleInstructions = await resolveAttachedRoleInstructions(cwd, role, hostId);
        let text = roleInstructions;
        if (action.request.kind === "reviewer") {
            const policy = await agentRegistry.isolated.load(agentRegistry.ids.isolated.REVIEWER, {
                reviewerMode: action.request.reviewMode,
                projectRoot: cwd,
            });
            const schema = ATTACHED_OPERATIONS.find((operation) => operation.name === "review_complete")!.inputSchema
                .properties.payload;
            text = [
                policy.systemPrompt,
                roleInstructions,
                "## review_complete payload schema",
                JSON.stringify(schema, null, 2),
            ].join("\n\n");
        }
        return {
            ...result,
            instructions: {
                role,
                ...(action.dispatch && { dispatch: action.dispatch }),
                contractVersion: "runwield.attached.validation/1",
                text: `${text}\n\n${action.request.prompt}${action.request.kind === "recorder" && action.request.validationError ? `\n\nValidation error:\n${action.request.validationError}` : ""}\n\nAttached worker override: Return your report or structured review outcome to the coordinating conversation. Do not call completion or lifecycle tools. Reviewers and repair workers may call MCP review_diff directly for their current action.`,
            },
        };
    }
    if (action?.kind !== "triage" && action?.kind !== "plan" && action?.kind !== "implementation") return result;
    const instructionRoot = action.kind === "plan" ? action.planningCwd || projectRoot : projectRoot;
    const text = await resolveAttachedRoleInstructions(instructionRoot, action.role, hostId);
    return {
        ...result,
        instructions: {
            role: action.role,
            contractVersion: action.contractVersion,
            text,
            ...(action.dispatch && { dispatch: action.dispatch }),
        },
    };
}

/** Project the current caller without rewriting activation evidence or accepted outcomes. */
async function presentAttachedHost(
    projectRoot: string,
    result: AttachedOperationResult,
    currentHost?: string,
): Promise<AttachedOperationResult> {
    if (!result.workflow) return result;
    let originHost = result.workflow.originHost;
    let requestSummary = result.workflow.requestSummary;
    if (!originHost || requestSummary === undefined) {
        const loaded = await loadAttachedWorkflowRecord(
            locateAttachedWorkflows(projectRoot),
            result.workflow.workflowId,
        );
        if (loaded.status !== "missing") {
            originHost = loaded.record.evidence.host;
            requestSummary = summarizeAttachedRequest(loaded.record.request.text);
        }
    }
    const host = attachedHost(currentHost ?? originHost ?? "");
    let nextAction = result.workflow.nextAction;
    // Dispatch preferences are current caller presentation, never persisted activation evidence.
    const { dispatch: _previousDispatch, ...currentAction } = nextAction;
    nextAction = currentAction;
    if (host?.id === "codex") {
        const role = roleForAction(nextAction);
        if (role) nextAction = { ...nextAction, dispatch: resolveCodexRoleSettings(projectRoot, role) };
    }
    if (host && nextAction.kind === "plan_saved" && !result.workflow.sequence) {
        nextAction = {
            ...nextAction,
            guidance: `The Plan is Ready For Work, saved for later. ${host.implementEntrypoint} starts it.`,
        };
    }
    if (host && nextAction.kind === "delivered") {
        nextAction = {
            ...nextAction,
            guidance: nextAction.guidance.replace("in Claude Code;", `in ${host.displayName};`),
        };
    }
    if (
        nextAction.kind === "plan" &&
        nextAction.note ===
            "The user canceled the browser review. Return to the user in Claude; this workflow remains open."
    ) {
        nextAction = {
            ...nextAction,
            note: "The user canceled the browser review. Return to the user in the host conversation; this workflow remains open.",
        };
    }
    return { ...result, workflow: { ...result.workflow, originHost, requestSummary, nextAction } };
}

function summarizeAttachedRequest(text: string): string {
    const characters = Array.from(text.replace(/\s+/g, " ").trim());
    return characters.length > 160 ? `${characters.slice(0, 157).join("")}...` : characters.join("");
}

export type AttachedReadResult =
    | (Awaited<ReturnType<typeof readAttachedAction>> & {
          operation: AttachedReadOperationName;
          workflow?: never;
          reviewReply?: never;
      })
    | Extract<AttachedOperationResult, { ok: false }>;
export type AttachedCarrierResult = AttachedOperationResult | AttachedReadResult | AttachedRoleReadResult;

export interface AttachedOperationOptions {
    signal?: AbortSignal;
}

/**
 * The single entry both carriers use: JSON text in, one result object out. Because the
 * CLI and MCP carriers both pass text here, the same input gives the same result.
 */
export function runAttachedOperation(
    name: "get_role_instructions",
    projectRoot: string,
    inputText: string,
    options?: AttachedOperationOptions,
): Promise<AttachedRoleReadResult>;
export function runAttachedOperation(
    name: AttachedReadOperationName,
    projectRoot: string,
    inputText: string,
    options?: AttachedOperationOptions,
): Promise<AttachedReadResult>;
export function runAttachedOperation(
    name: AttachedLifecycleOperationName,
    projectRoot: string,
    inputText: string,
    options?: AttachedOperationOptions,
): Promise<AttachedOperationResult>;
export function runAttachedOperation(
    name: AttachedOperationName,
    projectRoot: string,
    inputText: string,
    options?: AttachedOperationOptions,
): Promise<AttachedCarrierResult>;
export async function runAttachedOperation(
    name: AttachedOperationName,
    projectRoot: string,
    inputText: string,
    options: AttachedOperationOptions = {},
): Promise<AttachedCarrierResult> {
    if (!getHomeDir())
        return {
            ok: false,
            operation: name,
            rejection: rejection("home_unavailable", "Set HOME to use Attached workflows."),
        };
    try {
        return await checkoutPlanAccess.withReadScope(projectRoot, () =>
            runAttachedOperationInScope(name, projectRoot, inputText, options),
        );
    } catch (error) {
        if (error instanceof AttachedSequenceApprovalPendingError)
            return await rejected(name, rejection("workflow_busy", error.message));
        if (!(error instanceof PlanAccessMismatchError)) throw error;
        return { ok: false, operation: name, rejection: rejection("invalid_input", error.message) };
    }
}
async function runAttachedOperationInScope(
    name: Parameters<typeof runAttachedOperation>[0],
    projectRoot: string,
    inputText: string,
    options: AttachedOperationOptions,
): Promise<AttachedCarrierResult> {
    if (new TextEncoder().encode(inputText).length > MAX_ATTACHED_INPUT_BYTES) {
        return await rejected(name, rejection("payload_too_large", `Input exceeds ${MAX_ATTACHED_INPUT_BYTES} bytes.`));
    }
    let input: AttachedJsonValue | undefined;
    try {
        input = JSON.parse(inputText);
    } catch {
        input = undefined;
    }
    if (name === "get_role_instructions") {
        const parsed = parseAttachedRoleReadInput(input);
        if (!parsed.ok) return { ok: false, operation: name, rejection: parsed.rejection };
        const { role, evidence } = parsed.envelope;
        const compatibility = assessCompatibility(evidence);
        if (isBlockingCompatibility(compatibility))
            return await rejected(name, rejection(compatibility.status, compatibility.message));
        const hostId = attachedHost(evidence.host)!.id;
        return {
            ok: true,
            operation: name,
            compatibility,
            instructions: {
                role,
                contractVersion: ATTACHED_CONVERSATION_CONTRACT_VERSION,
                text: await resolveAttachedRoleInstructions(projectRoot, role, hostId),
                ...(hostId === "codex" && { dispatch: resolveCodexRoleSettings(projectRoot, role) }),
            },
        };
    }
    if (isAttachedReadOperation(name)) {
        const parsed = parseAttachedActionReadInput(name, projectRoot, input);
        return parsed.ok
            ? { ...(await readAttachedAction(parsed.envelope)), operation: name }
            : { ok: false, operation: name, rejection: parsed.rejection };
    }
    if (name !== "status") {
        const parsed = parseHostEvidence(input);
        if (!parsed.ok) return await rejected(name, parsed.rejection);
        const compatibility = assessCompatibility(parsed.envelope);
        if (isBlockingCompatibility(compatibility)) {
            return await rejected(name, rejection(compatibility.status, compatibility.message));
        }
        const result = await runParsedOperation(name, projectRoot, input, options);
        return await withRoleInstructions(
            projectRoot,
            result.ok ? { ...result, compatibility } : result,
            attachedHost(parsed.envelope.host)!.id,
        );
    }
    return await runParsedOperation(name, projectRoot, input, options);
}

/** Retrieve only the current action's host instructions, decision, or oldest queued chat turn. */
export async function readAttachedAction(envelope: AttachedActionReadEnvelope) {
    const compatibility = assessCompatibility(envelope.evidence);
    if (isBlockingCompatibility(compatibility)) {
        return { ok: false as const, rejection: rejection(compatibility.status, compatibility.message) };
    }
    const documentRead = ["read_plan", "work_record_read", "work_record_search"].includes(envelope.content);
    const current = await readStatus(documentRead ? { ...envelope, inspectOnly: true } : envelope);
    if (!current.ok) return { ok: false as const, rejection: current.rejection };
    const workflow = current.workflow;
    const action = workflow.nextAction;
    const currentActionId = "actionId" in action ? action.actionId : workflow.review?.actionId;
    if (workflow.recovery) {
        return {
            ok: false as const,
            rejection: rejection("project_moved", "Resolve the project's location before reading action content."),
        };
    }
    if (currentActionId !== envelope.actionId) {
        return {
            ok: false as const,
            rejection: rejection("action_superseded", "The action changed. Read compact status."),
        };
    }
    const identity = { workflowId: workflow.workflowId, revision: workflow.revision, actionId: envelope.actionId };
    if (documentRead) {
        try {
            const cwd = workflow.execution?.executionCwd || envelope.projectRoot;
            const accessMode = roleForAction(action) === "recorder" ? "all" : "current";
            let text: string;
            let planRevision: string | undefined;
            let canonicalMarkdown: string | undefined;
            if (envelope.content === "read_plan") {
                if (!workflow.plan) throw new Error("This action has no selected Plan.");
                const document = await checkoutPlanDocuments.readResource(
                    envelope.projectRoot,
                    workflow.plan,
                    envelope.resource,
                );
                text = document.body;
                planRevision = document.revision;
            } else if (envelope.content === "work_record_read") {
                const record = await workRecordIndex.read(cwd, envelope.recordId!, { accessMode });
                text = formatWorkRecordReadResult(record);
                canonicalMarkdown = record.markdown;
            } else {
                const result = await workRecordIndex.search(cwd, envelope.query!, {
                    accessMode,
                    mnemotecaPort: SYSTEM_WORK_RECORD_MNEMOTECA_PORT,
                });
                text = JSON.stringify({
                    accessMode,
                    records: result.records,
                    staleRecordIds: result.staleRecordIds,
                });
            }
            const documentRevision = createHash("sha256")
                .update(
                    JSON.stringify({
                        content: envelope.content,
                        resource: envelope.resource || "context.md",
                        planRevision,
                        canonicalMarkdown,
                        text,
                    }),
                )
                .digest("hex");
            if (envelope.documentRevision && envelope.documentRevision !== documentRevision)
                return {
                    ok: false as const,
                    rejection: rejection("revision_conflict", "The document changed. Restart the read at offset zero."),
                };
            return {
                ok: true as const,
                ...identity,
                documentRevision,
                ...(planRevision && { planRevision, planId: workflow.plan?.planId }),
                accessMode,
                ...readTextPage(text, envelope),
            };
        } catch (error) {
            return {
                ok: false as const,
                rejection: rejection("invalid_input", error instanceof Error ? error.message : String(error)),
            };
        }
    }
    if (["prompt", "execution_report", "repair_report"].includes(envelope.content)) {
        if (
            (envelope.offsetBytes !== undefined &&
                (!Number.isSafeInteger(envelope.offsetBytes) || envelope.offsetBytes < 0)) ||
            (envelope.maxBytes !== undefined &&
                (!Number.isSafeInteger(envelope.maxBytes) || envelope.maxBytes < 4 || envelope.maxBytes > 65536))
        ) {
            return {
                ok: false as const,
                rejection: rejection("invalid_input", "Use offsetBytes >= 0 and maxBytes between 4 and 65536."),
            };
        }
        let text: string | null | undefined;
        if (envelope.content === "prompt") {
            if ("request" in action && action.request.kind !== "decision") text = action.request.prompt;
        } else if (workflow.plan) {
            const location = await checkoutPlanLocations.inspect(
                workflow.execution?.executionCwd || envelope.projectRoot,
                workflow.plan.planName,
            );
            text =
                envelope.content === "execution_report"
                    ? location.plan?.attrs.executionReport
                    : location.plan?.attrs.validationCheckpoint?.reviewState?.lastRepairReport;
        }
        if (typeof text !== "string") {
            return {
                ok: false as const,
                rejection: rejection("invalid_input", "The requested artifact is not available for this action."),
            };
        }
        return { ok: true as const, ...identity, artifact: envelope.content, ...readTextPage(text, envelope) };
    }
    if (envelope.content === "chat") {
        if (!("chat" in action) || !action.chat) {
            return {
                ok: false as const,
                rejection: rejection("invalid_input", "No review chat turn is pending for this action."),
            };
        }
        return { ok: true as const, ...identity, chat: action.chat };
    }
    if ((action.kind === "validation" || action.kind === "code_review") && action.request.kind === "decision") {
        return { ok: true as const, ...identity, request: action.request };
    }
    const resolved = await withRoleInstructions(
        envelope.projectRoot,
        current,
        attachedHost(envelope.evidence.host)!.id,
    );
    if (!resolved.instructions) {
        return {
            ok: false as const,
            rejection: rejection("invalid_input", "The current action has no host instructions or decision prompt."),
        };
    }
    let planningContext;
    if (action.kind === "triage" || action.kind === "plan") {
        const loaded = await loadAttachedWorkflowRecord(
            locateAttachedWorkflows(envelope.projectRoot),
            workflow.workflowId,
        );
        if (loaded.status !== "found" || loaded.record.revision !== workflow.revision) {
            return {
                ok: false as const,
                rejection: rejection("action_superseded", "The action changed. Read compact status."),
            };
        }
        planningContext = {
            requestText: loaded.record.request.text,
            ...(action.kind === "plan" && { triageOutcome: loaded.record.triageOutcome }),
        };
    }
    return {
        ok: true as const,
        ...identity,
        instructions: resolved.instructions,
        ...((action.kind === "triage" || action.kind === "plan" || action.kind === "implementation") && {
            context: { ...action, ...planningContext },
        }),
    };
}

/** Persist the host claim before CI, then run Core outside the Attached record lock.
 * The shared supervisor owns attempt exclusivity and candidate checks. A lost process
 * resumes the durable claim; the carrier never invents a second validation policy.
 */
export async function runValidationOperation(
    operation: AttachedOperationName,
    envelope: AttachedValidationEnvelope | TaskCompletedEnvelope,
    options: AttachedOperationOptions = {},
): Promise<AttachedOperationResult> {
    const location = locateAttachedWorkflows(envelope.projectRoot);
    const loaded = await loadForOperation(operation, location, envelope.workflowId);
    if ("result" in loaded) return loaded.result;
    const current = loaded.record;
    const saved = Object.hasOwn(current.acceptedOperations, envelope.operationId)
        ? current.acceptedOperations[envelope.operationId]
        : undefined;
    if (saved) return saved.result;
    if (current.revision !== envelope.expectedRevision) {
        return await rejected(
            operation,
            rejection("revision_conflict", `The workflow is at revision ${current.revision}.`),
            current,
        );
    }
    if (!current.plan || !["implemented", "validating", "reviewed"].includes(current.state)) {
        return await rejected(operation, rejection("action_superseded", "No validation action is pending."), current);
    }
    const checkpoint = current.validation ?? { coverage: [] };
    if (await validationOperationIsActive(current)) {
        return await rejected(
            operation,
            rejection("workflow_busy", "Core validation is running. Retry after the active call returns."),
            current,
        );
    }
    let resume = checkpoint.resume;
    if (operation === "start_validation" && checkpoint.request && !resume && !checkpoint.operationId) {
        let fresh = true;
        if (checkpoint.request.kind === "reviewer") {
            try {
                await (
                    await reopenAttachedAttempt(current)
                ).preflightHostValidation({
                    kind: "reviewer",
                    identity: checkpoint.request.identity,
                    outcome: null,
                    coverage: [],
                });
            } catch {
                fresh = false;
            }
        }
        if (fresh) {
            const decision = await accept(operation, envelope, current, { state: "validating", pendingAction: null });
            return await commit(location, operation, current.revision, decision, async (winner) => ({
                result:
                    winner.acceptedOperations[envelope.operationId]?.result ??
                    (await rejected(
                        operation,
                        rejection("revision_conflict", "Validation changed. Read status and retry."),
                        winner,
                    )),
            }));
        }
    }
    if (operation !== "start_validation") {
        if (resume || !checkpoint.request || checkpoint.actionId !== envelope.payload.actionId) {
            return await rejected(
                operation,
                rejection("action_superseded", "This validation action is no longer pending."),
                current,
            );
        }
        const request = checkpoint.request;
        if (
            operation === "review_diff" &&
            (request.kind === "reviewer" || request.kind === "repair") &&
            "command" in envelope.payload
        ) {
            let diffs: ReviewDiffTexts;
            try {
                if (request.kind === "reviewer") {
                    await (
                        await reopenAttachedAttempt(current)
                    ).preflightHostValidation({
                        kind: "reviewer",
                        identity: request.identity,
                        outcome: null,
                        coverage: [],
                    });
                    diffs = { full: request.fullDiff, repair: request.repairDiff };
                } else {
                    diffs = { full: await readAttachedRepairDiff(current, request) };
                }
            } catch (error) {
                return await rejected(
                    operation,
                    rejection("action_superseded", error instanceof Error ? error.message : String(error)),
                    current,
                );
            }
            const diff = readReviewDiff(diffs, {
                command: envelope.payload.command || "list",
                scope: envelope.payload.scope,
                path: envelope.payload.path,
                offsetBytes: envelope.payload.offsetBytes,
                maxBytes: envelope.payload.maxBytes,
            });
            if (diff.isError) return await rejected(operation, rejection("invalid_input", diff.text), current);
            // Repair context is not evidence of an independent reviewer's inspection.
            if (request.kind === "repair") delete diff.coverage;
            const decision = await accept(operation, envelope, current, {
                state: "validating",
                pendingAction: null,
                validation: {
                    ...checkpoint,
                    coverage: diff.coverage ? [...checkpoint.coverage, diff.coverage] : checkpoint.coverage,
                },
            });
            if (decision.result.ok) {
                decision.result.diff = diff;
                if (decision.next)
                    decision.next.acceptedOperations[envelope.operationId].result = withoutAttachedChat(
                        decision.result,
                    );
            }
            return await commit(location, operation, current.revision, decision, async (winner) => ({
                result:
                    winner.acceptedOperations[envelope.operationId]?.result ??
                    (await rejected(
                        operation,
                        rejection(
                            "revision_conflict",
                            "Another call changed the validation receipts. Read status and retry.",
                        ),
                        winner,
                    )),
            }));
        }
        if (
            operation === "review_complete" &&
            request.kind === "reviewer" &&
            "outcome" in envelope.payload &&
            envelope.payload.outcome
        ) {
            resume = {
                kind: "reviewer",
                identity: request.identity,
                outcome: envelope.payload.outcome,
                coverage: checkpoint.coverage.filter((span) => span.scope === request.requiredScope),
            };
        } else if (
            operation === "validation_decision" &&
            request.kind === "decision" &&
            "answer" in envelope.payload &&
            envelope.payload.answer
        ) {
            resume = { kind: "decision", identity: request.identity, answer: envelope.payload.answer };
        } else if (
            operation === "work_record_completed" &&
            request.kind === "recorder" &&
            "sections" in envelope.payload &&
            envelope.payload.sections
        ) {
            resume = { kind: "recorder", identity: request.identity, sections: envelope.payload.sections };
        } else if (operation === "task_completed" && request.kind === "repair" && "message" in envelope.payload) {
            resume = { kind: "task_completed", identity: request.identity, report: envelope.payload.message };
        } else {
            return await rejected(
                operation,
                rejection("action_superseded", "The supplied outcome does not match the pending worker."),
                current,
            );
        }
    }
    const validationOptions = { signal: options.signal, recover: operation === "start_validation" };
    if (resume?.kind === "reviewer") {
        try {
            await (await reopenAttachedAttempt(current)).preflightHostValidation(resume, validationOptions);
        } catch (error) {
            return await rejected(
                operation,
                rejection("action_superseded", error instanceof Error ? error.message : String(error)),
                current,
            );
        }
    }
    const submittedRecorder =
        resume?.kind === "recorder" ? resume : checkpoint.resume?.kind === "recorder" ? checkpoint.resume : undefined;
    const claimed: AttachedWorkflowRecord = {
        ...current,
        state: "validating",
        pendingAction: null,
        revision: current.revision + 1,
        updatedAt: new Date().toISOString(),
        validation: {
            ...checkpoint,
            // Keep the saved claim until this carrier records the Workflow result.
            resume,
            operationId: checkpoint.operationId ?? envelope.operationId,
            operation: checkpoint.operationId ? checkpoint.operation : operation,
            evidence: checkpoint.operationId ? checkpoint.evidence : { ...envelope.evidence, coreVersion: VERSION },
            holder: {
                pid: process.pid,
                hostname: getLockHostname(),
                token: crypto.randomUUID(),
                startedAt: new Date().toISOString(),
            },
        },
    };
    const claim = await writeAttachedWorkflowRecord(location, claimed, current.revision);
    if (claim.status !== "written") {
        return await rejected(
            operation,
            rejection(
                claim.status === "busy" ? "workflow_busy" : "revision_conflict",
                "Another call changed validation. Read status and retry.",
            ),
        );
    }
    try {
        const attempt = await reopenAttachedAttempt(claimed);
        const result =
            resume?.kind === "decision"
                ? await attempt.answerInteraction(resume, validationOptions)
                : resume
                  ? await attempt.continueHostValidation(resume, validationOptions)
                  : await attempt.advanceHostValidation(validationOptions);
        if (result.kind === "failed") {
            const recovered: AttachedWorkflowRecord = {
                ...claimed,
                revision: claimed.revision + 1,
                updatedAt: new Date().toISOString(),
                validation: { coverage: [], resultKind: "failed", reason: result.reason, recovery: result.recovery },
            };
            const written = await writeAttachedWorkflowRecord(location, recovered, claimed.revision);
            return await rejected(
                operation,
                rejection(written.status === "written" ? "invalid_outcome" : "revision_conflict", result.reason),
                recovered,
            );
        }
        const changes: RecordChanges =
            result.kind === "verified"
                ? {
                      state: "closed",
                      pendingAction: null,
                      validation: null,
                      closure: {
                          reason: "delivered",
                          completionMode: result.completionMode,
                          workRecord: result.workRecord,
                      },
                  }
                : result.kind === "host_request"
                  ? {
                        state: "validating",
                        pendingAction: null,
                        validation: {
                            actionId: createHash("sha256")
                                .update(JSON.stringify(result.request.identity))
                                .digest("hex"),
                            request: result.request,
                            coverage:
                                checkpoint.request &&
                                sameHostIdentity(checkpoint.request.identity, result.request.identity)
                                    ? checkpoint.coverage
                                    : [],
                        },
                    }
                  : {
                        state: "validating",
                        pendingAction: null,
                        validation: {
                            coverage: [],
                            resultKind: result.kind,
                            reason: result.reason,
                            recovery: result.recovery,
                        },
                    };
        let recorderError = await hostRecorderSubmissionError(
            submittedRecorder,
            result.kind === "verified" ? result.workRecord : undefined,
        );
        if (result.kind === "host_request" && result.request.kind === "recorder") {
            recorderError ||= result.request.validationError;
        }
        const decision = await accept(operation, envelope, claimed, changes);
        if (recorderError && decision.next) {
            decision.result = await rejected(operation, rejection("invalid_outcome", recorderError), decision.next);
            decision.next.acceptedOperations[envelope.operationId].result = decision.result;
        }
        // Preserve the original outcome operation's receipt on recovery as well.
        if (decision.next && claimed.validation?.operationId) {
            const receipt = decision.next.acceptedOperations[envelope.operationId];
            decision.next.acceptedOperations[claimed.validation.operationId] = {
                ...receipt,
                result: { ...receipt.result, operation: claimed.validation.operation || operation },
                evidence: claimed.validation.evidence || receipt.evidence,
            };
        }
        return await commit(location, operation, claimed.revision, decision, async (winner) => ({
            result:
                winner.acceptedOperations[envelope.operationId]?.result ??
                (await rejected(
                    operation,
                    rejection("revision_conflict", "Validation changed. Read status to recover."),
                    winner,
                )),
        }));
    } catch (error) {
        const restored: AttachedWorkflowRecord = {
            ...claimed,
            revision: claimed.revision + 1,
            validation:
                error instanceof ValidationHostRejected
                    ? { coverage: [] }
                    : { ...claimed.validation!, holder: undefined },
            updatedAt: new Date().toISOString(),
        };
        await writeAttachedWorkflowRecord(location, restored, claimed.revision);
        return await rejected(
            operation,
            rejection("invalid_outcome", error instanceof Error ? error.message : String(error)),
            restored,
        );
    } finally {
        const token = claimed.validation!.holder!.token!;
        await settleAttachedValidationHolder(location, token);
        await transactAttachedWorkflowRecord(location, claimed.workflowId, (record) => {
            if (record?.validation?.holder?.token !== token) return Promise.resolve({ result: null });
            return Promise.resolve({
                result: null,
                next: {
                    ...record,
                    revision: record.revision + 1,
                    updatedAt: new Date().toISOString(),
                    validation: { ...record.validation, holder: undefined },
                },
            });
        });
    }
}

async function readAttachedRepairDiff(
    record: AttachedWorkflowRecord,
    request: Extract<import("@runwield/workflow/host-contract").ValidationHostRequest, { kind: "repair" }>,
): Promise<string> {
    return await (await reopenAttachedAttempt(record)).readHostRepairDiff(request.identity);
}
