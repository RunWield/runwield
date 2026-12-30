import type { JsonValue } from "@runwield/parsing/jsonc";
import type { PlanWriter } from "@runwield/plan-store";
import { realpath } from "node:fs/promises";
import { projects } from "@runwield/projects";
import { planActionEvidenceMismatch, loadPlanActionEvidence, type PlanActionEvidence } from "./plan-actions.ts";
import type { ReviewLedger } from "./review-ledger.ts";
import type { PlanRuntimeAgent } from "./execution-roles.ts";
import { recordedExecutionAttemptId, type ActiveExecutionWorkflow } from "./state.ts";
import {
    expectedSealedSourceTree,
    readValidationCheckpoint,
    readValidationPlan,
    ValidationAttempt,
    type ValidationAttemptCheckpoint,
} from "./validation-attempt.ts";
import { executionLocation } from "./workflow-source.ts";
import { readPublicationRepairCheckout } from "./isolated-publication.ts";
import { preparePlanPublicationRepair } from "./publication.ts";
import type { ExecutionSetupInteraction } from "./execution-setup.ts";

export type HandoffImage = { base64: string; mimeType: string };

export type PrototypeHandoffAnnotation = {
    prototypeRef: { planId: string; prototypeId: string; revisionId: string };
    prototypeTitle?: string;
    screen?: string;
    state?: string;
    anchor?: string;
    originalText?: string;
    comment?: string;
};

type SegmentExecutionState = { executionCwd?: string; baselineTree?: string };

/**
 * Who resumes a handed-off segment. New markers name a runtime Plan executor;
 * `engineer` is accepted so a marker written before the split still resumes.
 */
export type HandoffExecutionOwner = PlanRuntimeAgent | "engineer";

export type ExecutionSegmentContinuation = {
    version: 1;
    kind: "execution";
    session: { runwieldSessionId: string; stableSessionId?: string };
    plan: { planId: string; planName: string; approvedRevision: string; approvedStatus: string; markdown: string };
    approval: {
        feedback?: string;
        images: HandoffImage[];
        imageSegmentId?: string;
        prototypeAnnotations?: PrototypeHandoffAnnotation[];
    };
    reviewOperationId?: string;
    preparedEvidence: PlanActionEvidence;
    activeWorkflow: ActiveExecutionWorkflow;
    /** Runtime Agent that resumes the segment. `engineer` only appears in markers written before the Plan Engineer split. */
    executionOwner: HandoffExecutionOwner;
    collaboration: { style: "autonomous" | "pair"; recommendation: "autonomous" | "pair" };
};

type RepairSegmentIdentity = {
    version: 1;
    session: { runwieldSessionId: string; stableSessionId?: string };
    plan: { planId: string; planName: string; approvedRevision: string; approvedStatus: string; markdown: string };
    preparedEvidence: PlanActionEvidence;
    activeWorkflow: ActiveExecutionWorkflow;
    /** Runtime Agent that resumes the segment. `engineer` only appears in markers written before the Plan Engineer split. */
    executionOwner: HandoffExecutionOwner;
};

export type SemanticRepairSegmentContinuation = RepairSegmentIdentity & {
    kind: "semantic_repair";
    repair: {
        cwd?: string;
        semanticRound: number;
        repairGeneration: string;
        reviewLedger: JsonValue | ReviewLedger;
        repairBaselineTree?: string;
        lastRepairReport?: string;
        executionState: JsonValue | SegmentExecutionState;
        ciState: JsonValue;
        priorRepairClaims: string[];
        diffText: string;
        findingsSection: string;
    };
};

export type ValidationRepairSegmentContinuation = RepairSegmentIdentity & {
    kind: "validation_repair";
    repair: { repairGeneration: string; cwd: string; step: "repair" | "publication_repair" };
};

export type RepairSegmentContinuation = SemanticRepairSegmentContinuation | ValidationRepairSegmentContinuation;

export type SegmentHandoffContinuation = ExecutionSegmentContinuation | RepairSegmentContinuation;

export type SegmentHandoffPayload = JsonValue | SegmentHandoffContinuation;

type WorkflowWorktree = Pick<ActiveExecutionWorkflow, "executionMode" | "worktreeId">;

const HANDOFF_EXECUTION_OWNERS: ReadonlySet<string> = new Set<HandoffExecutionOwner>([
    "engineer",
    "plan-engineer",
    "frontend-engineer",
]);

/** Minimal saved transcript entry facts used to decide whether launch happened. */
export interface SegmentHandoffEntry {
    type?: string;
    role?: string;
    customType?: string;
}

/** The saved marker and the entries on its persisted transcript branch. */
export interface PendingSegmentMarker {
    payload: SegmentHandoffPayload;
    entryIndex: number;
    entries: SegmentHandoffEntry[];
}

export type ResolvedPendingSegmentHandoff =
    | { kind: "pending"; continuation: SegmentHandoffContinuation }
    | { kind: "consumed"; repair?: RepairSegmentContinuation }
    | { kind: "absent" }
    | { kind: "refresh_required"; message: string }
    | { kind: "recovery_required"; message: string };

export type BuildExecutionContinuationArgs = {
    runwieldSessionId: string;
    stableSessionId?: string;
    planId: string;
    planName: string;
    approvedRevision: string;
    approvedStatus: string;
    approvedMarkdown: string;
    approvalFeedback?: string;
    approvalImages?: HandoffImage[];
    approvalImageSegmentId?: string;
    approvalPrototypeAnnotations?: PrototypeHandoffAnnotation[];
    reviewOperationId?: string;
    preparedEvidence: PlanActionEvidence;
    activeWorkflow: ActiveExecutionWorkflow;
    executionOwner: PlanRuntimeAgent;
    collaborationStyle: "autonomous" | "pair";
    collaborationRecommendation: "autonomous" | "pair";
};

type BuildRepairIdentityArgs = {
    runwieldSessionId: string;
    stableSessionId?: string;
    planId: string;
    planName: string;
    approvedRevision: string;
    approvedStatus: string;
    approvedMarkdown: string;
    preparedEvidence: PlanActionEvidence;
    activeWorkflow: ActiveExecutionWorkflow;
    executionOwner: PlanRuntimeAgent;
    repairGeneration: string;
};

type BuildSemanticRepairContinuationArgs = BuildRepairIdentityArgs & {
    cwd?: string;
    semanticRound: number;
    reviewLedger: JsonValue | ReviewLedger;
    repairBaselineTree?: string;
    lastRepairReport?: string;
    executionState?: JsonValue;
    ciState?: JsonValue;
    priorRepairClaims?: string[];
    diffText: string;
    findingsSection: string;
};

function buildExecutionSegmentContinuation(args: BuildExecutionContinuationArgs): ExecutionSegmentContinuation {
    if (args.approvalImageSegmentId && (!args.reviewOperationId || args.approvalImages?.length))
        throw new Error("Execution handoff images must refer to one accepted review.");
    return {
        version: 1,
        kind: "execution",
        session: sessionIdentity(args),
        plan: planIdentity(args),
        approval: {
            feedback: args.approvalFeedback,
            images: normalizeImages(args.approvalImages || []),
            ...(args.approvalImageSegmentId && { imageSegmentId: args.approvalImageSegmentId }),
            ...(args.approvalPrototypeAnnotations?.length
                ? { prototypeAnnotations: args.approvalPrototypeAnnotations }
                : {}),
        },
        ...(args.reviewOperationId && { reviewOperationId: args.reviewOperationId }),
        preparedEvidence: args.preparedEvidence,
        activeWorkflow: args.activeWorkflow,
        executionOwner: args.executionOwner,
        collaboration: { style: args.collaborationStyle, recommendation: args.collaborationRecommendation },
    };
}

function repairIdentity(args: BuildRepairIdentityArgs): RepairSegmentIdentity {
    if (!args.repairGeneration.trim()) throw new Error("Repair handoff requires a repair generation.");
    return {
        version: 1,
        session: sessionIdentity(args),
        plan: planIdentity(args),
        preparedEvidence: args.preparedEvidence,
        activeWorkflow: args.activeWorkflow,
        executionOwner: args.executionOwner,
    };
}

type BuildValidationRepairContinuationArgs = BuildRepairIdentityArgs & {
    cwd: string;
    step: "repair" | "publication_repair";
};

function buildValidationRepairSegmentContinuation(
    args: BuildValidationRepairContinuationArgs,
): ValidationRepairSegmentContinuation {
    return {
        ...repairIdentity(args),
        kind: "validation_repair",
        repair: { repairGeneration: args.repairGeneration, cwd: args.cwd, step: args.step },
    };
}

function buildSemanticRepairSegmentContinuation(
    args: BuildSemanticRepairContinuationArgs,
): SemanticRepairSegmentContinuation {
    if (!Number.isInteger(args.semanticRound) || args.semanticRound < 1) {
        throw new Error("semantic repair handoff requires a positive semantic round");
    }
    return {
        ...repairIdentity(args),
        kind: "semantic_repair",
        repair: {
            cwd: args.cwd,
            semanticRound: args.semanticRound,
            repairGeneration: args.repairGeneration,
            reviewLedger: args.reviewLedger,
            repairBaselineTree: args.repairBaselineTree,
            lastRepairReport: args.lastRepairReport,
            executionState: args.executionState ?? null,
            ciState: args.ciState ?? null,
            priorRepairClaims: args.priorRepairClaims || [],
            diffText: args.diffText,
            findingsSection: args.findingsSection,
        },
    };
}

/** The active Session and the checkout in which its saved marker is being reopened. */
export interface ResolveSegmentHandoff {
    marker: PendingSegmentMarker | null;
    projectRoot: string;
    runwieldSessionId: string;
    expectedPlanName?: string;
}

interface RepairTurnPreparation {
    signal?: AbortSignal;
    setupInteraction: ExecutionSetupInteraction;
    assertLive(): void;
}

/** Prepare and reopen saved execution and semantic repair handoffs. */
export interface WorkflowSegmentHandoffs {
    /** Capture approval, execution, and collaboration evidence before rolling to an execution segment. */
    prepareExecution(args: BuildExecutionContinuationArgs): ExecutionSegmentContinuation;
    /** Capture one semantic repair generation before rolling to its repair segment. */
    prepareRepair(args: BuildSemanticRepairContinuationArgs): SemanticRepairSegmentContinuation;
    prepareValidationRepair(args: BuildValidationRepairContinuationArgs): ValidationRepairSegmentContinuation;
    matchesPendingRepair(
        checkpoint: ValidationAttemptCheckpoint | undefined,
        continuation: RepairSegmentContinuation,
    ): boolean;
    repairCheckout(projectRoot: string, continuation: RepairSegmentContinuation, writer: PlanWriter): Promise<string>;
    /** Check and prepare a saved checkout before dispatching another repair Agent turn. */
    prepareRepairTurn(
        projectRoot: string,
        continuation: RepairSegmentContinuation,
        writer: PlanWriter,
        preparation: RepairTurnPreparation,
    ): Promise<string>;
    /** Classify a saved marker and verify a pending launch against the current Plan and checkout. */
    resolvePending(args: ResolveSegmentHandoff): Promise<ResolvedPendingSegmentHandoff>;
    /** Decode the recorded handoff without authorizing a pending launch. */
    readRecorded(payload: SegmentHandoffPayload): SegmentHandoffContinuation | undefined;
    /** Inspect the saved transcript after its marker for evidence of the first dispatched turn. */
    wasDispatched(marker: PendingSegmentMarker): boolean;
    /** Recognize the same execution in two saved workflow snapshots. */
    matchesExecutionAttempt(left: ActiveExecutionWorkflow, right: ActiveExecutionWorkflow): boolean;
    /** Recover the approval operation pinned to the exact execution that followed the handoff. */
    executionReviewOperation(
        payload: SegmentHandoffPayload,
        runwieldSessionId: string,
        workflow: ActiveExecutionWorkflow,
    ): string | undefined;
}

async function resolvePendingSegmentHandoff({
    marker,
    projectRoot,
    runwieldSessionId,
    expectedPlanName,
}: ResolveSegmentHandoff): Promise<ResolvedPendingSegmentHandoff> {
    if (!marker) return { kind: "absent" };
    const parsed = parseContinuation(marker.payload);
    if (parsed.kind === "ok" && parsed.continuation.session.runwieldSessionId !== runwieldSessionId)
        return { kind: "recovery_required", message: "Segment handoff belongs to a different Session." };
    const differentPlan =
        parsed.kind === "ok" && expectedPlanName && parsed.continuation.plan.planName !== expectedPlanName;
    if (segmentHandoffWasDispatched(marker)) {
        if (parsed.kind === "ok" && parsed.continuation.kind !== "execution" && !differentPlan)
            return { kind: "consumed", repair: parsed.continuation };
        return { kind: "consumed" };
    }
    if (parsed.kind !== "ok") return parsed;
    if (differentPlan) return { kind: "recovery_required", message: "Segment handoff belongs to a different Plan." };
    const continuation = parsed.continuation;
    const current = await loadPlanActionEvidence(projectRoot, continuation.plan.planId);
    if (current.kind === "invalid_action") return { kind: "refresh_required", message: current.message };
    if (current.kind === "recovery_required") return { kind: "recovery_required", message: current.message };
    if (planActionEvidenceMismatch(current.evidence, continuation.preparedEvidence)) {
        return {
            kind: "refresh_required",
            message: "Plan or worktree evidence changed after the handoff was prepared.",
        };
    }

    const savedWorkflow = continuation.activeWorkflow;
    if (
        savedWorkflow.projectRoot &&
        !(await sameDirectory(projects.primaryRoot(savedWorkflow.projectRoot), projects.primaryRoot(projectRoot)))
    )
        return { kind: "recovery_required", message: "Segment handoff belongs to a different Project checkout." };
    if (savedWorkflow.executionCwd && !(await sameDirectory(savedWorkflow.executionCwd, current.cwd)))
        return { kind: "recovery_required", message: "Segment handoff execution checkout has changed." };

    const savedAttemptId = recordedExecutionAttemptId(savedWorkflow);
    const currentAttempt = current.evidence.executionId;
    if (savedAttemptId && savedAttemptId !== currentAttempt)
        return { kind: "recovery_required", message: "Segment handoff execution attempt has changed." };
    return {
        kind: "pending",
        continuation: {
            ...continuation,
            activeWorkflow: { ...savedWorkflow, executionCwd: savedWorkflow.executionCwd ?? current.cwd },
        },
    };
}

async function sameDirectory(first: string, second: string): Promise<boolean> {
    try {
        return (await realpath(first)) === (await realpath(second));
    } catch {
        return false;
    }
}

function sessionIdentity(args: { runwieldSessionId: string; stableSessionId?: string }) {
    if (!args.runwieldSessionId.trim()) throw new Error("handoff requires a Session identity");
    return { runwieldSessionId: args.runwieldSessionId, stableSessionId: args.stableSessionId };
}

function planIdentity(args: {
    planId: string;
    planName: string;
    approvedRevision: string;
    approvedStatus: string;
    approvedMarkdown: string;
}) {
    if (!args.planId.trim() || !args.planName.trim() || !args.approvedRevision.trim() || !args.approvedStatus.trim()) {
        throw new Error("handoff requires complete Plan identity");
    }
    return {
        planId: args.planId,
        planName: args.planName,
        approvedRevision: args.approvedRevision,
        approvedStatus: args.approvedStatus,
        markdown: args.approvedMarkdown,
    };
}

function normalizeImages(images: HandoffImage[]): HandoffImage[] {
    return images.map((image) => {
        if (!image.base64.trim() || !image.mimeType.trim()) throw new Error("handoff image payload is malformed");
        return { base64: image.base64, mimeType: image.mimeType };
    });
}

function parseContinuation(
    payload: SegmentHandoffPayload,
):
    | { kind: "ok"; continuation: SegmentHandoffContinuation }
    | Extract<ResolvedPendingSegmentHandoff, { kind: "recovery_required" }> {
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
        return { kind: "recovery_required", message: "Segment handoff marker is malformed." };
    }
    const candidate = payload as {
        version?: number;
        kind?: string;
        session?: { runwieldSessionId?: string };
        plan?: Partial<SegmentHandoffContinuation["plan"]>;
        preparedEvidence?: PlanActionEvidence;
        activeWorkflow?: ActiveExecutionWorkflow;
        executionOwner?: string;
        reviewOperationId?: string;
        approval?: { imageSegmentId?: string; images?: HandoffImage[] };
        repair?: Partial<SemanticRepairSegmentContinuation["repair"] & ValidationRepairSegmentContinuation["repair"]>;
    };
    if (candidate.version !== 1) {
        return { kind: "recovery_required", message: "Segment handoff marker version is unsupported." };
    }
    if (
        candidate.kind !== "execution" &&
        candidate.kind !== "semantic_repair" &&
        candidate.kind !== "validation_repair"
    ) {
        return { kind: "recovery_required", message: "Segment handoff marker kind is unsupported." };
    }
    if (
        !candidate.session?.runwieldSessionId ||
        !candidate.plan?.planId ||
        !candidate.plan?.planName ||
        !candidate.plan?.approvedRevision ||
        !candidate.plan?.approvedStatus ||
        typeof candidate.plan?.markdown !== "string" ||
        !candidate.preparedEvidence ||
        !candidate.activeWorkflow
    ) {
        return { kind: "recovery_required", message: "Segment handoff marker is missing identity or evidence." };
    }
    if (
        candidate.plan.planId !== candidate.preparedEvidence.planId ||
        candidate.plan.planName !== candidate.preparedEvidence.planName ||
        candidate.plan.planName !== candidate.activeWorkflow.planName ||
        (candidate.activeWorkflow.triageMeta?.planId &&
            candidate.activeWorkflow.triageMeta.planId !== candidate.plan.planId)
    ) {
        return { kind: "recovery_required", message: "Segment handoff marker spans different Plans." };
    }
    if (
        candidate.kind !== "execution" &&
        (typeof candidate.repair?.repairGeneration !== "string" ||
            !candidate.repair.repairGeneration.trim() ||
            (candidate.kind === "semantic_repair"
                ? typeof candidate.repair.semanticRound !== "number" ||
                  !Number.isInteger(candidate.repair.semanticRound) ||
                  candidate.repair.semanticRound < 1
                : typeof candidate.repair.cwd !== "string" ||
                  !candidate.repair.cwd ||
                  (candidate.repair.step !== "repair" && candidate.repair.step !== "publication_repair")))
    ) {
        return { kind: "recovery_required", message: "Segment handoff marker lacks its repair generation." };
    }
    const worktree = candidate.preparedEvidence.worktree;
    if (!validPreparedWorktree(worktree, candidate.plan.planId, candidate.activeWorkflow)) {
        return { kind: "recovery_required", message: "Segment handoff marker lacks valid worktree evidence." };
    }
    // A marker carries the runtime Agent that will resume the segment. `engineer`
    // stays valid because a marker written before the Plan Engineer split says
    // that; the resumer resolves it to Plan Engineer.
    if (!HANDOFF_EXECUTION_OWNERS.has(candidate.executionOwner ?? "")) {
        return { kind: "recovery_required", message: "Segment handoff marker has an invalid execution owner." };
    }
    if (
        candidate.kind === "execution" &&
        candidate.approval?.imageSegmentId !== undefined &&
        (typeof candidate.approval.imageSegmentId !== "string" ||
            !candidate.approval.imageSegmentId ||
            typeof candidate.reviewOperationId !== "string" ||
            !candidate.reviewOperationId ||
            !Array.isArray(candidate.approval.images) ||
            candidate.approval.images.length !== 0)
    )
        return { kind: "recovery_required", message: "Execution handoff images are missing their accepted review." };
    return { kind: "ok", continuation: candidate as SegmentHandoffContinuation };
}

function validPreparedWorktree(
    worktree: PlanActionEvidence["worktree"] | undefined,
    planId: string,
    workflow: WorkflowWorktree | undefined,
): boolean {
    if (!worktree || typeof worktree !== "object" || Array.isArray(worktree)) return false;
    const recordedAttemptId = workflow?.worktreeId;
    const worktreeBacked = workflow?.executionMode === "worktree" || Boolean(recordedAttemptId);
    if (worktree.kind === "none") return !worktreeBacked;
    if (worktree.kind !== "attempt" || worktree.planId !== planId) return false;
    if (workflow?.executionMode === "non_git_in_place" || (worktreeBacked && worktree.id !== recordedAttemptId))
        return false;
    return [worktree.id, worktree.planId, worktree.branch].every(
        (value) => typeof value === "string" && value.trim().length > 0,
    );
}

/** The transcript owns launch acceptance as soon as it records the first turn entry. */
function segmentHandoffWasDispatched({ entries, entryIndex: markerIndex }: PendingSegmentMarker): boolean {
    for (let index = markerIndex + 1; index < entries.length; index += 1) {
        const entry = entries[index];
        if (entry.type === "message") return true;
        if (entry.type === "user" || entry.type === "assistant" || entry.type === "tool_result") return true;
        if (entry.role === "user" || entry.role === "assistant" || entry.role === "tool") return true;
    }
    return false;
}

function matchesExecutionAttempt(left: ActiveExecutionWorkflow, right: ActiveExecutionWorkflow): boolean {
    return (
        left.planName === right.planName &&
        left.triageMeta?.planId === right.triageMeta.planId &&
        left.executionAttemptStartedAtMs === right.executionAttemptStartedAtMs &&
        left.executionMode === right.executionMode &&
        left.projectRoot === right.projectRoot &&
        left.executionCwd === right.executionCwd &&
        recordedExecutionAttemptId(left) === recordedExecutionAttemptId(right)
    );
}

function matchesPendingRepair(
    checkpoint: ValidationAttemptCheckpoint | undefined,
    continuation: RepairSegmentContinuation,
): boolean {
    const step = continuation.kind === "semantic_repair" ? "repair" : continuation.repair.step;
    const validationGeneration = continuation.activeWorkflow.validationGeneration;
    if (
        !checkpoint ||
        checkpoint.step !== step ||
        checkpoint.attemptId !== continuation.preparedEvidence.executionId ||
        (validationGeneration && checkpoint.generation !== validationGeneration)
    )
        return false;
    const pending = step === "repair" ? checkpoint.repair : checkpoint.publicationRepair;
    return (
        pending?.generation === continuation.repair.repairGeneration &&
        (!pending.sessionId || pending.sessionId === continuation.session.runwieldSessionId)
    );
}

async function readRepairCheckout(projectRoot: string, continuation: RepairSegmentContinuation, writer: PlanWriter) {
    const { project, plan } = await readValidationPlan({
        projectRoot,
        planName: continuation.plan.planName,
        expectedPlanId: continuation.plan.planId,
        expectedExecutionId: continuation.preparedEvidence.executionId,
        writer,
    });
    const saved = readValidationCheckpoint(plan);
    if (!saved || !matchesPendingRepair(saved, continuation))
        throw new Error("The saved repair no longer matches the Plan checkpoint. Load the Plan to continue.");
    const execution = await executionLocation(project, plan);
    const expected = continuation.activeWorkflow;
    if (
        ("worktreeId" in execution ? execution.worktreeId : undefined) !== expected.worktreeId ||
        !expected.executionCwd ||
        !(await sameDirectory(expected.executionCwd, execution.executionCwd))
    )
        throw new Error("The repair execution checkout changed. Load the Plan to continue.");
    let cwd = execution.executionCwd;
    let publication;
    if (saved.step === "publication_repair") {
        const expectedTree = expectedSealedSourceTree(saved);
        if (!saved.publicationRepair || !expectedTree)
            throw new Error("The saved publication repair evidence is missing.");
        const stage = await readPublicationRepairCheckout(
            project,
            plan.id,
            saved.publicationRepair.evidence,
            saved.publicationRepair.setupPreMerge,
        );
        cwd = stage.cwd;
        if (stage.merging && saved.publicationRepair.setupOutput === undefined)
            publication = { evidence: saved.publicationRepair.evidence, expectedTree };
    }
    if (!(await sameDirectory(continuation.repair.cwd ?? expected.executionCwd, cwd)))
        throw new Error("The saved repair checkout changed. Load the Plan to continue.");
    return { cwd, project, plan, publication };
}

function executionReviewOperation(
    payload: SegmentHandoffPayload,
    runwieldSessionId: string,
    workflow: ActiveExecutionWorkflow,
): string | undefined {
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) return;
    const continuation = payload as Partial<ExecutionSegmentContinuation>;
    if (
        continuation.version !== 1 ||
        continuation.kind !== "execution" ||
        continuation.session?.runwieldSessionId !== runwieldSessionId ||
        continuation.plan?.planId !== workflow.triageMeta.planId ||
        continuation.plan?.planName !== workflow.planName ||
        !continuation.activeWorkflow ||
        !matchesExecutionAttempt(continuation.activeWorkflow, workflow) ||
        typeof continuation.reviewOperationId !== "string" ||
        !/^[a-f0-9-]{36}$/.test(continuation.reviewOperationId)
    )
        return;
    return continuation.reviewOperationId;
}

export const workflowSegmentHandoffs: WorkflowSegmentHandoffs = {
    prepareExecution: buildExecutionSegmentContinuation,
    prepareRepair: buildSemanticRepairSegmentContinuation,
    prepareValidationRepair: buildValidationRepairSegmentContinuation,
    matchesPendingRepair,
    async repairCheckout(projectRoot, continuation, writer) {
        return (await readRepairCheckout(projectRoot, continuation, writer)).cwd;
    },
    async prepareRepairTurn(projectRoot, continuation, writer, { signal, setupInteraction, assertLive }) {
        const { cwd, project, plan, publication } = await readRepairCheckout(projectRoot, continuation, writer);
        if (publication) {
            const attempt = new ValidationAttempt(project, plan, writer, assertLive);
            await preparePlanPublicationRepair({ project, plan, ...publication, signal, setupInteraction }, () =>
                attempt.assertCurrent(),
            );
        }
        return cwd;
    },
    resolvePending: resolvePendingSegmentHandoff,
    readRecorded(payload) {
        const parsed = parseContinuation(payload);
        return parsed.kind === "ok" ? parsed.continuation : undefined;
    },
    wasDispatched: segmentHandoffWasDispatched,
    matchesExecutionAttempt,
    executionReviewOperation,
};
