import { approvalHash, type PlanStatus, PlanStatuses } from "@runwield/plan-lifecycle";
import type { ValidationHostRequest, VerifiedHostValidationResult } from "./host-contract.ts";
import type { WorkflowProgressFact } from "./state.ts";
import type { ValidationCheckpoint } from "./validation-checkpoint.ts";
import { latestMechanicalEvidence } from "./delivery-report.ts";
import { pendingValidationRequest, readValidationCheckpoint } from "./validation-attempt.ts";
import { readSettledHostPublication } from "./host-delivery.ts";
import { readWorkflowSource, workflowProject, type WorkflowLocation, type WorkflowSource } from "./workflow-source.ts";

export interface WorkflowValidationProgress {
    attemptId: string;
    generation: string;
    phase: ValidationCheckpoint["nextPhase"];
    state: ValidationCheckpoint["state"];
    updatedAt: string;
}

export interface ReadWorkflowProgressOptions {
    attemptId?: string;
    retainedReviewOperationId?: string;
    confirmDelivery?: boolean;
}

export class WorkflowAttemptChangedError extends Error {
    constructor() {
        super("The recorded execution attempt changed.");
        this.name = "WorkflowAttemptChangedError";
    }
}

export interface WorkflowProgress {
    planId?: string;
    status: PlanStatus;
    attemptId?: string;
    validation?: WorkflowValidationProgress;
    pendingAction?: ValidationHostRequest;
    facts: WorkflowProgressFact[];
    publication: "pending" | "confirmed" | "unconfirmed" | "none";
    confirmedDelivery?: VerifiedHostValidationResult;
    registryUpdatedAt?: string;
}

export async function readWorkflowProgress(location: WorkflowLocation, options?: ReadWorkflowProgressOptions) {
    const { planId, planName } = location;
    const project = workflowProject(location);
    const source = project ? await readWorkflowSource(project, planId ?? planName) : undefined;
    if (planId && source && source.plan.id !== planId) throw new Error("Workflow belongs to a different Plan.");
    return readProjectWorkflowProgress(source, options);
}

export async function readProjectWorkflowProgress(
    source: WorkflowSource | undefined,
    options?: ReadWorkflowProgressOptions,
): Promise<WorkflowProgress | undefined> {
    if (
        options?.retainedReviewOperationId !== undefined ||
        (options?.attemptId !== undefined && source?.attemptId !== options.attemptId)
    )
        throw new WorkflowAttemptChangedError();
    if (!source) return;
    const { project, plan, attemptId } = source;
    const { status, publication } = plan.state;
    const completed = publication.status === "published" || publication.status === "in_place";
    const confirmedDelivery =
        completed && options?.confirmDelivery ? await readSettledHostPublication(project, plan) : undefined;
    const checkpoint =
        attemptId && plan.state.approvedHash === approvalHash(plan.body) ? readValidationCheckpoint(plan) : undefined;
    const validation = checkpoint && {
        attemptId: checkpoint.attemptId,
        generation: checkpoint.generation,
        phase: checkpoint.nextPhase,
        state: checkpoint.state,
        updatedAt: checkpoint.updatedAt,
    };
    const facts: WorkflowProgressFact[] = [];
    if (validation)
        facts.push({
            kind: "validation_checkpoint",
            phase: validation.phase,
            state: validation.state,
            updatedAt: validation.updatedAt,
        });
    if (latestMechanicalEvidence(checkpoint?.deliveryEvidence)?.kind === "ci-skip")
        facts.push({ kind: "mechanical_check", state: "skipped" });
    if (attemptId) facts.push({ kind: "registry", status });
    if (status === PlanStatuses.REVIEWED || status === PlanStatuses.VERIFIED || publication.status !== "pending")
        facts.push({
            kind: "publication",
            status: publication.status,
            failure: publication.status === "failed",
            message: publication.status === "failed" ? publication.reason : undefined,
        });
    return {
        planId: plan.id,
        status,
        attemptId,
        pendingAction: checkpoint && pendingValidationRequest(project.root, checkpoint),
        validation,
        facts,
        publication:
            completed && status === PlanStatuses.VERIFIED
                ? options?.confirmDelivery && !confirmedDelivery
                    ? "unconfirmed"
                    : "confirmed"
                : status === PlanStatuses.REVIEWED
                  ? "pending"
                  : "none",
        confirmedDelivery,
    };
}
