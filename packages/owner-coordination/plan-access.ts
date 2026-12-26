import { PlanStatuses } from "@runwield/plan-lifecycle";
import type { Plan, PlanStore } from "@runwield/plan-store";
import { readSavedTranscriptSegments } from "@runwield/session-runtime/transcript";
import type { OwnerCoordinationStore } from "./index.ts";
import { sessionBelongsToOwnerProject } from "./owner-projects.ts";

export function draftPlanActionBlocker(plan: Plan) {
    if (plan.archived || plan.state.status !== PlanStatuses.DRAFT || plan.state.completion)
        return "This Plan is no longer an active draft. Refresh its progress.";
    if (plan.state.executionResetPending)
        return "Finish the saved worktree reset before continuing planning or opening review.";
    return null;
}

export async function readWorkspacePlan(store: PlanStore, planId: string) {
    const plan = await store.plans.getById(planId);
    if (plan.archived) throw new Error("Plan not found.");
    return plan;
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

type SessionProjectionStore = Pick<OwnerCoordinationStore, "projects" | "getSessionById" | "readSessionManifest">;
interface SafeSessionSegment {
    ordinal: number;
    kind: string;
    label: string;
    current: boolean;
}
export interface PlanSessionProjection {
    runwieldSessionId: string;
    displayName: string;
    projectionState: "ok" | "degraded";
    segments: SafeSessionSegment[];
}

export async function readPlanSessionProjection(
    store: SessionProjectionStore,
    projectId: string,
    runwieldSessionId: string,
): Promise<PlanSessionProjection | null> {
    if (!runwieldSessionId) return null;
    const session = store.getSessionById(runwieldSessionId);
    if (!session || !sessionBelongsToOwnerProject(store, session, projectId)) throw new Error("Session not found.");
    const identity = { runwieldSessionId, displayName: session.displayName || "Session" };
    try {
        const manifest = store.readSessionManifest(runwieldSessionId, session.projectId);
        if (!manifest) throw new Error("Saved Session metadata is missing.");
        const transcript = await readSavedTranscriptSegments(manifest);
        const segments = transcript.map(({ ordinal, kind, label, current }) => ({ ordinal, kind, label, current }));
        return { ...identity, segments, projectionState: "ok" };
    } catch {
        // An unreadable Session must not hide independently saved Plan progress.
        return { ...identity, segments: [], projectionState: "degraded" };
    }
}

export function draftSessionProjectionBlocker(session: PlanSessionProjection | null) {
    return session?.projectionState === "degraded"
        ? "The saved Session could not be read. Open the Session or refresh Plan progress."
        : null;
}
