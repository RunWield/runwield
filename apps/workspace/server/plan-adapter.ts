import type { OwnerProjects } from "@runwield/owner-coordination";
import { readWorkspacePlan } from "@runwield/owner-coordination/plan-access";
import {
    ACTION_META,
    ACTIVE_STATUSES,
    CLOSED_STATUSES,
    ON_HOLD_STATUSES,
    isKnownStatus,
    lifecycleActionsForAttrs,
    loadProjectWorkspaceBoard,
    loadProjectWorkspaceDetail,
    loadWorkspacePlanCatalog,
    serializePlanError,
    serializePlanSummary,
    statusOption,
    writeWorkspacePlanBody,
    type WorkspacePlanDetailOptions,
    type WorkspacePlanMetadata,
    type WorkspacePlanSummary,
} from "@runwield/owner-coordination/plan-presentation";
import { PlanStatuses, initialState, transition, type PlanState } from "@runwield/plan-lifecycle";
import { openPlanStore, type ProgressEvent } from "@runwield/plan-store";
import { openWorkspaceProject, openRegisteredWorkspaceProject } from "@runwield/owner-coordination/projects";
import {
    checkPlanResume,
    executePlanAction,
    loadPlanActionEvidence,
    type PlanActionName,
} from "@runwield/workflow/plan-actions";
import { PLAN_LIFECYCLE_ACTIONS } from "../constants.ts";

export { draftPlanActionBlocker, readWorkspacePlan } from "@runwield/owner-coordination/plan-access";
export { openWorkspaceProject, openRegisteredWorkspaceProject } from "@runwield/owner-coordination/projects";
export {
    ACTION_META,
    BOARD_SCREENS,
    STATUS_META,
    StaleWorkspacePlanBodyError,
    buildBoardGroups,
    buildBoardScreen,
    buildWorkspaceBoard,
    countChildPlanProgress,
    loadWorkspacePlanCatalog,
    projectWorkspaceDetail,
    serializePlanDetail,
    serializePlanError,
    serializePlanSummary,
    type PlanDetailResource,
    type PlanReadAvailability,
    type WorkspacePlanDependency,
    type WorkspacePlanDetailOptions,
    type WorkspacePlanDiagnostic,
    type WorkspacePlanDocument,
    type WorkspacePlanMetadata,
    type WorkspacePlanSummary,
    type WorkspaceTicketReference,
} from "@runwield/owner-coordination/plan-presentation";

export async function loadPlanSummaries(cwd: string) {
    return (await loadPlanSummaryCatalog(cwd)).plans;
}

export async function loadPlanSummaryCatalog(cwd: string) {
    const { plans, diagnostics } = await loadWorkspacePlanCatalog(openPlanStore(openWorkspaceProject(cwd)));
    return { plans, diagnostics };
}

export function loadPlanDetail(cwd: string, planId: string) {
    return loadWorkspaceDetail(cwd, planId);
}

export async function loadWorkspaceDetail(cwd: string, planId: string, options: WorkspacePlanDetailOptions = {}) {
    return await loadProjectWorkspaceDetail(openWorkspaceProject(cwd), planId, options);
}

export async function loadRegisteredWorkspaceDetail(
    projectId: string,
    registry: Pick<OwnerProjects, "requireActiveRoot">,
    planId: string,
    options: WorkspacePlanDetailOptions = {},
) {
    return await loadProjectWorkspaceDetail(
        openRegisteredWorkspaceProject(projectId, registry),
        planId,
        options,
        "none",
    );
}

export async function saveWorkspacePlanBody(
    cwd: string,
    planId: string,
    body: string,
    expectedBodyHash: string | undefined,
    expectedRevision: string,
    allowProjectPlan = false,
) {
    const project = openWorkspaceProject(cwd);
    await writeWorkspacePlanBody(project, planId, body, expectedBodyHash, expectedRevision, allowProjectPlan);
    return await loadProjectWorkspaceDetail(project, planId, {});
}

export interface ResumeCheck {
    ok: boolean;
    warnings: string[];
    failures: string[];
    message: string;
}

export async function runWorkspaceResumeCheck(
    cwd: string,
    attrs: Pick<WorkspacePlanMetadata, "planId" | "status" | "heldFromStatus">,
): Promise<ResumeCheck> {
    if (!attrs.planId) throw new Error("A Plan ID is required for the Resume Check.");
    return await checkPlanResume(openWorkspaceProject(cwd), attrs.planId);
}

export interface WorkspaceLifecycleRequest {
    action?: string;
    expectedRevision?: string;
    targetStatus?: string;
    holdReason?: string;
    acceptResumeWarnings?: boolean;
    closedWithoutVerificationReason?: string;
    userVerificationNote?: string;
}

function workspaceLifecycleEvent(state: PlanState, request: WorkspaceLifecycleRequest | null) {
    let event: ProgressEvent;
    let message: string;
    const at = new Date().toISOString();
    switch (request?.action) {
        case PLAN_LIFECYCLE_ACTIONS.MOVE_STATUS: {
            const status = request.targetStatus;
            if (!status || !isKnownStatus(status)) throw new Error("Unknown or missing targetStatus.");
            if (
                !lifecycleActionsForAttrs({ status: state.status }, state).allowedManualTargetStatuses.includes(status)
            ) {
                throw new Error(`Cannot manually move this Plan to ${statusOption(status).label}.`);
            }
            event = { type: "set_status", status };
            message = `Plan moved to ${statusOption(status).label}.`;
            break;
        }
        case PLAN_LIFECYCLE_ACTIONS.USER_VERIFY:
            if (typeof request.userVerificationNote !== "string" || !request.userVerificationNote.trim()) {
                throw new Error("A User Verification note is required.");
            }
            event = { type: "user_verify", at, note: request.userVerificationNote.trim() };
            message = "Plan marked User Verified.";
            break;
        case PLAN_LIFECYCLE_ACTIONS.CLOSE_WITHOUT_VERIFICATION:
            if (
                typeof request.closedWithoutVerificationReason !== "string" ||
                !request.closedWithoutVerificationReason.trim()
            ) {
                throw new Error("A close-without-verification reason is required.");
            }
            event = {
                type: "set_status",
                status: PlanStatuses.CLOSED_WITHOUT_VERIFICATION,
                reason: request.closedWithoutVerificationReason.trim(),
                at,
            };
            message = "Plan closed without verification.";
            break;
        case PLAN_LIFECYCLE_ACTIONS.PUT_ON_HOLD:
            event = {
                type: "set_status",
                status: PlanStatuses.ON_HOLD,
                reason: typeof request.holdReason === "string" ? request.holdReason.trim() : undefined,
                at,
            };
            message = "Plan put on hold.";
            break;
        case PLAN_LIFECYCLE_ACTIONS.RESUME_FROM_HOLD:
            if (state.status !== PlanStatuses.ON_HOLD || !state.heldFromStatus)
                throw new Error("The Plan has no saved status to resume.");
            event = { type: "set_status", status: state.heldFromStatus };
            message = `Plan resumed to ${statusOption(state.heldFromStatus).label}.`;
            break;
        case PLAN_LIFECYCLE_ACTIONS.RESET_TO_DRAFT:
            if (state.status !== PlanStatuses.ON_HOLD)
                throw new Error("Only on-hold Plans can be reset to draft here.");
            event = { type: "set_status", status: PlanStatuses.DRAFT };
            message = "Plan reset to draft.";
            break;
        default:
            throw new Error("Unknown lifecycle action.");
    }
    return { event, message };
}

export function applyWorkspaceLifecycleActionInMemory(
    plan: WorkspacePlanSummary,
    payload: WorkspaceLifecycleRequest | null,
) {
    const { attrs } = plan;
    const state: PlanState = {
        ...initialState(),
        status: attrs.status && isKnownStatus(attrs.status) ? attrs.status : PlanStatuses.DRAFT,
        heldFromStatus: attrs.heldFromStatus && isKnownStatus(attrs.heldFromStatus) ? attrs.heldFromStatus : null,
    };
    const { event, message } = workspaceLifecycleEvent(state, payload);
    const next = transition(state, event);
    const completion = next.completion;
    const updated = {
        ...attrs,
        status: next.status,
        heldFromStatus: next.heldFromStatus ?? undefined,
        heldAt: next.heldAt,
        holdReason: next.holdReason,
        closedWithoutVerificationReason: next.closedWithoutVerificationReason,
        closedWithoutVerificationAt: next.closedAt,
        userVerifiedAt: completion?.kind === "user" ? completion.at : undefined,
        userVerificationNote: completion?.kind === "user" ? completion.note : undefined,
    };
    return {
        plan: { ...plan, ...serializePlanSummary({ ...plan, attrs: updated, state: next }) },
        message,
    };
}

export async function applyWorkspaceLifecycleAction(
    cwd: string,
    planId: string,
    request: WorkspaceLifecycleRequest | null,
) {
    if (typeof request?.expectedRevision !== "string")
        throw new Error("Workspace lifecycle action requires expectedRevision.");
    const project = openWorkspaceProject(cwd);
    const store = openPlanStore(project);
    const current = await readWorkspacePlan(store, planId);
    const action = workspaceLifecycleEvent(current.state, request);
    const observed = await loadPlanActionEvidence(cwd, planId);
    if (observed.kind !== "success") {
        return { blocked: true, status: 409, body: { error: serializePlanError(observed.message).error } };
    }
    let resumeCheck: ResumeCheck | undefined;
    if (request.action === PLAN_LIFECYCLE_ACTIONS.RESUME_FROM_HOLD) {
        resumeCheck = await runWorkspaceResumeCheck(cwd, {
            planId,
            status: current.state.status,
            heldFromStatus: current.state.heldFromStatus ?? undefined,
        });
        if (!resumeCheck.ok || (resumeCheck.warnings.length && !request.acceptResumeWarnings)) {
            return { blocked: true, status: 409, body: { error: resumeCheck.message, resumeCheck } };
        }
    }
    const result = await executePlanAction(cwd, {
        ...request,
        planId,
        action: request.action as PlanActionName,
        expectedRevision: request.expectedRevision,
        expectedStatus: observed.evidence.status,
        expectedWorktree: observed.evidence.worktree,
    });
    if (result.kind !== "success") {
        return { blocked: true, status: 409, body: { error: serializePlanError(result.message).error } };
    }
    let message = action.message;
    if (request.action === PLAN_LIFECYCLE_ACTIONS.USER_VERIFY) {
        try {
            const { openNativeWorkRecordRecording } = await import("@runwield/session-runtime/host/work-records");
            const result = await openNativeWorkRecordRecording(cwd, { store }).automatic(planId);
            message = `${message} ${result.message}`;
        } catch (error) {
            message = `${message} Work Record recording failed. ${serializePlanError(error).error}`;
        }
    }
    return {
        blocked: false,
        body: {
            plan: await loadWorkspaceDetail(cwd, planId),
            board: await loadBoard(cwd),
            actions: ACTION_META,
            message,
            resumeCheck,
        },
    };
}

export async function loadBoard(cwd: string) {
    return await loadProjectWorkspaceBoard(openWorkspaceProject(cwd));
}

export async function loadRegisteredProjectBoard(
    projectId: string,
    registry: Pick<OwnerProjects, "requireActiveRoot">,
) {
    return await loadProjectWorkspaceBoard(openRegisteredWorkspaceProject(projectId, registry));
}

export async function loadRegisteredPlanSummaryCatalog(
    projectId: string,
    registry: Pick<OwnerProjects, "requireActiveRoot">,
) {
    const store = openPlanStore(openRegisteredWorkspaceProject(projectId, registry));
    const { plans, diagnostics } = await loadWorkspacePlanCatalog(store);
    return { plans, diagnostics };
}

export function workspaceMetadata(cwd: string) {
    return {
        projectName: cwd.split(/[\\/]/).filter(Boolean).at(-1) || cwd,
        readOnly: true,
        supportedViews: ["active", "closed", "on-hold"],
        statuses: {
            active: ACTIVE_STATUSES,
            closed: CLOSED_STATUSES,
            onHold: ON_HOLD_STATUSES,
        },
        capabilities: {
            board: true,
            detail: true,
            epicDetail: true,
            markdownView: true,
            mutations: true,
            lifecycleActions: true,
            dragDrop: true,
            bodyEditing: true,
        },
    };
}
