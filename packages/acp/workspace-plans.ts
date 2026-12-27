import { realpath, stat } from "node:fs/promises";
import { isAbsolute, relative, resolve } from "node:path";
import { mimeTypeForImagePath } from "@runwield/resources/image-formats";
import { isPathInside, readContainedFileBytes } from "@runwield/resources/fs";
import { parseCodePath } from "@plannotator/core/code-file";
import { extractCandidateCodePaths } from "@plannotator/core/extract-code-paths";
import { RequestError } from "@agentclientprotocol/sdk/unstable";
import { openOwnerCoordinationStore } from "@runwield/owner-coordination";
import { findAssociatedPlanSessions, readPlanSessionProjection } from "@runwield/owner-coordination/plan-access";
import { loadProjectWorkspaceBoard, loadProjectWorkspaceDetail } from "@runwield/owner-coordination/plan-presentation";
import {
    PlanBodyReceiptConflict,
    readPlanBodySaveResult,
    saveWorkspacePlanWithReceipt,
} from "@runwield/owner-coordination/plan-save-receipts";
import { openRegisteredWorkspaceProject } from "@runwield/owner-coordination/projects";
import { displayedPlanImagePaths } from "@runwield/browser-review/plan-resource-references";
import { collectArtifactConversationReply } from "@runwield/browser-review/react/artifact-conversation";
import type { WorkspaceJson, WorkspacePlanOperation, WorkspaceProjectContext, WorkspaceJsonRecord } from "./workspace-contract.ts";
import { parseWorkspaceRequest, type WorkspaceProjectConnection } from "./workspace-projects.ts";
import type { WorkspaceSessionConnection } from "./workspace-sessions.ts";

const MAX_REQUEST_BYTES = 2 * 1024 * 1024;
const MAX_BODY_BYTES = 256 * 1024;
const MAX_RESULT_BYTES = 4 * 1024 * 1024;
const reviewKeys = ["context", "planId", "sessionId", "operationId", "interactionId"];
const requestKeys = {
    board: ["context", "view"],
    detail: ["context", "planId"],
    saveBody: ["context", "planId", "requestId", "body", "expectedRevision", "expectedBodyHash"],
    resolveSave: ["context", "planId", "requestId"],
    openDraftReview: ["context", "planId", "requestId", "expectedRevision"],
    readReview: reviewKeys,
    refreshReview: [...reviewKeys, "afterRequestId"],
    readReviewResource: [...reviewKeys, "stateRevision", "documentRevision", "memberId", "path", "resourceKind"],
    decideReview: [...reviewKeys, "requestId", "stateRevision", "documentRevision", "memberId", "decision"],
    reopenReview: ["context", "sessionId", "requestId"],
    resolveDecision: [...reviewKeys, "requestId"],
} satisfies Record<WorkspacePlanOperation, string[]>;

type WorkspacePlanError =
    | "invalid_params"
    | "plans_not_negotiated"
    | "plan_not_found"
    | "plan_unavailable"
    | "receipt_conflict"
    | "stale_revision"
    | "wrong_review_context"
    | "writer_conflict"
    | "review_unavailable"
    | "review_pending";

function refuse(code: WorkspacePlanError, message: string): never {
    throw new RequestError(code === "invalid_params" ? -32602 : -32002, message, { code });
}

function exact(value: WorkspaceJson | undefined, keys: string[]) {
    if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).some((key) => !keys.includes(key)))
        return refuse("invalid_params", "Unexpected Plan request fields.");
    return value;
}

function required(value: WorkspaceJson | undefined, bytes = 128) {
    if (typeof value !== "string" || !value.trim() || value.includes("\0") || Buffer.byteLength(value) > bytes)
        return refuse("invalid_params", "Invalid Plan request value.");
    return value;
}

function digest(value: WorkspaceJson | undefined) {
    const text = required(value, 64);
    if (!/^[a-f0-9]{64}$/.test(text)) return refuse("invalid_params", "Invalid Plan revision or body hash.");
    return text;
}

function bounded<Value>(value: Value): Value {
    if (Buffer.byteLength(JSON.stringify(value)) > MAX_RESULT_BYTES)
        return refuse("plan_unavailable", "The saved Plan view exceeds the transfer limit.");
    return value;
}

/** An opt-in Project read or mutation, independent of the selected desktop Session. */
export class WorkspacePlanConnection {
    constructor(
        private readonly projects: WorkspaceProjectConnection,
        private readonly sessions: WorkspaceSessionConnection,
    ) {}

    async dispatch(operation: WorkspacePlanOperation, json: string) {
        if (!this.projects.plansNegotiated) return refuse("plans_not_negotiated", "Plans version 1 is required.");
        if (Buffer.byteLength(json) > MAX_REQUEST_BYTES) return refuse("invalid_params", "Plan request is too large.");
        const request = exact(parseWorkspaceRequest(json), requestKeys[operation]);
        const binding = exact(request.context, ["connectionId", "projectId", "canonicalRoot"]);
        const context = this.projects.admitPlanContext({
            connectionId: required(binding.connectionId),
            projectId: required(binding.projectId),
            canonicalRoot: required(binding.canonicalRoot, 4096),
        }, request.sessionId === undefined ? undefined : required(request.sessionId));
        const { projectId } = context;
        const store = openOwnerCoordinationStore();
        try {
            if (operation !== "board" && operation !== "detail" && operation !== "saveBody" && operation !== "resolveSave")
                return await this.review(operation, context, request);
            const project = openRegisteredWorkspaceProject(projectId, store.projects);
            if (operation === "board") {
                const view = request.view;
                if (view !== "active" && view !== "closed" && view !== "onHold")
                    return refuse("invalid_params", "Choose a Plan Board view.");
                const { screens, diagnostics } = await loadProjectWorkspaceBoard(project, true);
                const { path: _path, ...board } = screens[view];
                return bounded({ projectId, view, board, diagnostics });
            }
            const planId = required(request.planId);
            if (operation === "detail") {
                const plan = await loadProjectWorkspaceDetail(project, planId, {}, "all");
                const { currentId, historyId } = await findAssociatedPlanSessions(store, projectId, planId);
                const sessions = await Promise.all(
                    [...new Set([currentId, historyId])].filter(Boolean).map(async (id) => {
                        const session = await readPlanSessionProjection(store, projectId, id);
                        return session && { ...session, current: id === currentId };
                    }),
                );
                return bounded({
                    projectId,
                    plan,
                    sessions: sessions.filter((entry) => entry !== null),
                    review: this.sessions.continuationOwner().activeIntegratedPlanReview(projectId, planId),
                });
            }
            const requestId = required(request.requestId);
            if (operation === "resolveSave") return await readPlanBodySaveResult(project, planId, requestId);
            return await saveWorkspacePlanWithReceipt(project, {
                planId,
                requestId,
                body: required(request.body, MAX_BODY_BYTES),
                expectedRevision: digest(request.expectedRevision),
                expectedBodyHash: digest(request.expectedBodyHash),
            });
        } catch (error) {
            if (error instanceof RequestError) throw error;
            if (error instanceof PlanBodyReceiptConflict) return refuse("receipt_conflict", error.message);
            const message = error instanceof Error ? error.message : "";
            if (message.startsWith("Operation request id was reused")) return refuse("receipt_conflict", message);
            if (message.startsWith("The displayed Plan revision changed") || message.startsWith("The saved draft changed"))
                return refuse("stale_revision", message);
            if (message.startsWith("Interaction Session does not match") || message.startsWith("The selected Plan"))
                return refuse("wrong_review_context", message);
            if (message.startsWith("Live Workspace interaction is not available") || message.startsWith("Live review source is missing"))
                return refuse("review_unavailable", "This Plan review is no longer waiting. Reopen the review to try again.");
            if (error instanceof Error && (error.name === "PlanInUse" || message === "Plan lock lost" || message === "Plan review writer is unavailable."))
                return refuse("writer_conflict", "Another Session is working on this Plan.");
            if (error instanceof Error && (error.message === "Plan not found." || error.message.startsWith("Document not found:")))
                return refuse("plan_not_found", "The saved Plan was not found.");
            return refuse("plan_unavailable", "The saved Plan request could not be completed. Refresh for current evidence.");
        } finally {
            store.close();
        }
    }

    private async review(
        operation: Exclude<WorkspacePlanOperation, "board" | "detail" | "saveBody" | "resolveSave">,
        context: WorkspaceProjectContext,
        request: WorkspaceJsonRecord,
    ) {
        const owner = this.sessions.continuationOwner();
        const { projectId } = context;
        if (operation === "openDraftReview") {
            const planId = required(request.planId);
            const expectedRevision = digest(request.expectedRevision);
            const requestId = required(request.requestId);
            const live = owner.activeIntegratedPlanReview(projectId, planId);
            if (live) {
                const project = openRegisteredWorkspaceProject(projectId, owner.store.projects);
                const { revision } = await loadProjectWorkspaceDetail(project, planId, {}, "all");
                if (revision !== expectedRevision) return refuse("stale_revision", "The saved Plan changed. Refresh to review it.");
                return { kind: "review", ...live };
            }
            const { operationId } = await owner.startSavedDraftAction({ projectId, planId, expectedRevision, requestId, action: "review_draft" });
            const started = owner.getOperation(operationId);
            const opened = owner.activeIntegratedPlanReview(projectId, planId);
            if (opened?.operationId === operationId) return { kind: "review", ...opened };
            if (started.runwieldSessionId && started.liveInteraction)
                return { kind: "session", operationId, sessionId: started.runwieldSessionId };
            return refuse("review_unavailable", "The Plan review is no longer waiting.");
        }
        const runwieldSessionId = required(request.sessionId);
        if (operation === "reopenReview") {
            const requestId = required(request.requestId);
            const live = await owner.liveSession(projectId, runwieldSessionId);
            const planId = live.operation?.liveInteraction?.request.planReview?.planId;
            if (planId && live.operation?.liveInteraction)
                return { kind: "review", planId, operationId: live.operation.operationId, sessionId: runwieldSessionId,
                    interactionId: live.operation.liveInteraction.interactionId };
            const result = await owner.startPlanReview({ projectId, runwieldSessionId, requestId });
            if (!result.operationId) return refuse("review_unavailable", "This Session has no eligible saved Plan review.");
            const operationId = result.operationId;
            const waiting = Promise.withResolvers<{ kind: "review"; planId: string; operationId: string; interactionId: string; sessionId: string } | null>();
            const unsubscribe = owner.subscribeOperation(operationId, (operation) => {
                const interaction = operation.liveInteraction;
                const planId = interaction?.request.planReview?.planId;
                if (planId && interaction && operation.runwieldSessionId === runwieldSessionId)
                    waiting.resolve({ kind: "review", planId, operationId, interactionId: interaction.interactionId, sessionId: runwieldSessionId });
                else if (interaction || operation.status !== "running") waiting.resolve(null);
            });
            const deadline = setTimeout(() => waiting.resolve(null), 2000);
            try {
                const reopened = await waiting.promise;
                if (reopened) return reopened;
                if (owner.getOperation(operationId).status === "running")
                    return { kind: "session", operationId, sessionId: runwieldSessionId };
                return refuse("review_unavailable", "This Session has no eligible saved Plan review.");
            } finally {
                clearTimeout(deadline);
                unsubscribe();
            }
        }
        const address = {
            projectId,
            runwieldSessionId,
            planId: required(request.planId),
            operationId: required(request.operationId),
            interactionId: required(request.interactionId),
        };
        if (operation === "readReview" || operation === "refreshReview") {
            const afterRequestId = request.afterRequestId === undefined ? undefined : required(request.afterRequestId);
            const next = afterRequestId ? await this.readNextRound(address, afterRequestId) : null;
            const live = next ? next.live : operation === "refreshReview"
                ? await owner.refreshIntegratedPlanReview(address) : await owner.getLivePlanReview(address);
            if (!live?.stateRevision) return refuse("review_unavailable", "This Plan review is no longer waiting.");
            const { planPath: _planPath, ...review } = live.request.planReview;
            return bounded({
                projectId, planId: address.planId, sessionId: runwieldSessionId, operationId: live.operationId,
                interactionId: live.interactionId, stateRevision: live.stateRevision, review,
                ...(next?.discussionReply && { discussionReply: next.discussionReply }),
            });
        }
        if (operation === "readReviewResource") {
            const stateRevision = digest(request.stateRevision);
            const documentRevision = digest(request.documentRevision);
            const memberId = required(request.memberId);
            const path = required(request.path, 1024);
            const resourceKind = request.resourceKind;
            if (resourceKind !== undefined && resourceKind !== "image") return refuse("invalid_params", "Invalid Plan resource type.");
            const live = await owner.getLivePlanReview(address);
            if (!live?.stateRevision) return refuse("review_unavailable", "This Plan review is no longer waiting.");
            const review = live.request.planReview;
            if (live.stateRevision !== stateRevision || review.documentRevision !== documentRevision)
                return refuse("stale_revision", "The displayed Plan revision changed. Refresh the review.");
            const member = (review.sequenceDocuments ?? [review]).find(({ planId }) => planId === memberId);
            if (!member) return refuse("wrong_review_context", "The selected Plan does not match the live review.");
            return readReferencedPlanFile(context.canonicalRoot, member.plan ?? "", path, resourceKind);
        }
        const requestId = required(request.requestId);
        if (operation === "resolveDecision") {
            const receipt = owner.store.readOperationReceiptByRequest({ projectId, runwieldSessionId, requestId });
            if (!receipt) return { status: "no_receipt" };
            const result = receipt.resultBody;
            if (result?.reviewOperationId !== address.operationId || result?.reviewInteractionId !== address.interactionId ||
                result?.planId !== address.planId) return { status: "unknown" };
            return { status: receipt.status === "completed" ? result.status : "unknown" };
        }
        const stateRevision = digest(request.stateRevision);
        const documentRevision = digest(request.documentRevision);
        const memberId = required(request.memberId);
        const decision = readDecision(request.decision);
        return owner.answerInteraction({ ...address, requestId, requirePlanDocumentRevision: true,
            planReviewEvidence: { planId: address.planId, memberId, stateRevision },
            response: { outcome: "accepted", _meta: { ...decision, documentRevision } },
        });
    }

    private async readNextRound(address: {
        projectId: string; runwieldSessionId: string; planId: string; operationId: string; interactionId: string;
    }, requestId: string) {
        const owner = this.sessions.continuationOwner();
        const receipt = owner.store.readOperationReceiptByRequest({ ...address, requestId });
        const result = receipt?.resultBody;
        if (receipt?.status !== "completed" || result?.conversationTurn !== true || result.planId !== address.planId ||
            result.reviewOperationId !== address.operationId || result.reviewInteractionId !== address.interactionId)
            return refuse("wrong_review_context", "The discussion request does not match this Plan review.");
        const operation = owner.getOperation(address.operationId);
        const interaction = operation.liveInteraction;
        if (operation.status !== "running")
            return refuse("review_unavailable", "The discussion ended without another Plan review. Open the Session to see its result.");
        if (!interaction || interaction.interactionId === address.interactionId)
            return refuse("review_pending", "Waiting for the next Plan review.");
        const live = await owner.getLivePlanReview({ ...address, interactionId: interaction.interactionId });
        const conversation = owner.getRuntimeInteraction(address.operationId, interaction.interactionId)?._meta?.reviewConversation;
        const offset = result.discussionEventOffset;
        const discussionReply = conversation && conversation.id === result.discussionId && typeof offset === "number"
            ? collectArtifactConversationReply(conversation.events, offset).text.slice(0, 65536)
            : undefined;
        return { live, discussionReply };
    }
}

function readDecision(value: WorkspaceJson | undefined) {
    const decision = exact(value, ["approved", "approvalAction", "conversationTurn", "feedback", "plan", "deviationReason", "documents"]);
    const { approved, approvalAction, conversationTurn, documents } = decision;
    if ((approved !== undefined && typeof approved !== "boolean") ||
        (conversationTurn !== undefined && typeof conversationTurn !== "boolean") ||
        (conversationTurn === true && approved !== undefined) ||
        (approved === true && approvalAction !== "save" && approvalAction !== "run" && approvalAction !== "decompose") ||
        (approved !== true && approvalAction !== undefined))
        return refuse("invalid_params", "Invalid Plan review decision.");
    const feedback = validateDecisionText(decision.feedback);
    validateDecisionText(decision.deviationReason);
    if (decision.plan !== undefined) required(decision.plan, MAX_BODY_BYTES);
    let hasMemberFeedback = false;
    if (documents !== undefined) {
        if (!Array.isArray(documents) || documents.length > 100) return refuse("invalid_params", "Invalid review member decisions.");
        for (const item of documents) {
            const member = exact(item, ["planId", "plan", "feedback"]);
            required(member.planId);
            if (member.plan !== undefined) required(member.plan, MAX_BODY_BYTES);
            if (validateDecisionText(member.feedback)?.trim()) hasMemberFeedback = true;
        }
    }
    if (approved === undefined && !feedback?.trim() && !hasMemberFeedback)
        return refuse("invalid_params", "A Plan review needs an approval, a decline, or feedback.");
    return decision;
}

function validateDecisionText(value: WorkspaceJson | undefined) {
    if (value !== undefined && (typeof value !== "string" || value.includes("\0") || Buffer.byteLength(value) > MAX_BODY_BYTES))
        return refuse("invalid_params", "Invalid Plan review text.");
    return value;
}

async function readReferencedPlanFile(root: string, markdown: string, requestedPath: string, resourceKind?: "image") {
    const { filePath: path, line, lineEnd } = parseCodePath(requestedPath);
    const referenced = resourceKind === "image"
        ? displayedPlanImagePaths(markdown).includes(requestedPath)
        : extractCandidateCodePaths(markdown).some((candidate) => parseCodePath(candidate).filePath === path) ||
          [...markdown.matchAll(/\]\(<?([^\s)>]+)>?(?:\s+"[^"\n]*")?\)/g)].some((match) => parseCodePath(match[1]).filePath === path);
    if (!referenced || isAbsolute(path) || path.includes("\\") || /^[a-z][a-z\d+.-]*:/i.test(path))
        return refuse("wrong_review_context", "This file is not a local reference in the displayed Plan.");
    const canonicalRoot = await realpath(root);
    for (const base of ["", "docs/plans", "docs/plans/children"]) {
        const candidate = resolve(canonicalRoot, base, path);
        if (!isPathInside(candidate, canonicalRoot)) continue;
        try {
            const resolved = await realpath(candidate);
            if (!isPathInside(resolved, canonicalRoot)) continue;
            const filepath = relative(canonicalRoot, resolved).replaceAll("\\", "/");
            if (filepath.split("/").some((part) => part === ".git" || part === ".wld")) continue;
            const metadata = await stat(resolved);
            const limit = resourceKind === "image" ? 1024 * 1024 : MAX_BODY_BYTES;
            if (!metadata.isFile() || metadata.size > limit) continue;
            const buffer = await readContainedFileBytes(canonicalRoot, resolved);
            if (!buffer || buffer.length > limit) continue;
            if (resourceKind === "image") {
                const mime = mimeTypeForImagePath(filepath);
                return { filepath, imageSource: `data:${mime};base64,${buffer.toString("base64")}` };
            }
            if (!buffer.includes(0)) return { filepath, contents: buffer.toString("utf8"), line, lineEnd };
        } catch (error) {
            if (!(error instanceof Error && "code" in error && ["ENOENT", "ENOTDIR"].some((code) => code === error.code))) throw error;
        }
    }
    return refuse("plan_unavailable", "This referenced file could not be read in the reviewed Project.");
}
