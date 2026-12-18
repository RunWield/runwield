import { createHash } from "node:crypto";
import type { AgentSession, AgentSessionEvent, CustomEntry, SessionEntry } from "@earendil-works/pi-coding-agent";
import { DEFAULT_MAX_MODEL_REQUESTS } from "@runwield/pi-ai/model-presets";
import { emitSystemStatus } from "../event-publication.ts";
import type { HostedSession } from "../hosted-session.ts";
import { LOOP_GUARD_STOP_CUSTOM_TYPE } from "./stop-marker.ts";

const LOOP_GUARD_REPEAT_CYCLES = 3;
const LOOP_GUARD_MAX_CYCLE_LENGTH = 3;

const LOOP_GUARD_TURN_CUSTOM_TYPE = "runwield.loop_guard_turn";
const LOOP_GUARD_TOOL_CUSTOM_TYPE = "runwield.loop_guard_tool";

type GuardEntryData = {
    requestId?: string;
    turnCount?: number;
    signature?: string | null;
    reason?: string;
};

/** The native Pi session and request identity tracked by one guard. */
export interface RunawayLoopGuardOptions {
    /** Active Pi session, whose current transcript branch supplies prior guard history. */
    session: AgentSession;
    /** Reuse this identity when retrying or resuming the same request. */
    requestId: string;
    /** Optional hosted session that receives a warning when the guard first stops the request. */
    hostedSession?: HostedSession;
    /** Model requests allowed before the guard stops this request. */
    maxModelRequests?: number;
    /** Observe a new model request limit stop, excluding previously saved stops. */
    onModelRequestLimit?: (modelRequestCount: number) => void;
}

type GuardCustomEntry = CustomEntry<GuardEntryData>;

/** A native Pi request reached a guard limit on this run or an earlier run. */
export class RunawayLoopGuardStoppedError extends Error {
    /** Create the user-readable error for the recorded stop reason. */
    constructor(reason: string) {
        super(`RunWield stopped this request (${reason}). Send a new instruction to continue.`);
        this.name = "RunawayLoopGuardStoppedError";
    }
}

/** The live guard subscription and stop check for one request. */
export interface RunawayLoopGuard {
    /** Remove the listener when the request settles, including when it fails. */
    dispose(): void;
    /** Throw RunawayLoopGuardStoppedError if the current branch records a stop or this guard has stopped the request. */
    throwIfStopped(): void;
}

/**
 * Attach a persistent guard to one Pi request. Only fingerprints and counters
 * are written to the transcript; tool arguments and results are never copied.
 */
export function attachRunawayLoopGuard({
    session,
    requestId,
    hostedSession,
    maxModelRequests = DEFAULT_MAX_MODEL_REQUESTS,
    onModelRequestLimit,
}: RunawayLoopGuardOptions): RunawayLoopGuard {
    const sessionManager = session.sessionManager;
    if (
        !sessionManager ||
        typeof sessionManager.getBranch !== "function" ||
        typeof sessionManager.appendCustomEntry !== "function"
    ) {
        throw new Error("Runaway loop guard requires an AgentSession with a SessionManager");
    }
    const branch = sessionManager.getBranch();

    let modelTurns = branch.reduce((count: number, entry: SessionEntry) => {
        if (!isGuardEntry(entry, LOOP_GUARD_TURN_CUSTOM_TYPE)) return count;
        return entry.data?.requestId === requestId ? Math.max(count, Number(entry.data.turnCount) || 0) : count;
    }, 0);
    const savedSignatures = branch
        .filter((entry) => isGuardEntry(entry, LOOP_GUARD_TOOL_CUSTOM_TYPE))
        .map((entry) => entry.data)
        .filter((data) => data?.requestId === requestId)
        .map((data) => data?.signature)
        .slice(-LOOP_GUARD_MAX_CYCLE_LENGTH * LOOP_GUARD_REPEAT_CYCLES);
    const toolHistory = savedSignatures
        .slice(savedSignatures.lastIndexOf(null) + 1)
        .filter((signature): signature is string => typeof signature === "string");
    const priorStop = branch
        .filter((entry) => isGuardEntry(entry, LOOP_GUARD_STOP_CUSTOM_TYPE))
        .map((entry) => entry.data)
        .filter((entry) => entry?.requestId === requestId && typeof entry.reason === "string")
        .at(-1);
    let stopReason = priorStop?.reason;
    let stopped = Boolean(stopReason);
    const toolCalls = new Map<string, { args: string; polledTaskId?: string }>();

    const stop = (reason: string, message: string): void => {
        if (stopped) return;
        stopped = true;
        stopReason = reason;
        sessionManager.appendCustomEntry(LOOP_GUARD_STOP_CUSTOM_TYPE, {
            version: 1,
            requestId,
            reason,
            stoppedAt: new Date().toISOString(),
        });
        emitSystemStatus(hostedSession, message, { level: "warning", header: "RunWield" });
        try {
            session.abort();
        } catch (_error) {
            // The provider may already have finished the current turn.
        }
    };

    const reserveModelTurn = () => {
        if (maxModelRequests > 0 && modelTurns >= maxModelRequests) {
            stop(
                "model_turn_limit",
                `Stopped this request after ${maxModelRequests} model requests. Your Session is saved; send a new instruction to continue.`,
            );
            onModelRequestLimit?.(modelTurns);
            return;
        }
        modelTurns += 1;
        sessionManager.appendCustomEntry(LOOP_GUARD_TURN_CUSTOM_TYPE, {
            version: 1,
            requestId,
            turnCount: modelTurns,
        });
    };

    const unsubscribe = session.subscribe((event: AgentSessionEvent) => {
        if (stopped) return;
        if (event.type === "turn_start") {
            reserveModelTurn();
            return;
        }
        if (event.type === "tool_execution_start") {
            const args = JSON.stringify(event.args, (_key, value) =>
                value && typeof value === "object" && !Array.isArray(value)
                    ? Object.fromEntries(Object.entries(value).sort(([left], [right]) => left.localeCompare(right)))
                    : value,
            );
            const polledTaskId =
                event.toolName === "background_task" &&
                event.args?.action === "status" &&
                typeof event.args.task_id === "string"
                    ? event.args.task_id
                    : undefined;
            toolCalls.set(event.toolCallId, { args: args ?? "undefined", polledTaskId });
            return;
        }
        if (event.type !== "tool_execution_end") return;

        const call = toolCalls.get(event.toolCallId);
        toolCalls.delete(event.toolCallId);
        const details = event.result?.details;
        if (
            call?.polledTaskId &&
            !event.isError &&
            details?.task_id === call.polledTaskId &&
            details.state === "running"
        ) {
            // An unchanged status is normal while a task runs. Break the sequence across retries too.
            toolHistory.length = 0;
            sessionManager.appendCustomEntry(LOOP_GUARD_TOOL_CUSTOM_TYPE, { version: 1, requestId, signature: null });
            return;
        }
        const args = call?.args ?? "";
        const result = JSON.stringify(event.result, (_key, value) =>
            value && typeof value === "object" && !Array.isArray(value)
                ? Object.fromEntries(Object.entries(value).sort(([left], [right]) => left.localeCompare(right)))
                : value,
        );
        const signature = createHash("sha256")
            .update(`${event.toolName}\u0000${args}\u0000${result ?? "undefined"}\u0000${Boolean(event.isError)}`)
            .digest("hex");
        toolHistory.push(signature);
        if (toolHistory.length > LOOP_GUARD_MAX_CYCLE_LENGTH * LOOP_GUARD_REPEAT_CYCLES) toolHistory.shift();
        sessionManager.appendCustomEntry(LOOP_GUARD_TOOL_CUSTOM_TYPE, {
            version: 1,
            requestId,
            signature,
        });

        const cycleLength = repeatedCycleLength(toolHistory);
        if (cycleLength === 1) {
            stop(
                "repeated_tool_result",
                `Stopped this request after the same tool call and result repeated ${LOOP_GUARD_REPEAT_CYCLES} times. Your Session is saved; send a new instruction to continue.`,
            );
        } else if (cycleLength > 1) {
            stop(
                "repeating_tool_cycle",
                `Stopped this request after a ${cycleLength}-step tool cycle repeated ${LOOP_GUARD_REPEAT_CYCLES} times. Your Session is saved; send a new instruction to continue.`,
            );
        }
    });

    return {
        dispose: unsubscribe,
        throwIfStopped: () => {
            if (stopReason) throw new RunawayLoopGuardStoppedError(stopReason);
        },
    };
}

function isGuardEntry(entry: SessionEntry, customType: string): entry is GuardCustomEntry {
    return entry.type === "custom" && entry.customType === customType;
}

function repeatedCycleLength(history: string[]): number {
    for (let cycleLength = 1; cycleLength <= LOOP_GUARD_MAX_CYCLE_LENGTH; cycleLength += 1) {
        const needed = cycleLength * LOOP_GUARD_REPEAT_CYCLES;
        if (history.length < needed) continue;
        const start = history.length - needed;
        let repeats = true;
        for (let index = cycleLength; index < needed; index += 1) {
            if (history[start + index] !== history[start + (index % cycleLength)]) {
                repeats = false;
                break;
            }
        }
        if (repeats) return cycleLength;
    }
    return 0;
}
