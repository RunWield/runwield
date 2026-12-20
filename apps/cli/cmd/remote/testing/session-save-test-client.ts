import { sessionExecutionPreparationHost } from "@runwield/session-runtime/execution-setup";
import { codingAgent } from "@runwield/pi-ai/coding-agent";
import { resizeImage, type FileEntry } from "@earendil-works/pi-coding-agent";
import { Buffer } from "node:buffer";
import { appendFileSync, mkdirSync, renameSync, writeFileSync } from "node:fs";
import { stdinStream } from "../../../../../test-support/stdin-stream.ts";
import process from "node:process";
/** Real remote subprocess used by the focused Session transport tests. */
import {
    createRemoteRootSessionManager,
    getRemoteSessionSaveBridge,
    type RemoteSessionSaveBridge,
} from "@runwield/session-runtime/remote/save";
import { createRootSessionManager, getRunWieldSessionsBaseDir } from "@runwield/session-runtime/persistence/host";
import { openFileSessionStore } from "@runwield/session-runtime/persistence/file-store";
import { HostedSession } from "@runwield/session-runtime/host";
import { recordManualModelSelection } from "@runwield/session-runtime/transcript";
import { configureRemotePersonalResources } from "../personal-resources.ts";
import { workflowEvents, WORKFLOW_TOOL_EVENT_CUSTOM_TYPE } from "@runwield/workflow/events";
import { MAX_SESSION_BYTES, sessionDigest } from "@runwield/session-runtime/persistence/jsonl";
import { type RemotePlanReviewAttachmentQuery, type RemoteSessionConnection } from "@runwield/session-runtime/remote";
import type { RemoteModelConnection } from "@runwield/pi-ai/remote-models";
import { makeSaveAgent } from "./session-save-agent-fixture.ts";
import { sessionImageAttachments } from "@runwield/session-runtime/host/image-attachments";

interface ClientInput {
    connection: RemoteSessionConnection;
    cwd: string;
    marker: string;
    mount: string;
    mode:
        | "save"
        | "bridge-override"
        | "fault"
        | "manual-fault"
        | "workflow"
        | "sequence-handoff"
        | "lifecycle"
        | "mount"
        | "reload"
        | "review-image"
        | "review-image-reload"
        | "worker-fault"
        | "turn"
        | "agent-fault"
        | "attachment"
        | "allocation-fault"
        | "oversized";
    measure?: boolean;
    holdWorkerAppend?: boolean;
    home?: string;
    modelConnection?: RemoteModelConnection;
    faultPoint?: "before-prompt" | "before-tool" | "after-tool" | "tool-hook";
    blockedMethod?: string;
    faultGate?: string;
    reviewImage?: RemotePlanReviewAttachmentQuery;
}

function imageEvidence(data: string, mimeType: string) {
    const bytes = Buffer.from(data, "base64");
    return { digest: sessionDigest(bytes), byteLength: bytes.length, mimeType };
}

function lastUserImage(entries: FileEntry[]) {
    const entry = entries.findLast((item) => item.type === "message" && item.message.role === "user");
    if (entry?.type !== "message" || entry.message.role !== "user" || !Array.isArray(entry.message.content))
        throw new Error("Missing saved Pi user message");
    const image = entry.message.content.find((block) => block.type === "image");
    if (!image) throw new Error("Missing saved Pi image");
    return imageEvidence(image.data, image.mimeType);
}

function denied(action: () => void): boolean {
    try {
        action();
        return false;
    } catch {
        return true;
    }
}

/** Private one-line stdin also supports the compiled SSH client; credentials are never CLI arguments. */
let inputReader: ReadableStreamDefaultReader<Uint8Array> | undefined;
let inputChunk = new Uint8Array();
let inputOffset = 0;
async function readInputByte(): Promise<number | null> {
    if (inputOffset === inputChunk.length) {
        const result = await (inputReader ??= stdinStream().getReader()).read();
        if (result.done) return null;
        inputChunk = new Uint8Array(result.value);
        inputOffset = 0;
    }
    return inputChunk[inputOffset++] ?? null;
}

async function privateInput(): Promise<ClientInput> {
    const argument = process.argv[2];
    if (argument) return JSON.parse(argument);
    const bytes: number[] = [];
    for (let byte = await readInputByte(); byte !== null; byte = await readInputByte()) {
        if (byte === 10) return JSON.parse(new TextDecoder().decode(new Uint8Array(bytes)));
        bytes.push(byte);
        if (bytes.length > 65536) throw new Error("Private input too large");
    }
    throw new Error("Missing private input");
}
const input = await privateInput();
// The Sequence fixture uses the local Plan owner with a real remote Session journal.
if (input.mode !== "sequence-handoff") configureRemotePersonalResources({ globalRoot: input.mount });
interface SaveSample {
    kind: string;
    sequence: number;
    latencyMs: number;
    accepted: boolean;
}
const samples: SaveSample[] = [];
let hydratedContents = "";
let saveWorker: Worker | undefined;
// Measure the real bridge at its Worker boundary, without replacing persistence.
const workerClass = globalThis.Worker;
const load = Atomics.load;
interface SampledWorkerRequest {
    payload: string;
    result: SharedArrayBuffer;
}
let pendingSample: { request: SampledWorkerRequest; start: number } | undefined;
if (input.mode === "worker-fault") {
    globalThis.Worker = class extends workerClass {
        constructor(url: string | URL, options?: WorkerOptions) {
            super(url, options);
            saveWorker = this;
        }
    };
}
if (input.measure) {
    globalThis.Worker = class extends workerClass {
        override postMessage(request: SampledWorkerRequest) {
            pendingSample = { request, start: performance.now() };
            // Model a stalled Worker, so the main-thread deadline must wake the caller itself.
            if (input.holdWorkerAppend && JSON.parse(request.payload).kind === "append") return;
            super.postMessage(request);
        }
    };
    Atomics.load = new Proxy(load, {
        apply(target, receiver, args) {
            const value = Reflect.apply(target, receiver, args);
            const sample = pendingSample;
            if (sample && args[0].buffer === sample.request.result && args[1] === 0 && value !== 0) {
                const payload = JSON.parse(sample.request.payload);
                const accepted = value === 1;
                samples.push({
                    kind: payload.kind,
                    sequence: payload.sequence,
                    latencyMs: performance.now() - sample.start,
                    accepted,
                });
                if (accepted && payload.kind === "hydrate") {
                    const length = load(new Int32Array(sample.request.result, 0, 2), 1);
                    const text = new TextDecoder().decode(new Uint8Array(sample.request.result, 8, length));
                    hydratedContents = JSON.parse(text).contents;
                }
                pendingSample = undefined;
            }
            return value;
        },
    });
}
let bridgeForCleanup: RemoteSessionSaveBridge | undefined;
try {
    const connection =
        input.mode === "bridge-override"
            ? {
                  ...input.connection,
                  request() {
                      throw new Error("Caller replaced persistence");
                  },
              }
            : input.connection;
    const manager = await createRemoteRootSessionManager(input.cwd, connection);
    const bridge = getRemoteSessionSaveBridge(manager)!;
    bridgeForCleanup = bridge;
    if (input.mode === "bridge-override") {
        if (
            Reflect.set(bridge, "request", () => {
                throw new Error("Replacement save");
            })
        ) {
            throw new Error("Remote persistence bridge is replaceable");
        }
        if (
            Reflect.set(Object.getPrototypeOf(bridge), "request", () => {
                throw new Error("Replacement prototype");
            })
        ) {
            throw new Error("Remote persistence prototype is replaceable");
        }
    }
    const retainedRead = manager.getEntries;
    const retainedWrite = manager.appendSessionInfo;
    if (input.mode === "review-image") {
        if (!input.reviewImage) throw new Error("Missing Plan review image reference");
        const original = bridge.readPlanReviewAttachment(input.reviewImage);
        const resized = await resizeImage(Buffer.from(original.base64, "base64"), original.mimeType, {
            maxWidth: 3500,
            maxHeight: 3500,
            maxBytes: 26 * 1024 * 1024,
            jpegQuality: 100,
        });
        if (!resized?.wasResized || resized.data === original.base64 || resized.data.length <= MAX_SESSION_BYTES)
            throw new Error("Fixture requires a transformed Pi image above the general Session request limit");
        const normalizedImage = imageEvidence(resized.data, resized.mimeType);
        const failed = denied(() =>
            manager.appendMessage({
                role: "user",
                content: [{ type: "image", data: resized.data, mimeType: resized.mimeType }],
                timestamp: Date.now(),
            }),
        );
        if (failed) {
            console.log(
                JSON.stringify({
                    normalizedImage,
                    failed,
                    aborted: bridge.signal.aborted,
                    readStopped: denied(() => retainedRead()),
                    inspectStopped: denied(() => bridge.request("inspect")),
                }),
            );
        } else {
            const savedImage = lastUserImage(manager.getEntries());
            console.log(JSON.stringify({ normalizedImage, savedImage }));
        }
    } else if (input.mode === "review-image-reload") {
        const savedImage = lastUserImage(manager.getEntries());
        console.log(JSON.stringify({ savedImage, file: manager.getSessionFile() ?? null }));
    } else if (input.mode === "allocation-fault" || input.mode === "oversized") {
        const allocator = globalThis.SharedArrayBuffer;
        let allocationAttempted = false;
        // Model a genuine memory-allocation refusal in this isolated caller, not Session machinery.
        globalThis.SharedArrayBuffer = new Proxy(allocator, {
            construct() {
                allocationAttempted = true;
                throw new RangeError("Shared memory allocation refused");
            },
        });
        let failed;
        try {
            failed = denied(() =>
                bridge.request(
                    input.mode === "oversized" ? "attachment" : "inspect",
                    input.mode === "oversized" ? "x".repeat(MAX_SESSION_BYTES + 1) : "",
                ),
            );
        } finally {
            globalThis.SharedArrayBuffer = allocator;
        }
        console.log(
            JSON.stringify({
                failed,
                allocationAttempted,
                readStopped: denied(() => retainedRead()),
                writeStopped: denied(() => retainedWrite("no progress")),
                inspectStopped: denied(() => bridge.request("inspect")),
            }),
        );
    } else if (input.mode === "turn" || input.mode === "agent-fault") {
        const contexts: string[] = [];
        let effects = 0;
        const fault = () => recordManualModelSelection(manager, "test-provider", "selected-model");
        const session = await makeSaveAgent({
            cwd: input.cwd,
            home: input.home ?? input.mount,
            manager,
            contexts,
            modelConnection: input.modelConnection,
            execute: () => {
                effects++;
                appendFileSync(input.marker, "effect\n");
                if (input.mode === "agent-fault" && input.faultPoint === "after-tool") fault();
                return Promise.resolve("remote-effect-complete");
            },
        });
        if (input.mode === "agent-fault" && input.faultPoint === "tool-hook") {
            const beforeTool = session.agent.beforeToolCall;
            session.agent.beforeToolCall = async (context, signal) => {
                const result = await beforeTool?.(context, signal);
                fault();
                return result;
            };
        }
        bridge.bindAgentSession(session);
        try {
            if (input.mode === "agent-fault") {
                if (input.faultPoint === "before-prompt") fault();
                if (input.faultPoint === "before-tool") {
                    session.subscribe((event) => {
                        if (event.type === "message_end" && event.message.role === "assistant") fault();
                    });
                }
                let stopped = false;
                try {
                    await codingAgent.prompt(
                        session,
                        { text: "Use remote_effect once." },
                        { expandPromptTemplates: false },
                    );
                } catch {
                    stopped = true;
                }
                let nextPromptStopped = false;
                try {
                    await codingAgent.prompt(session, { text: "Do not continue." }, { expandPromptTemplates: false });
                } catch {
                    nextPromptStopped = true;
                }
                await new Promise((resolve) => setTimeout(resolve, 10));
                console.log(
                    JSON.stringify({
                        stopped,
                        nextPromptStopped,
                        disposeFailed: denied(() => session.dispose()),
                        effects,
                        modelRequests: contexts.length,
                        unhealthy: denied(() => bridge.assertHealthy()),
                    }),
                );
            } else {
                await codingAgent.prompt(
                    session,
                    { text: "Use remote_effect once. " + "Owned verification context. ".repeat(200) },
                    {
                        expandPromptTemplates: false,
                    },
                );
                manager.appendCustomEntry("runwield.verification", { effect: "finished" });
                const compaction = await session.compact("Summarize this owned verification turn.");
                const entries = manager.getEntries();
                console.log(
                    JSON.stringify({
                        entries: entries.length,
                        types: entries.map((entry) => entry.type),
                        roles: entries.filter((entry) => entry.type === "message").map((entry) => entry.message.role),
                        effects,
                        summary: compaction.summary,
                        file: manager.getSessionFile() ?? null,
                    }),
                );
            }
        } finally {
            if (input.mode !== "agent-fault") session.dispose();
        }
    } else if (input.mode === "attachment") {
        const image = await sessionImageAttachments.persist(
            { base64: "AQIDBA==", mimeType: "image/png" },
            manager,
            input.cwd,
        );
        manager.appendCustomEntry("runwield.image", image);
        console.log(JSON.stringify(image));
    } else if (input.mode === "reload") {
        console.log(JSON.stringify({ entries: manager.getEntries().length, file: manager.getSessionFile() ?? null }));
    } else if (input.mode === "lifecycle") {
        const stopped = denied(() =>
            Reflect.get(manager, input.blockedMethod ?? "newSession")(`${input.cwd}/must-not-write.jsonl`),
        );
        console.log(JSON.stringify({ stopped, readStopped: denied(() => retainedRead()) }));
    } else if (input.mode === "mount") {
        // A detached mount must not become an alternate local writer root.
        renameSync(input.mount, `${input.mount}-detached`);
        mkdirSync(input.mount);
        const storeStopped = denied(() => openFileSessionStore({ baseDir: `${input.mount}/sessions` }));
        const locatorStopped = denied(() => getRunWieldSessionsBaseDir());
        let lifecycleStopped = false;
        try {
            await createRootSessionManager("new", input.cwd);
        } catch {
            lifecycleStopped = true;
        }
        manager.appendCustomEntry("runwield.test", { mount: "detached" });
        console.log(
            JSON.stringify({ storeStopped, locatorStopped, lifecycleStopped, file: manager.getSessionFile() ?? null }),
        );
    } else if (input.mode === "manual-fault") {
        const hostedSession = new HostedSession({ id: "remote-manual-fault", cwd: input.cwd, sessionManager: manager });
        const root = { dispose() {} };
        hostedSession.setRootAgentSession(root);
        const event = workflowEvents(hostedSession).publish({
            toolCallId: "before-fault",
            kind: "plan_review",
            payload: { outcome: "approved_execute", planName: "remote-plan" },
        });
        // This production recorder deliberately swallows persistence failures.
        recordManualModelSelection(manager, "test-provider", "selected-model");
        const readStopped = denied(() => retainedRead());
        const writeStopped = denied(() => retainedWrite("must not authorize progress"));
        const progressStopped = denied(() =>
            workflowEvents(hostedSession).publish({
                toolCallId: "after-fault",
                kind: "plan_review",
                payload: { outcome: "approved_execute", planName: "remote-plan" },
            }),
        );
        const pendingStopped = denied(() => workflowEvents(hostedSession).pending());
        const settlementStopped = denied(() => workflowEvents(hostedSession).settle(event));
        const inspectStopped = denied(() => bridge.request("inspect"));
        console.log(
            JSON.stringify({
                readStopped,
                writeStopped,
                progressStopped,
                pendingStopped,
                settlementStopped,
                inspectStopped,
            }),
        );
    } else if (input.mode === "sequence-handoff") {
        const { recoverSequencePlanningOutcome } = await import("@runwield/session-runtime/host/plan-submission");
        const { openCheckoutWorkflow } = await import("@runwield/workflow/checkout");
        const { SessionManager } = await import("@earendil-works/pi-coding-agent");
        const cwd = input.cwd;
        const authoring = new HostedSession({ id: "sequence-fixture-authoring", cwd });
        authoring.setRootAgentSession({ dispose() {} });
        authoring.beginTurn("author");
        authoring.setInteractionAdapter({ requestInteraction: () => ({ outcome: "canceled" }) });
        const { createWritePlanTool } = await import("@runwield/session-runtime/host/native-tools/write-plan");
        const author = createWritePlanTool(cwd, authoring);
        const context = {} as import("@earendil-works/pi-coding-agent").ExtensionToolContext;
        const parent = await author.execute(
            "author-parent",
            {
                name: "sequence",
                body: "# Sequence",
                type: "sequence",
            },
            undefined,
            undefined,
            context,
        );
        const parentId = parent.details?.id;
        if (!parentId) throw new Error("The parent Plan was not saved.");
        await author.execute(
            "author-child",
            {
                name: "first",
                body: "# First child",
                parentId,
                settings: { order: 1, executionAgent: "engineer", collaborationRecommendation: "autonomous" },
            },
            undefined,
            undefined,
            context,
        );
        const original = new HostedSession({ id: "remote-sequence", cwd, sessionManager: manager });
        original.setRootAgentSession({ dispose() {} });
        original.beginTurn("remote-approval");
        let reviews = 0;
        original.setInteractionAdapter({
            requestInteraction: (request) => {
                reviews++;
                const version = request._meta?.displayedVersion;
                const documents = request._meta?.sequenceDocuments;
                if (!version || !documents) throw new Error("The native Sequence did not open.");
                return {
                    outcome: "accepted",
                    _meta: {
                        documentRevision: version.documentRevision,
                        sequenceDecision: {
                            approved: true,
                            approvalAction: "run",
                            documents: documents.map(({ planId, plan }) => ({ planId, plan })),
                        },
                    },
                };
            },
        });
        const submit = (session: HostedSession, toolCallId: string) =>
            createWritePlanTool(cwd, session).execute(
                toolCallId,
                { id: parentId, mode: "review" },
                undefined,
                undefined,
                {} as import("@earendil-works/pi-coding-agent").ExtensionToolContext,
            );
        manager.appendMessage({ role: "user", content: "Approve the Sequence.", timestamp: Date.now() });
        const approved = await submit(original, "original");
        const abandoned = workflowEvents(original).claim({ kinds: ["plan_review"], owningSession: null });
        if (!abandoned || approved.details?.outcome !== "approved_execute")
            throw new Error("Sequence was not approved.");
        writeFileSync(input.marker, "Sequence approved");
        if ((await readInputByte()) !== 1) throw new Error("The test did not release the Sequence handoff.");
        const entries = manager.getEntries().map((entry) => {
            if (
                entry.type === "custom" &&
                entry.customType === WORKFLOW_TOOL_EVENT_CUSTOM_TYPE &&
                entry.data &&
                typeof entry.data === "object" &&
                "eventId" in entry.data &&
                entry.data.eventId === abandoned.eventId &&
                "state" in entry.data &&
                entry.data.state === "accepted"
            )
                return { ...entry, data: { ...entry.data, kind: "plan_written" } };
            return entry;
        });
        const fresh = new HostedSession({
            id: "fresh-after-remote",
            cwd,
            sessionManager: SessionManager.inMemory(cwd, undefined, [manager.getHeader()!, ...entries]),
        });
        fresh.setRootAgentSession({ dispose() {} });
        fresh.beginTurn("recover");
        fresh.setInteractionAdapter({
            requestInteraction(request) {
                if (request.type !== "select") throw new Error("The saved approval should not need another review.");
                return { outcome: "selected", value: "proceed" };
            },
        });
        const recovered = await recoverSequencePlanningOutcome(fresh, "sequence", cwd, "planner");
        const evidence = recovered?.outcome === "approved_execute" && recovered.approval;
        if (!evidence) throw new Error("The saved Session lost its approved execution request.");
        if (await recoverSequencePlanningOutcome(fresh, "sequence", cwd, "planner"))
            throw new Error("The saved approval was recovered twice.");
        const workflow = await openCheckoutWorkflow({ cwd, planName: evidence.planName, planId: evidence.planId });
        const attempt = await workflow.startOrResume({
            hostedSession: fresh,
            executionHost: sessionExecutionPreparationHost(fresh),
            executionCheckout: cwd,
            expectedRevision: evidence.revision,
            reviewOperationId: evidence.reviewOperationId,
        });
        console.log(
            JSON.stringify({
                reviews,
                started: attempt.state.executionStarted,
                file: manager.getSessionFile() ?? null,
            }),
        );
    } else if (input.mode === "workflow") {
        const hostedSession = new HostedSession({ id: "remote-workflow", cwd: input.cwd, sessionManager: manager });
        const root = { dispose() {} };
        hostedSession.setRootAgentSession(root);
        const waited = workflowEvents(hostedSession).wait({ kinds: ["plan_review"], owningSession: root });
        workflowEvents(hostedSession).publish({
            toolCallId: "remote-plan-call",
            kind: "plan_review",
            payload: { outcome: "approved_execute", planName: "remote-plan" },
        });
        const event = await waited;
        writeFileSync(input.marker, event.eventId);
        workflowEvents(hostedSession).settle(event);
        console.log(
            JSON.stringify({
                kind: event.kind,
                pending: workflowEvents(hostedSession).pending().length,
                file: manager.getSessionFile() ?? null,
            }),
        );
    } else if (input.mode === "fault" || input.mode === "worker-fault") {
        if (input.mode === "worker-fault") saveWorker?.terminate();
        const failed = denied(() => manager.appendCustomEntry("runwield.test", { effect: "already finished" }));
        const readStopped = denied(() => retainedRead());
        const writeStopped = denied(() => retainedWrite("must not authorize progress"));
        const inspectStopped = denied(() => bridge.request("inspect"));
        if (!failed) writeFileSync(input.marker, "dependent action");
        if (input.faultGate) {
            const pendingGate = `${input.faultGate}.${crypto.randomUUID()}.tmp`;
            writeFileSync(pendingGate, JSON.stringify({ failed, readStopped, writeStopped, inspectStopped }), {
                flag: "wx",
            });
            renameSync(pendingGate, input.faultGate);
            // Keep the failed manager alive while the parent releases the late network response.
            await readInputByte();
            console.log(
                JSON.stringify({
                    failed,
                    readStopped,
                    writeStopped,
                    inspectStopped,
                    lateReadStopped: denied(() => retainedRead()),
                    lateWriteStopped: denied(() => retainedWrite("late progress")),
                    lateInspectStopped: denied(() => bridge.request("inspect")),
                }),
            );
        } else {
            console.log(JSON.stringify({ failed, readStopped, writeStopped, inspectStopped }));
        }
    } else {
        manager.appendCustomEntry("runwield.test", { immutable: true });
        writeFileSync(input.marker, "dependent action");
        manager.appendMessage({ role: "user", content: "hello", timestamp: Date.now() });
        manager.appendCompaction("summary", manager.getEntries()[1].id, 12);
        console.log(
            JSON.stringify({
                entries: manager.getEntries().length,
                file: manager.getSessionFile() ?? null,
                persisted: manager.isPersisted(),
                cwd: manager.getCwd(),
            }),
        );
    }
} finally {
    if (pendingSample) {
        // A deadline ends the request before another Atomics.load observes its terminal slot.
        const payload = JSON.parse(pendingSample.request.payload);
        samples.push({
            kind: payload.kind,
            sequence: payload.sequence,
            latencyMs: performance.now() - pendingSample.start,
            accepted: false,
        });
    }
    bridgeForCleanup?.close();
    globalThis.Worker = workerClass;
    Atomics.load = load;
    if (input.measure) console.log(JSON.stringify({ samples, hydratedContents }));
}
