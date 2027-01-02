import {
    SetupMovedHistory,
    SetupNeedsCommand,
    SetupRejected,
    STARTUP_SETUP_REPAIR_LIMIT,
    workflowExecutionSetup,
} from "@runwield/workflow/execution-setup";
import { buildSetupRepairPrompt } from "@runwield/workflow/validation-repair-prompt";
import {
    assertPlanningWrite,
    incompleteDependenciesMessage,
    isUserVerifiedWithoutChanges,
    PlanStatuses,
    type PlanStatus,
} from "@runwield/plan-lifecycle";
import {
    approvalHash,
    hasPlanEdits,
    openPlanStore,
    planBodyHash,
    planRevision,
    type Plan,
    type PlanCleanup,
    type PlanCleanupReceipt,
    workRecordSummary,
} from "@runwield/plan-store";
import { projectGit, projects } from "@runwield/projects";
import { isEpicRepair } from "@runwield/workflow/epic-child-policy";
import { workflowExecutionPreferences } from "@runwield/workflow/execution-preferences";
import { executionGit, isGitCheckout } from "@runwield/workflow/execution-git";
import { resolveExecutionDelivery } from "@runwield/workflow/plan-target";
import { openCheckoutWorkflow } from "@runwield/workflow/checkout";
import { WorkflowAttemptChangedError, type ReadWorkflowProgressOptions } from "@runwield/workflow";
import { planSettingsFromTriage, type TriageMeta } from "@runwield/workflow/state";
import { readValidationCheckpoint } from "@runwield/workflow/validation-attempt";
import type { CodeReviewAnnotation, ValidationHostRequest } from "@runwield/workflow/host-contract";
import { parseRecorderSections } from "@runwield/workflow/validation-host-recorder";
import {
    capturePlanReview,
    nextSequenceChild,
    reviewAnswerReference,
    reviewFeedback,
    reviewRequest,
    sequenceChildren,
    withReviewWriter,
    withSequenceWriters,
    type PlanReviewOutcome,
} from "@runwield/session-runtime/plan-review";
import type {
    PlanReviewVersion,
    SequenceReviewDecision,
    SequenceReviewPresentation,
} from "@runwield/session-runtime/interactions";
import { loadReviewFeedbackImagePaths, type ReviewImageDecision } from "./review-images.ts";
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
import { createHash } from "node:crypto";
import { stat } from "node:fs/promises";
import { join } from "node:path";
import { VERSION } from "@runwield/resources/version";
import { isAnsweredPlanReview } from "@runwield/session-runtime/plan-review-recovery";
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
    parseWritePlanInput,
    parseStartExecutionInput,
    parseStatusInput,
    parseTaskCompletedInput,
    parseTriageReportInput,
    type WritePlanEnvelope,
    type WritePlanSubmission,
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
    type AttachedSetupRepair,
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
    type ValidationHostResume,
    sameHostIdentity,
    ValidationHostRejected,
    VALIDATION_OWNER_RESUME_REQUIRED,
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
export interface AttachedReviewDecision
    extends Omit<SequenceReviewDecision, "approved">, Omit<ReviewImageDecision, "documents"> {
    approved?: boolean;
    plan?: string;
    deviationReason?: string;
    annotations?: readonly CodeReviewAnnotation[];
}

type Decision = { result: AttachedOperationResult; next?: AttachedWorkflowRecord };
type Decide = (current: AttachedWorkflowRecord) => Promise<Decision>;
type RecordChanges = Pick<AttachedWorkflowRecord, "state" | "pendingAction"> & Partial<AttachedWorkflowRecord>;

async function projectSetupFor(projectRoot: string): Promise<string[]> {
    const identity = await stat(join(projectRoot, ".wld", "project.json")).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
    });
    return identity ? [] : [".wld/project.json"];
}

function attachedPlanStore(root: string) {
    return openPlanStore(requireProject(root));
}

function requireProject(root: string) {
    const project = projects.inspect(root);
    if (!project) throw new Error("Open the saved Project before continuing.");
    return project;
}

const planReference = (plan: Plan): AttachedPlanReference => ({ planId: plan.id, planName: plan.name });
const planPath = (id: string) => `plan:${id}`;

async function readAttachedPlan(root: string, ref: AttachedPlanReference): Promise<Plan | undefined> {
    const project = projects.inspect(root);
    if (!project) return undefined;
    const { plans } = openPlanStore(project);
    try {
        const plan = await plans.get(ref.planId);
        return plan.id === ref.planId ? plan : undefined;
    } catch (error) {
        if (!(error instanceof Error) || error.message !== `Document not found: ${ref.planId}`) throw error;
        return undefined;
    }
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

function openAttachedPlanWorkflow(record: AttachedWorkflowRecord) {
    if (!record.plan) throw new Error("The Plan is missing.");
    return openCheckoutWorkflow({
        cwd: currentAttachedProjectRoot(record),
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
    const attemptId = record.execution?.executionId;
    if (record.execution && !attemptId) return undefined;
    try {
        return await (
            await openAttachedPlanWorkflow(record)
        ).readProgress({
            ...options,
            attemptId,
        });
    } catch (error) {
        if (error instanceof WorkflowAttemptChangedError) return undefined;
        throw error;
    }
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
            ...(record.validation?.recovery?.code === VALIDATION_OWNER_RESUME_REQUIRED && { retryWith: "owner" }),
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
        const root = currentAttachedProjectRoot(record);
        const plan = record.plan && (await readAttachedPlan(root, record.plan));
        const ready = record.planningActionId === pending.actionId && (!record.plan || (plan && !plan.archived));
        return {
            kind: "plan",
            ...pending,
            contractVersion: ATTACHED_PLANNER_CONTRACT_VERSION,
            projectSetup: await projectSetupFor(root),
            planningRequired: !ready,
            ...(record.plan && (plan ? planReference(plan) : record.plan)),
            ...(ready && { planningCwd: root, ...(plan && { planPath: planPath(plan.id) }) }),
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
        if (record.review?.outcome?.approvalAction !== "run" || record.review.approvalRevision === undefined) {
            return {
                kind: "plan_saved",
                planName: record.plan.planName,
                guidance:
                    record.review?.outcome?.executionBlocker ??
                    (record.sequence
                        ? "The Sequence is saved. Open its grouped review again to decide whether to start its first child."
                        : "The Plan is Ready For Work, saved for later. Use the host's RunWield implementation entrypoint to start it."),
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
        const executionCwd = record.execution.executionCwd || currentAttachedProjectRoot(record);
        const plan = await readAttachedPlan(currentAttachedProjectRoot(record), record.plan);
        if (!plan || plan.archived) throw new Error("The execution Plan is unavailable.");
        return {
            kind: "implementation",
            ...pending,
            planName: plan.name,
            planPath: planPath(plan.id),
            planRevision: planBodyHash(plan.body),
            documentAccess: "Read the saved Plan with read_plan using this workflowId and actionId.",
            executionCwd,
            executionMode: record.execution.executionMode || "worktree",
            worktreeBranch: record.execution.worktreeBranch,
            disclosure:
                record.execution.executionMode === "worktree"
                    ? "RunWield prepared this isolated worktree and branch."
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
        let manualChecks = "";
        try {
            const plan = await readAttachedPlan(currentAttachedProjectRoot(record), record.plan);
            if (plan && !isEpicRepair(plan)) {
                manualChecks =
                    " Suggest manual checks from the Plan in the host conversation; do not save those checks.";
            }
        } catch {
            manualChecks = " Could not read the saved Plan for manual checks.";
        }
        return {
            kind: "delivered",
            planName: record.plan.planName,
            workRecord: record.closure.workRecord,
            completionMode: record.closure.completionMode || "publication",
            guidance: `${
                record.closure.completionMode === "user_verified"
                    ? "The owner confirmed completion without repository changes. No Git publication was run."
                    : record.closure.completionMode === "in_place"
                      ? "Consented in-place completion is proven; no Git publication is claimed."
                      : "Publication is proven."
            }${record.closure.warning ? ` ${record.closure.warning}` : ""} Work Record supersession proposals are deferred; use wld wr supersede.${manualChecks}`,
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
    if (!record.setupRepair && (record.state === "validating" || record.state === "reviewed")) {
        const progress = await readAttachedAttemptProgress(record, { confirmDelivery: true });
        const delivery = progress?.confirmedDelivery;
        if (delivery && !progress.validation) {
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
    }
    const projectRoot = currentAttachedProjectRoot(record);
    const plan = await readAttachedPlan(projectRoot, record.plan);
    if (!plan && record.execution) return record;
    if (!plan) throw new Error(`Plan not found: ${record.plan.planName}`);
    const status = plan.archived ? "archived" : plan.state.status;
    if (record.setupRepair) {
        if (status === PlanStatuses.IN_PROGRESS && record.executionWriter) return record;
        if (
            (status === PlanStatuses.APPROVED || status === PlanStatuses.READY_FOR_WORK) &&
            planRevision(plan) === record.setupRepair.expectedPlanRevision &&
            plan.state.approvedHash === approvalHash(plan.body)
        )
            return record;
        record = { ...record, setupRepair: undefined, validation: null };
    }
    const request = record.validation?.request;
    if (
        record.state === "validating" &&
        request?.kind === "decision" &&
        !record.validation?.resume &&
        !record.validation?.holder
    ) {
        const saved = (await readAttachedAttemptProgress(record))?.pendingAction;
        if (saved?.kind !== "decision" || !sameHostIdentity(saved.identity, request.identity))
            return {
                ...record,
                validation: {
                    coverage: [],
                    reason:
                        request.interaction.type === "code_review"
                            ? "The Code Review changed in Core. Call start_validation to restore the current wait."
                            : "The validation decision changed in Core. Call start_validation to continue.",
                },
            };
    }

    if (
        record.state === "validating" &&
        ((status === PlanStatuses.IN_PROGRESS && plan.validationCheckpoint) ||
            (
                [PlanStatuses.IMPLEMENTED, PlanStatuses.REVIEWED, PlanStatuses.VERIFIED, PlanStatuses.FAILED] as (
                    PlanStatus | "archived"
                )[]
            ).includes(status))
    ) {
        return record;
    }
    if (
        record.state === "validating" &&
        !plan.archived &&
        isUserVerifiedWithoutChanges(plan.state) &&
        plan.validationCheckpoint
    )
        return record;
    if (record.state === "reviewed" && status === PlanStatuses.REVIEWED) return record;
    if (status === PlanStatuses.IN_PROGRESS && (record.execution || record.executionWriter)) return record;
    if (status === PlanStatuses.IMPLEMENTED && record.execution && !plan.validationCheckpoint) {
        return record.state === "implemented" ? record : { ...record, state: "implemented", pendingAction: null };
    }
    if (
        (
            [PlanStatuses.APPROVED, PlanStatuses.READY_FOR_WORK, PlanStatuses.READY_FOR_DECOMPOSITION] as (
                PlanStatus | "archived"
            )[]
        ).includes(status)
    ) {
        if (
            record.state === "awaiting_review" &&
            record.review?.status === "pending" &&
            record.review.basisStatus === status &&
            record.review.basisApprovedHash === plan.state.approvedHash
        )
            return record;
        if (record.review?.approvalRevision && record.review.approvalRevision !== approvalHash(plan.body)) {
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
    if (status === PlanStatuses.DRAFT) {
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
    basisStatus: _basisStatus,
    basisApprovedHash: _basisApprovedHash,
    submission: _submission,
    approvalRevision: _approvalRevision,
    approvalControllerEvidence: _approvalControllerEvidence,
    approvalOperationId: _approvalOperationId,
    sequenceApprovalRevision: _sequenceApprovalRevision,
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
    const root = currentAttachedProjectRoot(record);
    const parent = await readAttachedPlan(root, record.sequence.parent);
    if (!parent || parent.archived || parent.type !== "sequence") return;
    const { plans } = attachedPlanStore(root);
    const next = nextSequenceChild(await sequenceChildren(plans, parent));
    if (
        !next ||
        !new Set<PlanStatus>([PlanStatuses.DRAFT, PlanStatuses.APPROVED, PlanStatuses.READY_FOR_WORK]).has(
            next.state.status,
        )
    )
        return;
    const dependencies = await Promise.all(
        next.dependencies.map((id) => readAttachedPlan(root, { planId: id, planName: id })),
    );
    if (
        dependencies.some(
            (plan) =>
                !plan ||
                !new Set<PlanStatus>([PlanStatuses.VERIFIED, PlanStatuses.USER_VERIFIED]).has(plan.state.status),
        )
    )
        return;
    return planReference(next);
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
    const execution = record.execution && structuredClone(record.execution);
    if (execution) delete execution.writer;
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
        execution,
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
    cleanup?: PlanCleanupReceipt,
): Promise<Decision> {
    const now = new Date().toISOString();
    const next = scrubAttachedChat({ ...current, ...changes, revision: current.revision + 1, updatedAt: now });
    const result: AttachedOperationResult = {
        ok: true,
        operation,
        workflow: await viewOf(next),
        ...(cleanup && { cleanup }),
    };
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
    const workflowId = attachedWorkflowIdFor(location.projectId, envelope.operationId);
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
    const workflowId = attachedWorkflowIdFor(location.projectId, `${operation}\n${envelope.operationId}`);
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
    const documentRevision = displayedVersion.documentRevision;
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
            planRevision: planBodyHash(plan.body),
            controllerRevision: 0,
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
    const selected = await readAttachedPlan(projectRoot, { planId, planName: planId });
    if (!selected || selected.archived || selected.type !== "sequence")
        throw new Error("Select the parent Plan ID of a saved Sequence in this Project.");
    const parent = planReference(selected);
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
                const saved = current.plan && (await readAttachedPlan(location.projectRoot, current.plan));
                const selection = envelope.payload.existingPlan || (saved ? planReference(saved) : current.plan);
                if (current.plan && selection && current.plan.planId !== selection.planId) {
                    throw new Error("This workflow is already bound to a different Plan.");
                }
                let plan = current.plan;
                if (selection) {
                    const selected = await resolvePlanningSelection(location.projectRoot, selection);
                    plan = await prepareAttachedPlanning(location.projectRoot, selected);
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

type PlanSubmission = { ok: true; plan: Plan; revision: string } | { ok: false; message: string };

async function submitPlanDocument(
    root: string,
    current: AttachedWorkflowRecord,
    payload: WritePlanSubmission,
    triage: TriageOutcome,
): Promise<PlanSubmission> {
    const { workflowId, plan: expectedPlan, replacementPlanRevision } = current;
    try {
        const { mode, actionId: _actionId, ...edits } = payload;
        if (!hasPlanEdits(edits) && mode !== "review")
            throw new Error('No Plan changes supplied. Use read_plan to read, or mode: "review" to submit.');
        if (!expectedPlan && (!edits.name || !edits.body || edits.expectedHash !== undefined))
            throw new Error("Give a new Plan a name and Markdown body, or link an existing Plan before review.");
        const project = expectedPlan ? requireProject(root) : await projects.open(root);
        const { plans } = openPlanStore(project);
        let plan: Plan;
        if (expectedPlan) {
            const saved = await plans.getById(expectedPlan.planId);
            if (saved.archived || saved.type !== "change") throw new Error("The selected Plan cannot be edited.");
            plan = await withReviewWriter(
                plans,
                saved,
                `Attached workflow ${workflowId}`,
                () => Promise.resolve(false),
                async (writer) => {
                    if (hasPlanEdits(edits)) return plans.write({ ...edits, id: saved.id }, writer);
                    const plan = await plans.checkWriter(writer, edits.expectedHash);
                    assertPlanningWrite(plan.state);
                    return plan;
                },
            );
        } else {
            const settings = { ...planSettingsFromTriage(triage), ...edits.settings };
            plan = await plans.import({
                name: edits.name!,
                body: edits.body!,
                settings,
                sourceKey:
                    replacementPlanRevision === undefined
                        ? `attached:${workflowId}`
                        : `attached:${workflowId}:${replacementPlanRevision}`,
            });
            if (plan.archived)
                throw new Error("The earlier Plan is archived. Restore it before continuing this submission.");
        }
        return { ok: true, plan, revision: planBodyHash(plan.body) };
    } catch (error) {
        return { ok: false, message: error instanceof Error ? error.message : String(error) };
    }
}

async function cleanUpAttachedPlan(
    current: AttachedWorkflowRecord,
    envelope: WritePlanEnvelope,
    request: PlanCleanup,
    location: AttachedWorkflowLocation,
): Promise<Decision> {
    if (current.pendingAction?.role !== "planner") {
        return {
            result: await rejected(
                "write_plan",
                rejection("action_superseded", "Plan cleanup requires a Planner action."),
                current,
            ),
        };
    }
    let cleanup: PlanCleanupReceipt;
    try {
        const project = requireProject(location.projectRoot);
        if (project.id !== location.projectId) throw new Error("The Project changed. Nothing was removed.");
        cleanup = await openPlanStore(project).plans.cleanup(request);
    } catch (error) {
        return {
            result: await rejected(
                "write_plan",
                rejection("invalid_outcome", error instanceof Error ? error.message : String(error)),
                current,
            ),
        };
    }
    const removedSelection = current.plan && cleanup.affectedIds.includes(current.plan.planId);
    return accept(
        "write_plan",
        envelope,
        current,
        {
            state: current.state,
            pendingAction: current.pendingAction,
            ...(removedSelection && {
                plan: null,
                sequence: undefined,
                review: null,
                replacementPlanRevision: current.revision + 1,
            }),
        },
        cleanup,
    );
}

export async function writePlan(envelope: WritePlanEnvelope): Promise<AttachedOperationResult> {
    const location = locateAttachedWorkflows(envelope.projectRoot);
    const loaded = await loadForOperation("write_plan", location, envelope.workflowId);
    if ("result" in loaded) return loaded.result;
    const transaction = await transactAttachedWorkflowRecord<AttachedOperationResult>(
        location,
        envelope.workflowId,
        async (current): Promise<Decision> => {
            if (!current) {
                return {
                    result: await rejected(
                        "write_plan",
                        rejection("workflow_not_found", "The workflow no longer exists."),
                    ),
                };
            }
            if (!attachedWorkflowBelongsToLocation(location, current)) {
                return {
                    result: await rejected("write_plan", rejection("project_moved", "The project location changed.")),
                };
            }
            const checked = await checkWorkflowOperation("write_plan", envelope, current, "awaiting_planning");
            if (checked) return checked;
            if (current.planningActionId !== envelope.payload.actionId) {
                return {
                    result: await rejected(
                        "write_plan",
                        rejection("action_superseded", "Call start_planning before submitting the Plan."),
                        current,
                    ),
                };
            }
            if ("id" in envelope.payload) return cleanUpAttachedPlan(current, envelope, envelope.payload, location);
            if (!current.triageOutcome) {
                return {
                    result: await rejected(
                        "write_plan",
                        rejection("invalid_outcome", "This workflow has no Triage outcome."),
                        current,
                    ),
                };
            }
            const submitted = await submitPlanDocument(
                currentAttachedProjectRoot(current),
                current,
                envelope.payload,
                current.triageOutcome,
            );
            if (!submitted.ok) {
                return {
                    result: await rejected("write_plan", rejection("invalid_outcome", submitted.message), current),
                };
            }
            if (envelope.payload.mode !== "review")
                return await accept("write_plan", envelope, current, {
                    state: current.state,
                    pendingAction: current.pendingAction,
                    plan: planReference(submitted.plan),
                });
            return await accept("write_plan", envelope, current, {
                state: "awaiting_review",
                pendingAction: null,
                plan: planReference(submitted.plan),
                review: {
                    basisStatus: submitted.plan.state.status,
                    basisApprovedHash: submitted.plan.state.approvedHash,
                    round: (current.review?.round ?? 0) + 1,
                    actionId: crypto.randomUUID(),
                    planRevision: submitted.revision,
                    controllerRevision: 0,
                    waitingReason: "user_decision",
                    status: "pending",
                },
            });
        },
    );
    return transaction.status === "busy"
        ? await rejected(
              "write_plan",
              rejection("workflow_busy", "Another RunWield process holds this workflow. Retry."),
          )
        : transaction.result;
}

const NON_GIT_DISCLOSURE =
    "Git is not available for this project. RunWield recommends Git for isolated worktree execution and diff-based review and merge-back. Proceeding edits current files directly and skips Git-only isolation/recovery. Proceed and remember consent for planned Plan work, or decline?";

/** Prepare through the same Core authority as Session execution; no host model turn. */
export async function startExecution(
    envelope: StartExecutionEnvelope,
    options: AttachedOperationOptions = {},
): Promise<AttachedOperationResult> {
    const location = locateAttachedWorkflows(envelope.projectRoot);
    const loaded = await loadForOperation("start_execution", location, envelope.workflowId);
    if ("result" in loaded) return loaded.result;
    const transaction = await transactAttachedWorkflowRecord<AttachedOperationResult>(
        location,
        envelope.workflowId,
        async (current, checkpoint): Promise<Decision> => {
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
                if (preparationSource?.status !== PlanStatuses.READY_FOR_WORK) {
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
                const root = location.projectRoot;
                const { plans } = attachedPlanStore(root);
                const plan = await plans.get(current.plan.planId);
                const startEligibility = await plans.productEligibility(
                    plan.id,
                    source.admission === "resume" ? "resume" : "start",
                );
                if (!startEligibility.eligible) throw new Error(startEligibility.message);
                const reserved =
                    current.executionWriter &&
                    (await plans.checkWriter(current.executionWriter).then(
                        () => true,
                        () => false,
                    ));
                if (current.sequence && source.admission === "resume" && !reserved)
                    throw new Error("The Sequence child has a different execution attempt.");
                const reviewedHash = source.admission === "ready" ? runApproval?.approvalRevision : undefined;
                const sequenceChanged =
                    current.sequence &&
                    source.admission === "ready" &&
                    (!runApproval?.sequenceApprovalRevision ||
                        (await capturePlanReview(plans, current.sequence.parent.planId, requireProject(root))).version
                            .documentRevision !== runApproval.sequenceApprovalRevision);
                if ((reviewedHash && approvalHash(plan.body) !== reviewedHash) || sequenceChanged) {
                    const next: AttachedWorkflowRecord = {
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
                const git = await isGitCheckout(root);
                if (!git && !workflowExecutionPreferences.hasNonGitConsent(location.projectRoot, "featurePlan")) {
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
                const workflow = await openAttachedPlanWorkflow(current);
                const writer = reserved
                    ? current.executionWriter!
                    : await plans.lock(plan.id, `Attached workflow ${current.workflowId}`);
                if (!reserved) {
                    try {
                        await checkpoint({ ...current, executionWriter: writer });
                    } catch (error) {
                        await plans.unlock(writer);
                        throw error;
                    }
                }
                let prepared;
                try {
                    prepared = (
                        await workflow.startOrResume({
                            executionCheckout: root,
                            signal: options.signal,
                            expectedRevision: source.admission === "ready" ? planRevision(plan) : undefined,
                            writer,
                            reviewOperationId: runApproval?.approvalOperationId,
                        })
                    ).state;
                } catch (error) {
                    await plans.unlock(writer).catch(() => {});
                    await checkpoint({ ...current, executionWriter: undefined });
                    if (
                        error instanceof SetupRejected ||
                        error instanceof SetupMovedHistory ||
                        error instanceof SetupNeedsCommand
                    ) {
                        const ready = await plans.get(plan.id);
                        return await accept(
                            "start_execution",
                            envelope,
                            current,
                            startupSetupChanges(current, {
                                ...(await startupSetupFailure(
                                    error,
                                    ready,
                                    requireProject(root),
                                    runApproval?.approvalOperationId,
                                )),
                                repairs: error instanceof SetupRejected ? 1 : 0,
                            }),
                        );
                    }
                    throw error;
                }
                const issuedPlan = await plans.get(current.plan.planId);
                const actionId = crypto.randomUUID();
                const execution: AttachedExecution = {
                    ...prepared,
                    actionId,
                    planRevision: planRevision(issuedPlan),
                    planBodyRevision: approvalHash(issuedPlan.body),
                };
                return await accept("start_execution", envelope, current, {
                    state: "implementing",
                    executionWriter: undefined,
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
                            error instanceof WorkflowAttemptChangedError ? "action_superseded" : "invalid_outcome",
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

async function startupSetupFailure(
    error: SetupRejected | SetupMovedHistory | SetupNeedsCommand,
    plan: Plan,
    project: ReturnType<typeof requireProject>,
    reviewOperationId?: string,
): Promise<Omit<AttachedSetupRepair, "repairs">> {
    const delivery = await resolveExecutionDelivery(project, plan);
    return {
        cwd: error.cwd,
        baseBranch: delivery.kind === "git" ? delivery.target : undefined,
        command: error.command,
        repairGeneration: crypto.randomUUID(),
        localCommand: workflowExecutionSetup.readLocalCommand(error.cwd),
        expectedPlanRevision: planRevision(plan),
        reviewOperationId,
        phase:
            error instanceof SetupNeedsCommand
                ? "command"
                : error instanceof SetupMovedHistory
                  ? "moved_history"
                  : "repair",
        commandPrompt: error instanceof SetupNeedsCommand ? error.prompt : undefined,
        output: error instanceof SetupNeedsCommand ? "" : error.output,
        reason: error instanceof SetupMovedHistory ? error.reason : undefined,
        exitCode: error instanceof SetupRejected ? error.exitCode : undefined,
    };
}

function startupSetupChanges(record: AttachedWorkflowRecord, setup: AttachedSetupRepair): RecordChanges {
    const generation = crypto.randomUUID();
    const identity = { attemptId: record.workflowId, generation };
    let request: ValidationHostRequest;
    if (setup.phase === "repair") {
        request = {
            kind: "repair",
            identity: { ...identity, repairGeneration: setup.repairGeneration },
            repairGeneration: setup.repairGeneration,
            prompt: buildSetupRepairPrompt({
                ...setup,
                executionCwd: setup.cwd,
                repairCwd: setup.cwd,
                worktreeBaseBranch: setup.baseBranch,
            }),
            cwd: setup.cwd,
            role: "reviewer-feedback-engineer",
        };
    } else {
        const key =
            setup.phase === "command"
                ? "setup_command"
                : setup.phase === "limit"
                  ? "setup_limit"
                  : "setup_moved_history";
        request = {
            kind: "decision",
            identity: { ...identity, kind: "decision", key },
            interaction:
                setup.phase === "command"
                    ? {
                          type: "text",
                          allowEmpty: true,
                          prompt:
                              setup.commandPrompt ??
                              "Enter the Project setup command, or leave it empty to skip setup.",
                          defaultValue: setup.command,
                      }
                    : {
                          type: "select",
                          prompt: setup.reason ?? "Worktree setup still fails after repair.",
                          options: [
                              ...(setup.phase === "limit" ? [{ value: "continue", label: "Try another repair" }] : []),
                              { value: "edit_command", label: "Edit the setup command" },
                              { value: "stop", label: "Stop" },
                          ],
                      },
        };
    }
    return {
        state: "validating",
        executionWriter: undefined,
        pendingAction: null,
        pendingConsent: null,
        setupRepair: setup,
        validation: { coverage: [], actionId: generation, request },
    };
}

async function resumeStartupSetup(
    operation: AttachedOperationName,
    envelope: AttachedValidationEnvelope | TaskCompletedEnvelope,
    options: AttachedOperationOptions,
) {
    const location = locateAttachedWorkflows(envelope.projectRoot);
    const transaction = await transactAttachedWorkflowRecord<AttachedOperationResult>(
        location,
        envelope.workflowId,
        async (current, checkpoint) => {
            if (!current)
                return {
                    result: await rejected(
                        operation,
                        rejection("workflow_not_found", "The workflow no longer exists."),
                    ),
                };
            const replay =
                Object.hasOwn(current.acceptedOperations, envelope.operationId) &&
                current.acceptedOperations[envelope.operationId];
            if (replay) return { result: replay.result };
            if (current.revision !== envelope.expectedRevision)
                return {
                    result: await rejected(
                        operation,
                        rejection("revision_conflict", `The workflow is at revision ${current.revision}.`),
                        current,
                    ),
                };
            const record = await reconcilePlanPosition(current);
            const setup = record.setupRepair;
            const invalid = () =>
                rejected(operation, rejection("action_superseded", "This setup action is no longer pending."), record);
            if (!setup || !record.plan || record.validation?.actionId !== envelope.payload.actionId)
                return { result: await invalid() };
            const root = currentAttachedProjectRoot(record);
            const answer = "answer" in envelope.payload ? envelope.payload.answer : undefined;
            let command: string | undefined;
            if (operation === "validation_decision" && answer) {
                if (setup.phase === "command" && answer.outcome === "text" && typeof answer.value === "string")
                    command = answer.value;
                else if (
                    (setup.phase === "limit" || setup.phase === "moved_history") &&
                    answer.outcome === "selected"
                ) {
                    if (answer.value === "stop")
                        return await accept(operation, envelope, record, {
                            state: "plan_ready",
                            pendingAction: null,
                            setupRepair: undefined,
                            validation: null,
                        });
                    if (answer.value === "edit_command")
                        return await accept(
                            operation,
                            envelope,
                            record,
                            startupSetupChanges(record, { ...setup, phase: "command" }),
                        );
                    if (answer.value === "continue" && setup.phase === "limit")
                        return await accept(
                            operation,
                            envelope,
                            record,
                            startupSetupChanges(record, {
                                ...setup,
                                phase: "repair",
                                repairs: setup.repairs + 1,
                                repairGeneration: crypto.randomUUID(),
                                localCommand: workflowExecutionSetup.readLocalCommand(setup.cwd),
                            }),
                        );
                    return { result: await invalid() };
                } else return { result: await invalid() };
            } else if (operation !== "task_completed" || setup.phase !== "repair") return { result: await invalid() };
            options.signal?.throwIfAborted();
            const project = requireProject(root);
            const { plans } = openPlanStore(project);
            const reserved =
                record.executionWriter &&
                (await plans.checkWriter(record.executionWriter).catch((error: Error) => {
                    if (error.message !== "Plan lock lost") throw error;
                }));
            const writer = reserved
                ? record.executionWriter!
                : await plans.lock(record.plan.planId, `Attached workflow ${record.workflowId}`);
            let retained = false;
            try {
                const plan = reserved || (await plans.checkWriter(writer));
                const resuming = Boolean(reserved && plan.state.status === PlanStatuses.IN_PROGRESS);
                if (!resuming && planRevision(plan) !== setup.expectedPlanRevision) return { result: await invalid() };
                if (!reserved) await checkpoint({ ...record, executionWriter: writer });
                if (!resuming && command !== undefined)
                    workflowExecutionSetup.saveApprovedCommand(project.root, command);
                const prepared = (
                    await (
                        await openAttachedPlanWorkflow(record)
                    ).startOrResume({
                        writer,
                        executionCheckout: root,
                        signal: options.signal,
                        expectedRevision: resuming ? undefined : setup.expectedPlanRevision,
                        reviewOperationId: setup.reviewOperationId,
                        retryAfterRepair: true,
                        repairLocalCommandBaseline: command === undefined ? setup.localCommand : undefined,
                    })
                ).state;
                retained = true;
                const issuedPlan = await plans.get(plan.id);
                const actionId = crypto.randomUUID();
                return await accept(operation, envelope, record, {
                    state: "implementing",
                    executionWriter: undefined,
                    setupRepair: undefined,
                    validation: null,
                    execution: {
                        ...prepared,
                        actionId,
                        planRevision: planRevision(issuedPlan),
                        planBodyRevision: approvalHash(issuedPlan.body),
                    },
                    pendingAction: {
                        actionId,
                        role: prepared.executionAgent,
                        contractVersion: ATTACHED_IMPLEMENTER_CONTRACT_VERSION,
                    },
                });
            } catch (error) {
                if (!(
                    error instanceof SetupRejected ||
                    error instanceof SetupMovedHistory ||
                    error instanceof SetupNeedsCommand
                ))
                    throw error;
                const failure = await startupSetupFailure(
                    error,
                    await plans.get(record.plan.planId),
                    project,
                    setup.reviewOperationId,
                );
                const atLimit = failure.phase === "repair" && setup.repairs >= STARTUP_SETUP_REPAIR_LIMIT;
                return await accept(
                    operation,
                    envelope,
                    record,
                    startupSetupChanges(record, {
                        ...failure,
                        phase: atLimit ? "limit" : failure.phase,
                        repairs:
                            failure.phase === "command"
                                ? 0
                                : setup.repairs + (failure.phase === "repair" && !atLimit ? 1 : 0),
                    }),
                );
            } finally {
                if (!retained) {
                    await plans.unlock(writer).catch((error: Error) => {
                        // Failed preparation may already have released the writer.
                        if (error.message !== "Plan lock lost") throw error;
                    });
                    await checkpoint({ ...record, executionWriter: undefined });
                }
            }
        },
    );
    return transaction.status === "busy"
        ? await rejected(operation, rejection("workflow_busy", "Another process holds this workflow. Retry."))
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

    type CompletionResult = AttachedOperationResult | { claimed: AttachedWorkflowRecord };
    const transaction = await transactAttachedWorkflowRecord<CompletionResult>(
        location,
        envelope.workflowId,
        async (current) => {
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
                    const entry = await projectGit.worktree(requireProject(location.projectRoot), current.plan.planId);
                    if (
                        !entry ||
                        entry.id !== execution.worktreeId ||
                        entry.path !== execution.executionCwd ||
                        entry.branch !== execution.worktreeBranch
                    )
                        throw new Error("The registered worktree no longer matches the execution handoff.");
                }
                const attempt = await reopenAttachedAttempt(current);
                const completion = await attempt.acceptCompletion({
                    executionReport: envelope.payload.message,
                    expectedPlanRevision: execution.planRevision,
                    expectedPlanBodyRevision: execution.planBodyRevision,
                });
                if (completion.hookRejected) {
                    const claimed = claimValidation(current, "task_completed", envelope);
                    return { result: { claimed }, next: claimed };
                }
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
    if (transaction.status === "busy")
        return await rejected(
            "task_completed",
            rejection("workflow_busy", "Another process holds this workflow. Retry."),
        );
    if ("claimed" in transaction.result)
        return await finishValidationClaim(location, "task_completed", envelope, transaction.result.claimed, options);
    return transaction.result;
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
    attrs: TriageMeta;
    triageMeta: TriageOutcome | null;
    sequenceDocuments?: SequenceReviewPresentation[];
    previousPlan?: string;
    changed?: boolean;
}

export type AttachedReviewOpenResult =
    { kind: "opened"; basis: AttachedReviewPayloadBasis } | { kind: "not_pending"; workflow: AttachedWorkflowView };

async function prepareAttachedPlanReview(root: string, ref: AttachedPlanReference, triage: TriageOutcome | null) {
    const plan = await readAttachedPlan(root, ref);
    if (!plan || plan.archived) throw new Error("The selected Plan is unavailable.");
    const project = requireProject(root);
    const snapshot = await capturePlanReview(openPlanStore(project).plans, plan.id, project);
    const request = reviewRequest(snapshot, "planner", root, triage ?? undefined);
    return {
        snapshot,
        plan: snapshot.documents[0].plan,
        documentRoot: root,
        displayedVersion: snapshot.version,
        markdown: request.planContent!,
        sequenceDocuments: request.sequenceDocuments,
        attrs: request.triageMeta,
        previousPlan: request.previousPlan,
        changed: request.changed,
    };
}

async function prepareAttachedSequenceReview(root: string, parent: AttachedPlanReference) {
    const prepared = await prepareAttachedPlanReview(root, parent, null);
    if (prepared.plan.type !== "sequence" || !prepared.sequenceDocuments?.slice(1).length)
        throw new Error("The selected Sequence has no children to review.");
    return prepared;
}

function prepareAttachedReview(root: string, current: AttachedWorkflowRecord) {
    if (!current.plan) return;
    return current.sequence
        ? prepareAttachedSequenceReview(root, current.sequence.parent)
        : prepareAttachedPlanReview(root, current.plan, current.triageOutcome);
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
            const documentRevision = displayedVersion.documentRevision;
            if (!documentRevision) throw new Error("The reviewed Plan is unavailable.");
            const review = {
                ...current.review,
                documentRevision,
                planRevision: planBodyHash(plan.body),
                controllerRevision: 0,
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
                        planName: plan.name,
                        planPath: planPath(plan.id),
                        documentRoot,
                        markdown: plan.body,
                        attrs: prepared.attrs,
                        previousPlan: prepared.previousPlan,
                        changed: prepared.changed,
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
function hostRecorderSubmissionError(submitted: Extract<HostValidationReport, { kind: "recorder" }> | undefined) {
    if (!submitted) return;
    try {
        parseRecorderSections(submitted.sections);
    } catch (error) {
        return error instanceof Error ? error.message : String(error);
    }
}

type AttachedReviewDecisionResult = { outcome: AttachedReviewOutcome } | { rejection: string };

class AttachedSequenceApprovalPendingError extends Error {
    constructor(cause?: Error) {
        super("The Sequence approval is saved. RunWield will retry its execution handoff when status is restored.", {
            cause,
        });
    }
}

function settleAttachedReview(
    current: AttachedWorkflowRecord,
    outcome: AttachedReviewOutcome,
    ready?: Plan,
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
            approvalControllerRevision: ready ? 0 : undefined,
            approvalRevision: ready && approvalHash(ready.body),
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

async function applySavedReview(
    current: AttachedWorkflowRecord,
    submission: AttachedReviewSubmission,
    checkpoint?: (record: AttachedWorkflowRecord) => Promise<void>,
) {
    const root = currentAttachedProjectRoot(current);
    const { plans } = attachedPlanStore(root);
    const outcome = submission.outcome;
    if (!outcome || !submission.documents || !current.plan) return;
    const documents = submission.documents;
    const loaded = await Promise.all(documents.map(({ planId }) => plans.get(planId)));
    const primary = loaded[0];
    if (!primary || primary.id !== current.plan.planId)
        throw new Error("The reviewed Plan changed. Reopen the review.");
    const owner = `Attached review ${current.workflowId}`;
    return withReviewWriter(
        plans,
        primary,
        owner,
        () => Promise.resolve(false),
        (writer) =>
            withSequenceWriters(
                plans,
                loaded.slice(1),
                writer,
                owner,
                () => Promise.resolve(false),
                async (writers) => {
                    const saved = await Promise.all(
                        documents.map(({ planId }) => plans.checkWriter(writers.get(planId)!)),
                    );
                    const children = await sequenceChildren(plans, saved[0]);
                    if (
                        children.length !== saved.length - 1 ||
                        children.some((child, index) => child.id !== saved[index + 1].id)
                    )
                        throw new Error("The Sequence changed. Reopen the review.");
                    for (const [index, document] of documents.entries()) {
                        const plan = saved[index];
                        const hash = approvalHash(plan.body);
                        if (
                            (hash !== document.beforeHash && hash !== document.afterHash) ||
                            (plan.state.approvedHash !== document.approvedHash &&
                                plan.state.approvedHash !== document.afterHash)
                        )
                            throw new Error("The reviewed Plan changed. Reload the review.");
                        if (document.body !== undefined && document.body !== plan.body) assertPlanningWrite(plan.state);
                        if (outcome.kind === "approved") {
                            const eligibility = await plans.productEligibility(plan.id, "technical_review");
                            if (!eligibility.eligible) throw new Error(eligibility.message);
                        }
                    }
                    await checkpoint?.({ ...current, review: { ...current.review!, submission } });
                    await plans.saveReview({
                        documents: documents.map(({ body }, index) => ({
                            writer: writers.get(saved[index].id)!,
                            expectedRevision: planRevision(saved[index]),
                            body,
                        })),
                        approved: outcome.kind === "approved" ? true : undefined,
                        deviationReason: submission.deviationReason,
                    });
                    const settled = new Map<string, Plan>();
                    for (const document of documents) {
                        const locked = writers.get(document.planId)!;
                        let plan = await plans.checkWriter(locked);
                        if (outcome.kind === "approved" && plan.state.status === PlanStatuses.APPROVED)
                            plan = await plans.advance(locked, {
                                type: "set_status",
                                status: PlanStatuses.READY_FOR_WORK,
                            });
                        if (
                            outcome.kind === "feedback" &&
                            plan.state.approvedHash &&
                            document.beforeHash !== document.approvedHash &&
                            document.beforeHash === document.afterHash &&
                            plan.state.status !== PlanStatuses.ON_HOLD
                        ) {
                            plan = await plans.decideDeviation(plan.id, document.afterHash, null, locked);
                        }
                        settled.set(plan.id, plan);
                    }
                    const selected = submission.runPlanId && settled.get(submission.runPlanId);
                    const ready =
                        selected &&
                        new Set<PlanStatus>([PlanStatuses.APPROVED, PlanStatuses.READY_FOR_WORK]).has(
                            selected.state.status,
                        )
                            ? selected
                            : undefined;
                    if (ready) {
                        const blocker = incompleteDependenciesMessage(await plans.dependencyStates(ready));
                        if (blocker) {
                            const savedOutcome: AttachedReviewOutcome = {
                                ...outcome,
                                approvalAction: "save",
                                executionBlocker: `Approval saved. Execution did not start for "${ready.name}". ${blocker}`,
                            };
                            return current.sequence
                                ? settleAttachedSequenceReview(current, savedOutcome)
                                : settleAttachedReview(current, savedOutcome);
                        }
                    }
                    if (current.sequence) {
                        const next = settleAttachedSequenceReview(current, outcome);
                        return ready
                            ? {
                                  ...next,
                                  plan: planReference(ready),
                                  review: {
                                      ...next.review!,
                                      approvalControllerRevision: 0,
                                      approvalRevision: approvalHash(ready.body),
                                      approvalOperationId: submission.operationId,
                                      sequenceApprovalRevision: (
                                          await capturePlanReview(plans, primary.id, requireProject(root))
                                      ).version.documentRevision,
                                  },
                              }
                            : next;
                    }
                    const next = settleAttachedReview(current, outcome, ready);
                    return outcome.kind === "feedback" && settled.get(primary.id)?.state.status === PlanStatuses.ON_HOLD
                        ? {
                              ...next,
                              state: "closed" as const,
                              pendingAction: null,
                              closure: {
                                  reason: "plan_advanced_in_core" as const,
                                  message: "The changed Plan is on hold.",
                              },
                          }
                        : next;
                },
            ),
    );
}

/** Replay a decision that reached the workflow journal before its Plan writes finished. */
async function recoverAttachedReview(current: AttachedWorkflowRecord) {
    const submission = current.review?.submission;
    if (current.state !== "awaiting_review" || !submission || submission.planId !== current.plan?.planId)
        return undefined;
    try {
        return await applySavedReview(current, submission);
    } catch (error) {
        if (error instanceof Error && /changed|Reopen|Reload/.test(error.message)) {
            return {
                ...current,
                review: { ...current.review!, submission: undefined },
                revision: current.revision + 1,
                updatedAt: new Date().toISOString(),
            };
        }
        if (error instanceof Error) throw new AttachedSequenceApprovalPendingError(error);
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
                    ? saved.documentRevision !== round.displayedVersion.documentRevision
                    : saved.planRevision !== round.review.planRevision ||
                      saved.controllerRevision !== round.review.controllerRevision)
            ) {
                throw new Error("action_superseded: This reviewed document is no longer pending. Reopen the review.");
            }
            const recovered = await recoverAttachedReview(current);
            if (recovered)
                return recovered.review?.outcome
                    ? { result: { outcome: recovered.review.outcome }, next: recovered }
                    : { result: { rejection: "The Plan changed. Reload this review." }, next: recovered };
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
            const prepared = await prepareAttachedReview(projectRoot, current);
            if (
                !prepared ||
                saved.documentRevision !== prepared.displayedVersion.documentRevision ||
                (decision.documentRevision && decision.documentRevision !== saved.documentRevision)
            )
                throw new Error("The Plan changed. Reload this review.");
            const answer: PlanReviewOutcome = {
                canceled: false,
                approved: decision.approved,
                approvalAction: decision.approvalAction,
                feedback: decision.feedback,
                plan: decision.plan,
                sequenceDecision: { ...decision, approved: decision.approved === true },
            };
            const imagePaths = decision.approved ? [] : await loadReviewFeedbackImagePaths(decision, projectRoot);
            const outcome: AttachedReviewOutcome = decision.approved
                ? { kind: "approved", approvalAction: decision.approvalAction ?? "save" }
                : { kind: "feedback", feedback: reviewFeedback(answer) ?? "", imagePaths };
            const nextChild =
                current.sequence && nextSequenceChild(prepared.snapshot.documents.slice(1).map(({ plan }) => plan));
            if (
                current.sequence &&
                outcome.approvalAction === "run" &&
                (!nextChild ||
                    !new Set<PlanStatus>([PlanStatuses.DRAFT, PlanStatuses.APPROVED, PlanStatuses.READY_FOR_WORK]).has(
                        nextChild.state.status,
                    ))
            ) {
                throw new Error("The Sequence has no eligible child to run.");
            }
            const documents = prepared.snapshot.documents.map(({ plan, hash }) => {
                const submitted =
                    decision.documents?.find(({ planId }) => planId === plan.id)?.plan ??
                    (plan.id === prepared.plan.id ? decision.plan : undefined);
                const displayed =
                    round.sequenceDocuments?.find(({ planId }) => planId === plan.id)?.plan ?? round.displayedMarkdown;
                const body = submitted === displayed ? undefined : submitted;
                return {
                    planId: plan.id,
                    beforeHash: hash,
                    afterHash: body === undefined ? hash : approvalHash(body),
                    approvedHash: plan.state.approvedHash,
                    ...(body !== undefined && { body }),
                };
            });
            const submission: AttachedReviewSubmission = {
                ...reviewAnswerReference(prepared.snapshot, answer),
                outcome,
                documents,
                deviationReason: decision.deviationReason?.trim() || undefined,
                ...(outcome.approvalAction === "run" && { runPlanId: nextChild ? nextChild.id : prepared.plan.id }),
            };
            const next = await applySavedReview(current, submission, checkpoint);
            if (!next) throw new Error("The reviewed Plan is unavailable.");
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
            const shown = displayedVersion?.documentRevision;
            if (!shown || shown !== current.review?.documentRevision)
                throw new Error("The reviewed Plan changed. Reload the review.");
            const latest = await prepareAttachedReview(projectRoot, current);
            if (!latest || shown !== latest.displayedVersion.documentRevision)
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
                const latest = await prepareAttachedReview(envelope.projectRoot, current);
                const revision = latest?.displayedVersion.documentRevision;
                const expected = current.review?.documentRevision;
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
                              note: `The user requested this Plan change in review chat: ${envelope.payload.change.summary}. Read with read_plan, revise with write_plan, then submit with write_plan in review mode. No Feedback decision was recorded.`,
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
        const recorderError = hostRecorderSubmissionError(
            original?.resume?.kind === "recorder" ? original.resume : undefined,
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
    if (name === "write_plan") {
        const parsed = parseWritePlanInput(projectRoot, input);
        return parsed.ok ? await writePlan(parsed.envelope) : await rejected(name, parsed.rejection);
    }
    if (name === "review_reply") {
        const parsed = parseReviewReplyInput(projectRoot, input);
        return parsed.ok ? await reviewReply(parsed.envelope, options) : await rejected(name, parsed.rejection);
    }
    if (name === "start_execution") {
        const parsed = parseStartExecutionInput(projectRoot, input);
        return parsed.ok ? await startExecution(parsed.envelope, options) : await rejected(name, parsed.rejection);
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
                text: `${text}\n\n${action.request.prompt}\n\nAttached worker override: Return your report or structured review outcome to the coordinating conversation. Do not call completion or lifecycle tools. Reviewers and repair workers may call MCP review_diff directly for their current action.`,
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
    nextAction =
        currentAction.kind === "plan"
            ? { ...currentAction, contractVersion: ATTACHED_PLANNER_CONTRACT_VERSION }
            : currentAction;
    if (host?.id === "codex") {
        const role = roleForAction(nextAction);
        if (role) nextAction = { ...nextAction, dispatch: resolveCodexRoleSettings(projectRoot, role) };
    }
    if (
        host &&
        nextAction.kind === "plan_saved" &&
        !result.workflow.sequence &&
        !result.workflow.review?.outcome?.executionBlocker
    ) {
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
        return await runAttachedOperationInput(name, projectRoot, inputText, options);
    } catch (error) {
        if (error instanceof AttachedSequenceApprovalPendingError)
            return await rejected(name, rejection("workflow_busy", error.message));
        throw error;
    }
}
async function runAttachedOperationInput(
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
        if (result.ok && result.operation === "plan_written") return result;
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
            const { plans, workRecords } = attachedPlanStore(envelope.projectRoot);
            const accessMode = roleForAction(action) === "recorder" ? "all" : "current";
            let text: string;
            let planContext: Awaited<ReturnType<typeof plans.readContext>> | undefined;
            let canonicalMarkdown: string | undefined;
            if (envelope.content === "read_plan") {
                if (!workflow.plan) throw new Error("This action has no selected Plan.");
                const plan = await plans.getById(workflow.plan.planId);
                if (plan.archived) throw new Error("The selected Plan is archived.");
                const resource = envelope.resource || "context.md";
                if (
                    !["body.md", "context.md", "validation.md", "manual-qa.md", "integration-report.md"].includes(
                        resource,
                    )
                )
                    throw new Error("Unknown Plan resource.");
                text = resource === "manual-qa.md" ? ((await plans.manualQa(plan.id)) ?? plan.body) : plan.body;
                planContext = await plans.readContext(plan);
            } else if (envelope.content === "work_record_read") {
                const record = await workRecords.get(envelope.recordId!);
                if (record.id !== envelope.recordId) throw new Error("The Work Record ID was not found.");
                if (accessMode === "current" && (record.archived || record.supersededBy))
                    throw new Error("This Work Record is no longer current.");
                text = canonicalMarkdown = record.body;
            } else {
                const records = await workRecords.search(envelope.query!, accessMode === "all");
                text = JSON.stringify({
                    accessMode,
                    records: records.map(
                        ({ id, name, body, completionMode, planIds, archived, supersededBy, createdAt }) => ({
                            recordId: id,
                            name,
                            summary: workRecordSummary(body),
                            completionMode,
                            archived,
                            supersededBy,
                            planIds,
                            createdAt,
                        }),
                    ),
                    staleRecordIds: [],
                });
            }
            const documentRevision = createHash("sha256")
                .update(
                    JSON.stringify({
                        content: envelope.content,
                        resource: envelope.resource || "context.md",
                        planRevision: planContext?.hash,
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
                ...(planContext && {
                    planRevision: planContext.hash,
                    planId: planContext.id,
                    planName: planContext.name,
                    status: planContext.status,
                    parentId: planContext.parentId,
                    dependencies: planContext.dependencies,
                }),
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
            const plan = await readAttachedPlan(envelope.projectRoot, workflow.plan);
            text =
                envelope.content === "execution_report"
                    ? plan?.state.progress
                    : plan && readValidationCheckpoint(plan)?.lastRepairReport;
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
    if (current.setupRepair) {
        const reconciled = await reconcilePlanPosition(current);
        if (!reconciled.setupRepair)
            return await rejected(
                operation,
                rejection("action_superseded", "The approved Plan changed. Read status before starting."),
                reconciled,
            );
        if (operation === "task_completed" || operation === "validation_decision")
            return await resumeStartupSetup(operation, envelope, options);
        if (operation !== "review_diff")
            return await rejected(
                operation,
                rejection("action_superseded", "Finish the setup action before running validation."),
                current,
            );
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
        const request = checkpoint.request;
        const probe: ValidationHostResume | undefined =
            request.kind === "reviewer"
                ? { kind: "reviewer", identity: request.identity, outcome: null, coverage: [] }
                : request.kind === "decision"
                  ? { kind: "decision", identity: request.identity, answer: { outcome: "unsupported" } }
                  : request.kind === "repair"
                    ? { kind: "task_completed", identity: request.identity, report: "Check request freshness." }
                    : undefined;
        if (probe) {
            try {
                await (await reopenAttachedAttempt(current)).preflightHostValidation(probe, { signal: options.signal });
            } catch {
                fresh = false;
            }
        }
        if (fresh && checkpoint.request.kind === "decision") {
            const pending = (await readAttachedAttemptProgress(current))?.pendingAction;
            fresh = pending?.kind === "decision" && sameHostIdentity(pending.identity, checkpoint.request.identity);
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
                    diffs = { full: request.fullDiff, repair: request.repairDiff, inherited: request.inherited };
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
    if (resume?.kind === "reviewer" || resume?.kind === "recorder") {
        try {
            await (
                await reopenAttachedAttempt(current)
            ).preflightHostValidation(resume, {
                ...validationOptions,
                submittingResponse: true,
            });
        } catch (error) {
            return await rejected(
                operation,
                rejection(
                    resume.kind === "recorder" ? "invalid_outcome" : "action_superseded",
                    error instanceof Error ? error.message : String(error),
                ),
                current,
            );
        }
    }
    const claimed = claimValidation(current, operation, envelope, resume);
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
    return await finishValidationClaim(location, operation, envelope, claimed, options);
}

function claimValidation(
    current: AttachedWorkflowRecord,
    operation: AttachedOperationName,
    envelope: AttachedValidationEnvelope | TaskCompletedEnvelope,
    resume?: ValidationHostResume,
): AttachedWorkflowRecord {
    const checkpoint = current.validation ?? { coverage: [] };
    return {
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
}

async function finishValidationClaim(
    location: AttachedWorkflowLocation,
    operation: AttachedOperationName,
    envelope: AttachedValidationEnvelope | TaskCompletedEnvelope,
    claimed: AttachedWorkflowRecord,
    options: AttachedOperationOptions = {},
): Promise<AttachedOperationResult> {
    const checkpoint = claimed.validation!;
    const { resume } = checkpoint;
    const submittedRecorder = resume?.kind === "recorder" ? resume : undefined;
    const validationOptions = { signal: options.signal, recover: operation === "start_validation" };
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
        if (result.kind === "verified") await attempt.release().catch(() => {});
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
                          ...(result.warning && { warning: result.warning }),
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
        const recorderError = hostRecorderSubmissionError(submittedRecorder);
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
    if (record.setupRepair)
        return await executionGit(record.setupRepair.cwd, "diff", "--no-ext-diff", "--no-textconv", "HEAD", "--");
    return await (await reopenAttachedAttempt(record)).readHostRepairDiff(request.identity);
}
