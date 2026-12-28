import { RequestError } from "@agentclientprotocol/sdk/unstable";
import { openPlanStore, planRevision, type Plan } from "@runwield/plan-store";
import type { Project } from "@runwield/projects";
import { executionLocation } from "@runwield/workflow/plan-actions";
import { readPlanActionReceipt, runPlanActionWithReceipt } from "@runwield/owner-coordination/plan-action-receipts";
import { isPlanLifecycleAction, runPlanLifecycleAction } from "@runwield/owner-coordination/plan-actions";
import { readWorkspacePlan } from "@runwield/owner-coordination/plan-access";
import { loadPlanProgress } from "@runwield/owner-coordination/plan-progress";
import { openRegisteredWorkspaceProject, sessionBelongsToOwnerProject } from "@runwield/owner-coordination/projects";
import type { SessionContinuationService } from "@runwield/owner-coordination/session-continuation";
import {
    isWorkflowText,
    validateWorkflowFields,
    type WorkspaceWorkflowActionResult,
    type WorkspaceWorkflowDecision,
    type WorkspaceWorkflowOperation,
    type WorkspaceWorkflowRefusal,
    type WorkspaceWorkflowRefusalCode,
    type WorkspaceWorkflowRequests,
} from "./workspace-contract.ts";
import { parseWorkspaceRequest, type WorkspaceProjectConnection } from "./workspace-projects.ts";
import type { WorkspaceSessionConnection } from "./workspace-sessions.ts";

function refusal(code: WorkspaceWorkflowRefusalCode, message: string): WorkspaceWorkflowRefusal {
    return { kind: "refused", code, message };
}

function fail(code: WorkspaceWorkflowRefusalCode, message: string): never {
    throw new RequestError(code === "invalid_params" ? -32602 : -32002, message, { code });
}

function coreRefusal(error: Error) {
    const message = error.message;
    if (
        error.name === "PlanInUse" ||
        /Plan lock lost|Plan .* (is in use|locked)|another writer|takeover (was )?declined/i.test(message)
    )
        return refusal("writer_conflict", "Another writer is working on this Plan.");
    if (/request id was reused/i.test(message)) return refusal("receipt_conflict", message);
    if (/saved draft changed|Plan changed|displayed Plan revision/i.test(message))
        return refusal("stale_revision", "The Plan changed. Refresh before continuing.");
    if (
        /not working on this Plan|Session changed Plans|Session is busy|work in progress|action starting/i.test(message)
    )
        return refusal("session_conflict", "The working Session is no longer available for this action.");
    if (/saved worktree.*(unavailable|missing)|saved review baseline/i.test(message))
        return refusal("worktree_missing", "The saved worktree is unavailable. Recover it before continuing.");
    if (message === "Session connection is draining.") return refusal("action_unavailable", message);
    if (message === "Plan not found." || message.startsWith("Document not found:"))
        return refusal("plan_not_found", "The saved Plan was not found.");
    return null;
}

function decisionResult(planId: string, decision: WorkspaceWorkflowDecision): WorkspaceWorkflowActionResult {
    const { kind, sessionId, operationId, interactionId } = decision;
    return kind === "plan_review"
        ? { kind: "review", planId, sessionId, operationId, interactionId }
        : { kind: "session", sessionId, operationId, decision };
}

/** Workflow actions use the same continuation owner as live Session and Plan review requests. */
export class WorkspaceWorkflowConnection {
    constructor(
        private readonly projects: WorkspaceProjectConnection,
        private readonly sessions: WorkspaceSessionConnection,
    ) {}

    async dispatch(operation: WorkspaceWorkflowOperation, json: string) {
        if (!this.projects.workflowNegotiated)
            return fail("workflow_not_negotiated", "Workflow version 1 is required.");
        if (operation === "act") this.sessions.assertAcceptingWork();
        if (Buffer.byteLength(json) > 16 * 1024) return fail("invalid_params", "Workflow request is too large.");
        const wire = parseWorkspaceRequest(json);
        const binding = wire.context;
        if (
            !binding ||
            typeof binding !== "object" ||
            Array.isArray(binding) ||
            Object.keys(binding).some((key) => !["connectionId", "projectId", "canonicalRoot"].includes(key)) ||
            !isWorkflowText(binding.connectionId, 128) ||
            !isWorkflowText(binding.projectId, 128) ||
            !isWorkflowText(binding.canonicalRoot, 4096) ||
            !validateWorkflowFields(operation, wire, ["context"])
        ) {
            return fail("invalid_params", "Invalid workflow request.");
        }
        let context;
        try {
            context = this.projects.admitPlanContext({
                connectionId: binding.connectionId,
                projectId: binding.projectId,
                canonicalRoot: binding.canonicalRoot,
            });
        } catch (error) {
            if (!(error instanceof RequestError)) throw error;
            return fail("wrong_context", "Open the current Project before using its Plan workflow.");
        }
        const input: WorkspaceWorkflowRequests[typeof operation] = JSON.parse(json);
        const { planId, sessionId } = input;
        const { projectId } = context;
        const service = this.sessions.continuationOwner();
        const { store } = service;
        if (sessionId) {
            const session = store.getSessionById(sessionId);
            if (
                !session ||
                !sessionBelongsToOwnerProject(store, session, projectId) ||
                !store.listSessionPlanAssociations(sessionId, projectId).some((entry) => entry.planId === planId)
            ) {
                return fail("wrong_context", "The selected Session does not belong to this Plan and Project.");
            }
        }
        const project = openRegisteredWorkspaceProject(projectId, store.projects);
        const owner = { store, sessionContinuation: service };
        try {
            if (operation === "progress")
                return await loadPlanProgress(owner, { projectId, planId, runwieldSessionId: sessionId });
            if (operation === "resolveAction") {
                const request: WorkspaceWorkflowRequests["resolveAction"] = JSON.parse(json);
                return await readPlanActionReceipt<WorkspaceWorkflowActionResult>(project, "workflow", request);
            }
            const request: WorkspaceWorkflowRequests["act"] = JSON.parse(json);
            // Use the user's selection and displayed revision, not the Session or revision found after a retry.
            const fingerprint = JSON.stringify([
                request.sessionId,
                request.action,
                request.expectedRevision,
                request.holdReason,
                request.acceptResumeWarnings,
                request.userVerificationNote,
                request.closedWithoutVerificationReason,
            ]);
            // Core must wait for receipt settlement, including actions that have not opened a Session.
            const receipt = await service.runBackgroundOperation(() =>
                runPlanActionWithReceipt(project, "workflow", request, fingerprint, () =>
                    this.act(project, service, request),
                ),
            );
            if (receipt.kind === "recorded") return receipt.result;
            if (receipt.kind === "receipt_conflict")
                return refusal("receipt_conflict", "Workflow request ID was reused with different input.");
            return { kind: "unknown" as const };
        } catch (error) {
            if (error instanceof RequestError) throw error;
            const refused = error instanceof Error ? coreRefusal(error) : null;
            if (operation === "act") return refused ?? { kind: "unknown" as const };
            return fail(
                refused?.code ?? "plan_unavailable",
                refused?.message ?? "Plan progress is unavailable. Refresh to try again.",
            );
        }
    }

    private async act(
        project: Project,
        service: SessionContinuationService,
        request: WorkspaceWorkflowRequests["act"],
    ): Promise<WorkspaceWorkflowActionResult> {
        const {
            planId,
            sessionId,
            action,
            expectedRevision,
            requestId,
            context: { projectId },
        } = request;
        const owner = { store: service.store, sessionContinuation: service };
        const progress = () => loadPlanProgress(owner, { projectId, planId, runwieldSessionId: sessionId });
        try {
            service.assertAcceptingWork();
            const current = await progress();
            service.assertAcceptingWork();
            const draft = action === "resume_planning" || action === "review_draft";
            if (current.liveDecision && (draft || !isPlanLifecycleAction(action)))
                return decisionResult(planId, current.liveDecision);
            if (expectedRevision !== current.expectedRevision)
                return refusal("stale_revision", "The Plan changed. Refresh before continuing.");
            if (sessionId && current.workingSessionId !== sessionId)
                return refusal("session_conflict", "The selected Session no longer works on this Plan.");
            if (isPlanLifecycleAction(action)) {
                const allowed = {
                    put_on_hold: current.lifecycle.canPutOnHold,
                    resume_from_hold: current.lifecycle.canResumeFromHold,
                    user_verify: current.lifecycle.canUserVerify,
                    close_without_verification: current.lifecycle.canCloseWithoutVerification,
                };
                if (!allowed[action])
                    return refusal("action_unavailable", "This action is not available for the current Plan status.");
                const response = await runPlanLifecycleAction(service.store, {
                    ...request,
                    projectId,
                    action,
                    runwieldSessionId: sessionId,
                });
                const { result } = response.body;
                switch (result.kind) {
                    case "success":
                        return { kind: "progress", progress: await progress() };
                    case "requires_confirmation":
                        return {
                            kind: result.kind,
                            code: result.kind,
                            warnings: result.resumeCheck.warnings,
                            message: result.message,
                        };
                    case "refresh_required":
                        return refusal("stale_revision", result.message);
                    case "activation_unavailable":
                        return refusal("writer_conflict", result.message);
                    case "resume_blocked":
                        return coreRefusal(new Error(result.message)) ?? refusal("action_unavailable", result.message);
                    case "recovery_required":
                    case "unknown":
                        return { kind: "unknown" };
                    case "invalid_action":
                    case "receipt_conflict":
                        return coreRefusal(new Error(result.message)) ?? refusal("action_unavailable", result.message);
                }
            }
            if (current.sessionState === "active") {
                return action === "review_plan"
                    ? refusal(
                          "review_pending",
                          "The working Session has not reached a Plan review. Open the Session for progress.",
                      )
                    : refusal("session_conflict", "This Plan already has work in progress.");
            }
            const plan = await readWorkspacePlan(openPlanStore(project), planId);
            if (planRevision(plan) !== expectedRevision)
                return refusal("stale_revision", "The Plan changed. Refresh before continuing.");
            if (draft) {
                if (!current.draftActions)
                    return refusal("action_unavailable", current.draftBlocker ?? "This Plan is not an active draft.");
                const started = await service.startSavedDraftAction({
                    projectId,
                    planId,
                    runwieldSessionId: sessionId,
                    action,
                    expectedRevision,
                    requestId,
                    waitForWriterDecision: true,
                });
                return this.destination(service, projectId, planId, started.operationId);
            }
            return await this.handoff(
                project,
                service,
                request,
                current.workingSessionId,
                current.nextAction?.kind,
                plan,
            );
        } catch (error) {
            const refused = error instanceof Error ? coreRefusal(error) : null;
            if (refused) return refused;
            // A failure without settled Core evidence does not authorize a retry.
            return { kind: "unknown" };
        }
    }

    private async handoff(
        project: Project,
        service: SessionContinuationService,
        request: WorkspaceWorkflowRequests["act"],
        sessionId: string | undefined,
        nextAction: string | undefined,
        plan: Plan,
    ): Promise<WorkspaceWorkflowActionResult> {
        const {
            action,
            requestId,
            expectedRevision,
            context: { projectId },
        } = request;
        if ((action === "resume" || action === "recover") && !sessionId)
            return refusal("session_conflict", "No working Session is available for this Plan.");
        if (nextAction !== action && !(nextAction === "recover" && action === "resume"))
            return refusal("action_unavailable", "This action is not available for the current Plan status.");
        if (action !== "review_plan" && plan.state.execution?.mode === "worktree")
            await executionLocation(project, plan);
        const options = {
            projectId,
            requestId,
            action,
            expectedRevision,
            planName: plan.name,
            planContent: plan.body,
            triageMeta: { planId: plan.id, status: plan.state.status },
        };
        const started = sessionId
            ? await service.startPlanWorkflowHandoff({ ...options, runwieldSessionId: sessionId })
            : await service.startSavedPlanReview(options);
        return this.destination(service, projectId, plan.id, started.operationId, sessionId);
    }

    private destination(
        service: SessionContinuationService,
        projectId: string,
        planId: string,
        operationId: string,
        fallbackSessionId?: string,
    ): WorkspaceWorkflowActionResult {
        const review = service.activeIntegratedPlanReview(projectId, planId);
        if (review?.operationId === operationId) return { kind: "review", ...review };
        const operation = service.getOperation(operationId);
        const sessionId = operation.runwieldSessionId ?? fallbackSessionId;
        return sessionId ? { kind: "session", sessionId, operationId } : { kind: "unknown" };
    }
}
