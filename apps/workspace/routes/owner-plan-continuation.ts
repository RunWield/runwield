/** Plan-scoped continuation entry points, including Plans without a working Session. */

import { executePlanAction, loadPlanActionEvidence, type PlanActionRequest } from "@runwield/workflow/plan-actions";
import { loadRegisteredWorkspaceDetail, runWorkspaceResumeCheck } from "../server/plan-adapter.ts";
import { runOwnerPlanAction } from "../server/owner-plan-actions.ts";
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
        const root = requireOwnerProjectRoot(ctx.state.store, ctx.params.projectId);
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
        const plan = await loadRegisteredWorkspaceDetail(projectId, ctx.state.store.projects, ctx.params.planId);
        if (body.action === "resume_from_hold") {
            const evidence = await loadPlanActionEvidence(root, plan.planId);
            if (evidence.kind !== "success") throw new Error(evidence.message);
            const check = await runWorkspaceResumeCheck(root, plan.attrs);
            if (check.failures.length) return ownerJson({ error: check.failures.join(" "), resumeCheck: check }, 409);
            if (check.warnings.length && body.acceptResumeWarnings !== true) {
                return ownerJson({ error: check.message, requiresConfirmation: true, resumeCheck: check }, 409);
            }
            if (!body.expectedRevision) throw new Error("Plan revision is required. Refresh and try again.");
            const action: PlanActionRequest = {
                planId: plan.planId,
                action: /** @type {const} */ "resume_from_hold",
                expectedRevision: body.expectedRevision,
                expectedStatus: evidence.evidence.status,
                expectedWorktree: evidence.evidence.worktree,
                acceptResumeWarnings: body.acceptResumeWarnings,
            };
            const sessionId =
                ctx.params.runwieldSessionId ||
                (await findAssociatedPlanSessions(ctx.state.store, ctx.params.projectId, plan.planId)).historyId;
            if (sessionId) {
                const result = await runOwnerPlanAction(ctx.state.store, {
                    projectId: ctx.params.projectId,
                    runwieldSessionId: sessionId,
                    deviceId: ctx.state.ownerDevice?.deviceId || null,
                    requestId: body.requestId,
                    requestHash: JSON.stringify({ action }),
                    legacyRequestHash:
                        body.expectedGeneration === undefined
                            ? undefined
                            : JSON.stringify({ action, generation: body.expectedGeneration }),
                    action,
                });
                return ownerJson(result.body, result.status);
            }
            const result = await executePlanAction(root, action);
            return ownerJson({ result }, result.kind === "success" ? 200 : 409);
        }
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
