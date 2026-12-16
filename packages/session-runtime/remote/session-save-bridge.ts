import { isStandaloneExecutable } from "bun";
import type { FileEntry } from "@earendil-works/pi-coding-agent";
import { Buffer } from "node:buffer";
import type { LastPlanReviewReference } from "../persistence/file-session-store-types.ts";
import type { ImageAttachment } from "../image-attachment.ts";
import { MAX_SESSION_BYTES, serializeSessionTranscript, sessionDigest } from "../persistence/session-jsonl.ts";
import {
    MAX_SESSION_SNAPSHOT_BYTES,
    MAX_PLAN_REVIEW_IMAGE_BASE64,
    MAX_PLAN_REVIEW_IMAGE_PART,
    type RemotePlanReviewAppend,
    type RemotePlanReviewAttachmentQuery,
    type RemotePlanReviewImageBlock,
    type RemotePlanReviewImagePart,
    type RemoteSessionConnection,
    type RemoteSessionRequest,
    type RemoteSessionResponse,
    type RemoteTranscriptSelection,
    validateSessionRequest,
} from "./save-protocol.ts";
import { hasRemoteSessionAttachmentFields } from "./attachment-payloads.ts";

export interface SessionWorkerRequest {
    connection: RemoteSessionConnection;
    payload: string;
    result: SharedArrayBuffer;
    fault: SharedArrayBuffer;
}

/** Strict synchronous saves. A dedicated Worker owns network progress; each request has its own shared slot. */
export class RemoteSessionSaveBridge {
    #connection: RemoteSessionConnection;
    #sequence = 0;
    #failure: Error | null = null;
    #closed = false;
    #fault = new SharedArrayBuffer(4);
    #abort = new AbortController();
    #worker: Worker;
    #selection?: RemoteTranscriptSelection;
    #reviewOperationId?: string;
    #reviewAttachments = new Map<
        string,
        { reference: RemotePlanReviewAttachmentQuery; digest: string; mimeType: string }
    >();

    constructor(connection: RemoteSessionConnection) {
        const url = new URL(connection.baseUrl);
        const timeoutMs = connection.timeoutMs ?? 5_000;
        if (
            url.protocol !== "http:" ||
            url.hostname !== "127.0.0.1" ||
            url.pathname !== "/" ||
            url.search ||
            url.hash ||
            url.username ||
            url.password ||
            !Number.isFinite(timeoutMs) ||
            timeoutMs < 1 ||
            timeoutMs > 60_000 ||
            !connection.credential ||
            !connection.operation
        )
            throw new Error("Invalid remote Session bridge connection");
        this.#connection = {
            baseUrl: url.origin,
            credential: connection.credential,
            operation: connection.operation,
            timeoutMs,
        };
        // Bun exposes the executable entry URL inside the bundle. The compiler
        // embeds the worker at its path relative to the repository root.
        const workerPath = isStandaloneExecutable
            ? "./packages/session-runtime/remote/session-save-worker.ts"
            : "./session-save-worker.ts";
        this.#worker = new Worker(new URL(workerPath, import.meta.url), { type: "module" });
        this.#worker.onerror = (event) => {
            event.preventDefault();
            Atomics.store(new Int32Array(this.#fault), 0, 1);
        };
        Object.freeze(this);
    }

    get selection(): RemoteTranscriptSelection {
        this.assertHealthy();
        if (!this.#selection) throw new Error("Laptop Session transcript selection is unavailable");
        return { ...this.#selection };
    }

    get signal(): AbortSignal {
        return this.#abort.signal;
    }

    assertHealthy(): void {
        if (!this.#failure && Atomics.load(new Int32Array(this.#fault), 0)) {
            this.fail(new Error("Remote Session save Worker failed; discard the manager and recover laptop evidence"));
        }
        if (this.#failure) throw this.#failure;
        if (this.#closed) throw new Error("Remote Session bridge is closed");
    }

    /** Also used by the root Proxy when a recorder swallows an error. Failure never resets. */
    fail(error: Error): never {
        this.#failure ??= error;
        this.#abort.abort(this.#failure);
        throw this.#failure;
    }

    /** Guard the actual model, tool and prompt boundaries, including cached Pi state. */
    bindAgentSession(session: import("@earendil-works/pi-coding-agent").AgentSession): void {
        this.assertHealthy();
        const stream = session.agent.streamFunction;
        session.agent.streamFunction = (model, context, options) => {
            this.assertHealthy();
            return stream(model, context, options);
        };
        const beforeTool = session.agent.beforeToolCall;
        session.agent.beforeToolCall = async (context, signal) => {
            this.assertHealthy();
            const result = await beforeTool?.(context, signal);
            this.assertHealthy();
            return result;
        };
        session.agent.subscribe(() => this.assertHealthy());
        this.signal.addEventListener("abort", () => session.agent.abort(), { once: true });
        const prompt = session.prompt.bind(session);
        session.prompt = async (text, options) => {
            this.assertHealthy();
            await prompt(text, options);
            this.assertHealthy();
        };
    }

    readPlanReviewAttachment(reference: RemotePlanReviewAttachmentQuery): ImageAttachment {
        const { contents } = this.request("plan-review-attachment-read", JSON.stringify(reference));
        const image: ImageAttachment = JSON.parse(contents);
        if (!hasRemoteSessionAttachmentFields(image) || image.base64.length > MAX_PLAN_REVIEW_IMAGE_BASE64)
            return this.fail(new Error("Invalid laptop Plan review attachment"));
        this.#reviewAttachments.set(reference.ref, {
            reference,
            digest: sessionDigest(Buffer.from(image.base64, "base64")),
            mimeType: image.mimeType,
        });
        return image;
    }

    /** Keep oversized approved image bytes out of ordinary Session append requests. */
    append(entry: FileEntry) {
        const contents = serializeSessionTranscript([entry]);
        if (
            Buffer.byteLength(contents) <= MAX_SESSION_BYTES ||
            entry.type !== "message" ||
            entry.message.role !== "user"
        )
            return this.request("append", contents);
        const skeleton = structuredClone(entry);
        if (skeleton.message.role !== "user" || !Array.isArray(skeleton.message.content))
            return this.request("append", contents);
        const images = skeleton.message.content.flatMap((block, index) =>
            block.type === "image" ? [{ index, block }] : [],
        );
        const candidates = [...this.#reviewAttachments.values()];
        if (!images.length || images.length > candidates.length) return this.request("append", contents);
        const available = new Set(candidates);
        const assignments = images.map(({ index, block }) => {
            const digest = sessionDigest(Buffer.from(block.data, "base64"));
            const exact = candidates.find(
                (candidate) =>
                    available.has(candidate) && candidate.digest === digest && candidate.mimeType === block.mimeType,
            );
            if (exact) available.delete(exact);
            return { index, block, exact };
        });
        const blocks: RemotePlanReviewImageBlock[] = [];
        const normalized: { reference: RemotePlanReviewImageBlock; data: string }[] = [];
        for (const { index, block, exact } of assignments) {
            const source = exact ?? available.values().next().value;
            if (!source || block.data.length > MAX_PLAN_REVIEW_IMAGE_BASE64)
                return this.fail(new Error("Approved Session image exceeds its append limit"));
            available.delete(source);
            const reference = { ...source.reference, index };
            blocks.push(reference);
            if (!exact) normalized.push({ reference, data: block.data });
            block.data = "";
        }
        const request: RemotePlanReviewAppend = { entry: skeleton, blocks, digest: sessionDigest(contents) };
        const payload = JSON.stringify(request);
        if (Buffer.byteLength(payload) > MAX_SESSION_BYTES || Buffer.byteLength(contents) > MAX_SESSION_SNAPSHOT_BYTES)
            return this.fail(new Error("Approved Session image entry exceeds its append limit"));
        for (const { reference, data } of normalized) {
            for (let offset = 0; offset < data.length; offset += MAX_PLAN_REVIEW_IMAGE_PART) {
                const part: RemotePlanReviewImagePart = {
                    ...reference,
                    offset,
                    data: data.slice(offset, offset + MAX_PLAN_REVIEW_IMAGE_PART),
                };
                this.request("plan-review-image-part", JSON.stringify(part));
            }
        }
        return this.request("plan-review-append", payload, contents);
    }

    request(kind: RemoteSessionRequest["kind"], contents = "", expandedAppend?: string): RemoteSessionResponse {
        this.assertHealthy();
        const input: RemoteSessionRequest = {
            operation: this.#connection.operation,
            sequence: this.#sequence,
            kind,
            contents,
        };
        try {
            validateSessionRequest(input);
            // Attachment reads expand the applicable raw-byte limit to base64 plus the response envelope.
            const capacity =
                kind === "hydrate" ||
                kind === "inspect" ||
                kind === "records" ||
                kind === "plan-sessions" ||
                kind === "rollover"
                    ? MAX_SESSION_SNAPSHOT_BYTES
                    : kind === "attachment-read" || kind === "plan-review-attachment-read"
                      ? (kind === "attachment-read"
                            ? Math.ceil(MAX_SESSION_BYTES / 3) * 4
                            : MAX_PLAN_REVIEW_IMAGE_BASE64) + 4096
                      : ["attachment", "artifact", "plan-association", "plan-review"].includes(kind)
                        ? new TextEncoder().encode(contents).length * 6 + 4096
                        : 4096;
            const result = new SharedArrayBuffer(8 + capacity);
            const state = new Int32Array(result, 0, 2);
            const deadline = performance.now() + (this.#connection.timeoutMs ?? 5_000);
            this.#worker.postMessage({
                connection: this.#connection,
                payload: JSON.stringify(input),
                result,
                fault: this.#fault,
            });
            while (Atomics.load(state, 0) === 0) {
                const remaining = deadline - performance.now();
                if (remaining <= 0) {
                    // Even a late success cannot undo uncertainty or serve another request.
                    Atomics.compareExchange(state, 0, 0, 3);
                    throw new Error("Remote Session save deadline exceeded; outcome is uncertain");
                }
                Atomics.wait(state, 0, 0, remaining);
            }
            const length = Atomics.load(state, 1);
            const text = new TextDecoder("utf-8", { fatal: true }).decode(new Uint8Array(result, 8, length));
            if (Atomics.load(state, 0) !== 1) throw new Error(text || "Remote Session save Worker failed");
            const response: RemoteSessionResponse = JSON.parse(text);
            if (
                response.operation !== input.operation ||
                response.sequence !== input.sequence ||
                typeof response.contents !== "string"
            )
                throw new Error("Invalid laptop Session acknowledgement");
            const intended =
                kind === "hydrate" || kind === "inspect"
                    ? response.contents
                    : kind === "append" || kind === "plan-review-append"
                      ? (expandedAppend ?? contents)
                      : null;
            if (intended !== null) {
                if (
                    !response.evidence ||
                    response.evidence.byteLength !== new TextEncoder().encode(intended).length ||
                    response.evidence.digestHex !== sessionDigest(intended)
                ) {
                    throw new Error("Laptop Session acknowledgement did not match intended bytes");
                }
            } else if (response.evidence !== null) {
                throw new Error("Invalid laptop Session acknowledgement");
            }
            if (kind === "hydrate") {
                const selection = response.selection;
                if (
                    !selection ||
                    ![selection.projectId, selection.segmentId, selection.piSessionId].every(
                        (id) => typeof id === "string" && id.length > 0,
                    )
                ) {
                    throw new Error("Invalid laptop Session transcript selection");
                }
                this.#selection = selection;
            }
            if (kind === "plan-review") {
                const review: LastPlanReviewReference = JSON.parse(response.contents);
                const operationId = review.submission?.operationId;
                if (this.#reviewOperationId !== operationId) this.#reviewAttachments.clear();
                this.#reviewOperationId = operationId;
            }
            this.#sequence++;
            return response;
        } catch (error) {
            return this.fail(error instanceof Error ? error : new Error(String(error)));
        }
    }

    close(): void {
        this.#closed = true;
        this.#worker.terminate();
    }
}

Object.freeze(RemoteSessionSaveBridge.prototype);
