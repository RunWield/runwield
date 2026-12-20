/** Serve one operation to other RunWield processes on the same machine. */
import { platform } from "node:process";
import { chmod } from "node:fs/promises";
import { createServer as createSocketServer, type Socket } from "node:net";
import { createServer, type ServerResponse } from "node:http";
import type { SessionRuntimeEvent, RuntimeQueuedMessage, ImageAttachment, NotificationSurface } from "../events.ts";
import type { SessionRuntime, SteerSessionResult } from "../contract.ts";
import { projectLiveSessionInfo, type LiveSessionInfo } from "./projection.ts";
import { recordHostedPlanReviewSubmission, type ActiveInteractionRecord } from "../interaction-broker.ts";

import type { HostedSession } from "../hosted-session.ts";
import type { ManagedOperationCapability } from "../managed-operation.ts";
import {
    LIVE_SESSION_WIRE_VERSION,
    prepareSocketPath,
    publishLiveSessionTarget,
    targetKey,
    type LiveSessionTarget,
} from "./descriptor.ts";
import {
    LIVE_REQUEST_TIMEOUT_MS,
    LIVE_TARGET_HEADER,
    LiveSessionUnavailableError,
    wireError,
    type LiveSessionCommand,
    type LiveSessionEvent,
    type LiveSessionFallbackRead,
    type LiveSessionInteraction,
    type LiveSessionSnapshot,
    type LiveSessionUpdate,
    type LiveSessionOutcome,
} from "./wire.ts";

type WireInteraction = LiveSessionInteraction;

type WireSnapshot = Omit<LiveSessionSnapshot, "interactions"> & { interactions: WireInteraction[] };
export type LiveSessionFrame =
    | { type: "snapshot"; snapshot: WireSnapshot }
    | LiveSessionEvent<WireInteraction>
    | Extract<LiveSessionUpdate, { type: "terminal" }>;

const MAX_BUFFERED_STREAM_BYTES = 1024 * 1024;
const MAX_INPUT_LENGTH = 12 * 1024 * 1024;

type SteeringReceipt = { input: string; result: Promise<SteerSessionResult> };
type LiveSessionState = LiveSessionInfo & { busy: boolean; activeTurnId: string | null };
type LiveSessionRuntime = Pick<SessionRuntime, "cancelSession" | "subscribeSessionEvents"> & {
    getSessionSnapshot(sessionId: string): LiveSessionState | null;
    getQueuedMessages(sessionId: string): RuntimeQueuedMessage[];
    steerSession(
        sessionId: string,
        text: string,
        images: ImageAttachment[],
        inputSurface: NotificationSurface | undefined,
        assertTarget: () => void,
    ): Promise<SteerSessionResult>;
};

export interface LiveSessionConnection {
    target: LiveSessionTarget;
    wasCanceled(): boolean;
    stopAcceptingCommands(): void;
    /** Finish accepted inputs before this execution can start another operation. */
    drainSteering(): Promise<void>;
    settle(outcome: LiveSessionOutcome): Promise<void>;
}

const backpressured = new WeakSet<ServerResponse>();

function writeFrame(response: ServerResponse, frame: string) {
    if (response.destroyed || response.writableEnded) return;
    // Never wait for a reader. Limit the queue to one frame plus the backlog cap.
    if (response.writableLength > MAX_BUFFERED_STREAM_BYTES) {
        response.destroy();
        return;
    }
    try {
        if (response.write(frame) || backpressured.has(response)) return;
        backpressured.add(response);
        const deadline = setTimeout(() => response.destroy(), LIVE_REQUEST_TIMEOUT_MS);
        deadline.unref();
        const clearDeadline = () => {
            backpressured.delete(response);
            clearTimeout(deadline);
            response.off("close", clearDeadline);
            response.off("drain", clearDeadline);
        };
        response.once("drain", clearDeadline);
        response.once("close", clearDeadline);
    } catch {
        response.destroy();
    }
}

export async function openLiveSessionConnection(
    runtime: LiveSessionRuntime,
    session: HostedSession,
    capability: ManagedOperationCapability,
    events: SessionRuntimeEvent[],
): Promise<LiveSessionConnection> {
    const managed = session.getManagedMetadata();
    if (!managed) throw new Error("A live connection requires a saved Session.");
    const target: LiveSessionTarget = {
        wireVersion: LIVE_SESSION_WIRE_VERSION,
        runwieldSessionId: managed.runwieldSessionId,
        projectId: managed.projectId,
        runtimeSessionId: session.id,
        operationId: capability.operationId,
        cwd: session.getActiveExecutionCwd(),
    };
    const key = targetKey(target);
    const path = await prepareSocketPath(target);
    const steeringRequests = new Map<string, SteeringReceipt>();
    const streams = new Set<ServerResponse>();
    const attentionStreams = new Set<ServerResponse>();
    const sockets = new Set<Socket>();
    const activeResponses = new Map<Socket, number>();
    let ready = false;
    let ended = false;
    let acceptingCommands = true;
    let canceled = false;

    function assertCurrent() {
        if (!ready || ended || capability.settled || session.getManagedOperationCapability() !== capability) {
            throw new LiveSessionUnavailableError();
        }
    }

    function assertCommandTarget() {
        assertCurrent();
        if (!acceptingCommands) throw new LiveSessionUnavailableError();
    }

    const server = createServer(async (request, response) => {
        const socket = request.socket;
        activeResponses.set(socket, (activeResponses.get(socket) || 0) + 1);
        response.once("finish", () => {
            const remaining = (activeResponses.get(socket) || 1) - 1;
            if (remaining) activeResponses.set(socket, remaining);
            else {
                activeResponses.delete(socket);
                if (ended) socket.end();
            }
        });
        response.on("error", () => response.destroy());
        response.setHeader("content-type", "application/json");
        try {
            assertCurrent();
            const address = request.url;
            const suppliedKey = request.headers[LIVE_TARGET_HEADER];
            if (
                (address === "/descriptor" || address === "/updates" || suppliedKey !== undefined) &&
                suppliedKey !== key
            ) {
                throw new LiveSessionUnavailableError();
            }
            if (request.method === "GET") {
                if (address === "/descriptor") {
                    response.end(JSON.stringify(target));
                } else if (address === "/updates") {
                    const state = runtime.getSessionSnapshot(session.id);
                    const initial: LiveSessionFrame = {
                        type: "snapshot",
                        snapshot: {
                            target,
                            events: events.map(projectWireEvent),
                            busy: state?.busy ?? true,
                            activeTurnId: state?.activeTurnId ?? null,
                            sessionInfo: projectLiveSessionInfo(state),
                            queuedMessages: runtime.getQueuedMessages(session.id),
                            mcpTools: session.getMcpRootTools().map(({ name }) => name),
                            interactions: [...session.getActiveInteractions()].flatMap(
                                ([id, active]) => serializeInteraction(id, active) ?? [],
                            ),
                        },
                    };
                    // Capture and register in the same call, before returning to the Runtime event loop.
                    response.setHeader("content-type", "application/x-ndjson");
                    streams.add(response);
                    response.once("close", () => streams.delete(response));
                    writeFrame(response, `${JSON.stringify(initial)}\n`);
                } else if (address === "/attention") {
                    response.setHeader("content-type", "text/event-stream");
                    response.flushHeaders();
                    attentionStreams.add(response);
                    response.once("close", () => attentionStreams.delete(response));
                } else if (address === "/") {
                    // Workspace's explicit fallback read can still show recent live output.
                    const first = [...session.getActiveInteractions()][0];
                    const interaction = first && serializeInteraction(...first);
                    const snapshot: LiveSessionFallbackRead = {
                        operationId: target.operationId,
                        events: events.map(projectWireEvent),
                        queuedMessages: runtime.getQueuedMessages(session.id),
                        sessionInfo: projectLiveSessionInfo(runtime.getSessionSnapshot(session.id)),
                        interaction: interaction?.request ?? null,
                        canRecordPlanReviewSubmission: interaction?.canRecordPlanReviewSubmission,
                        planReviewSegmentId: interaction?.planReviewSegmentId,
                    };
                    response.end(JSON.stringify(snapshot));
                } else {
                    throw new Error("Unsupported live Session read.");
                }
                return;
            }
            if (request.method !== "POST" || address !== "/") throw new Error("Unsupported live Session request.");
            assertCommandTarget();
            let body = "";
            request.setEncoding("utf8");
            for await (const chunk of request) {
                body += String(chunk);
                if (body.length > MAX_INPUT_LENGTH) throw new Error("Live Session input is too large.");
            }
            assertCommandTarget();
            const command: LiveSessionCommand = JSON.parse(body);
            if (
                "inputSurface" in command &&
                command.inputSurface &&
                !["tui", "workspace", "acp", "test"].includes(command.inputSurface)
            ) {
                throw new Error("Invalid input surface.");
            }
            if (command.action === "steer") {
                if (!command.requestId || (!command.text?.trim() && !command.images?.length)) {
                    throw new Error("A message ID and text or an image are required.");
                }
                const input = JSON.stringify([command.text, command.images, command.inputSurface]);
                const previous = steeringRequests.get(command.requestId);
                if (previous && previous.input !== input) throw new Error("This message ID was already used.");
                const result =
                    previous?.result ||
                    runtime.steerSession(
                        session.id,
                        command.text || "",
                        command.images || [],
                        command.inputSurface,
                        assertCommandTarget,
                    );
                steeringRequests.set(command.requestId, { input, result });
                try {
                    response.end(JSON.stringify(await result));
                } catch (error) {
                    if (steeringRequests.get(command.requestId)?.result === result)
                        steeringRequests.delete(command.requestId);
                    throw error;
                }
                return;
            }
            if (command.action === "cancel" || command.action === "stop") {
                response.end(JSON.stringify(runtime.cancelSession(session.id)));
                return;
            }
            if (command.action === "answer" && command.interactionId && command.response) {
                const interaction = session.getActiveInteractions().get(command.interactionId);
                if (!interaction?.answer || interaction.abortController?.signal.aborted) {
                    throw new Error("This question has already been answered or interrupted.");
                }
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
            if (response.headersSent) {
                response.destroy();
                return;
            }
            response.statusCode = error instanceof LiveSessionUnavailableError ? 410 : 409;
            response.end(JSON.stringify({ error: wireError(error instanceof Error ? error : String(error)) }));
        }
    });
    // node:net accepts Windows named pipes; Bun's HTTP listener treats those names as Unix paths.
    const listener = createSocketServer((socket) => {
        sockets.add(socket);
        socket.once("close", () => {
            sockets.delete(socket);
            activeResponses.delete(socket);
        });
        server.emit("connection", socket);
    });

    const unsubscribe = runtime.subscribeSessionEvents(session.id, (event) => {
        if (event.type === "cancellation" && event.aborted) canceled = true;
        if (ended) return;
        if (attentionStreams.size && event.type === "attention_requested") {
            const frame = `data: ${JSON.stringify(event)}\n\n`;
            for (const response of attentionStreams) writeFrame(response, frame);
        }
        if (!streams.size) return;
        try {
            const frame: LiveSessionFrame = {
                type: "event",
                event: projectWireEvent(event),
                ...(event.type === "usage" && { contextUsage: runtime.getSessionSnapshot(session.id)?.contextUsage }),
                ...(event.type === "interaction_requested" && {
                    interaction: serializeInteraction(
                        event.interactionId,
                        session.getActiveInteractions().get(event.interactionId),
                    ),
                }),
            };
            const line = `${JSON.stringify(frame)}\n`;
            for (const response of streams) writeFrame(response, line);
        } catch {
            // An unsendable event must not break Runtime. End incomplete deliveries rather than losing an update.
            for (const response of streams) response.destroy();
        }
    });

    let removeDescriptor: () => Promise<void>;
    try {
        await new Promise<void>((resolve, reject) => {
            listener.once("error", reject);
            listener.listen({ path, readableAll: false, writableAll: false }, () => {
                listener.off("error", reject);
                resolve();
            });
        });
        if (platform !== "win32") await chmod(path, 0o600);
        ready = true;
        removeDescriptor = await publishLiveSessionTarget(target);
    } catch (error) {
        unsubscribe();
        listener.close();
        for (const socket of sockets) socket.destroy();
        throw error;
    }

    return {
        target,
        wasCanceled: () => canceled,
        stopAcceptingCommands: () => {
            acceptingCommands = false;
        },
        async drainSteering() {
            if (steeringRequests.size) {
                await Promise.allSettled([...steeringRequests.values()].map(({ result }) => result));
            }
        },
        async settle(outcome) {
            if (ended) return;
            ended = true;
            unsubscribe();
            listener.close();
            const terminal: LiveSessionFrame = { type: "terminal", outcome };
            const line = `${JSON.stringify(terminal)}\n`;
            for (const stream of streams) {
                writeFrame(stream, line);
                stream.end();
            }
            for (const stream of attentionStreams) stream.end();
            for (const socket of sockets) {
                if (!activeResponses.has(socket)) socket.end();
                // Let replies flush, but a stuck reader or partial request cannot hold the operation open.
                const deadline = setTimeout(() => socket.destroy(), LIVE_REQUEST_TIMEOUT_MS);
                deadline.unref();
                socket.once("close", () => clearTimeout(deadline));
            }
            steeringRequests.clear();
            await removeDescriptor().catch(() => {});
        },
    };
}

function serializeInteraction(id: string, active: ActiveInteractionRecord | undefined): WireInteraction | undefined {
    const request = active?.request;
    if (!request) return undefined;
    if (request.type !== "plan_review" || !request._meta) return { request: { ...request, id } };
    const { refreshPlanReview: _refresh, ...meta } = request._meta;
    return {
        request: { ...request, id, _meta: meta },
        ...(active?.planReviewSubmissionSource && {
            canRecordPlanReviewSubmission: true,
            planReviewSegmentId: active.planReviewSegmentId,
        }),
    };
}

function projectWireEvent(event: SessionRuntimeEvent): SessionRuntimeEvent {
    if (event.type === "terminal_error" && event.error instanceof Error)
        return { ...event, error: event.error.message };
    return event;
}
