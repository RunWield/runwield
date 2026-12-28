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

type ProgressOptions = Parameters<typeof loadPlanProgress>[1];

export async function loadOwnerPlanProgress(
    store: OwnerCoordinationStore,
    options: ProgressOptions,
    sessionContinuation?: SessionContinuationService,
): Promise<OwnerPlanProgress> {
    const progress = await loadPlanProgress({ store, sessionContinuation }, options);
    const { projectId, runwieldSessionId } = options;
    // A direct read can inspect a Project Session without using it as the working Session.
    const session = runwieldSessionId && runwieldSessionId !== progress.session?.runwieldSessionId
        ? await readPlanSessionProjection(store, projectId, runwieldSessionId)
        : progress.session;
    return browserProgress({ ...progress, session });
}

export async function loadLinkedOwnerPlanProgress(
    store: OwnerCoordinationStore,
    options: ProgressOptions,
    sessionContinuation: SessionContinuationService,
): Promise<OwnerPlanProgress> {
    return browserProgress(await loadPlanProgress({ store, sessionContinuation }, options));
}

function browserProgress(data: PlanProgress): OwnerPlanProgress {
    const {
        session,
        navigationSessionId,
        workingSessionId,
        lifecycle: _lifecycle,
        liveDecision,
        nextAction: _nextAction,
        ...progress
    } = data;
    const projectPath = `/projects/${encodeURIComponent(progress.projectId)}`;
    const planPath = `${projectPath}/plans/${encodeURIComponent(progress.plan.planId)}`;
    const sessionWithUrl = session && {
        ...session,
        progressUrl: `${planPath}?session=${encodeURIComponent(session.runwieldSessionId)}`,
    };

    const sessionHref = navigationSessionId ? `${projectPath}/sessions/${encodeURIComponent(navigationSessionId)}` : "";
    // Saved history can supply the browser workflow route. A live takeover can supply only a navigation link.
    const workflowSessionId = progress.sessionState === "active" ? workingSessionId : navigationSessionId;
    const decisionQuery = liveDecision &&
        `operation=${encodeURIComponent(liveDecision.operationId)}&interaction=${encodeURIComponent(liveDecision.interactionId)}`;
    const reviewHref = liveDecision?.kind === "plan_review"
        ? `${planPath}?session=${encodeURIComponent(liveDecision.sessionId)}&${decisionQuery}`
        : liveDecision?.kind === "code_review"
          ? `${projectPath}/sessions/${encodeURIComponent(liveDecision.sessionId)}/review/code?${decisionQuery}`
          : "";
    return {
        ...progress,
        session: sessionWithUrl,
        sessionHref,
        interactionHref:
            liveDecision?.kind === "question" && sessionHref
                ? `${sessionHref}?operation=${encodeURIComponent(liveDecision.operationId)}#interaction-${encodeURIComponent(liveDecision.interactionId)}`
                : "",
        reviewHref,
        reviewKind: liveDecision?.kind === "plan_review" ? "plan" : liveDecision?.kind === "code_review" ? "code" : "",
        continueUrl: "",
        planWorkflowUrl: workflowSessionId
            ? `/api/owner${projectPath}/sessions/${encodeURIComponent(workflowSessionId)}/plan-workflow`
            : `/api/owner${planPath}/workflow`,
        canRun: false,
    };
}
