import { PlanStatuses } from "@runwield/plan-lifecycle";
import { openPlanStore, planRevision } from "@runwield/plan-store";
import { LiveSessionUnavailableError, liveSession } from "@runwield/session-runtime/live/host";
import type { WorkflowProgressFact } from "@runwield/workflow/state";
import { buildWorkflowPresentation } from "@runwield/workflow-presentation";
import { validationStageLabel } from "@runwield/workflow-presentation/validation-progress";
import type { OwnerCoordinationStore } from "./index.ts";
import { openRegisteredWorkspaceProject, sessionBelongsToOwnerProject } from "./owner-projects.ts";
import {
    draftPlanActionBlocker,
    draftSessionProjectionBlocker,
    findAssociatedPlanSessions,
    readPlanSessionProjection,
} from "./plan-access.ts";
import { lifecycleActionsForAttrs } from "./plan-presentation.ts";
import type {
    PlanProgress,
    PlanLiveDecision,
    PlanReadAvailability,
    ProgressOverallState,
    ProgressStage,
    ProgressStageState,
    ValidationCheckpointPhase,
} from "./plan-presentation-contract.ts";
import { findLocalPlanOperation, type SessionContinuationService } from "./session-continuation.ts";

type JsonPrimitive = string | number | boolean | null;
type JsonValue = JsonPrimitive | JsonValue[] | { [key: string]: JsonValue };
type PlanAttrs = { [key: string]: JsonValue | undefined };
type PlanEvidence = {
    planName: string;
    planId: string;
    attrs: PlanAttrs;
    body: string;
    markdown: string;
    readAvailability?: PlanReadAvailability;
};
interface ProgressOwner {
    store: OwnerCoordinationStore;
    sessionContinuation?: SessionContinuationService;
}

function text(value: JsonValue | undefined, fallback = "") {
    return typeof value === "string" && value.trim() ? value.trim() : fallback;
}

function savedValidationPhase(attrs: PlanAttrs): ValidationCheckpointPhase | undefined {
    const phase = attrs.validationPhase;
    return phase === "mechanical" || phase === "semantic" || phase === "delivery" ? phase : undefined;
}

function planTitle(evidence: PlanEvidence) {
    const heading = evidence.body.split("\n").find((line) => line.startsWith("# "));
    return heading ? heading.replace(/^#\s+/, "").trim() : evidence.planName;
}

function stage(
    id: ProgressStage["id"],
    label: string,
    state: ProgressStageState,
    detail: string,
    updatedAt: string | null,
): ProgressStage {
    return { id, label, state, detail, updatedAt };
}

function toProgressStageState(id: string, state: string): ProgressStageState {
    if (state === "completed") return id === "completion" ? "completed" : "passed";
    if (state === "current") return "running";
    if (state === "blocked") return "needs_attention";
    if (state === "paused") return "paused";
    if (state === "skipped") return "not_required";
    if (state === "unavailable") return "unknown";
    return "pending";
}

function progressFromSharedPresentation(evidence: PlanEvidence, facts: WorkflowProgressFact[], published: boolean) {
    const status = published ? PlanStatuses.VERIFIED : text(evidence.attrs.status, PlanStatuses.DRAFT);
    const updatedAt = text(evidence.attrs.updatedAt) || text(evidence.attrs.verifiedAt) || null;
    const presentation = buildWorkflowPresentation({
        planName: evidence.planName,
        classification: text(evidence.attrs.classification, "PLANNED_CHANGE"),
        projectPlanType: text(evidence.attrs.type),
        status,
        validationPhase: savedValidationPhase(evidence.attrs),
        progressFacts: facts,
    });
    const stages = presentation.stages.map((item) =>
        stage(
            item.id as ProgressStage["id"],
            item.id === "mechanical"
                ? validationStageLabel("ci")
                : item.id === "semantic"
                  ? validationStageLabel("semantic_review")
                  : item.label,
            toProgressStageState(item.id, item.state),
            item.detail,
            updatedAt,
        ),
    );
    if (published) {
        const delivery = stages.find((item) => item.id === "delivery");
        if (delivery) delivery.state = "completed";
    }
    const priority =
        stages.find((item) => ["failed", "needs_attention", "paused", "running"].includes(item.state)) || stages.at(-1);
    const overallState: ProgressOverallState =
        priority?.state === "failed" || priority?.state === "needs_attention"
            ? "needs_attention"
            : priority?.state === "paused"
              ? "paused"
              : priority?.id === "repair" && priority?.state === "running"
                ? "repairing"
                : priority?.id === "delivery" && priority?.state === "running"
                  ? "delivering"
                  : stages.at(-1)?.state === "completed"
                    ? "completed"
                    : priority?.state === "running"
                      ? "running"
                      : "waiting";
    return { stages, overallState, updatedAt, progressFacts: facts };
}

function decisionKind(type: string | undefined): PlanLiveDecision["kind"] {
    return type === "plan_review" || type === "code_review" ? type : "question";
}

async function livePlanState(owner: ProgressOwner, projectId: string, planId: string) {
    const local = owner.sessionContinuation && findLocalPlanOperation(owner.sessionContinuation, projectId, planId);
    if (local?.runwieldSessionId && local.interaction) {
        return {
            sessionId: local.runwieldSessionId,
            decision: {
                kind: decisionKind(local.interaction.request.type),
                sessionId: local.runwieldSessionId,
                operationId: local.operationId,
                interactionId: local.interaction.interactionId,
            },
        };
    }
    let sessionId = local?.runwieldSessionId || undefined;
    for (const target of await liveSession.discover({ projectId })) {
        const id = target.runwieldSessionId;
        const associations = owner.store.listSessionPlanAssociations(id, projectId);
        const hasAssociation = associations.some((entry) => entry.planId === planId);
        if (associations.length && !hasAssociation) continue;
        const associatedPlan = associations.at(-1)?.planId;
        try {
            const snapshot = await liveSession.read(id, target.operationId);
            const interaction = snapshot.interaction;
            // A new planning Session has no saved association until its writer is admitted.
            const takeoverPlan = interaction?.type === "select" ? interaction._meta?.planId : undefined;
            if (!hasAssociation && takeoverPlan !== planId) continue;
            const reviewPlan =
                interaction?.type === "plan_review" || interaction?.type === "code_review"
                    ? interaction._meta?.planId || interaction._meta?.triageMeta?.planId
                    : undefined;
            const livePlan = takeoverPlan || reviewPlan || snapshot.sessionInfo?.workflowContext?.planId || associatedPlan;
            if (livePlan !== planId) continue;
            sessionId ??= id;
            if (interaction) {
                return {
                    sessionId: id,
                    decision: {
                        kind: decisionKind(interaction.type),
                        sessionId: id,
                        operationId: target.operationId,
                        interactionId: interaction.id,
                    },
                };
            }
        } catch (error) {
            if (!(error instanceof LiveSessionUnavailableError)) throw error;
            // Discovery found this operation. A lost read does not authorize another start.
            if (associatedPlan === planId) sessionId ??= id;
        }
    }
    return { sessionId };
}

interface PlanProgressOptions {
    projectId: string;
    planId: string;
    runwieldSessionId?: string | null;
}

export async function loadPlanProgress(owner: ProgressOwner, options: PlanProgressOptions): Promise<PlanProgress> {
    const { store } = owner;
    const { projectId, planId } = options;
    const project = openRegisteredWorkspaceProject(projectId, store.projects);
    const plan = await openPlanStore(project).plans.readById(planId);
    if (plan.archived) throw new Error("Plan not found.");
    const { state } = plan;
    let draftBlocker = state.status === PlanStatuses.DRAFT ? draftPlanActionBlocker(plan) : null;
    const published = state.completion?.kind === "runwield";
    const primary: PlanEvidence = {
        planId: plan.id,
        planName: plan.name,
        body: plan.body,
        markdown: plan.body,
        readAvailability: { kind: "ready" },
        attrs: {
            status: state.status,
            classification: plan.type === "change" ? "PLANNED_CHANGE" : "PROJECT",
            type: plan.type,
            executionAgent: typeof plan.settings.executionAgent === "string" ? plan.settings.executionAgent : undefined,
            updatedAt: state.completion?.at ?? state.closedAt ?? state.heldAt,
            validationPhase:
                state.status === PlanStatuses.IMPLEMENTED
                    ? state.validation.status === "passed"
                        ? "semantic"
                        : "mechanical"
                    : state.status === PlanStatuses.REVIEWED
                      ? "delivery"
                      : undefined,
        },
    };
    const facts: WorkflowProgressFact[] = [];
    if (state.progress) facts.push({ kind: "registry", state: state.status, message: state.progress });
    if (state.validation.status === "failed") {
        facts.push({
            kind: "validation_checkpoint",
            phase: "mechanical",
            state: "awaiting_repair",
            failure: true,
            message: state.validation.reason,
        });
    } else if (state.validation.status === "passed" && state.status === PlanStatuses.IMPLEMENTED) {
        facts.push({ kind: "validation_checkpoint", phase: "semantic", state: "ready" });
    }
    if (state.publication.status !== "pending") {
        facts.push({
            kind: "publication",
            phase: state.publication.status === "published" ? "target_published" : "delivery",
            state: state.publication.status,
            failure: state.publication.status === "failed",
            message: state.publication.status === "failed" ? state.publication.reason : undefined,
        });
    }
    const derived = progressFromSharedPresentation(primary, facts, published);
    const requested = options.runwieldSessionId ? store.getSessionById(options.runwieldSessionId) : null;
    const associations =
        requested && sessionBelongsToOwnerProject(store, requested, projectId)
            ? store.listSessionPlanAssociations(requested.runwieldSessionId, projectId)
            : [];
    const { historyId, currentId } = await findAssociatedPlanSessions(store, projectId, planId);
    const selectedId =
        requested && associations.some((entry) => entry.planId === planId) ? requested.runwieldSessionId : historyId;
    const session = await readPlanSessionProjection(store, projectId, selectedId);
    const draft = state.status === PlanStatuses.DRAFT && !draftBlocker;
    const draftSessionId =
        draft && requested && !requested.archivedAt && associations.at(-1)?.planId === planId
            ? requested.runwieldSessionId
            : undefined;
    for (const id of new Set([draftSessionId, currentId])) {
        if (!draft || draftBlocker) break;
        if (!id) continue;
        draftBlocker = draftSessionProjectionBlocker(
            id === selectedId ? session : await readPlanSessionProjection(store, projectId, id),
        );
    }
    const { sessionId: activeSessionId, decision: liveDecision } = await livePlanState(owner, projectId, planId);
    const navigationSessionId = activeSessionId || (draft ? draftSessionId || currentId : selectedId) || undefined;
    // A pending takeover gives the user a question to open before it establishes a Plan Association.
    const associatedActiveSessionId = activeSessionId &&
        store.listSessionPlanAssociations(activeSessionId, projectId).some((entry) => entry.planId === planId)
        ? activeSessionId
        : undefined;
    const workingSessionId =
        associatedActiveSessionId ||
        (requested && !requested.archivedAt && associations.at(-1)?.planId === planId
            ? requested.runwieldSessionId
            : currentId) ||
        undefined;
    const status = published ? PlanStatuses.VERIFIED : state.status;
    const canResume = Boolean(
        !activeSessionId &&
        !(derived.overallState === "completed") &&
        (navigationSessionId ||
            ([PlanStatuses.APPROVED, PlanStatuses.READY_FOR_WORK, PlanStatuses.ON_HOLD] as string[]).includes(
                status,
            )) &&
        (
            [
                PlanStatuses.APPROVED,
                PlanStatuses.READY_FOR_WORK,
                PlanStatuses.ON_HOLD,
                PlanStatuses.IN_PROGRESS,
                PlanStatuses.FAILED,
                PlanStatuses.READY_FOR_DECOMPOSITION,
                PlanStatuses.IMPLEMENTED,
                "validated_ci",
                PlanStatuses.REVIEWED,
                "validated",
            ] as string[]
        ).includes(status),
    );
    const canRecover = canResume && derived.overallState === "needs_attention";
    const sessionState = activeSessionId ? "active" : "";
    const { canPutOnHold, canResumeFromHold, canUserVerify, canCloseWithoutVerification } = lifecycleActionsForAttrs(
        { planId, status: state.status },
        state,
    );
    const nextAction = buildWorkflowPresentation({
        status,
        canResume,
        canRecover,
        sessionState,
        hasWorkingSession: Boolean(navigationSessionId),
        hasLiveQuestion: liveDecision?.kind === "question",
        hasPlanReview: liveDecision?.kind === "plan_review",
        hasCodeReview: liveDecision?.kind === "code_review",
        planName: plan.name,
        projectPlanType: plan.type,
    }).action;
    const settled =
        derived.overallState === "completed" ||
        derived.overallState === "needs_attention" ||
        derived.overallState === "paused";
    return {
        ok: true,
        readAvailability: primary.readAvailability,
        readOnly: true,
        projectId: options.projectId,
        plan: {
            planId: primary.planId,
            planName: primary.planName,
            title: planTitle(primary),
            status: published ? PlanStatuses.VERIFIED : text(primary.attrs.status, PlanStatuses.DRAFT),
            validationPhase: savedValidationPhase(primary.attrs),
            classification: text(primary.attrs.classification, "PLANNED_CHANGE"),
            executionAgent: text(primary.attrs.executionAgent) || null,
            updatedAt: derived.updatedAt,
        },
        overall: {
            state: derived.overallState,
            label: derived.overallState.replaceAll("_", " "),
            detail:
                derived.stages.find((item) => ["running", "needs_attention", "paused", "failed"].includes(item.state))
                    ?.detail ||
                state.progress ||
                "Progress is available.",
            updatedAt: derived.updatedAt,
            settled,
        },
        stages: derived.stages,
        progressFacts: derived.progressFacts,
        session,
        degraded: null,
        draftActions: draft && !activeSessionId && !draftBlocker,
        draftSessionId,
        workingSessionId,
        navigationSessionId,
        sessionState,
        liveDecision,
        lifecycle: { canPutOnHold, canResumeFromHold, canUserVerify, canCloseWithoutVerification },
        canResume,
        canRecover,
        nextAction,
        draftBlocker,
        expectedRevision: planRevision(plan),
    };
}
