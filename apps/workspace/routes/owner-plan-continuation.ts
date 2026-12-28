/** Plan-scoped continuation entry points, including Plans without a working Session. */

import { loadRegisteredWorkspaceDetail } from "../server/plan-adapter.ts";
import { runPlanLifecycleAction } from "../server/owner-plan-actions.ts";
import { findAssociatedPlanSessions } from "../server/owner-plan-progress.ts";
import { requireOwnerProjectRoot } from "../server/owner-projects.ts";
import {
    ownerErrorJson,
    ownerJson,
    type OwnerRouteContext,
    type OwnerSessionState,
    type ProjectPlanParams,
} from "./owner-api.ts";

interface PlanContinuationParams extends ProjectPlanParams {
    runwieldSessionId?: string;
}

type PlanContinuationContext = OwnerRouteContext<OwnerSessionState, PlanContinuationParams>;

type PlanContinuationRequest = {
    requestId: string;
    action: string;
    expectedRevision?: string;
    runwieldSessionId?: string;
    expectedGeneration?: number | null;
    acceptResumeWarnings?: boolean;
};

export async function ownerPlanContinuationApi(ctx: PlanContinuationContext) {
    try {
        const text = await ctx.req.text();
        if (text.length > 65536) throw new Error("Request body is too large.");
        const body = JSON.parse(text) as PlanContinuationRequest;
        if (typeof body.requestId !== "string" || !body.requestId || body.requestId.length > 128) {
            throw new Error("Plan action requestId is required.");
        }
        requireOwnerProjectRoot(ctx.state.store, ctx.params.projectId);
        const projectId = ctx.params.projectId;
        if (body.action === "resume_planning" || body.action === "review_draft") {
            if (
                typeof body.expectedRevision !== "string" ||
                !body.expectedRevision ||
                body.expectedRevision.length > 128
            ) {
                throw new Error("A current Plan revision is required. Refresh the Plan and try again.");
            }
            if (
                body.runwieldSessionId !== undefined &&
                (typeof body.runwieldSessionId !== "string" ||
                    !body.runwieldSessionId ||
                    body.runwieldSessionId.length > 200 ||
                    (ctx.params.runwieldSessionId && ctx.params.runwieldSessionId !== body.runwieldSessionId))
            ) {
                throw new Error("The Session selection is invalid. Refresh the Plan and try again.");
            }
            return ownerJson(
                await ctx.state.sessionContinuation.startSavedDraftAction({
                    requestId: body.requestId,
                    deviceId: ctx.state.ownerDevice?.deviceId || null,
                    projectId,
                    planId: ctx.params.planId,
                    runwieldSessionId: ctx.params.runwieldSessionId || body.runwieldSessionId,
                    expectedRevision: body.expectedRevision,
                    action: body.action,
                }),
                202,
            );
        }
        if (body.action === "resume_from_hold") {
            if (!body.expectedRevision) throw new Error("Plan revision is required. Refresh and try again.");
            const { planId } = ctx.params;
            const runwieldSessionId = ctx.params.runwieldSessionId ||
                (await findAssociatedPlanSessions(ctx.state.store, projectId, planId)).historyId || undefined;
            const response = await runPlanLifecycleAction(ctx.state.store, {
                projectId, planId, runwieldSessionId, requestId: body.requestId,
                deviceId: ctx.state.ownerDevice?.deviceId || null,
                action: body.action, expectedRevision: body.expectedRevision,
                acceptResumeWarnings: typeof body.acceptResumeWarnings === "boolean" ? body.acceptResumeWarnings : undefined,
                browserResume: { expectedGeneration: body.expectedGeneration, planScoped: !ctx.params.runwieldSessionId },
            });
            const { result } = response.body;
            if (result.kind === "resume_blocked" || result.kind === "requires_confirmation") {
                return ownerJson({
                    error: result.message, resumeCheck: result.resumeCheck,
                    ...(result.kind === "requires_confirmation" && { requiresConfirmation: true }),
                }, 409);
            }
            return ownerJson(response.body, response.status);
        }
        const plan = await loadRegisteredWorkspaceDetail(projectId, ctx.state.store.projects, ctx.params.planId);
        if (body.action !== "review_plan") throw new Error("This Plan action is unavailable.");
        const result = await ctx.state.sessionContinuation.startSavedPlanReview({
            requestId: body.requestId,
            action: body.action,
            deviceId: ctx.state.ownerDevice?.deviceId || null,
            projectId: ctx.params.projectId,
            planName: plan.planName,
            planContent: plan.markdown,
            triageMeta: { planId: plan.planId, status: plan.status },
        });
        return ownerJson(result, 202);
    } catch (error) {
        return ownerErrorJson(error, 409);
    }
}
