import type { OwnerCoordinationStore } from "@runwield/owner-coordination";
import { readPlanSessionProjection } from "@runwield/owner-coordination/plan-access";
import { loadPlanProgress } from "@runwield/owner-coordination/plan-progress";
import type { PlanProgress } from "@runwield/owner-coordination/plan-presentation-contract";
import type { SessionContinuationService } from "@runwield/owner-coordination/session-continuation";

export { findAssociatedPlanSessions } from "@runwield/owner-coordination/plan-access";

export interface OwnerPlanProgress extends Omit<
    PlanProgress,
    | "session"
    | "canRecover"
    | "canResume"
    | "draftActions"
    | "draftBlocker"
    | "expectedRevision"
    | "workingSessionId"
    | "navigationSessionId"
    | "sessionState"
    | "liveDecision"
    | "lifecycle"
    | "nextAction"
    | "progressFacts"
    | "draftSessionId"
> {
    progressFacts?: PlanProgress["progressFacts"];
    session: (NonNullable<PlanProgress["session"]> & { progressUrl: string }) | null;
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
    draftSessionId?: string;
    expectedRevision?: string | null;
    sessionState?: string;
}

export async function loadOwnerPlanProgress(
    store: OwnerCoordinationStore,
    options: Parameters<typeof loadPlanProgress>[1],
    sessionContinuation?: SessionContinuationService,
): Promise<OwnerPlanProgress> {
    const {
        session,
        navigationSessionId,
        workingSessionId: _workingSessionId,
        lifecycle: _lifecycle,
        liveDecision,
        nextAction: _nextAction,
        ...progress
    } = await loadPlanProgress({ store, sessionContinuation }, options);
    const planPath = `/projects/${encodeURIComponent(options.projectId)}/plans/${encodeURIComponent(options.planId)}`;
    const projection =
        !sessionContinuation && options.runwieldSessionId
            ? await readPlanSessionProjection(store, options.projectId, options.runwieldSessionId)
            : session;
    const sessionWithUrl = projection && {
        ...projection,
        progressUrl: `${planPath}?session=${encodeURIComponent(projection.runwieldSessionId)}`,
    };
    if (!sessionContinuation) return { ...progress, session: sessionWithUrl };

    const projectPath = `/projects/${encodeURIComponent(options.projectId)}`;
    const sessionPath = navigationSessionId && `/sessions/${encodeURIComponent(navigationSessionId)}`;
    const sessionHref = sessionPath ? `${projectPath}${sessionPath}` : "";
    const live = liveDecision && sessionContinuation.operations.get(liveDecision.operationId)?.liveInteraction;
    return {
        ...progress,
        session: sessionWithUrl,
        sessionHref,
        interactionHref:
            liveDecision?.kind === "question" && sessionHref
                ? `${sessionHref}?operation=${encodeURIComponent(liveDecision.operationId)}#interaction-${encodeURIComponent(liveDecision.interactionId)}`
                : "",
        reviewHref: live?.request.reviewUrl || "",
        reviewKind: liveDecision?.kind === "plan_review" ? "plan" : liveDecision?.kind === "code_review" ? "code" : "",
        continueUrl: "",
        planWorkflowUrl: `/api/owner${sessionPath ? `${projectPath}${sessionPath}/plan-workflow` : `${planPath}/workflow`}`,
        canRun: false,
    };
}
