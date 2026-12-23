import type { SessionManager } from "@earendil-works/pi-coding-agent";
import type { SessionTranscriptReader, SessionTranscriptWriter } from "./transcript-records.ts";

export const REQUEST_ATTEMPT_CUSTOM_TYPE = "runwield.request_attempt";

type RequestAttemptBranch = Pick<SessionTranscriptReader, "getBranch">;
type RequestAttemptWriter = Pick<SessionManager, "appendCustomEntry">;
type RequestDispatchTranscript = Pick<SessionManager, "getBranch" | "appendCustomEntry">;

export const BACKEND_CONTINUATION_REQUEST = "Continue the active agent task after the previous backend failed.";
export const INTERRUPTED_CONTINUATION_REQUEST = "Continue the active agent task from the saved Session context.";

export type RequestDispatchKind =
    "interactive" | "plan_execution" | "quick_fix" | "validation_repair" | "background_task_result";

export type RequestPromptMode = "original" | "continuation";
export type RequestAttemptPhase = "started" | "completed" | "failed";

export interface RequestAttemptEntry {
    version: 1;
    requestId: string;
    attemptId: string;
    requestHash: string;
    dispatchKind: RequestDispatchKind;
    backend: string;
    phase: RequestAttemptPhase;
    promptMode: RequestPromptMode;
    requestRecorded: boolean;
    taskId?: string;
    receiptId?: string;
}

export interface PreparedRequestDispatch {
    requestId: string;
    attemptId: string;
    userRequest: string;
    promptMode: RequestPromptMode;
    requestHash: string;
    dispatchKind: RequestDispatchKind;
    backend: string;
    requestRecorded: boolean;
    taskId?: string;
    receiptId?: string;
}

export interface PrepareRequestDispatchOptions {
    userRequest: string;
    dispatchKind: RequestDispatchKind;
    backend: string;
    taskId?: string;
    receiptId?: string;
    /** True only when the caller explicitly continues the preceding unfinished request. */
    resumePreviousRequest?: boolean;
    /**
     * A request identity owned by a controller that runs several backend attempts as one
     * unfinished unit of work. Each attempt gets a new attempt ID and the supplied prompt,
     * while counters and stop records accumulate under this request ID.
     */
    controllerRequestId?: string;
}

interface LocatedRequestAttempt {
    attempt: RequestAttemptEntry;
    entryIndex: number;
}

interface TranscriptCustomEntry {
    type?: string;
    customType?: string;
    data?: RequestAttemptEntry;
}

/**
 * Start one backend attempt. A failed request keeps its request ID. The next
 * attempt gets a new attempt ID and sends a small continuation prompt when the
 * original user message is already in the transcript.
 *
 * A controller-owned request supplies its own ID: every attempt keeps that ID,
 * gets a new attempt ID, and sends the prompt the controller supplied for it.
 */
export function prepareRequestDispatch(
    sessionManager: RequestDispatchTranscript,
    options: PrepareRequestDispatchOptions,
): PreparedRequestDispatch {
    const userRequestHash = hashRequest(options.userRequest);
    const previous = options.controllerRequestId ? null : readLatestUnfinishedAttempt(sessionManager);
    const matchesPreviousScope =
        previous?.attempt.receiptId === options.receiptId &&
        previous?.attempt.dispatchKind === options.dispatchKind &&
        (options.taskId
            ? previous.attempt.taskId === options.taskId ||
              (previous.attempt.taskId === undefined && previous.attempt.requestHash === userRequestHash)
            : previous.attempt.taskId === undefined && previous.attempt.requestHash === userRequestHash);
    const continuesPreviousRequest = matchesPreviousScope && options.resumePreviousRequest === true;
    const continuedAttempt = previous && continuesPreviousRequest ? previous.attempt : null;
    const requestRecorded =
        continuedAttempt && previous
            ? continuedAttempt.requestRecorded || hasUserMessageAfter(sessionManager, previous.entryIndex)
            : false;
    const requestHash = continuedAttempt?.requestHash || userRequestHash;
    const requestId =
        options.controllerRequestId ||
        (continuedAttempt ? continuedAttempt.requestId : `request:${crypto.randomUUID()}`);
    const promptMode: RequestPromptMode = continuedAttempt && requestRecorded ? "continuation" : "original";
    const continuationRequest =
        continuedAttempt?.phase === "started" ? INTERRUPTED_CONTINUATION_REQUEST : BACKEND_CONTINUATION_REQUEST;
    const prepared: PreparedRequestDispatch = {
        requestId,
        attemptId: `attempt:${crypto.randomUUID()}`,
        userRequest: promptMode === "continuation" ? continuationRequest : options.userRequest,
        promptMode,
        requestRecorded,
        requestHash,
        dispatchKind: options.dispatchKind,
        backend: options.backend,
        ...(options.taskId || continuedAttempt?.taskId ? { taskId: options.taskId || continuedAttempt?.taskId } : {}),
    };
    if (options.receiptId) prepared.receiptId = options.receiptId;
    appendAttempt(sessionManager, prepared, "started", requestRecorded);
    return prepared;
}

/** Record successful settlement of the prepared attempt. */
export function completeRequestDispatch(sessionManager: RequestAttemptWriter, prepared: PreparedRequestDispatch): void {
    appendAttempt(sessionManager, prepared, "completed", true);
}

/** Record failure and retain evidence that the original prompt reached the transcript. */
export function failRequestDispatch(
    sessionManager: RequestAttemptWriter,
    prepared: PreparedRequestDispatch,
    requestRecorded: boolean,
): void {
    appendAttempt(sessionManager, prepared, "failed", requestRecorded || prepared.requestRecorded);
}

/** Read request attempts in the selected transcript branch, in persisted order. */
export function readRequestAttemptEntries(sessionManager: RequestAttemptBranch): RequestAttemptEntry[] {
    return (sessionManager.getBranch?.() || [])
        .filter((entry) => entry.type === "custom" && entry.customType === REQUEST_ATTEMPT_CUSTOM_TYPE)
        .map((entry) => (entry as TranscriptCustomEntry).data)
        .filter((entry): entry is RequestAttemptEntry => Boolean(entry));
}

/** A started attempt counts only once its user prompt reaches the Pi transcript. */
export function hasRecordedRequestDispatch(sessionManager: Pick<SessionManager, "getEntries">, taskId: string) {
    const inRequest = new Set<string>();
    for (const entry of sessionManager.getEntries()) {
        if (entry.type === "custom" && entry.customType === REQUEST_ATTEMPT_CUSTOM_TYPE) {
            const attempt = (entry as TranscriptCustomEntry).data;
            if (attempt?.taskId === taskId && attempt.phase === "completed") return true;
            if (attempt?.phase === "started" && attempt.taskId === taskId) inRequest.add(entry.id);
            continue;
        }
        if (entry.parentId && inRequest.has(entry.parentId)) {
            if (entry.type === "message" && entry.message.role === "user") return true;
            inRequest.add(entry.id);
        }
    }
    return false;
}

/** Carry an existing attempt into a replacement transcript without allocating new identities. */
export function recordRequestAttemptSnapshot(
    sessionManager: SessionTranscriptWriter,
    attempt: RequestAttemptEntry,
): void {
    sessionManager.appendCustomEntry?.(REQUEST_ATTEMPT_CUSTOM_TYPE, { ...attempt });
}

function appendAttempt(
    sessionManager: RequestAttemptWriter,
    prepared: PreparedRequestDispatch,
    phase: RequestAttemptPhase,
    requestRecorded: boolean,
): void {
    sessionManager.appendCustomEntry(REQUEST_ATTEMPT_CUSTOM_TYPE, {
        version: 1,
        requestId: prepared.requestId,
        attemptId: prepared.attemptId,
        requestHash: prepared.requestHash,
        dispatchKind: prepared.dispatchKind,
        backend: prepared.backend,
        phase,
        promptMode: prepared.promptMode,
        requestRecorded,
        ...(prepared.taskId ? { taskId: prepared.taskId } : {}),
        ...(prepared.receiptId ? { receiptId: prepared.receiptId } : {}),
    } satisfies RequestAttemptEntry);
}

function readLatestUnfinishedAttempt(sessionManager: Pick<SessionManager, "getBranch">): LocatedRequestAttempt | null {
    const entries = sessionManager.getBranch();
    for (let entryIndex = entries.length - 1; entryIndex >= 0; entryIndex -= 1) {
        const entry = entries[entryIndex];
        if (entry.type !== "custom" || entry.customType !== REQUEST_ATTEMPT_CUSTOM_TYPE) continue;
        const attempt = (entry as TranscriptCustomEntry).data;
        if (!attempt || (attempt.phase !== "started" && attempt.phase !== "failed")) return null;
        return { attempt, entryIndex };
    }
    return null;
}

function hasUserMessageAfter(sessionManager: Pick<SessionManager, "getBranch">, entryIndex: number): boolean {
    return sessionManager
        .getBranch()
        .slice(entryIndex + 1)
        .some((entry) => {
            if (entry.type !== "message") return false;
            return entry.message.role === "user";
        });
}

function hashRequest(value: string): string {
    const mask = (1n << 128n) - 1n;
    let hash = 0x6c62272e07bb014262b821756295c58dn;
    for (let index = 0; index < value.length; index += 1) {
        hash ^= BigInt(value.charCodeAt(index));
        hash = (hash * 0x1000000000000000000013bn) & mask;
    }
    return hash.toString(16).padStart(32, "0");
}
