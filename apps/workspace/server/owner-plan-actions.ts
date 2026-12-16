/** Owner Workspace backend Plan action service. */

import type { JsonRecord } from "@runwield/parsing/jsonc";
import { requireOwnerProjectRoot, sessionBelongsToOwnerProject } from "./owner-projects.ts";
import { executePlanAction, type PlanActionRequest, type PlanActionResult } from "@runwield/workflow/plan-actions";

export type OwnerPlanActionServiceRequest = {
    projectId: string;
    runwieldSessionId: string;
    deviceId: string | null;
    requestId: string;
    requestHash: string;
    legacyRequestHash?: string;
    action: PlanActionRequest;
};

export type OwnerPlanActionHttpResult = {
    status: number;
    body: {
        result: PlanActionResult;
    };
};

type OwnerCoordinationStore = import("@runwield/owner-coordination").OwnerCoordinationStore;

function httpStatusForResult(result: PlanActionResult): number {
    if (result.kind === "success") return 200;
    if (result.kind === "refresh_required") return 409;
    if (result.kind === "recovery_required") return 409;
    return 400;
}

function receiptRecoveryRequired(message: string): PlanActionResult {
    return { kind: "recovery_required", message, entryIds: [] };
}

function planActionReceiptBody(result: PlanActionResult): JsonRecord {
    if ("evidence" in result) {
        return { result: { ...result, evidence: { ...result.evidence, worktree: { ...result.evidence.worktree } } } };
    }
    return { result: { ...result } };
}

type StoredPlanActionReceipt = { resultHttpStatus?: number | null; resultBody?: JsonRecord | null };

function completedResultFromReceipt(receipt: StoredPlanActionReceipt): OwnerPlanActionHttpResult | null {
    if (!receipt.resultHttpStatus || !receipt.resultBody?.result) return null;
    return { status: receipt.resultHttpStatus, body: { result: receipt.resultBody.result as PlanActionResult } };
}

export async function runOwnerPlanAction(
    store: OwnerCoordinationStore,
    request: OwnerPlanActionServiceRequest,
): Promise<OwnerPlanActionHttpResult> {
    const session = store.getSessionById(request.runwieldSessionId);
    if (!session || !sessionBelongsToOwnerProject(store, session, request.projectId)) {
        return { status: 404, body: { result: { kind: "invalid_action", message: "Session not found for Project." } } };
    }
    const root = requireOwnerProjectRoot(store, request.projectId);
    let receipt: ReturnType<OwnerCoordinationStore["createOrGetOperationReceipt"]>;
    try {
        receipt = store.createOrGetOperationReceipt({
            deviceId: request.deviceId,
            requestId: request.requestId,
            requestHash: request.requestHash,
            legacyRequestHash: request.legacyRequestHash,
            runwieldSessionId: request.runwieldSessionId,
            projectId: request.projectId,
            kind: "plan_action",
        });
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (message.includes("request id was reused with different input")) {
            return {
                status: 409,
                body: {
                    result: {
                        kind: "invalid_action",
                        message: "Plan action request ID was reused with different input.",
                    },
                },
            };
        }
        throw error;
    }
    if (!receipt.operationId) throw new Error("Plan action receipt was not created.");
    if (receipt.status === "completed") {
        const stored = completedResultFromReceipt(receipt);
        if (stored) return stored;
        const result = receiptRecoveryRequired("Previous Plan action result is unavailable; recover before retrying.");
        return { status: 409, body: { result } };
    }
    if (!receipt.wasCreated || receipt.status !== "accepted") {
        const result = receiptRecoveryRequired("Plan action request has no completed result; recover before retrying.");
        return { status: 409, body: { result } };
    }
    store.updateOperationReceipt(receipt.operationId, { status: "running" });
    try {
        const result = await executePlanAction(root, request.action);
        const status = httpStatusForResult(result);
        store.updateOperationReceipt(receipt.operationId, {
            status: "completed",
            resultHttpStatus: status,
            resultBody: planActionReceiptBody(result),
        });
        return { status, body: { result } };
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const result: PlanActionResult = { kind: "invalid_action", message: "Owner Workspace Plan action failed." };
        store.updateOperationReceipt(receipt.operationId, {
            status: "failed",
            resultHttpStatus: 500,
            resultBody: planActionReceiptBody(result),
            errorCode: "plan_action_failed",
            errorMessage: message,
        });
        return { status: 500, body: { result } };
    }
}
