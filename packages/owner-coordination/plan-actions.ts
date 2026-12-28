import { createHash } from "node:crypto";
import { PlanStatuses } from "@runwield/plan-lifecycle";
import type { OwnerCoordinationStore } from "./index.ts";
import { readPlanActionReceipt, runPlanActionWithReceipt } from "./plan-action-receipts.ts";

import type { JsonRecord } from "@runwield/parsing/jsonc";
import {
    openRegisteredWorkspaceProject,
    openWorkspaceProject,
    requireOwnerProjectRoot,
    sessionBelongsToOwnerProject,
} from "./owner-projects.ts";
import {
    checkPlanResume,
    executePlanAction,
    loadPlanActionEvidence,
    validatePlanActionRequest,
    type PlanActionRequest,
    type PlanActionResult,
} from "@runwield/workflow/plan-actions";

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
        result: PlanLifecycleResult;
    };
};

export type ResumeCheck = Awaited<ReturnType<typeof checkPlanResume>>;

export function runWorkspaceResumeCheck(cwd: string, attrs: { planId?: string }) {
    if (!attrs.planId) throw new Error("A Plan ID is required for the Resume Check.");
    return checkPlanResume(openWorkspaceProject(cwd), attrs.planId);
}

type LifecyclePlanAction = "put_on_hold" | "resume_from_hold" | "user_verify" | "close_without_verification";

export function isPlanLifecycleAction(action?: string): action is LifecyclePlanAction {
    return (
        action === "put_on_hold" ||
        action === "resume_from_hold" ||
        action === "user_verify" ||
        action === "close_without_verification"
    );
}

export type PlanLifecycleResult =
    | PlanActionResult
    | { kind: "requires_confirmation" | "resume_blocked"; message: string; resumeCheck: ResumeCheck }
    | { kind: "unknown" | "receipt_conflict"; message: string };

interface PlanLifecycleActionRequest {
    projectId: string;
    planId: string;
    requestId: string;
    runwieldSessionId?: string;
    deviceId?: string | null;
    action: LifecyclePlanAction;
    expectedRevision: string;
    holdReason?: string;
    closedWithoutVerificationReason?: string;
    userVerificationNote?: string;
    acceptResumeWarnings?: boolean;
    evidence?: Pick<PlanActionRequest, "expectedStatus" | "expectedWorktree">;
    requestHash?: string;
    legacyRequestHash?: string;
    browserResume?: { expectedGeneration?: number | null; planScoped: boolean };
}

function httpStatusForResult(result: PlanLifecycleResult): number {
    if (result.kind === "success") return 200;
    if (
        result.kind === "refresh_required" ||
        result.kind === "requires_confirmation" ||
        result.kind === "resume_blocked" ||
        result.kind === "unknown" ||
        result.kind === "receipt_conflict"
    )
        return 409;
    if (result.kind === "recovery_required") return 409;
    return 400;
}

function receiptRecoveryRequired(message: string): PlanActionResult {
    return { kind: "recovery_required", message, entryIds: [] };
}

function planActionReceiptBody(result: PlanLifecycleResult): JsonRecord {
    if ("evidence" in result) {
        return { result: { ...result, evidence: { ...result.evidence, worktree: { ...result.evidence.worktree } } } };
    }
    return { result: { ...result } };
}

type StoredPlanActionReceipt = { resultHttpStatus?: number | null; resultBody?: JsonRecord | null };

function completedResultFromReceipt(receipt: StoredPlanActionReceipt): OwnerPlanActionHttpResult | null {
    if (!receipt.resultHttpStatus || !receipt.resultBody?.result) return null;
    return { status: receipt.resultHttpStatus, body: { result: receipt.resultBody.result as PlanLifecycleResult } };
}

async function runSessionPlanAction(
    store: OwnerCoordinationStore,
    request: Omit<OwnerPlanActionServiceRequest, "action">,
    run: (root: string) => Promise<PlanLifecycleResult>,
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
        const result = await run(root);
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

export function runOwnerPlanAction(store: OwnerCoordinationStore, request: OwnerPlanActionServiceRequest) {
    return runSessionPlanAction(store, request, (root) => executePlanAction(root, request.action));
}

function planReceiptResponse(receipt: { kind: "recorded"; result: PlanLifecycleResult } | { kind: "unknown" | "receipt_conflict" }) {
    const result: PlanLifecycleResult =
        receipt.kind === "recorded"
            ? receipt.result
            : {
                  kind: receipt.kind,
                  message:
                      receipt.kind === "unknown"
                          ? "Previous Plan action result is unavailable. Refresh before continuing."
                          : "Plan action request ID was reused with different input.",
              };
    return { status: result.kind === "success" ? 200 : 409, body: { result } };
}

export async function runPlanLifecycleAction(store: OwnerCoordinationStore, request: PlanLifecycleActionRequest) {
    const { projectId, planId, requestId, action, runwieldSessionId, expectedRevision } = request;
    const project = openRegisteredWorkspaceProject(projectId, store.projects);
    const input = {
        planId,
        action,
        expectedRevision,
        holdReason: request.holdReason,
        userVerificationNote: request.userVerificationNote,
        closedWithoutVerificationReason: request.closedWithoutVerificationReason,
        acceptResumeWarnings: request.acceptResumeWarnings,
    };
    const execute = async (root: string): Promise<PlanLifecycleResult> => {
        if (request.evidence) {
            const error = validatePlanActionRequest({
                ...input,
                expectedStatus: request.evidence.expectedStatus,
                expectedWorktree: request.evidence.expectedWorktree,
            });
            if (error) return { kind: "invalid_action", message: error };
        }
        const observed = await loadPlanActionEvidence(root, planId);
        if (observed.kind !== "success") return observed;
        const evidence = observed.evidence;
        if (evidence.revision !== expectedRevision)
            return { kind: "refresh_required", message: "Plan changed. Refresh the Plan before continuing.", evidence };
        if (action === "resume_from_hold") {
            const resumeCheck = await runWorkspaceResumeCheck(root, { planId });
            if (!resumeCheck.ok)
                return { kind: "resume_blocked", message: resumeCheck.failures.join(" "), resumeCheck };
            if (resumeCheck.warnings.length && request.acceptResumeWarnings !== true)
                return { kind: "requires_confirmation", message: resumeCheck.message, resumeCheck };
        }
        return executePlanAction(root, {
            ...input,
            expectedStatus: request.evidence?.expectedStatus ?? evidence.status,
            expectedWorktree: request.evidence?.expectedWorktree ?? evidence.worktree,
        });
    };
    const fingerprint = JSON.stringify(input);
    if (runwieldSessionId) {
        if (request.browserResume?.planScoped) {
            // A newly associated Session must not change the identity of an earlier Plan request.
            const prior = await readPlanActionReceipt<PlanLifecycleResult>(
                project, "lifecycle", { planId, requestId }, fingerprint,
            );
            if (prior.kind !== "missing") return planReceiptResponse(prior);
        }
        let requestHash = request.requestHash ?? createHash("sha256").update(fingerprint).digest("hex");
        let legacyRequestHash = request.legacyRequestHash;
        if (request.browserResume) {
            const observed = await loadPlanActionEvidence(project.root, planId);
            if (observed.kind === "success") {
                const oldAction = {
                    planId,
                    action,
                    expectedRevision,
                    expectedStatus: PlanStatuses.ON_HOLD,
                    expectedWorktree: observed.evidence.worktree,
                    acceptResumeWarnings: request.acceptResumeWarnings,
                };
                const exact = JSON.stringify({ action: oldAction });
                const old = store.readOperationReceiptByRequest({
                    projectId,
                    runwieldSessionId,
                    requestId,
                    deviceId: request.deviceId,
                });
                if (
                    old?.requestHash === exact ||
                    old?.requestHash ===
                        JSON.stringify({ action: oldAction, generation: request.browserResume.expectedGeneration })
                ) {
                    requestHash = exact;
                    legacyRequestHash = JSON.stringify({
                        action: oldAction,
                        generation: request.browserResume.expectedGeneration,
                    });
                }
            }
        }
        return runSessionPlanAction(
            store,
            {
                projectId,
                runwieldSessionId,
                requestId,
                requestHash,
                legacyRequestHash,
                deviceId: request.deviceId ?? null,
            },
            execute,
        );
    }
    const receipt = await runPlanActionWithReceipt(
        project,
        "lifecycle",
        { planId, requestId },
        fingerprint,
        () => execute(project.root),
    );
    return planReceiptResponse(receipt);
}
