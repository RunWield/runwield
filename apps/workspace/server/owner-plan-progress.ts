import { PlanStatuses } from "@runwield/plan-lifecycle";
import { openPlanStore, planRevision } from "@runwield/plan-store";
import {
    draftPlanActionBlocker,
    openRegisteredWorkspaceProject,
    readWorkspacePlan,
    type PlanReadAvailability,
} from "./plan-adapter.ts";
import { planTriage, type WorkflowProgressFact } from "@runwield/workflow/state";
import { latestMechanicalEvidence, parseDeliveryReport } from "@runwield/workflow/delivery-report";

import { readSavedTranscriptSegments } from "@runwield/session-runtime/transcript";
import type { OwnerCoordinationStore } from "@runwield/owner-coordination";
import { sessionBelongsToOwnerProject } from "./owner-projects.ts";
import { validationStageLabel } from "@runwield/workflow-presentation/validation-progress";
import { buildWorkflowPresentation } from "@runwield/workflow-presentation";

export type ProgressOverallState =
    "waiting" | "running" | "repairing" | "paused" | "needs_attention" | "delivering" | "completed" | "degraded";

export type ProgressStageState =
    | "pending"
    | "running"
    | "passed"
    | "needs_attention"
    | "paused"
    | "failed"
    | "not_required"
    | "completed"
    | "unknown";

type ValidationCheckpointPhase = "mechanical" | "semantic" | "delivery";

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
type OwnerStore = Pick<OwnerCoordinationStore, "projects" | "getSessionById" | "readSessionManifest">;

type ProgressStage = {
    id:
        | "review"
        | "decomposition"
        | "child_work"
        | "execution"
        | "mechanical"
        | "semantic"
        | "repair"
        | "delivery"
        | "code_review"
        | "completion";
    label: string;
    state: ProgressStageState;
    detail: string;
    updatedAt: string | null;
};

type SafeSessionSegment = {
    ordinal: number;
    kind: string;
    label: string;
    current: boolean;
};

export type OwnerPlanProgress = {
    ok: boolean;
    readAvailability?: PlanReadAvailability;
    readOnly: true;
    projectId: string;
    plan: {
        planId: string;
        planName: string;
        title: string;
        status: string;
        validationPhase?: ValidationCheckpointPhase;
        classification: string;
        executionAgent: string | null;
        updatedAt: string | null;
    };
    overall: {
        state: ProgressOverallState;
        label: string;
        detail: string;
        updatedAt: string | null;
        settled: boolean;
    };
    stages: ProgressStage[];
    progressFacts?: WorkflowProgressFact[];
    session: {
        runwieldSessionId: string;
        displayName: string;
        projectionState: "ok" | "degraded";
        segments: SafeSessionSegment[];
        progressUrl: string;
    } | null;
    degraded: { code: string; message: string } | null;
    sessionHref?: string;
    interactionHref?: string;
    reviewHref?: string;
    reviewKind?: string;
    continueUrl?: string;
    planWorkflowUrl?: string;
    canRecover?: boolean;
    canResume?: boolean;
    canRun?: boolean;
    draftActions?: boolean;
    draftBlocker?: string | null;
    expectedRevision?: string | null;
    sessionState?: string;
};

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

/** Find the best history link and the most recent unarchived Session still associated with the Plan. */
export async function findAssociatedPlanSessions(store: OwnerCoordinationStore, projectId: string, planId: string) {
    let historyId = "";
    let historyAt = "";
    let historyIsCurrent = false;
    let currentId = "";
    let currentAt = "";
    for (let page = 0; ; page++) {
        const batch = await store.listProjectSessions(projectId, {
            catalog: false,
            archiveState: "all",
            page,
            pageSize: 100,
        });
        for (const session of batch.sessions) {
            const associations = store.listSessionPlanAssociations(session.runwieldSessionId, projectId);
            const association = associations.findLast((entry) => entry.planId === planId);
            if (!association) continue;
            const current = associations.at(-1)?.planId === planId;
            if (current && !session.archivedAt && (!currentId || association.recordedAt > currentAt)) {
                currentId = session.runwieldSessionId;
                currentAt = association.recordedAt;
            }
            if (
                !historyId ||
                (current && !historyIsCurrent) ||
                (current === historyIsCurrent && association.recordedAt > historyAt)
            ) {
                historyId = session.runwieldSessionId;
                historyAt = association.recordedAt;
                historyIsCurrent = current;
            }
        }
        if (!batch.hasNext) return { historyId, currentId };
    }
}

export function draftSessionProjectionBlocker(session: OwnerPlanProgress["session"]) {
    return session?.projectionState === "degraded"
        ? "The saved Session could not be read. Open the Session or refresh Plan progress."
        : null;
}

export async function sessionProjection(
    store: OwnerStore,
    projectId: string,
    planId: string,
    runwieldSessionId: string,
) {
    if (!runwieldSessionId) return null;
    const session = store.getSessionById(runwieldSessionId);
    if (!session || !sessionBelongsToOwnerProject(store, session, projectId)) throw new Error("Session not found.");
    let segments: SafeSessionSegment[] = [];
    let projectionState: "ok" | "degraded" = "degraded";
    try {
        const manifest = store.readSessionManifest(runwieldSessionId, session.projectId);
        if (!manifest) throw new Error("Saved Session metadata is missing.");
        const transcript = await readSavedTranscriptSegments(manifest);
        segments = transcript.map(({ ordinal, kind, label, current }) => ({ ordinal, kind, label, current }));
        projectionState = "ok";
    } catch {
        // A saved transcript can be missing or invalid. Keep the independent Plan progress.
    }
    return {
        runwieldSessionId,
        displayName: session.displayName || "Session",
        projectionState,
        segments,
        progressUrl: `/projects/${encodeURIComponent(projectId)}/plans/${encodeURIComponent(planId)}?session=${encodeURIComponent(
            runwieldSessionId,
        )}`,
    };
}

interface OwnerPlanProgressOptions {
    projectId: string;
    planId: string;
    runwieldSessionId?: string | null;
}

export async function loadOwnerPlanProgress(
    store: OwnerStore,
    options: OwnerPlanProgressOptions,
): Promise<OwnerPlanProgress> {
    const project = openRegisteredWorkspaceProject(options.projectId, store.projects);
    const storeApi = openPlanStore(project);
    const plan = await readWorkspacePlan(storeApi, options.planId);
    const triage = planTriage(plan);
    const { state } = plan;
    const draftBlocker = state.status === PlanStatuses.DRAFT ? draftPlanActionBlocker(plan) : null;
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
                triage.validationPhase ??
                (state.status === PlanStatuses.IMPLEMENTED
                    ? state.validation.status === "passed"
                        ? "semantic"
                        : "mechanical"
                    : state.status === PlanStatuses.REVIEWED
                      ? "delivery"
                      : undefined),
        },
    };
    const facts: WorkflowProgressFact[] = [];
    if (state.progress) facts.push({ kind: "registry", state: state.status, message: state.progress });
    const checkpoint = triage.validationCheckpoint;
    if (checkpoint) {
        facts.push({
            kind: "validation_checkpoint",
            phase: checkpoint.nextPhase,
            state: checkpoint.state,
            updatedAt: checkpoint.updatedAt,
            failure: checkpoint.ciFailure ? true : undefined,
            message: checkpoint.ciFailure?.reason,
        });
    } else if (state.validation.status === "failed") {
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
    const report =
        !checkpoint && plan.deliveryReportAttachment ? await storeApi.plans.deliveryReport(plan.id) : undefined;
    if (
        triage.validationCiSkipped ||
        (report && latestMechanicalEvidence(parseDeliveryReport(report).validationEvidence)?.kind === "ci-skip")
    ) {
        facts.push({ kind: "mechanical_check", state: "skipped" });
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
    const session = await sessionProjection(store, options.projectId, primary.planId, options.runwieldSessionId || "");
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
        draftActions: state.status === PlanStatuses.DRAFT && !draftBlocker,
        draftBlocker,
        expectedRevision: planRevision(plan),
    };
}
