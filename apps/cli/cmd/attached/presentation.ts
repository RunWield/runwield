import { isBlockingCompatibility } from "@runwield/connect/compatibility";
import type { AttachedCarrierResult } from "@runwield/connect";
import type { AttachedNextAction, AttachedWorkflowView } from "@runwield/workflow/attached-operations";

export function actionId(action: AttachedNextAction, workflow: AttachedWorkflowView): string | null {
    return "actionId" in action ? action.actionId : (workflow.review?.actionId ?? null);
}

function compactAction(action: AttachedNextAction, workflow: AttachedWorkflowView) {
    const identity = actionId(action, workflow);
    const summary = {
        kind: action.kind,
        actionId: identity,
        round: workflow.review?.round ?? null,
        chatPending: "chat" in action && action.chat !== undefined,
        ...(action.dispatch && { dispatch: action.dispatch }),
    };
    if (action.kind === "role_handoff") return { ...summary, role: action.role };
    if (action.kind === "triage" || action.kind === "plan") {
        return {
            ...summary,
            role: action.role,
            contractVersion: action.contractVersion,
            contextAvailable: true,
            instructionsAvailable: true,
            ...(action.kind === "plan" && {
                planningRequired: action.planningRequired,
                projectSetup: action.projectSetup,
                ...(action.planningCwd && { planningCwd: action.planningCwd }),
                ...(action.planPath && { planPath: action.planPath }),
                ...(action.planName && { planName: action.planName }),
                ...(action.planId && { planId: action.planId }),
            }),
        };
    }
    if (action.kind === "implementation") {
        return {
            ...summary,
            planName: action.planName,
            planPath: action.planPath,
            ...(action.planRevision
                ? { planRevision: action.planRevision, documentAccess: action.documentAccess }
                : {}),
            executionCwd: action.executionCwd,
            executionMode: action.executionMode,
            worktreeBranch: action.worktreeBranch,
            disclosure: action.disclosure,
            role: action.role,
            contractVersion: action.contractVersion,
            contextAvailable: true,
            instructionsAvailable: true,
        };
    }
    if (action.kind === "consent") {
        return { ...summary, consentKind: action.consentKind, disclosure: action.disclosure };
    }
    if (action.kind === "review") return { ...summary, planName: action.planName };
    if (action.kind === "plan_ready" || action.kind === "plan_saved" || action.kind === "implemented") {
        return { ...summary, planName: action.planName, guidance: action.guidance };
    }
    if (action.kind === "delivered") {
        return {
            ...summary,
            planName: action.planName,
            guidance: action.guidance,
            completionMode: action.completionMode,
            workRecord: action.workRecord,
        };
    }
    if (action.kind === "return_to_host") return { ...summary, reason: action.reason, message: action.message };
    if (action.kind === "validation_running") {
        return {
            ...summary,
            operationId: action.operationId,
            operation: action.operation,
            startedAt: action.startedAt,
            progress: action.progress,
            guidance: action.guidance,
        };
    }
    if (action.kind === "validation_recovery") {
        return {
            ...summary,
            guidance: action.guidance,
            ...(action.retryWith && { retryWith: action.retryWith }),
            resultKind: action.resultKind,
            recovery: action.recovery,
        };
    }
    if (action.kind === "code_review") return { ...summary, requestAvailable: true };
    if (action.kind !== "validation" && action.kind !== "recorder") return summary;

    const planPath = workflow.plan ? `docs/plans/${workflow.plan.planName}.md` : null;
    const request = action.request;
    if (request.kind === "decision") return { ...summary, requestAvailable: true };
    return {
        ...summary,
        request: {
            kind: request.kind,
            identity: request.identity,
            ...(request.kind === "reviewer" && {
                cwd: request.cwd,
                reviewMode: request.reviewMode,
                requiredScope: request.requiredScope,
                artifacts: {
                    planPath,
                    diffTool: "review_diff",
                    readTool: "get_artifact",
                    names: ["prompt", "execution_report", "repair_report"],
                },
            }),
            ...(request.kind === "repair" && {
                cwd: request.cwd,
                role: request.role,
                repairGeneration: request.repairGeneration,
                artifacts: {
                    planPath,
                    diffTool: "review_diff",
                    readTool: "get_artifact",
                    names: ["prompt", "execution_report", "repair_report"],
                },
            }),
            ...(request.kind === "recorder" && {
                cwd: request.cwd,
                artifacts: {
                    planPath,
                    executionDirectory: request.cwd,
                    readTool: "get_artifact",
                    names: ["prompt", "execution_report", "repair_report"],
                },
            }),
        },
        instructionsAvailable: true,
    };
}

function compactWorkflow(workflow: AttachedWorkflowView) {
    return {
        workflowId: workflow.workflowId,
        originHost: workflow.originHost,
        requestSummary: workflow.requestSummary,
        revision: workflow.revision,
        state: workflow.state,
        plan: workflow.plan,
        ...(workflow.sequence && { sequence: workflow.sequence }),
        ...(workflow.recovery && { recovery: workflow.recovery }),
        nextAction: compactAction(workflow.nextAction, workflow),
        review: workflow.review
            ? {
                  round: workflow.review.round,
                  actionId: workflow.review.actionId,
                  status: workflow.review.status,
                  outcome: workflow.review.outcome?.kind ?? null,
              }
            : null,
    };
}

export function compactStatus(result: AttachedCarrierResult, review: { url: string } | null) {
    const { compatibility, ...quiet } = {
        ...result,
        compatibility: "compatibility" in result ? result.compatibility : undefined,
    };
    const projected = compatibility && isBlockingCompatibility(compatibility) ? { ...quiet, compatibility } : quiet;
    if (!result.workflow) return projected;
    return {
        ok: result.ok,
        operation: "status" as const,
        ...(compatibility && isBlockingCompatibility(compatibility) && { compatibility }),
        ...(!result.ok && { rejection: result.rejection }),
        workflow: compactWorkflow(result.workflow),
        ...(review && { review }),
    };
}

export function compactResult(result: AttachedCarrierResult) {
    const { compatibility, ...quiet } = {
        ...result,
        compatibility: "compatibility" in result ? result.compatibility : undefined,
    };
    const projected = compatibility && isBlockingCompatibility(compatibility) ? { ...quiet, compatibility } : quiet;
    if (!result.workflow) return projected;
    return {
        ...projected,
        workflow: compactWorkflow(result.workflow),
        ...((result.workflow.nextAction.kind === "validation" || result.workflow.nextAction.kind === "recorder") && {
            instructions: undefined,
        }),
    };
}
