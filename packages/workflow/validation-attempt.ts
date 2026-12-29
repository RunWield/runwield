import { PlanStatuses } from "@runwield/plan-lifecycle";
import { randomUUID } from "node:crypto";
import {
    approvalHash,
    openPlanStore,
    planRevision,
    type Plan,
    type PlanWriter,
    type ProgressEvent,
    type ValidationMeasurement,
} from "@runwield/plan-store";
import { projects, type Project } from "@runwield/projects";
import type { DeliveryEvidenceEntry } from "./delivery-report.ts";
import type { HookAdjustment, HookCommitFold } from "./hook-commit.ts";
import type { PublicationRepairEvidence } from "./isolated-publication.ts";
import type { ReviewLedger } from "./review-ledger.ts";
import type { ScenarioEvidence } from "./scenario-evidence.ts";
import type { ValidationHostRequest, WorkflowValidationResult } from "./host-contract.ts";
import type { ExtraValidationOperation } from "./validation-policy.ts";
import { workflowExecutionPreferences } from "./execution-preferences.ts";
import { VALIDATION_CHECKPOINT_VERSION, type ValidationCheckpoint } from "./validation-checkpoint.ts";

export interface ValidationPlanReference {
    projectRoot: string;
    planName: string;
    expectedPlanId?: string;
    expectedExecutionId?: string;
    expectedWorktreeId?: string;
    writer?: PlanWriter;
}

export type ValidationStep =
    | "checkpoint"
    | "ci"
    | "ci_failed"
    | "no_changes"
    | "no_changes_follow_up"
    | "review"
    | "semantic_limit"
    | "validation_follow_up"
    | "offer"
    | "human"
    | "repair"
    | "publication_repair"
    | "publish"
    | "record";

export type ValidationRepairTrigger = "ci" | "review" | "human" | "user_follow_up";

interface ValidationRepair {
    reason: string;
    prompt: string;
    generation: string;
    trigger: ValidationRepairTrigger;
    operationId: string;
    sessionId?: string;
    baselineTree?: string;
    dispatched?: true;
    sessionDispatchGeneration?: string;
}

export interface PublicationRepair {
    setupReason?: string;
    setupExitCode?: number;
    setupOutput?: string;
    setupCommand?: string;
    setupFailureKind?: "rejected" | "moved_history";
    setupPreMerge?: boolean;
    setupHistoryRebuilds?: number;
    setupPreservedPath?: string;
    setupLocalCommand?: string | null;
    retrySetupAfterRepair?: boolean;
    unresolvedCompletions?: number;
    generation: string;
    evidence: PublicationRepairEvidence;
    sessionId?: string;
    commit?: string;
    hookAdjustments?: HookAdjustment[];
    hookOutput?: string;
    foldSetupAdjustment?: HookAdjustment;
    fold?: HookCommitFold;
}

export interface SealedSource {
    commit: string;
    adjustment?: HookAdjustment;
    fold?: HookCommitFold;
}

export interface StagingMerge {
    setupAdjustment?: HookAdjustment;
    targetHead: string;
    sourceCommit: string;
    commit?: string;
    adjustment?: HookAdjustment;
    fold?: HookCommitFold;
}

interface ImplementationCheckpointState {
    report?: string;
    hookOutput?: string;
    foldSetupAdjustment?: HookAdjustment;
    fold?: HookCommitFold;
}

export interface ValidationAttemptCheckpoint extends ValidationCheckpoint {
    implementationCheckpoint?: ImplementationCheckpointState;
    sealedSource?: SealedSource;
    stagingMerge?: StagingMerge;
    approval: string;
    step: ValidationStep;
    tree?: string;
    head?: string;
    ancestor?: string;
    autoRecord?: boolean;
    pending?: ValidationHostRequest;
    repair?: ValidationRepair;
    publicationRepair?: PublicationRepair;
    lastRepairReport?: string;
    rounds: number;
    humanReviewRounds?: number;
    reviewRepairTree?: string;
    afterHumanRepair?: boolean;
    fullCheckTree?: string;
    quickFixRequiresFull?: true;
    ciFailure?: { reason: string; runId?: string; logPath?: string; sourceSealRejected?: true };
    extraOperations?: readonly ExtraValidationOperation[];
    ledger: ReviewLedger;
    deliveryEvidence: DeliveryEvidenceEntry[];
    scenarioEvidence?: ScenarioEvidence;
    codeReview?: {
        decision: "approved" | "skipped" | "not_required";
        recordedAt: string;
    };
    recordSections?: string;
    cleanupWarning?: string;
    response?: {
        digest: string;
        outcome?: Pick<WorkflowValidationResult, "kind" | "reason" | "recovery">;
    };
}

export function expectedSealedSourceTree(checkpoint: Pick<ValidationAttemptCheckpoint, "sealedSource" | "tree">) {
    return checkpoint.sealedSource?.adjustment?.committedTree ?? checkpoint.tree;
}

export async function readValidationPlan(ref: ValidationPlanReference): Promise<{ project: Project; plan: Plan }> {
    const project = projects.inspect(projects.primaryRoot(ref.projectRoot));
    if (!project) throw new Error("The validation Project is unavailable.");
    const { plans } = openPlanStore(project);
    const plan = ref.writer ? await plans.checkWriter(ref.writer) : await plans.get(ref.expectedPlanId ?? ref.planName);
    if (plan.archived || plan.name !== ref.planName || (ref.expectedPlanId && plan.id !== ref.expectedPlanId))
        throw new Error("The saved Plan no longer matches this validation request.");
    if (!plan.state.executionId || (ref.expectedExecutionId && plan.state.executionId !== ref.expectedExecutionId))
        throw new Error("The execution attempt changed. Load the Plan to continue.");
    if (!plan.state.approvedHash || approvalHash(plan.body) !== plan.state.approvedHash)
        throw new Error("The Plan changed after approval. Review the changed Plan before continuing.");
    return { project, plan };
}

export function readValidationCheckpoint(plan: Plan): ValidationAttemptCheckpoint | undefined {
    if (!plan.validationCheckpoint) return undefined;
    const saved: ValidationAttemptCheckpoint = JSON.parse(plan.validationCheckpoint);
    if (
        saved.version !== VALIDATION_CHECKPOINT_VERSION ||
        saved.attemptId !== plan.state.executionId ||
        saved.approval !== plan.state.approvedHash
    )
        return undefined;
    // Before folds carried a site, only repair seals could save one.
    const fold = saved.publicationRepair?.fold;
    if (fold && !fold.site) fold.site = "repair_seal";
    return saved;
}

export function canSkipVerificationCommand(projectRoot: string, checkpoint: ValidationAttemptCheckpoint) {
    return (
        checkpoint.implementationCheckpoint?.hookOutput === undefined &&
        !checkpoint.ciFailure?.sourceSealRejected &&
        workflowExecutionPreferences.read(projectRoot).mechanicalValidation === "off"
    );
}

/** Turning checks off releases a saved Verification Command question, but not a Git hook repair. */
export function pendingValidationRequest(projectRoot: string, checkpoint: ValidationAttemptCheckpoint) {
    const request = checkpoint.pending;
    if (
        request?.kind === "decision" &&
        (request.identity.key === "validation-command" || request.identity.key === "ci_limit") &&
        canSkipVerificationCommand(projectRoot, checkpoint)
    )
        return undefined;
    return request;
}

function freshCheckpoint(plan: Plan, executionId: string, approval: string): ValidationAttemptCheckpoint {
    return {
        version: VALIDATION_CHECKPOINT_VERSION,
        attemptId: executionId,
        generation: randomUUID(),
        approval,
        step: "ci",
        expectedStatus: plan.state.status,
        state: "ready",
        nextPhase: "mechanical",
        updatedAt: new Date().toISOString(),
        rounds: 0,
        ledger: { items: [], sequence: 0 },
        deliveryEvidence: [],
    };
}

export class ValidationAttempt {
    private readonly plans;
    readonly executionId: string;
    readonly approval: string;
    checkpoint: ValidationAttemptCheckpoint;

    constructor(
        readonly project: Project,
        public plan: Plan,
        readonly writer: PlanWriter,
        readonly assertLive: () => void,
    ) {
        this.plans = openPlanStore(project).plans;
        if (!plan.state.executionId || !plan.state.approvedHash)
            throw new Error("Validation requires an approved Plan and a recorded execution.");
        this.executionId = plan.state.executionId;
        this.approval = plan.state.approvedHash;
        this.checkpoint = readValidationCheckpoint(plan) ?? freshCheckpoint(plan, this.executionId, this.approval);
    }

    async assertCurrent(): Promise<void> {
        this.assertLive();
        const current = await this.plans.checkWriter(this.writer);
        if (
            current.state.executionId !== this.executionId ||
            current.state.approvedHash !== this.approval ||
            approvalHash(current.body) !== this.approval
        ) {
            throw new Error("The approved Plan or execution attempt changed during validation.");
        }
        if (planRevision(current) !== planRevision(this.plan)) {
            // Preserve formatting edits and the checklist saved by the verified Plan's QA handoff.
            const comparable = { ...current, body: this.plan.body };
            if (this.plan.state.status === PlanStatuses.VERIFIED)
                comparable.manualQaAttachment = this.plan.manualQaAttachment;
            if (planRevision(comparable) !== planRevision(this.plan))
                throw new Error("The Plan changed during validation. Load it again to continue.");
            this.plan = current;
        }
    }

    async save(
        patch: Partial<ValidationAttemptCheckpoint>,
        measurements: readonly ValidationMeasurement[] = [],
    ): Promise<void> {
        await this.assertCurrent();
        const next = { ...this.checkpoint, ...patch };
        next.state =
            next.step === "repair" || next.step === "publication_repair"
                ? "awaiting_repair"
                : next.pending
                  ? "paused"
                  : "ready";
        next.nextPhase =
            next.step === "checkpoint" ||
            next.step === "ci" ||
            next.step === "no_changes" ||
            next.step === "no_changes_follow_up" ||
            next.ciFailure ||
            next.step === "repair"
                ? "mechanical"
                : next.step === "review" || next.step === "semantic_limit" || next.step === "validation_follow_up"
                  ? "semantic"
                  : "delivery";
        next.expectedStatus = this.plan.state.status;
        next.updatedAt = new Date().toISOString();
        this.plan = await this.plans.saveValidationCheckpoint(
            this.writer,
            JSON.stringify(next),
            planRevision(this.plan),
            measurements,
        );
        this.checkpoint = next;
    }

    async advance(event: ProgressEvent): Promise<void> {
        await this.assertCurrent();
        this.plan = await this.plans.advance(this.writer, event, planRevision(this.plan));
    }

    async clearCheckpoint(): Promise<void> {
        await this.assertCurrent();
        this.plan = await this.plans.saveValidationCheckpoint(this.writer, undefined, planRevision(this.plan));
    }
}
