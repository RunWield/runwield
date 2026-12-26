import type { WorkspacePlanBoardView, WorkspacePlanOperation, WorkspacePlanReviewDecision } from "@runwield/acp/workspace-contract";

export const PLAN_CHANNEL = "desktop:plan:";
const review = ["planId", "sessionId", "operationId", "interactionId"];
export const PLAN_FIELDS = {
    board: ["view"],
    detail: ["planId"],
    saveBody: ["planId", "requestId", "body", "expectedRevision", "expectedBodyHash"],
    resolveSave: ["planId", "requestId"],
    openDraftReview: ["planId", "requestId", "expectedRevision"],
    readReview: review,
    refreshReview: [...review, "afterRequestId"],
    readReviewResource: [...review, "stateRevision", "documentRevision", "memberId", "path", "resourceKind"],
    decideReview: [...review, "requestId", "stateRevision", "documentRevision", "memberId", "decision"],
    reopenReview: ["sessionId", "requestId"],
    resolveDecision: [...review, "requestId"],
} satisfies Record<WorkspacePlanOperation, string[]>;

export interface DesktopPlanRequest {
    projectId: string;
    view?: WorkspacePlanBoardView;
    planId?: string;
    requestId?: string;
    afterRequestId?: string;
    body?: string;
    expectedRevision?: string;
    expectedBodyHash?: string;
    sessionId?: string;
    operationId?: string;
    interactionId?: string;
    stateRevision?: string;
    documentRevision?: string;
    memberId?: string;
    path?: string;
    resourceKind?: "image";
    decision?: WorkspacePlanReviewDecision;
}

export interface DesktopPlanEnvelope extends DesktopPlanRequest {
    connectionId: string;
}

export function validatePlanRequest(operation: WorkspacePlanOperation, payload: DesktopPlanEnvelope, connectionId: string) {
    if (!payload || typeof payload !== "object" || Array.isArray(payload) || !connectionId || payload.connectionId !== connectionId)
        throw new Error("Invalid Plan connection.");
    const keys = PLAN_FIELDS[operation];
    if (Object.keys(payload).some((key) => !["connectionId", "projectId", ...keys].includes(key)))
        throw new Error("Unexpected Plan request field.");
    for (const key of ["projectId", "planId", "requestId", "sessionId", "operationId", "interactionId", "memberId"] as const) {
        if (key !== "projectId" && !keys.includes(key)) continue;
        const value = payload[key];
        if (typeof value !== "string" || !value.trim() || value.length > 128 || value.includes("\0"))
            throw new Error("Invalid Plan request identity.");
    }
    for (const key of ["expectedRevision", "expectedBodyHash", "stateRevision", "documentRevision"] as const) {
        if (keys.includes(key) && (typeof payload[key] !== "string" || !/^[a-f0-9]{64}$/.test(payload[key])))
            throw new Error("Invalid Plan revision.");
    }
    if (payload.afterRequestId !== undefined && (typeof payload.afterRequestId !== "string" || !payload.afterRequestId.trim() || payload.afterRequestId.length > 128))
        throw new Error("Invalid discussion receipt identity.");
    if (operation === "board" && !["active", "closed", "onHold"].includes(payload.view || ""))
        throw new Error("Choose a Plan Board view.");
    if (operation === "saveBody" && (typeof payload.body !== "string" || !payload.body.trim() || payload.body.length > 262144))
        throw new Error("Invalid Plan body.");
    if (operation === "readReviewResource" && (typeof payload.path !== "string" || !payload.path.trim() || payload.path.length > 1024 || payload.path.includes("\0") ||
        (payload.resourceKind !== undefined && payload.resourceKind !== "image")))
        throw new Error("Invalid Plan reference.");
    if (operation === "decideReview") validateDecision(payload.decision);
}

function validateDecision(decision: WorkspacePlanReviewDecision | undefined) {
    if (!decision || typeof decision !== "object" || Array.isArray(decision) ||
        Object.keys(decision).some((key) => !["approved", "approvalAction", "conversationTurn", "feedback", "plan", "deviationReason", "documents"].includes(key)) ||
        (decision.approved !== undefined && typeof decision.approved !== "boolean") ||
        (decision.conversationTurn !== undefined && typeof decision.conversationTurn !== "boolean") ||
        (decision.approvalAction !== undefined && !["save", "run", "decompose"].includes(decision.approvalAction)))
        throw new Error("Invalid review decision.");
    if (decision.documents !== undefined && (!Array.isArray(decision.documents) || decision.documents.length > 100 ||
        decision.documents.some((member) => !member || typeof member !== "object" || Array.isArray(member) ||
            Object.keys(member).some((key) => !["planId", "feedback", "plan"].includes(key)) ||
            typeof member.planId !== "string" || !member.planId.trim() || member.planId.length > 128 ||
            ![member.plan, member.feedback].every(boundedText))))
        throw new Error("Invalid review member decision.");
    if (![decision.plan, decision.feedback, decision.deviationReason].every(boundedText) ||
        new TextEncoder().encode(JSON.stringify(decision)).byteLength > 1024 * 1024)
        throw new Error("Review decision is too large or contains invalid text.");
}

function boundedText(value: string | undefined) {
    return value === undefined || (typeof value === "string" && value.length <= 262144 && !value.includes("\0"));
}
