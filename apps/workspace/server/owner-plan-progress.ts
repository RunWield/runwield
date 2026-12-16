import type { OwnerProjects } from "@runwield/owner-coordination";
import { openPlanStore } from "@runwield/plan-store";
import { openRegisteredWorkspaceProject, readWorkspacePlan, type PlanReadAvailability } from "./plan-adapter.ts";
import type { WorkflowProgressFact } from "@runwield/workflow/state";
import { getRunWieldSessionDir } from "@runwield/session-runtime/persistence/host";
import { projectAggregateTranscript } from "@runwield/session-runtime/transcript";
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
type OwnerSession = {
    runwieldSessionId: string;
    projectId: string;
    displayName?: string | null;
    transcriptCwd: string;
};
type OwnerStore = {
    projects: OwnerProjects;
    getSessionById: (runwieldSessionId: string) => OwnerSession | null;
    inspectSessionActivation: (runwieldSessionId: string) => {
        activation?: { state?: string; ownerProcessKind?: string | null; activeAgentName?: string } | null;
        generation?: {
            generation: number;
            byteLength: number;
            terminalEntryId: string | null;
            digestHex: string;
            currentSegmentId: string | null;
        } | null;
    };
    listSessionTranscriptSegments: (runwieldSessionId: string) => Array<{
        segmentId: string;
        runwieldSessionId: string;
        projectId: string;
        piSessionId: string;
        transcriptPath: string;
        transcriptCwd: string;
        ordinal: number;
        kind: string;
        sealedAt: string | null;
        sealedByteLength: number | null;
        sealedDigestHex: string | null;
        sealedTerminalEntryId: string | null;
    }>;
};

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
    sealed: boolean;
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
        state: string;
        activeSurface: string | null;
        activeAgent: string | null;
        projectionState: "ok" | "degraded" | "omitted";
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
    recoveryUrl?: string;
    canRecover?: boolean;
    canResume?: boolean;
    canRun?: boolean;
    expectedGeneration?: number | null;
    expectedCurrentSegmentId?: string | null;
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

function normalizeSegmentKind(kind: string) {
    if (kind === "planning" || kind === "execution" || kind === "semantic_repair") return kind;
    return "session";
}

function segmentLabel(kind: string, ordinal: number) {
    if (kind === "planning") return `Planning segment ${ordinal + 1}`;
    if (kind === "execution") return `Execution segment ${ordinal + 1}`;
    if (kind === "semantic_repair") return `AI review repair segment ${ordinal + 1}`;
    return `Session segment ${ordinal + 1}`;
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
    const status = published ? "verified" : text(evidence.attrs.status, "draft");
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

async function sessionProjection(store: OwnerStore, projectId: string, planId: string, runwieldSessionId: string) {
    if (!runwieldSessionId) return null;
    const session = store.getSessionById(runwieldSessionId);
    if (!session || !sessionBelongsToOwnerProject(store, session, projectId)) throw new Error("Session not found.");
    const inspected = store.inspectSessionActivation(runwieldSessionId);
    const generation = inspected.generation;
    let segments: SafeSessionSegment[] = [];
    let projectionState: "ok" | "degraded" | "omitted" = "omitted";
    if (generation) {
        const projection = await projectAggregateTranscript({
            cwd: session.transcriptCwd,
            sessionDir: getRunWieldSessionDir(session.transcriptCwd),
            runwieldSessionId,
            generation,
            segments: store.listSessionTranscriptSegments(runwieldSessionId),
        });
        projectionState = projection.ok ? "ok" : "degraded";
        if (projection.ok) {
            const currentOrdinal = projection.segments.find((segment) => segment.current)?.ordinal;
            segments = projection.segments.map((segment) => {
                const kind = normalizeSegmentKind(segment.kind);
                return {
                    ordinal: segment.ordinal,
                    kind,
                    label: segmentLabel(kind, segment.ordinal),
                    sealed: segment.sealed,
                    current: segment.ordinal === currentOrdinal,
                };
            });
        }
    }
    const activation = inspected.activation;
    return {
        runwieldSessionId,
        displayName: session.displayName || "Session",
        state: activation?.state || "idle",
        activeSurface: activation?.state === "active" ? activation.ownerProcessKind || null : null,
        activeAgent: activation?.activeAgentName || null,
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
    const plan = await readWorkspacePlan(openPlanStore(project), options.planId);
    const { state } = plan;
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
            executionAgent: plan.initialSettings.executionAgent,
            updatedAt: state.completion?.at ?? state.closedAt ?? state.heldAt,
            validationPhase:
                state.status === "implemented"
                    ? state.validation.status === "passed"
                        ? "semantic"
                        : "mechanical"
                    : state.status === "reviewed"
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
    } else if (state.validation.status === "passed" && state.status === "implemented") {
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
            status: published ? "verified" : text(primary.attrs.status, "draft"),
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
    };
}
