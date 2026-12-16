import { manifestPath } from "@runwield/session-files";
import { getRunWieldSessionDir } from "@runwield/session-runtime/persistence/host";
import type { FileSessionManifest } from "@runwield/session-runtime/persistence";
import type { JsonRecord, JsonValue } from "@runwield/parsing/jsonc";
import type { InterviewResultDetails } from "@runwield/tools";
import type {
    AgentConnection,
    AvailableCommand,
    InitializeResponse,
    PromptResponse,
    SessionConfigOption,
} from "@agentclientprotocol/sdk/unstable";
import type { Message, TranscriptContext } from "@earendil-works/pi-ai";
import type { RuntimeValidationProgress } from "@runwield/session-runtime/events";
import { readFile as fsReadFile, writeFile as fsWriteFile } from "node:fs/promises";
import { ok as assert } from "node:assert/strict";
import { assertEquals } from "../../../../../test-support/assertions.ts";
import { getSystemMessageText } from "@earendil-works/pi-ai";
import { join } from "node:path";
import { fileURLToPath as fromFileUrl } from "node:url";
import { openFileSessionStore } from "@runwield/session-runtime/persistence/file-store";
import { createRootSessionManager, resolveCreatedRootSessionPath } from "@runwield/session-runtime/persistence/host";
import { assertAcpFrameSchema } from "../../../../../test-support/integration/acp/acp-schema.ts";
import { startRunWieldAcpServer } from "../server.ts";

export interface TestServerHandle {
    inputWriter: WritableStreamDefaultWriter<Uint8Array>;
    outputReader: ReadableStreamDefaultReader<Uint8Array>;
    connection: AgentConnection;
    diagnostics: string[];
    frames: string[];
    initialized: boolean;
    heldResponseStarted?: Promise<void>;
    releaseHeldResponse?: () => void;
}

export interface StartTestServerOptions {
    holdResponseId?: string | number;
    holdOutputText?: string;
}

export interface RuntimeFixtureModelConfig {
    id: string;
    input: string[];
}

export interface RuntimeFixtureProviderConfig {
    models: RuntimeFixtureModelConfig[];
}

export interface RuntimeFixtureModelConfiguration {
    providers: Record<string, RuntimeFixtureProviderConfig>;
}

export type AcpSelectConfigOption = Extract<SessionConfigOption, { type: "select" }>;

export function configOptionIds(options: SessionConfigOption[]) {
    return options.map((option) => option.id);
}

export function configOptionCurrentValues(options: SessionConfigOption[]) {
    return options.map((option) => option.currentValue);
}

export function requireSelectConfigOption(options: SessionConfigOption[], id: string): AcpSelectConfigOption {
    const option = options.find((candidate) => candidate.id === id);
    assert(option?.type === "select", `Expected select config option: ${id}`);
    return option;
}

export function configSelectValues(option: AcpSelectConfigOption) {
    return option.options
        .flatMap((entry) => ("options" in entry ? entry.options : [entry]))
        .map((entry) => entry.value);
}

export function parseRuntimeFixtureModelConfiguration(text: string): RuntimeFixtureModelConfiguration {
    return JSON.parse(text);
}

export function fauxContentToText(content: Message["content"]) {
    if (typeof content === "string") return content;
    return content
        .map((block) => {
            if (block.type === "text") return block.text;
            if (block.type === "thinking") return block.thinking;
            if ("arguments" in block) return `${block.name}:${JSON.stringify(block.arguments)}`;
            return `[image:${block.mimeType}:${block.data.length}]`;
        })
        .join("\n");
}

export function fauxMessageToText(message: Message) {
    if (message.role === "system") {
        return [
            getSystemMessageText(message),
            ...(message.toolsRemoved?.map((tool) => `tool-:${JSON.stringify(tool)}`) ?? []),
            ...(message.toolsAdded?.map((tool) => `tool+:${JSON.stringify(tool)}`) ?? []),
        ]
            .filter((part) => part.length > 0)
            .join("\n");
    }
    if (message.role === "toolResult") {
        return [message.toolName, ...message.content.map((block) => fauxContentToText([block]))].join("\n");
    }
    return fauxContentToText(message.content);
}

export function estimateFauxPromptTokens(context: TranscriptContext) {
    const parts = context.messages.map((message) => `${message.role}:${fauxMessageToText(message)}`);
    return Math.ceil(parts.join("\n\n").length / 4);
}

export const REPO_ROOT = fromFileUrl(new URL("../../../../../", import.meta.url));
export const MCP_FIXTURE_SERVER = join(REPO_ROOT, "test-support/integration/pi-ai/mcp/fixture-server.ts");
export type AcpRequestId = string | number;

export type AcpTestWireValue = string | number | boolean | null | undefined | AcpTestWireValue[] | AcpTestWireRecord;
export interface AcpTestWireRecord {
    [key: string]: AcpTestWireValue;
}

export interface AcpTestRequest {
    jsonrpc: string;
    id?: AcpRequestId | null;
    method?: string;
    params?: AcpTestWireValue;
    result?: JsonValue;
    error?: JsonValue;
}

// The same stream carries requests, notifications, results, and errors. Tests
// keep their existing property accesses for the frame they expect.
export interface AcpTestFrame {
    id?: AcpRequestId | null;
    method?: string;
    result?: AcpTestResult & JsonRecord;
    error?: AcpTestError;
    params?: AcpTestParams;
}

export interface AcpTestError {
    code: number;
    message: string;
    data?: AcpTestErrorData;
}

export interface AcpTestErrorData {
    phase?: string;
    method?: string;
}

export interface AcpTestResult
    extends
        Partial<Pick<InitializeResponse, "agentInfo" | "protocolVersion">>,
        Partial<Pick<PromptResponse, "stopReason">> {
    sessionId?: string;
    authMethods?: AcpTestAuthMethod[];
    configOptions?: AcpSelectConfigOption[];
    agentCapabilities?: AcpTestCapabilities;
    _meta?: AcpTestMetadata;
}

export type AcpTestAuthMethod = NonNullable<InitializeResponse["authMethods"]>[number] & JsonRecord;

export interface AcpTestCapabilities {
    loadSession?: boolean;
    promptCapabilities?: AcpTestPromptCapabilities;
    sessionCapabilities?: AcpTestSessionCapabilities;
}

export interface AcpTestPromptCapabilities {
    image?: boolean;
    _meta?: AcpTestMetadata;
}

export interface AcpTestSessionCapabilities {
    close?: JsonValue;
    delete?: JsonValue;
    _meta?: AcpTestMetadata;
}

export interface AcpTestMetadata {
    runwield?: AcpTestRunWieldMetadata;
    steering?: AcpTestSteeringMetadata;
}

export interface AcpTestSteeringMetadata {
    supported?: boolean;
}

export interface AcpTestRunWieldMetadata {
    persistedSessionId?: string;
    closed?: boolean;
    contentTypes?: string[];
    implementedMethods?: string[];
    toolName?: string;
    durationMs?: number;
    type?: string;
    interactionType?: string;
    command?: string;
    reviewUrl?: string;
    questionUrl?: string;
    validationProgress?: RuntimeValidationProgress;
}

export interface AcpTestParams {
    sessionId?: string;
    update?: AcpTestUpdate;
    message?: string;
    requestedSchema?: AcpTestRequestedSchema;
    _meta?: AcpTestMetadata;
}

export interface AcpTestRequestedSchema {
    properties: AcpTestElicitationProperties;
    required?: string[];
}

export interface AcpTestElicitationProperties {
    answer: AcpTestChoiceSchema;
    otherAnswer: AcpTestTextSchema;
}

export interface AcpTestChoiceSchema {
    oneOf?: AcpTestChoice[];
}

export interface AcpTestTextSchema {
    type?: string;
}

export interface AcpTestChoice {
    const: string;
    title: string;
}

export interface AcpTestUpdate {
    sessionUpdate?: string;
    content?: AcpTestUpdateContent;
    configOptions?: AcpSelectConfigOption[];
    availableCommands?: AvailableCommand[];
    rawInput?: JsonRecord;
    rawOutput?: AcpTestToolOutput;
    messageId?: string;
    cost?: JsonValue;
    size?: number;
    used?: number;
    _meta?: AcpTestMetadata;
}

export interface AcpTestUpdateContent {
    text?: string;
}

export interface AcpTestToolOutput {
    details?: InterviewResultDetails;
}

export interface DisposableFixtureManager {
    dispose?: () => void | Promise<void>;
}

export const encoder = new TextEncoder();
export const decoder = new TextDecoder();
export const TERMINAL_AUTH_METHOD = {
    id: "runwield-terminal-login",
    name: "RunWield Login",
    description: "Open a terminal to configure RunWield credentials and choose a default model.",
    type: "terminal",
    args: ["login"],
};
export const ACP_REGISTRY_INITIALIZE_REQUEST = {
    jsonrpc: "2.0",
    id: "registry-initialize",
    method: "initialize",
    params: {
        protocolVersion: 1,
        clientCapabilities: { _meta: { "terminal-auth": true } },
        clientInfo: { name: "ACP Registry" },
    },
};

export function chunkIncludesResponseId(chunk: Uint8Array, responseId: string | number) {
    return decoder
        .decode(chunk)
        .split("\n")
        .some((line) => {
            const trimmed = line.trim();
            if (!trimmed) return false;
            return (JSON.parse(trimmed) as AcpTestFrame).id === responseId;
        });
}

export function createHeldOutput(shouldHold: (chunk: Uint8Array) => boolean) {
    const heldResponseStarted: PromiseWithResolvers<void> = Promise.withResolvers();
    const releaseHeldResponse: PromiseWithResolvers<void> = Promise.withResolvers();
    let outputController: ReadableStreamDefaultController<Uint8Array> | null = null;
    let held = false;
    const readable = new ReadableStream({
        start(controller) {
            outputController = controller;
        },
    });
    const writable = new WritableStream({
        write(chunk) {
            if (!held && shouldHold(chunk)) {
                held = true;
                heldResponseStarted.resolve(undefined);
                return releaseHeldResponse.promise.then(() => outputController?.enqueue(chunk));
            }
            outputController?.enqueue(chunk);
        },
        close() {
            outputController?.close();
        },
        abort(reason) {
            outputController?.error(reason);
        },
    });
    return {
        readable,
        writable,
        heldResponseStarted: heldResponseStarted.promise,
        releaseHeldResponse: () => releaseHeldResponse.resolve(undefined),
    };
}

export function startTestServer(options: StartTestServerOptions = {}): TestServerHandle {
    const input = new TransformStream();
    let outputReadable: ReadableStream<Uint8Array>;
    let outputWritable: WritableStream<Uint8Array>;
    let heldResponseStarted: Promise<void> | undefined;
    let releaseHeldResponse: (() => void) | undefined;
    if (options.holdResponseId !== undefined || options.holdOutputText !== undefined) {
        const output = createHeldOutput((chunk) =>
            options.holdResponseId !== undefined
                ? chunkIncludesResponseId(chunk, options.holdResponseId)
                : decoder.decode(chunk).includes(options.holdOutputText || ""),
        );
        outputReadable = output.readable;
        outputWritable = output.writable;
        heldResponseStarted = output.heldResponseStarted;
        releaseHeldResponse = output.releaseHeldResponse;
    } else {
        const output = new TransformStream();
        outputReadable = output.readable;
        outputWritable = output.writable;
    }
    const diagnostics: string[] = [];
    const connection = startRunWieldAcpServer(
        { readable: input.readable, writable: outputWritable },
        {
            diagnostic: (message) => {
                diagnostics.push(message);
            },
        },
    );
    return {
        inputWriter: input.writable.getWriter(),
        outputReader: outputReadable.getReader(),
        connection,
        diagnostics,
        frames: [],
        initialized: false,
        ...(heldResponseStarted ? { heldResponseStarted } : {}),
        ...(releaseHeldResponse ? { releaseHeldResponse } : {}),
    };
}

export async function sendMessage(handle: TestServerHandle, message: AcpTestRequest) {
    if (!handle.initialized && message.method && message.method !== "initialize") {
        const response = await request(handle, ACP_REGISTRY_INITIALIZE_REQUEST);
        assert(response.result, JSON.stringify(response));
    }
    if (message.method === "initialize") handle.initialized = true;
    await handle.inputWriter.write(encoder.encode(`${JSON.stringify(message)}\n`));
}

export async function readMessage(handle: TestServerHandle) {
    const chunk = await handle.outputReader.read();
    assert(!chunk.done, "server should write a message");
    const firstLine = decoder.decode(chunk.value).trim().split("\n")[0];
    handle.frames.push(firstLine);
    return JSON.parse(firstLine) as AcpTestFrame;
}

/**
 * Raw NDJSON lines whose parsed message satisfies a predicate.
 *
 * Selection parses, but callers validate the original serialized text so the
 * assertion covers what a strict Client actually reads off the wire.
 */
export function framesMatching(handle: TestServerHandle, predicate: (message: AcpTestFrame) => boolean) {
    return handle.frames.filter((frame) => predicate(JSON.parse(frame)));
}

export function sessionUpdateFrames(handle: TestServerHandle, sessionUpdate: string) {
    return framesMatching(
        handle,
        (message) => message.method === "session/update" && message.params?.update?.sessionUpdate === sessionUpdate,
    );
}

export async function request(handle: TestServerHandle, message: AcpTestRequest) {
    await sendMessage(handle, message);
    return await readMessage(handle);
}

export async function readThroughResponse(handle: TestServerHandle, requestId: string | number, limit: number = 80) {
    const messages: AcpTestFrame[] = [];
    for (let index = 0; index < limit; index++) {
        const message = await readMessage(handle);
        messages.push(message);
        if (message.id === requestId) return { response: message, messages };
    }
    throw new Error(`ACP response ${requestId} was not received after ${limit} messages`);
}

export function joinedAgentText(messages: AcpTestFrame[]) {
    return messages
        .filter((message) => message.params?.update?.sessionUpdate === "agent_message_chunk")
        .map((message) => String(message.params?.update?.content?.text || ""))
        .join("");
}

export async function closeTestServer(handle: TestServerHandle) {
    await handle.inputWriter.close();
    handle.connection.close();
    await handle.connection.closed;
    handle.outputReader.releaseLock();
    await new Promise((resolve) => setTimeout(resolve, 0));
}

export async function createSession(handle: TestServerHandle, cwd: string) {
    const response = await request(handle, {
        jsonrpc: "2.0",
        id: "new",
        method: "session/new",
        params: { cwd, mcpServers: [] },
    });
    assert(response.result, JSON.stringify(response));
    const frame = handle.frames.at(-1);
    assert(frame, "session/new response frame should be captured");
    assertAcpFrameSchema("NewSessionResponse", frame, (message) => message.result);
    return {
        sessionId: response.result.sessionId!,
        persistedSessionId: response.result._meta!.runwield!.persistedSessionId!,
    };
}

export async function forceActivationToRequireHydration(cwd: string, runwieldSessionId: string) {
    const path = manifestPath(getRunWieldSessionDir(cwd), runwieldSessionId);
    const manifest: FileSessionManifest = JSON.parse(await fsReadFile(path, "utf8"));
    manifest.activation!.state = "idle";
    await fsWriteFile(path, `${JSON.stringify(manifest, null, 4)}\n`);
}

export async function createIdleUngeneratedPersistedSession(cwd: string) {
    const store = openFileSessionStore();
    const manager = await createRootSessionManager("new", cwd);
    try {
        const project = store.ensureRuntimeProject({ root: cwd });
        const piSessionId = manager.getSessionId();
        assert(typeof piSessionId === "string" && piSessionId.length > 0);
        const transcriptPath = await resolveCreatedRootSessionPath(cwd, manager);
        manager.appendCustomEntry("runwield.active_agent", { agentName: "router" });
        manager.appendMessage({
            role: "user",
            timestamp: Date.now(),
            content: [{ type: "text", text: "load this session" }],
        });
        const acquired = await store.ensureSessionCatalogRecordAndAcquire({
            locator: {
                projectId: project.projectId,
                piSessionId,
                transcriptPath,
                transcriptCwd: cwd,
                source: "created",
            },
            activation: {
                ownerInstanceId: "acp-load-auth-test",
                ownerProcessKind: "test",
                phase: "preparing",
            },
        });
        store.releaseUnchangedActivation(acquired.proof);
        await forceActivationToRequireHydration(cwd, acquired.session.runwieldSessionId);
        return { piSessionId, transcriptPath };
    } finally {
        await Promise.resolve((manager as DisposableFixtureManager).dispose?.());
        store.close();
    }
}

export async function chatPrompt(handle: TestServerHandle, sessionId: string, text: string) {
    const id = crypto.randomUUID();
    await sendMessage(handle, {
        jsonrpc: "2.0",
        id,
        method: "session/prompt",
        params: { sessionId, prompt: [{ type: "text", text }] },
    });
    const result = await readThroughResponse(handle, id);
    assertEquals(result.response.result?.stopReason, "end_turn", JSON.stringify(result.response));
    return result;
}
