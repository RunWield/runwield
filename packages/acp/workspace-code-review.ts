import { RequestError } from "@agentclientprotocol/sdk/unstable";
import { parseDiffToFiles } from "@plannotator/core/diff-files";
import { isReviewTreePath } from "@runwield/projects";
import { readReviewSnapshotFile, readReviewSnapshotImage } from "@runwield/browser-review/routes/api/review-file-handlers";
import { loadReviewFeedbackImages, storeReviewFeedbackImage } from "@runwield/browser-review/routes/api/review-image-handlers";
import { rm } from "node:fs/promises";
import { CODE_REVIEW_IMAGE_LIMIT, validCodeReviewRequest, type WorkspaceCodeReviewOperation, type WorkspaceCodeReviewRefusalCode, type WorkspaceCodeReviewRequests } from "./workspace-contract.ts";
import { parseWorkspaceRequest, type WorkspaceProjectConnection } from "./workspace-projects.ts";
import type { WorkspaceSessionConnection } from "./workspace-sessions.ts";

const READ_LIMIT = 4 * 1024 * 1024;
const SOURCE_LIMIT = 2 * 1024 * 1024;
function refuse(code: WorkspaceCodeReviewRefusalCode, message: string, changedFiles?: string[]): never {
    throw new RequestError(code === "invalid_params" ? -32602 : -32002, message, { code, changedFiles });
}

function bounded<Result>(result: Result, limit: number) {
    if (Buffer.byteLength(JSON.stringify(result)) > limit) refuse("too_large", "The review source exceeds the transfer limit.");
    return result;
}

export class WorkspaceCodeReviewConnection {
    constructor(private readonly projects: WorkspaceProjectConnection, private readonly sessions: WorkspaceSessionConnection) {}

    async dispatch(operation: WorkspaceCodeReviewOperation, json: string) {
        if (!this.projects.codeReviewNegotiated) refuse("code_review_not_negotiated", "Code Review version 1 is required.");
        if (Buffer.byteLength(json) > 68 * 1024 * 1024) refuse("too_large", "The review request exceeds the transfer limit.");
        const input = parseWorkspaceRequest(json);
        if (!validCodeReviewRequest(operation, input)) refuse("invalid_params", "Invalid Code Review request.");
        const request: WorkspaceCodeReviewRequests[typeof operation] = JSON.parse(json);
        const { context, sessionId: runwieldSessionId, operationId, interactionId } = request;
        try {
            this.projects.admitContext(context, runwieldSessionId);
        } catch (error) {
            if (!(error instanceof RequestError)) throw error;
            refuse("wrong_review_context", "The Code Review does not belong to this Project or Session.");
        }
        const owner = this.sessions.continuationOwner();
        const address = { projectId: context.projectId, runwieldSessionId, operationId, interactionId };
        const receipt = (requestId: string) => owner.store.readOperationReceiptByRequest({ ...address, requestId });
        const matches = (result: NonNullable<ReturnType<typeof receipt>>["resultBody"] | undefined) =>
            result?.reviewOperationId === operationId && result.reviewInteractionId === interactionId &&
            typeof result.conversationTurn === "boolean" && result.planId === undefined;
        if (operation === "resolveDecision") {
            const { requestId }: WorkspaceCodeReviewRequests["resolveDecision"] = JSON.parse(json);
            const saved = receipt(requestId);
            return { status: saved?.status === "completed" && matches(saved.resultBody) ? "accepted" : "unknown" };
        }
        if (operation === "read") {
            const { afterRequestId }: WorkspaceCodeReviewRequests["read"] = JSON.parse(json);
            if (afterRequestId) {
                const saved = receipt(afterRequestId);
                if (saved?.status !== "completed" || !matches(saved.resultBody) || saved.resultBody?.conversationTurn !== true)
                    refuse("wrong_review_context", "The conversation request does not match this Code Review.");
                const next = owner.getOperation(operationId);
                if (next.status !== "running") refuse("review_unavailable", "Open the Session to see the result of the review turn.");
                const interaction = next.liveInteraction;
                if (!interaction || interaction.interactionId === interactionId) return { status: "pending" };
                address.interactionId = interaction.interactionId;
            }
            const live = await owner.getLiveCodeReview(address);
            if (!live) refuse("review_unavailable", "This Code Review is no longer waiting.");
            const { guidedReview: _guide, guideAvailable: _available, planId: _planId, ...display } = live.request.codeReview;
            const result = { interactionId: live.interactionId, ...display };
            if (Buffer.byteLength(JSON.stringify(result)) > READ_LIMIT)
                refuse("too_large", "The diff is too large to open in Code Review.", parseDiffToFiles(display.rawPatch).map((file) => file.path));
            return result;
        }
        if (operation === "decide") {
            const decision: WorkspaceCodeReviewRequests["decide"] = JSON.parse(json);
            const { documentRevision, kind, message, annotations, editSuggestions, images, requestId } = decision;
            const notes = [...(annotations ?? []), ...(editSuggestions ?? [])].map(({ file, line, text }) => ({ file, line, text }));
            if (kind !== "approved" && !message?.trim() && !notes.length && !images?.length)
                refuse("invalid_params", "Enter a message or attach feedback.");
            try {
                return await owner.answerInteraction({
                    ...address, requestId,
                    codeReviewEvidence: { input: JSON.stringify([
                        documentRevision, kind, message,
                        annotations?.map(({ file, line, text }) => [file, line, text]),
                        editSuggestions?.map(({ file, line, text }) => [file, line, text]),
                        images?.map(({ name, mimeType, base64 }) => [name, mimeType, base64]),
                    ]), prepareImages: async () => {
                        if (!images?.length) return [];
                        const stored: { path: string; name: string }[] = [];
                        try {
                            for (const image of images) {
                                try {
                                    const path = await storeReviewFeedbackImage(Buffer.from(image.base64, "base64"), image.mimeType, CODE_REVIEW_IMAGE_LIMIT);
                                    stored.push({ path, name: image.name });
                                } catch (error) {
                                    if (error instanceof Error && error.message === "Invalid review image content.")
                                        refuse("invalid_params", error.message);
                                    throw error;
                                }
                            }
                            const loaded = await loadReviewFeedbackImages(context.canonicalRoot, stored);
                            if (loaded.length !== stored.length) refuse("review_unavailable", "Could not read the attached review images.");
                            return loaded;
                        } finally {
                            await Promise.all(stored.map(({ path }) => rm(path, { force: true })));
                        }
                    } },
                    response: { outcome: kind === "approved" ? "accepted" : "selected", _meta: {
                        documentRevision, approved: kind === "approved", conversationTurn: kind === "conversationTurn",
                        feedback: message, annotations: notes,
                    } },
                });
            } catch (error) {
                if (!(error instanceof Error) || error instanceof RequestError) throw error;
                if (error.message.startsWith("Operation request id was reused")) refuse("receipt_conflict", error.message);
                if (error.message.startsWith("The diff changed")) refuse("stale_review", error.message);
                if (error.message.startsWith("Interaction Session does not match")) refuse("wrong_review_context", error.message);
                refuse("review_unavailable", error.message);
            }
        }
        const source = await owner.getLiveCodeReviewSource(address);
        if (!source) refuse("review_unavailable", "The displayed review source is unavailable.");
        const file: WorkspaceCodeReviewRequests["readFile"] = JSON.parse(json);
        if (file.documentRevision !== source.revision) refuse("stale_review", "The review changed. Refresh Code Review.");
        if (!isReviewTreePath(file.path) || (file.oldPath && !isReviewTreePath(file.oldPath)))
            refuse("outside_review", "File path is outside this review.");
        const params = new URLSearchParams({ path: file.path, snapshot: file.documentRevision });
        for (const key of ["side", "oldPath", "definition", "language"] as const) {
            const value = file[key];
            if (value !== undefined) params.set(key, value);
        }
        if (operation === "readFile") {
            const result = await readReviewSnapshotFile(params, source, undefined, SOURCE_LIMIT);
            if (result.status === 200) {
                if ("oldContent" in result.body && result.body.oldContent === null && result.body.newContent === null)
                    refuse("outside_review", "This file is not in the displayed tree.");
                return bounded(result.body, SOURCE_LIMIT);
            }
            return this.sourceFailure(result.status);
        }
        const result = await readReviewSnapshotImage(params, source, undefined, false, SOURCE_LIMIT);
        if (result.status !== 200 || !(result.body instanceof Uint8Array)) return this.sourceFailure(result.status);
        return bounded({ mimeType: new Headers(result.headers).get("content-type"), base64: Buffer.from(result.body).toString("base64"), headers: result.headers }, SOURCE_LIMIT);
    }

    private sourceFailure(status: number): never {
        if (status === 409) refuse("stale_review", "The review changed. Refresh Code Review.");
        if (status === 413) refuse("too_large", "The review source exceeds the transfer limit.");
        if (status === 403 || status === 404) refuse("outside_review", "This file is not in the displayed tree.");
        if (status === 400) refuse("invalid_params", "Invalid review source request.");
        return refuse("review_unavailable", "The displayed review source is unavailable.");
    }
}
