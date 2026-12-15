/** @module ui/workspace/server/owner-plan-sessions */

import type { OwnerCoordinationStore } from "@runwield/owner-coordination";
import { openPlanStore } from "@runwield/plan-store";
import { openRegisteredWorkspaceProject, readWorkspacePlan } from "./plan-adapter.ts";
import { findPlanAssociatedSessions } from "@runwield/session-runtime/transcript";
import { ownerErrorJson, ownerJson } from "../routes/owner-api.ts";
import { requireOwnerProjectRoot } from "./owner-projects.ts";

interface OwnerRouteState {
    store: OwnerCoordinationStore;
}

interface OwnerRouteContext {
    req: Request;
    params: Record<string, string>;
    state: OwnerRouteState;
}

export async function ownerProjectPlanSessionsApi(ctx: OwnerRouteContext): Promise<Response> {
    try {
        const projectId = ctx.params.projectId;
        const planId = ctx.params.planId;
        const store = ctx.state.store;
        await readWorkspacePlan(openPlanStore(openRegisteredWorkspaceProject(projectId, store.projects)), planId);
        const sessions = await findPlanAssociatedSessions(store, {
            cwd: requireOwnerProjectRoot(store, projectId),
            planId,
        });
        return ownerJson({
            planId,
            sessions: sessions.map(({ transcriptPath: _transcriptPath, ...session }) => session),
        });
    } catch (error) {
        return ownerErrorJson(error, 404);
    }
}
