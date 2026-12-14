/** Temporary access to the running agent from another surface on the same machine. */
import { liveSessionEventSequence } from "./event-sequence.ts";
import { platform } from "node:process";
import { chmod } from "node:fs/promises";
import { createHash } from "node:crypto";
import { createServer as createSocketServer, type Socket } from "node:net";
import { createServer, request as httpRequest, type ServerResponse } from "node:http";
import { getHomeDir } from "@runwield/resources/home";

import type {
    ImageAttachment,
    NotificationSurface,
    RuntimeAttentionRequestedEvent,
    RuntimeQueuedMessage,
    SessionRuntimeEvent,
} from "../events.ts";
import type { RuntimeInteractionRequest, RuntimeInteractionResponse } from "../interactions.ts";
import type { SessionRuntime, SteerSessionResult } from "../contract.ts";
import type { LocalFileSessionStore, PlanReviewImages } from "../persistence.ts";
import { projectLiveSessionInfo, type LiveSessionInfo } from "./projection.ts";
import { recordHostedPlanReviewSubmission, type ActiveInteractionRecord } from "../interaction-broker.ts";
import type { HostedSession } from "../hosted-session.ts";
import type { ReviewAnswerReference } from "@runwield/plans/lifecycle";
import type { LegacyPlanReviewMetadata, SerializedPlanReviewVersion } from "@runwield/plans/live-review";
import {
    projectSequenceReviewDocument,
    restoreLegacyPlanReviewVersion,
    restorePlanReviewVersion,
    serializePlanReviewVersion,
} from "@runwield/plans/retained-plan-review";

export interface LiveSessionCommandCatalog {
    templates: { name: string; description: string }[];
    skills: { name: string; description: string }[];
}

type LiveSessionCommand = {
    action:
        | "answer"
        | "cancel"
        | "steer"
        | "record_plan_review_submission"
        | "release_plan_review_submission"
        | "read_command_catalog";
    inputSurface?: NotificationSurface;
    requestId?: string;
    text?: string;
    images?: ImageAttachment[];
    interactionId?: string;
    response?: RuntimeInteractionResponse;
    submission?: ReviewAnswerReference;
    approvalImages?: PlanReviewImages;
};
type SteeringReceipt = { input: string; result: Promise<SteerSessionResult> };
type LiveSessionCommandResult = { ok: boolean; queued?: boolean; error?: string; catalog?: LiveSessionCommandCatalog };
type LiveSessionSnapshot = {
    eventSequence?: number;
    eventEvictedThrough?: number;
    operationId: string;
    events: SessionRuntimeEvent[];
    interaction: RuntimeInteractionRequest | null;
    queuedMessages: RuntimeQueuedMessage[];
    sessionInfo?: LiveSessionInfo | null;
    canRecordPlanReviewSubmission?: boolean;
};

type LiveSessionWireSnapshot = LiveSessionSnapshot & {
    reviewVersion?: SerializedPlanReviewVersion;
    interaction: (RuntimeInteractionRequest & { _meta?: LegacyPlanReviewMetadata }) | null;
};

function snapshotInteraction(active: ActiveInteractionRecord | undefined) {
    const request = active?.request;
    if (request?.type !== "plan_review" || !request._meta) return { interaction: request || null };
    const { displayedVersion, ...meta } = request._meta;
    return {
        interaction: { ...request, _meta: meta },
        ...(displayedVersion && { reviewVersion: serializePlanReviewVersion(displayedVersion) }),
        ...(active?.planReviewSubmissionSource && { canRecordPlanReviewSubmission: true }),
    };
}

function projectPreviousReviewEvents(event: SessionRuntimeEvent): SessionRuntimeEvent {
    if (event.type !== "interaction_requested" || !event.review) return event;
    const detail: Omit<typeof event.review, "sequenceDocuments"> &
        Pick<LegacyPlanReviewMetadata, "sequenceDocuments" | "expectedWorktree"> = event.review;
    const { sequenceDocuments, expectedWorktree: _worktree, ...review } = detail;
    return {
        ...event,
        review: {
            ...review,
            sequenceDocuments: sequenceDocuments?.map(projectSequenceReviewDocument),
        },
    };
}

function socketPath(sessionId: string, operationId: string) {
    const key = createHash("sha256").update(`${getHomeDir()}:${sessionId}:${operationId}`).digest("hex").slice(0, 40);
    return platform === "win32" ? `\\\\.\\pipe\\runwield-${key}` : `/tmp/runwield-${key}.sock`;
}

type LiveSessionRuntime = Pick<SessionRuntime, "steerSession" | "cancelSession" | "subscribeSessionEvents"> & {
    getSessionSnapshot(sessionId: string): LiveSessionInfo | null;
    getQueuedMessages(sessionId: string): RuntimeQueuedMessage[];
    listSessionCommandDisplayMetadata(sessionId: string): Promise<LiveSessionCommandCatalog>;
};

export async function openLiveSessionConnection(
    runtime: LiveSessionRuntime,
    session: HostedSession,
    operationId: string,
    events: SessionRuntimeEvent[],
) {
    const managed = session.getManagedMetadata();
    if (!managed) throw new Error("A live connection requires a managed Session.");
    const path = socketPath(managed.runwieldSessionId, operationId);
    const steeringRequests = new Map<string, SteeringReceipt>();
    const streams = new Set<ServerResponse>();
    const sockets = new Set<Socket>();
    const activeResponses = new Map<Socket, number>();
    let closing = false;
    const server = createServer(async (request, response) => {
        const socket = request.socket;
        activeResponses.set(socket, (activeResponses.get(socket) || 0) + 1);
        response.once("finish", () => {
            const remaining = (activeResponses.get(socket) || 1) - 1;
            if (remaining) activeResponses.set(socket, remaining);
            else {
                activeResponses.delete(socket);
                if (closing) socket.end();
            }
        });
        response.setHeader("content-type", "application/json");
        try {
            session.getManagedOperationCapability()?.assertLive();
            if (!session.getManagedOperationCapability()) throw new Error("The turn has finished.");
            if (request.method === "GET" && request.url === "/attention") {
                response.setHeader("content-type", "text/event-stream");
                response.flushHeaders();
                streams.add(response);
                const unsubscribe = runtime.subscribeSessionEvents(session.id, (event) => {
                    if (event.type !== "attention_requested") return;
                    response.write(`data: ${JSON.stringify(event)}\n\n`);
                });
                response.on("close", () => {
                    streams.delete(response);
                    unsubscribe();
                });
                return;
            }
            if (request.method === "GET") {
                const snapshot = runtime.getSessionSnapshot(session.id);
                response.end(
                    JSON.stringify({
                        operationId,
                        ...liveSessionEventSequence(events),
                        events,
                        queuedMessages: runtime.getQueuedMessages(session.id),
                        sessionInfo: projectLiveSessionInfo(snapshot),
                        ...snapshotInteraction([...session.getActiveInteractions().values()][0]),
                    }),
                );
                return;
            }
            if (request.method !== "POST") throw new Error("Unsupported request.");
            let body = "";
            request.setEncoding("utf8");
            for await (const chunk of request) {
                body += chunk.toString();
                if (body.length > 12 * 1024 * 1024) throw new Error("Answer is too large.");
            }
            const command: LiveSessionCommand = JSON.parse(body);
            if (command.inputSurface && !["tui", "workspace", "acp", "test"].includes(command.inputSurface)) {
                throw new Error("Invalid input surface.");
            }
            if (command.action === "read_command_catalog") {
                const capability = session.getManagedOperationCapability();
                if (closing || !session.getRootSessionManager() || capability?.operationId !== operationId)
                    throw new Error("The Session writer is changing.");
                const catalog = await runtime.listSessionCommandDisplayMetadata(session.id);
                capability.assertLive();
                if (
                    closing ||
                    !session.getRootSessionManager() ||
                    session.getManagedOperationCapability() !== capability
                )
                    throw new Error("The Session writer is changing.");
                response.end(JSON.stringify({ ok: true, catalog }));
                return;
            }
            if (command.action === "steer" && command.requestId) {
                if (!command.text?.trim() && !command.images?.length) {
                    throw new Error("A message or image is required.");
                }
                const input = JSON.stringify([command.text, command.images, command.inputSurface]);
                const previous = steeringRequests.get(command.requestId);
                if (previous && previous.input !== input) throw new Error("This message ID was already used.");
                const result =
                    previous?.result ||
                    runtime.steerSession(session.id, command.text || "", command.images || [], command.inputSurface);
                steeringRequests.set(command.requestId, { input, result });
                try {
                    response.end(JSON.stringify(await result));
                } catch (error) {
                    if (steeringRequests.get(command.requestId)?.result === result) {
                        steeringRequests.delete(command.requestId);
                    }
                    throw error;
                }
                return;
            }
            if (command.action === "cancel") {
                runtime.cancelSession(session.id);
            } else if (command.action === "answer" && command.interactionId && command.response) {
                const interaction = session.getActiveInteractions().get(command.interactionId);
                if (!interaction?.answer) throw new Error("This question has already been answered or interrupted.");
                interaction.answer(command.response, command.inputSurface);
            } else if (
                (command.action === "record_plan_review_submission" ||
                    command.action === "release_plan_review_submission") &&
                command.interactionId &&
                command.submission
            ) {
                if (
                    !recordHostedPlanReviewSubmission(
                        session,
                        command.interactionId,
                        command.submission,
                        command.action === "record_plan_review_submission" ? "record" : "release",
                        command.approvalImages,
                    )
                )
                    throw new Error("The Session Plan review is no longer available.");
            } else {
                throw new Error("Invalid live Session command.");
            }
            response.end(JSON.stringify({ ok: true }));
        } catch (error) {
            response.statusCode = 409;
            response.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }));
        }
    });
    // Accept the OS pipe/socket through node:net. Bun's native HTTP listener treats
    // Windows pipe names as Unix paths; the HTTP connection handler supports real
    // net sockets and keeps the same request, response and streaming protocol.
    const listener = createSocketServer((socket) => {
        sockets.add(socket);
        socket.once("close", () => {
            sockets.delete(socket);
            activeResponses.delete(socket);
        });
        server.emit("connection", socket);
    });
    try {
        await new Promise<void>((resolve, reject) => {
            listener.once("error", reject);
            listener.listen(path, () => resolve(undefined));
        });
        if (platform !== "win32") await chmod(path, 0o600);
    } catch (error) {
        listener.close();
        throw error;
    }
    return async () => {
        closing = true;
        const closed = new Promise<void>((resolve) => listener.close(() => resolve(undefined)));
        for (const stream of streams) stream.end();
        for (const socket of sockets) {
            if (!activeResponses.has(socket)) socket.end();
        }
        await closed;
        steeringRequests.clear();
    };
}

export function readLiveSessionConnection(sessionId: string, operationId: string): Promise<LiveSessionSnapshot>;
export function readLiveSessionConnection(
    sessionId: string,
    operationId: string,
    command: LiveSessionCommand,
): Promise<LiveSessionCommandResult>;
export function readLiveSessionConnection(
    sessionId: string,
    operationId: string,
    command?: LiveSessionCommand,
): Promise<LiveSessionSnapshot | LiveSessionCommandResult> {
    return new Promise((resolve, reject) => {
        const request = httpRequest(
            {
                socketPath: socketPath(sessionId, operationId),
                path: "/",
                method: command ? "POST" : "GET",
                agent: false,
            },
            (response) => {
                let body = "";
                response.setEncoding("utf8");
                response.on("data", (chunk) => (body += chunk));
                response.on("error", reject);
                response.on("end", () => {
                    try {
                        if (response.statusCode !== 200) {
                            const { error }: LiveSessionCommandResult = JSON.parse(body);
                            reject(new Error(error || "The turn is no longer available."));
                            return;
                        }
                        if (command) {
                            const value: LiveSessionCommandResult = JSON.parse(body);
                            resolve(value);
                            return;
                        }
                        const { reviewVersion, ...snapshot }: LiveSessionWireSnapshot = JSON.parse(body);
                        if (snapshot.operationId !== operationId) throw new Error("The live operation changed.");
                        snapshot.events = snapshot.events.map(projectPreviousReviewEvents);
                        if (snapshot.interaction?.type === "plan_review" && snapshot.interaction._meta) {
                            const {
                                reviewedSource: _source,
                                packageInput: _input,
                                expectedWorktree: _worktree,
                                ...meta
                            } = snapshot.interaction._meta;
                            const restored = reviewVersion
                                ? { displayedVersion: restorePlanReviewVersion(reviewVersion, sessionId) }
                                : restoreLegacyPlanReviewVersion(
                                      snapshot.interaction._meta,
                                      sessionId,
                                      snapshot.interaction.id,
                                  );
                            snapshot.interaction._meta = {
                                ...meta,
                                ...(!reviewVersion && { sequenceDocuments: undefined }),
                                ...restored,
                            };
                        }
                        resolve(snapshot);
                    } catch (error) {
                        reject(error);
                    }
                });
            },
        );
        request.setTimeout(3000, () => request.destroy(new Error("The running agent did not respond. Try again.")));
        request.on("error", reject);
        request.end(command ? JSON.stringify(command) : undefined);
    });
}

/** Subscribe before sending remote input, so even a fast final stop is delivered. */
export function subscribeLiveSessionAttention(
    sessionId: string,
    operationId: string,
    onEvent: (event: RuntimeAttentionRequestedEvent) => void,
): Promise<() => void> {
    return new Promise((resolve, reject) => {
        const request = httpRequest(
            {
                socketPath: socketPath(sessionId, operationId),
                path: "/attention",
                agent: false,
            },
            (response) => {
                clearTimeout(timeout);
                if (response.statusCode !== 200) {
                    response.resume();
                    reject(new Error("The running agent is no longer available."));
                    return;
                }
                response.setEncoding("utf8");
                let pending = "";
                response.on("data", (chunk: string) => {
                    pending += chunk;
                    let boundary;
                    while ((boundary = pending.indexOf("\n\n")) >= 0) {
                        const frame = pending.slice(0, boundary);
                        pending = pending.slice(boundary + 2);
                        if (frame.startsWith("data: ")) {
                            const event: RuntimeAttentionRequestedEvent = JSON.parse(frame.slice(6));
                            onEvent(event);
                        }
                    }
                });
                response.on("error", () => {});
                resolve(() => response.destroy());
            },
        );
        const timeout = setTimeout(() => request.destroy(new Error("The running agent did not respond.")), 3000);
        request.on("error", (error) => {
            clearTimeout(timeout);
            reject(error);
        });
        request.end();
    });
}

/** Wait for the authoritative writer to release its operation before a metadata mutation. */
export async function waitForSessionActivationSettlement(
    store: LocalFileSessionStore,
    sessionId: string,
): Promise<void> {
    const deadline = Date.now() + 30_000;
    while (store.inspectSessionActivation(sessionId).activation?.state === "active") {
        if (Date.now() >= deadline) throw new Error("The Session is still stopping. Try again.");
        await new Promise<void>((resolve) => setTimeout(resolve, 25));
    }
}
