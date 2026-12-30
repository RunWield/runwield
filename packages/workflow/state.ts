import { approvalHash, type Plan, type PlanWriter } from "@runwield/plan-store";
import type { Project } from "@runwield/projects";
import type { ReviewLedger } from "./review-ledger.ts";
import type { ValidationCheckpoint, ValidationCheckpointPhase } from "./validation-checkpoint.ts";
export type { ReviewLedger, LedgerItem } from "./review-ledger.ts";
export type {
    ValidationCheckpoint,
    ValidationCheckpointPhase,
    ValidationCheckpointState,
} from "./validation-checkpoint.ts";
import { toolRegistry, type TriageOutcome, type WorkKind } from "@runwield/tools";
import { latestMechanicalEvidence } from "./delivery-report.ts";
import { readValidationCheckpoint, type ValidationAttemptCheckpoint } from "./validation-attempt.ts";
import { executionRoles } from "./execution-roles.ts";
import { type HookAdjustment, type PlanDelivery, PlanStatuses } from "@runwield/plan-lifecycle";

/** Carries the Plan metadata and triage choices used to select and guide execution. */
export interface TriageMeta {
    planId?: string;
    status?: string;
    parentPlan?: string;
    type?: Plan["type"];
    summary?: string;
    routingIntent?: TriageOutcome["routingIntent"];
    affectedPaths?: string[];
    dependencies?: string[];
    order?: number;
    tickets?: Array<{ url: string }>;
    targetBranch?: string;
    deliveryBranch?: string;
    /** Resolved target and merge behavior shown with Plan review. */
    delivery?: PlanDelivery;
    executionAgent?: "engineer" | "frontend-engineer";
    collaborationRecommendation?: "autonomous" | "pair";
    executionMode?: "worktree" | "non_git_in_place";
    worktreeId?: string;
    worktreePath?: string;
    worktreeBranch?: string;
    worktreeBaseBranch?: string;
    worktreeStatus?: string;
    inPlaceAttemptId?: string;
    executionBaselineTree?: string;
    validationCheckpoint?: ValidationCheckpoint;
    validationPhase?: ValidationCheckpointPhase;
    validationCiAttempts?: number;
    validationCiSkipped?: boolean;
    validationSemanticRounds?: number;
    humanReviewMode?: string;
    humanReviewDecision?: string;
    publication?: Plan["state"]["publication"];
    updatedAt?: string;
    createdAt?: string;
    /** Document revision captured with the execution evidence, when available. */
    revision?: string;
    classification?: "QUICK_FIX" | "PLANNED_CHANGE" | "PROJECT";
    workKind?: WorkKind;
    complexity?: "LOW" | "MEDIUM" | "HIGH";
}

/** Execution facts and review state used while validating a Plan. */
export interface ValidationWorkflowState {
    executionId?: string;
    planName: string;
    triageMeta: TriageMeta;
    executionAgent: "engineer" | "frontend-engineer";
    executionStarted?: boolean;
    executionMode?: "worktree" | "non_git_in_place";
    baselineTree?: string;
    projectRoot?: string;
    executionCwd?: string;
    worktreeId?: string;
    worktreeBranch?: string;
    worktreeBaseBranch?: string;
    worktreeBaseRef?: string;
    initialTargetCommit?: string;
    worktreeBaseCommit?: string;
    nonGitInPlace?: boolean;
    validationContinuation?: boolean;
    validationGeneration?: string;
    validationRepairGeneration?: string;
    semanticRound?: number;
    reviewLedger?: ReviewLedger;
    repairBaselineTree?: string;
    lastRepairReport?: string;
    humanReviewCycle?: number;
}

/** Tracks the execution location, agent, collaboration choices, and validation state for one attempt. */
export interface ActiveExecutionWorkflow extends ValidationWorkflowState {
    setupHookAdjustment?: HookAdjustment;
    project?: Project;
    writer?: PlanWriter;
    packageAttemptId?: string;
    inPlaceAttemptId?: string;
    executionAttemptStartedAtMs?: number;
    worktreeRecreated?: true;
    collaborationStyle?: "autonomous" | "pair";
    collaborationRecommendation?: "autonomous" | "pair";
    pairCheckpointCount?: number;
    pairSwitchedToAutonomous?: boolean;
    pairCapabilityLost?: boolean;
    pairPauseReason?: "stop" | "canceled";
    pairStopRequested?: boolean;
    checkBaseTree?: string;
    quickFixRequiresFull?: true;
    manualQaName?: string;
    manualQaContext?: string;
}

/** Facts recorded when native routing starts a Quick Fix. */
export interface QuickFixWorkflowStart {
    triage: TriageOutcome;
    checkBaseTree?: string;
    projectRoot: string;
    manualQaName: string;
    manualQaContext: string;
    startedAtMs: number;
}

/** Build the initial execution state for a Quick Fix in the current checkout. */
export function createQuickFixWorkflow({
    triage,
    checkBaseTree,
    projectRoot,
    manualQaName,
    manualQaContext,
    startedAtMs,
}: QuickFixWorkflowStart): ActiveExecutionWorkflow {
    return {
        planName: "quick-fix",
        triageMeta: { ...triage, classification: "QUICK_FIX" },
        executionAgent: executionRoles.quickFixAgent,
        executionStarted: true,
        executionAttemptStartedAtMs: startedAtMs,
        projectRoot,
        executionCwd: projectRoot,
        checkBaseTree,
        manualQaName,
        manualQaContext,
    };
}

/** Checkout and QA context to retain while the Engineer addresses a blocker. */
export interface QuickFixPendingRepair {
    quickFixRequiresFull?: true;
    projectRoot: string;
    executionCwd: string;
    manualQaName: string;
    manualQaContext: string;
}

/** Record the pending repair on the same Quick Fix attempt and preserve its triage. */
export function createPendingQuickFixRepair(
    repair: QuickFixPendingRepair,
    workflow?: ActiveExecutionWorkflow | null,
): ActiveExecutionWorkflow {
    return {
        planName: "quick-fix",
        triageMeta: { classification: "QUICK_FIX" },
        executionAgent: executionRoles.quickFixAgent,
        ...workflow,
        ...repair,
        projectRoot: workflow?.projectRoot ?? repair.projectRoot,
        validationContinuation: true,
    };
}

/** Start a fresh Quick Fix completion attempt after validation settles without a pending repair. */
export function rearmQuickFixExecution(
    workflow: ActiveExecutionWorkflow,
    startedAtMs: number,
): ActiveExecutionWorkflow {
    return {
        ...workflow,
        validationContinuation: undefined,
        quickFixRequiresFull: undefined,
        executionStarted: true,
        executionAttemptStartedAtMs: startedAtMs,
    };
}

/** Review state used to validate the next semantic round. */
export type SemanticRoundState = {
    semanticRound: number;
    reviewLedger: ReviewLedger;
    repairBaselineTree: string;
    lastRepairReport: string;
};

/** The current phase of an in-flight validation run. */
export type ValidationPhaseName = ValidationCheckpointPhase;

/** The phase and any semantic repair wait displayed for a live run. */
export interface ValidationPosition {
    phase: ValidationPhaseName;
    awaiting?: "semantic_repair" | null;
}

export {
    completeValidationProgress,
    createValidationProgress,
    updateValidationProgress,
    type ValidationCheckResult,
    type ValidationCheckResults,
    type ValidationProgressPatch,
    type ValidationProgressRecord,
} from "./validation-progress.ts";

/** Progress evidence from a stored attempt or a live Session. */
export interface WorkflowProgressFact {
    kind: "mechanical_check" | "validation_checkpoint" | "publication" | "registry" | "session";
    phase?: string | null;
    state?: string | null;
    status?: string | null;
    repairKind?: string | null;
    updatedAt?: string | null;
    failure?: boolean | null;
    message?: string | null;
}

/** Distinguish a saved Plan run from the standalone Quick Fix sentinel. */
export function isPlanExecutionWorkflow(workflow: ActiveExecutionWorkflow | null | undefined): boolean {
    if (!workflow) return false;
    return Boolean(
        workflow.triageMeta.planId ||
        (workflow.planName &&
            (workflow.planName !== "quick-fix" ||
                workflow.triageMeta.classification !== "QUICK_FIX" ||
                workflow.executionMode ||
                workflow.project ||
                recordedExecutionAttemptId(workflow))),
    );
}

/** A durable execution key carried by a saved report. */
export function recordedExecutionAttemptId(workflow: ActiveExecutionWorkflow | null | undefined): string | undefined {
    return workflow?.executionId || workflow?.packageAttemptId || workflow?.worktreeId || workflow?.inPlaceAttemptId;
}

/** Select the next validation phase for the Plan’s recorded status. */
export function validationPhaseForStatus(
    status: string | undefined,
    passedPhase?: ValidationCheckpointPhase,
): ValidationCheckpointPhase | null {
    if (status === PlanStatuses.IMPLEMENTED) return passedPhase === "semantic" ? "semantic" : "mechanical";
    if (status === "validated_ci") return "semantic";
    if (status === PlanStatuses.REVIEWED) return "delivery";
    return null;
}

const VALIDATION_PHASE_ORDER: readonly ValidationCheckpointPhase[] = ["mechanical", "semantic", "delivery"];

/**
 * Whether a durable checkpoint can still own continuation for this attempt.
 * An earlier checkpoint keeps the attempt's identity — its generation, repair
 * receipt, and Review Issues — when the same attempt's Plan has moved ahead without
 * that phase settling. It does not move the Plan back: the engine runs the phase the
 * canonical status asks for, because that status is the durable proof that the
 * earlier phase's checks passed.
 */
export function validationCheckpointCanResume(
    checkpoint: ValidationCheckpoint | undefined,
    attemptId: string,
    currentStatus: string,
    currentPassedPhase?: ValidationCheckpointPhase,
): checkpoint is ValidationCheckpoint {
    if (!checkpoint || checkpoint.attemptId !== attemptId) return false;
    const currentPhase = validationPhaseForStatus(currentStatus, currentPassedPhase);
    const expectedPhase = validationPhaseForStatus(
        checkpoint.expectedStatus,
        checkpoint.expectedStatus === PlanStatuses.IMPLEMENTED ? checkpoint.nextPhase : undefined,
    );
    if (!currentPhase || expectedPhase !== checkpoint.nextPhase) return false;
    const rememberedIndex = VALIDATION_PHASE_ORDER.indexOf(checkpoint.nextPhase);
    const currentIndex = VALIDATION_PHASE_ORDER.indexOf(currentPhase);
    return rememberedIndex <= currentIndex;
}

export {
    ReviewInspection,
    type ReviewDiffScope,
    type ReviewDiffSize,
    type ReviewDiffSpan,
} from "./review-inspection.ts";

export {
    applyRoundFindings,
    claimReviewFixes,
    createLedger,
    normalizeLedger,
    openItems,
    renderOpenItems,
    renderResolvedItems,
    unaccountedOpenItems,
} from "./review-ledger.ts";
export { makeValidationCheckpoint } from "./validation-checkpoint.ts";

export function planSettingsFromTriage(input: TriageMeta): Plan["settings"] {
    const settings: Plan["settings"] = {};
    for (const [key, value] of Object.entries(input)) {
        if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") settings[key] = value;
    }
    if (input.affectedPaths?.length) settings.affectedPaths = input.affectedPaths;
    if (input.tickets?.length) settings.tickets = input.tickets;
    return settings;
}

export function planTriage(
    plan: Plan,
    fallback?: TriageMeta,
): TriageMeta & { validationCheckpoint?: ValidationAttemptCheckpoint } {
    const {
        classification,
        executionAgent,
        collaborationRecommendation,
        complexity,
        summary,
        targetBranch,
        deliveryBranch,
        affectedPaths,
        order,
        tickets,
        workKind,
    } = plan.settings;
    let checkpoint;
    try {
        checkpoint = readValidationCheckpoint(plan);
    } catch {
        // Damaged validation data does not prevent opening or editing the Plan.
    }
    const kind =
        typeof workKind === "string" ? toolRegistry.get("triage_report").normalizeWorkKind(workKind) : undefined;
    // Review resolves delivery from current saved facts each time; never carry an earlier answer forward.
    const { delivery: _delivery, ...earlier } = fallback ?? {};
    return {
        ...earlier,
        planId: plan.id,
        status: plan.state.status,
        revision: approvalHash(plan.body),
        type: plan.type,
        classification:
            plan.type === "change" ? (classification === "QUICK_FIX" ? "QUICK_FIX" : "PLANNED_CHANGE") : "PROJECT",
        parentPlan: plan.parentId,
        dependencies: plan.dependencies,
        publication: plan.state.publication,
        validationCheckpoint: checkpoint,
        validationPhase: checkpoint?.nextPhase,
        validationCiAttempts: plan.validationCounts?.ciRepairs,
        validationCiSkipped: latestMechanicalEvidence(checkpoint?.deliveryEvidence)?.kind === "ci-skip",
        validationSemanticRounds: checkpoint?.rounds,
        order: typeof order === "number" ? order : undefined,
        tickets:
            typeof tickets === "string"
                ? tickets
                      .split("\n")
                      .filter(Boolean)
                      .map((url) => ({ url }))
                : tickets,
        workKind: kind,
        complexity: complexity === "LOW" || complexity === "MEDIUM" || complexity === "HIGH" ? complexity : undefined,
        executionAgent:
            executionAgent === "engineer" || executionAgent === "frontend-engineer" ? executionAgent : undefined,
        collaborationRecommendation:
            collaborationRecommendation === "autonomous" || collaborationRecommendation === "pair"
                ? collaborationRecommendation
                : undefined,
        summary: typeof summary === "string" ? summary : undefined,
        targetBranch: typeof targetBranch === "string" ? targetBranch : undefined,
        deliveryBranch: typeof deliveryBranch === "string" ? deliveryBranch : undefined,
        ...(plan.state.execution?.mode === "worktree" && {
            targetBranch: plan.state.execution.baseBranch,
            deliveryBranch:
                plan.state.execution.landingBranch ?? (typeof deliveryBranch === "string" ? deliveryBranch : undefined),
        }),
        affectedPaths: typeof affectedPaths === "string" ? affectedPaths.split("\n") : affectedPaths,
    };
}
