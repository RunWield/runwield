import { request as httpRequest, type IncomingMessage } from "node:http";
import type { LiveSessionFrame } from "./connection.ts";
import type { RuntimeAttentionRequestedEvent } from "../events.ts";
import type { LocalFileSessionStore } from "../persistence.ts";
import {
    legacyLiveSocketPath,
    liveSocketPath,
    readLiveSessionTargets,
    targetKey,
    type LiveSessionDiscovery,
    type LiveSessionTarget,
} from "./descriptor.ts";
import {
    LIVE_REQUEST_TIMEOUT_MS,
    LIVE_TARGET_HEADER,
    LiveSessionUnavailableError,
    type LiveSessionCommand,
    type LiveSessionCommandResult,
    type LiveSessionFallbackRead,
    type LiveSessionSnapshot,
    type LiveSessionUpdate,
} from "./wire.ts";

const PROBE_TIMEOUT_MS = 750;
const MAX_REPLY_LENGTH = 32 * 1024 * 1024;

type LiveSessionAddress = Pick<LiveSessionTarget, "runwieldSessionId" | "operationId">;

export interface LiveSessionAttachment {
    snapshot: LiveSessionSnapshot;
    /** Read once. A lost endpoint rejects unless the subscriber already received a terminal frame. */
    updates: AsyncIterable<LiveSessionUpdate>;
    /** Detach this subscriber only. Do not stop the Runtime operation. */
    close(): void;
}

interface LiveRequestOptions {
    target?: LiveSessionTarget;
    timeoutMs?: number;
    socketPath?: string;
    command?: LiveSessionCommand;
}

function startRequest(address: LiveSessionAddress, path: string, options: LiveRequestOptions = {}) {
    const { command, target, timeoutMs = LIVE_REQUEST_TIMEOUT_MS } = options;
    const body = command ? JSON.stringify(command) : undefined;
    const response = Promise.withResolvers<IncomingMessage>();
    const request = httpRequest(
        {
            socketPath: options.socketPath ?? liveSocketPath(address.runwieldSessionId, address.operationId),
            path,
            method: command ? "POST" : "GET",
            agent: false,
            ...(target && { headers: { [LIVE_TARGET_HEADER]: targetKey(target) } }),
        },
        response.resolve,
    );
    const deadline = setTimeout(() => request.destroy(new LiveSessionUnavailableError()), timeoutMs);
    const finishHandshake = () => clearTimeout(deadline);
    request.on("error", (error) => response.reject(new LiveSessionUnavailableError(error)));
    request.end(body);
    return { response: response.promise, finishHandshake, close: () => request.destroy() };
}

async function readJson<Reply>(
    address: LiveSessionAddress,
    path: string,
    options?: LiveRequestOptions,
): Promise<Reply> {
    const request = startRequest(address, path, options);
    try {
        const response = await request.response;
        let value: Reply & { error?: string };
        try {
            let body = "";
            response.setEncoding("utf8");
            for await (const chunk of response) {
                body += String(chunk);
                if (body.length > MAX_REPLY_LENGTH) throw new Error("The live Session response is too large.");
            }
            value = JSON.parse(body);
        } catch (error) {
            throw new LiveSessionUnavailableError(error instanceof Error ? error : undefined);
        }
        if (response.statusCode === 410) throw new LiveSessionUnavailableError();
        if (response.statusCode !== 200) throw new Error(value.error || "The live Session request failed.");
        return value;
    } finally {
        request.finishHandshake();
        request.close();
    }
}

/** Discover every reachable operation matching the supplied saved Session, Project, execution, operation or cwd. */
export function discoverLiveSessions(filter: LiveSessionDiscovery = {}): Promise<LiveSessionTarget[]> {
    return readLiveSessionTargets(filter, async (target) => {
        const found = await readJson<LiveSessionTarget>(target, "/descriptor", { target, timeoutMs: PROBE_TIMEOUT_MS });
        return targetKey(found) === targetKey(target);
    });
}

/** Send input to the selected operation. Never discover or start a replacement. */
export function commandLiveSession(
    target: LiveSessionTarget,
    command: LiveSessionCommand,
): Promise<LiveSessionCommandResult> {
    return readJson(target, "/", { command, target });
}

async function* readFrames(response: IncomingMessage): AsyncGenerator<LiveSessionFrame, void> {
    response.setEncoding("utf8");
    let pending = "";
    for await (const chunk of response) {
        pending += String(chunk);
        let boundary: number;
        while ((boundary = pending.indexOf("\n")) !== -1) {
            if (boundary > MAX_REPLY_LENGTH) throw new Error("The live Session update is too large.");
            const line = pending.slice(0, boundary);
            pending = pending.slice(boundary + 1);
            yield JSON.parse(line);
        }
        if (pending.length > MAX_REPLY_LENGTH) throw new Error("The live Session update is too large.");
    }
}

async function* readUpdates(
    frames: AsyncGenerator<LiveSessionFrame, void>,
    close: () => void,
): AsyncGenerator<LiveSessionUpdate, void> {
    try {
        for await (const frame of frames) {
            if (frame.type === "terminal") {
                yield frame;
                return;
            }
            if (frame.type !== "event") throw new LiveSessionUnavailableError();
            yield {
                type: "event",
                event: frame.event,
                ...(frame.contextUsage && { contextUsage: frame.contextUsage }),
                ...(frame.interaction && {
                    interaction: frame.interaction,
                }),
            };
        }
        throw new LiveSessionUnavailableError();
    } catch (error) {
        if (error instanceof LiveSessionUnavailableError) throw error;
        throw new LiveSessionUnavailableError(error instanceof Error ? error : undefined);
    } finally {
        close();
    }
}

/** Open one stream for current state, future events, and the operation's outcome. */
export async function attachLiveSession(target: LiveSessionTarget): Promise<LiveSessionAttachment> {
    const request = startRequest(target, "/updates", { target });
    try {
        const response = await request.response;
        if (response.statusCode !== 200) throw new LiveSessionUnavailableError();
        const frames = readFrames(response);
        const first = (await frames.next()).value;
        if (first?.type !== "snapshot" || targetKey(first.snapshot.target) !== targetKey(target)) {
            throw new LiveSessionUnavailableError();
        }
        const snapshot: LiveSessionSnapshot = {
            ...first.snapshot,
            interactions: first.snapshot.interactions.map((interaction) => interaction),
        };
        // The stream must remain open during a long turn or a wait for an answer.
        return { snapshot, updates: readUpdates(frames, request.close), close: request.close };
    } catch (error) {
        request.close();
        if (error instanceof LiveSessionUnavailableError) throw error;
        throw new LiveSessionUnavailableError(error instanceof Error ? error : undefined);
    } finally {
        request.finishHandshake();
    }
}

/** Workspace's explicit compatibility read. New callers use attach and command with a full target. */
export function readLiveSessionConnection(
    runwieldSessionId: string,
    operationId: string,
): Promise<LiveSessionFallbackRead>;
export function readLiveSessionConnection(
    runwieldSessionId: string,
    operationId: string,
    command: LiveSessionCommand,
): Promise<LiveSessionCommandResult>;
export async function readLiveSessionConnection(
    runwieldSessionId: string,
    operationId: string,
    command?: LiveSessionCommand,
) {
    const address = { runwieldSessionId, operationId };
    if (command) return await readJson<LiveSessionCommandResult>(address, "/", { command });
    const snapshot = await readJson<LiveSessionFallbackRead>(address, "/").catch((error) => {
        if (
            !(error instanceof LiveSessionUnavailableError) ||
            !(error.cause instanceof Error) ||
            !("code" in error.cause) ||
            !["ENOENT", "ECONNREFUSED"].includes(String(error.cause.code))
        )
            throw error;
        // Try only the older address for this same operation. Never fall back for input or attachment.
        return readJson<LiveSessionFallbackRead>(address, "/", {
            socketPath: legacyLiveSocketPath(runwieldSessionId, operationId),
        });
    });
    if (snapshot.operationId !== operationId) throw new LiveSessionUnavailableError();
    return snapshot;
}

/** Keep Workspace's attention subscriber until Workspace uses the full live stream. */
export async function subscribeLiveSessionAttention(
    runwieldSessionId: string,
    operationId: string,
    onEvent: (event: RuntimeAttentionRequestedEvent) => void,
): Promise<() => void> {
    const request = startRequest({ runwieldSessionId, operationId }, "/attention");
    try {
        const response = await request.response;
        if (response.statusCode !== 200) throw new LiveSessionUnavailableError();
        response.setEncoding("utf8");
        let pending = "";
        response.on("data", (chunk: string) => {
            pending += chunk;
            let boundary: number;
            try {
                while ((boundary = pending.indexOf("\n\n")) >= 0) {
                    const frame = pending.slice(0, boundary);
                    pending = pending.slice(boundary + 2);
                    if (frame.startsWith("data: ")) onEvent(JSON.parse(frame.slice(6)));
                }
                if (pending.length > MAX_REPLY_LENGTH) request.close();
            } catch {
                request.close();
            }
        });
        response.on("error", () => {});
        return request.close;
    } catch (error) {
        request.close();
        throw error;
    } finally {
        request.finishHandshake();
    }
}

/** Compatibility for Workspace's explicit wait. Watch only the operations reachable when called. */
export async function waitForLiveSessionSettlement(
    _store: LocalFileSessionStore,
    runwieldSessionId: string,
): Promise<void> {
    await Promise.all(
        (await discoverLiveSessions({ runwieldSessionId })).map(async (target) => {
            const attachment = await attachLiveSession(target).catch((error) => {
                if (!(error instanceof LiveSessionUnavailableError)) throw error;
                return null;
            });
            if (!attachment) return;
            const deadline = setTimeout(attachment.close, 30_000);
            try {
                for await (const update of attachment.updates) if (update.type === "terminal") break;
            } finally {
                clearTimeout(deadline);
                attachment.close();
            }
        }),
    );
}
