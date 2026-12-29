/**
 * @module @runwield/acp/server
 * Bind a Session Runtime to an ACP connection.
 */

import type {
    AgentApp,
    AgentRequestMethod,
    ClientCapabilities,
    ClientNotificationMethod,
    InitializeRequest,
    InitializeResponse,
    PromptRequest,
    PromptResponse,
    SessionNotification,
    Stream,
} from "@agentclientprotocol/sdk/unstable";
import { agent, methods, ndJsonStream, PROTOCOL_VERSION, RequestError } from "@agentclientprotocol/sdk/unstable";
import { methods as nesMethods } from "@agentclientprotocol/sdk/experimental/nes";
import { isAbsolute } from "node:path";
import type { JsonRecord, JsonValue } from "@runwield/parsing/jsonc";
import type { UserPromptResult } from "@runwield/session-runtime";
import { SessionTurnInProgressError } from "@runwield/session-runtime/errors";
import type { SessionRuntimeEvent } from "@runwield/session-runtime/events";
import { RuntimeEventTypes } from "@runwield/session-runtime/events";
import type { RuntimeInteractionRequest, RuntimeInteractionResponse } from "@runwield/session-runtime/interactions";
import { RuntimeInteractionOutcomes } from "@runwield/session-runtime/interactions";
import type { McpRequestServer } from "@runwield/session-runtime/mcp/host";
import type { AcpInteractionContext, AcpReviewServices } from "./interaction-mapper.ts";
import { createAcpInteractionAdapter } from "./interaction-mapper.ts";
import type { AcpPromptRecord } from "./session-map.ts";
import { AcpSessionMap, normalizeAcpSessionIdForLoad } from "./session-map.ts";
import {
    type AcpCommandCatalog,
    type AcpContextUsage,
    buildAcpCommandCatalog,
    mapRuntimeEventToAcpSessionNotification,
} from "./event-mapper.ts";
import { formatChatQuestion, parseAcpChatPrompt } from "./chat-interaction.ts";
import { buildAcpModelOptions, type AcpModelSelection } from "./model-options.ts";
import { liveSession, LiveSessionUnavailableError } from "@runwield/session-runtime/live/host";
import { acpLiveId, acpLiveMetadata, createAcpLiveBinding, isAcpLiveId, liveUnavailable } from "./live-binding.ts";
import { convertAcpPrompt, type AcpPromptBlock } from "./prompt-codec.ts";
import { ACP_STEERING_METHOD, decodeAcpSteeringRequest, type AcpSteeringResponse } from "./steering-codec.ts";
import type {
    AcpServerCommandHost,
    AcpServerConnection,
    AcpServerModelHost,
    AcpServerOptions,
    AcpServerRuntime,
} from "./server-host.ts";
import {
    WORKSPACE_EXTENSION,
    WORKSPACE_PROJECT_OPERATIONS,
    WORKSPACE_PROJECT_PREFIX,
    WORKSPACE_PLAN_OPERATIONS,
    WORKSPACE_CODE_REVIEW_OPERATIONS,
    WORKSPACE_CODE_REVIEW_PREFIX,
    WORKSPACE_WORKFLOW_OPERATIONS,
    WORKSPACE_WORKFLOW_PREFIX,
    WORKSPACE_PLAN_PREFIX,
    WORKSPACE_SESSION_OPERATIONS,
    WORKSPACE_SESSION_PREFIX,
} from "./workspace-contract.ts";
import { parseWorkspaceRequest } from "./workspace-projects.ts";
import { parseStandardConfigRequest, parseStandardRequest, rethrowWorkspaceError } from "./workspace-sessions.ts";

interface AcpBuiltinCommand {
    name: string;
    args: string[];
}

type ReleasePrompt = (requestId: string, release: () => void) => void;

type AcpCatalogRuntime = Pick<
    AcpServerRuntime,
    "getSessionSnapshot" | "listSessionPromptTemplates" | "listSessionSkills"
>;
type AcpLiveRuntime = AcpCatalogRuntime &
    Pick<AcpServerRuntime, "answerInteraction" | "attachInteractionPresenter" | "subscribeSessionEvents">;

interface AcpLiveOperationOptions {
    runtime: AcpLiveRuntime;
    sessionMap: AcpSessionMap;
    acpSessionId: string;
    runtimeSessionId: string;
    clientCapabilities: ClientCapabilities | null;
    transportSignal: AbortSignal;
    releasePromptAfterResponse?: ReleasePrompt;
    commandCatalog?: AcpCommandCatalog;
    models?: AcpServerModelHost;
    review?: AcpReviewServices;
}

interface AcpPromptContext extends AcpNotificationContext {
    requestId?: string | number | null;
}

interface AcpBuiltinCommandOptions extends AcpLiveOperationOptions {
    commands: AcpServerCommandHost;
    context: AcpPromptContext;
    commandName: string;
    args: string[];
    requestId?: string;
    onOperation(operation: ReturnType<typeof createLiveOperation>): void;
    trackWork: AcpServerContext["trackWork"];
}

interface AcpPendingQuestion {
    interaction: RuntimeInteractionRequest;
    delivered: boolean;
    queued: boolean;
}

type AcpTurnResult = Pick<UserPromptResult, "ok" | "error">;

interface AcpCommandMessageMetadata {
    command: string;
    level: string;
}

type PendingNotification = (context: AcpNotificationContext) => void | Promise<void>;

const ACP_AUTH_REQUIRED = -32000;
const ACP_NOT_IMPLEMENTED = -32004;
const ACP_INVALID_PARAMS = -32602;
const ACP_NOT_FOUND = -32001;
const ACP_INVALID_STATE = -32002;
const ACP_THINKING_LEVELS = new Set(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);

type AcpThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

function isAcpThinkingLevel(value: string): value is AcpThinkingLevel {
    return ACP_THINKING_LEVELS.has(value);
}

function isRecord<Value>(value: Value): value is Value & JsonRecord {
    return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function supportsTerminalAuth(clientCapabilities: ClientCapabilities | null | undefined) {
    if (!isRecord(clientCapabilities)) return false;
    const capabilities = clientCapabilities;
    const auth = capabilities.auth;
    if (isRecord(auth) && auth.terminal === true) return true;
    const meta = capabilities._meta;
    return isRecord(meta) && meta["terminal-auth"] === true;
}

function throwAuthenticationRequired(cwd: string): never {
    throw new RequestError(
        ACP_AUTH_REQUIRED,
        "RunWield login and default model setup are required before starting ACP.",
        {
            cwd,
        },
    );
}

function isAuthenticationSetupFailure(message: string) {
    return (
        /^Unknown .*model:/.test(message) ||
        /^Invalid .*model:/.test(message) ||
        /^No configured model found/.test(message) ||
        /^No API key configured for /.test(message) ||
        /^No configured auth for provider /.test(message) ||
        message.includes("missing_auth")
    );
}

type AcpStream = Stream;

type AcpNotificationContext = AcpInteractionContext;

interface AcpServerContext extends AcpServerOptions {
    sessionMap: AcpSessionMap;
    releasePromptAfterResponse: ReleasePrompt;
    operations: Map<string, ReturnType<typeof createLiveOperation>>;
    liveBindings: Map<string, ReturnType<typeof createAcpLiveBinding>>;
    transportSignal: AbortSignal;
    isShuttingDown(): boolean;
    trackWork<Result>(start: () => Result | Promise<Result>): Promise<Result>;
    trackSessionChange<Result>(start: () => Promise<Result>): Promise<Result>;
}

/**
 * Build the stable initialize response for the ACP MVP.
 *
 * The response always carries the version RunWield speaks. ACP negotiation puts the
 * decision on the Client: it reads the Agent's version and either accepts it or
 * disconnects. Echoing a requested version RunWield does not implement would tell the
 * Client the wrong thing.
 */
function createInitializeResponse(
    request: InitializeRequest | undefined,
    options: Pick<AcpServerOptions, "agentInfo" | "models" | "runtime" | "terminalAuth" | "listSavedSessions">,
): InitializeResponse {
    const { agentInfo, models, runtime, terminalAuth, listSavedSessions } = options;
    const supportsDelete = runtime.canArchiveSavedSessions();
    const authMethods = terminalAuth && supportsTerminalAuth(request?.clientCapabilities) ? [terminalAuth] : [];
    return {
        protocolVersion: PROTOCOL_VERSION,
        agentCapabilities: {
            loadSession: true,
            promptCapabilities: {
                image: true,
                _meta: { runwield: { contentTypes: ["text", "image", "resource_link"] } },
            },
            sessionCapabilities: {
                close: {},
                resume: {},
                ...(listSavedSessions ? { list: {} } : {}),
                ...(supportsDelete ? { delete: {} } : {}),
                _meta: {
                    runwield: {
                        implementedMethods: [
                            "session/new",
                            "session/load",
                            "session/resume",
                            ...(listSavedSessions ? ["session/list"] : []),
                            "session/prompt",
                            ACP_STEERING_METHOD,
                            "session/cancel",
                            "session/close",
                            ...(supportsDelete ? ["session/delete"] : []),
                            ...(models ? ["session/set_config_option"] : []),
                        ],
                        updateNotifications: ["session/update"],
                    },
                },
            },
        },
        authMethods,
        agentInfo,
        _meta: { steering: { supported: true } },
    };
}

function throwUnimplemented(method: string): never {
    throw new RequestError(ACP_NOT_IMPLEMENTED, `RunWield ACP method is not implemented yet: ${method}`, {
        method,
        phase: "session-runtime-acp-mvp",
    });
}

function throwInvalidParams(message: string, data: Record<string, JsonValue | undefined> = {}): never {
    throw new RequestError(ACP_INVALID_PARAMS, message, data);
}

function rethrowWorkspaceLifecycleRefusal(error: Error): never {
    // ACP clients can treat resource-not-found as successful close/delete.
    // Workspace refusals can mean work is still active or access was denied.
    if (error instanceof RequestError && error.code === -32002) {
        throw new RequestError(-32003, error.message, error.data);
    }
    throw error;
}

function throwUnknownSession(sessionId: string): never {
    throw new RequestError(ACP_NOT_FOUND, `Unknown ACP session: ${sessionId}`, { sessionId });
}

function throwProjectRuntimeRefusal(
    error: Error,
    cwd: string,
    describe: AcpServerOptions["describeProjectRefusal"],
): void {
    const refusal = describe?.(error);
    if (!refusal) return;
    throw new RequestError(ACP_INVALID_STATE, error.message, { cwd, ...refusal });
}

function notifyClient(context: AcpNotificationContext, method: ClientNotificationMethod, params: SessionNotification) {
    const maybeContextNotify = context.notify;
    if (typeof maybeContextNotify === "function") {
        return maybeContextNotify.call(context, method, params);
    }
    const clientContext = context.client;
    if (clientContext && typeof clientContext.notify === "function") {
        return clientContext.notify(method, params);
    }
    return Promise.resolve();
}

function registerUnimplementedRequest(app: AgentApp, method: AgentRequestMethod) {
    app.onRequest(method, () => throwUnimplemented(method));
}

function isJsonArray(value: JsonValue | undefined): value is JsonValue[] {
    return Array.isArray(value);
}

function validateAcpMcpEnv(value: JsonValue | undefined): Record<string, string> {
    if (!isJsonArray(value)) {
        throwInvalidParams("ACP stdio MCP server env must be an array", { field: "mcpServers.env" });
    }
    const env: Record<string, string> = {};
    for (const entry of value) {
        if (!isRecord(entry) || typeof entry.name !== "string" || typeof entry.value !== "string") {
            throwInvalidParams("ACP stdio MCP server env entries require string name and value", {
                field: "mcpServers.env",
            });
        }
        env[entry.name] = entry.value;
    }
    return env;
}

function validateAcpMcpServers(value: JsonValue | undefined): McpRequestServer[] {
    if (!isJsonArray(value)) throwInvalidParams("ACP mcpServers must be an array", { field: "mcpServers" });
    const servers: McpRequestServer[] = [];
    for (const server of value) {
        if (!isRecord(server)) throwInvalidParams("ACP MCP server must be an object", { field: "mcpServers" });
        if (server.type === "http" || server.type === "sse" || server.type === "acp") {
            throwInvalidParams(`RunWield supports only stdio MCP servers, not ${server.type}`, {
                field: "mcpServers.type",
                transport: server.type,
            });
        }
        if (server.type !== undefined && server.type !== "stdio") {
            throwInvalidParams("Unsupported ACP MCP server transport", { field: "mcpServers.type" });
        }
        if (typeof server.name !== "string" || !server.name.trim()) {
            throwInvalidParams("ACP stdio MCP server requires a name", { field: "mcpServers.name" });
        }
        if (typeof server.command !== "string" || !isAbsolute(server.command)) {
            throwInvalidParams("ACP stdio MCP server requires an absolute command path", {
                field: "mcpServers.command",
            });
        }
        if (!isJsonArray(server.args) || !server.args.every((arg) => typeof arg === "string")) {
            throwInvalidParams("ACP stdio MCP server args must be an array of strings", { field: "mcpServers.args" });
        }
        servers.push({
            name: server.name,
            command: server.command,
            args: server.args,
            env: validateAcpMcpEnv(server.env),
        });
    }
    return servers;
}

function extractAcpBuiltinCommand(blocks: readonly AcpPromptBlock[] | JsonValue): AcpBuiltinCommand | null {
    if (!Array.isArray(blocks) || blocks.length === 0) {
        throwInvalidParams("session/prompt requires at least one prompt content block");
    }
    const commandTexts: string[] = [];
    const content: readonly (AcpPromptBlock | JsonValue)[] = blocks;
    for (const block of content) {
        if (!block || typeof block !== "object") throwInvalidParams("Invalid prompt content block");
        if (Array.isArray(block) || block.type !== "text") continue;
        const text = String(block.text || "").trim();
        if (text.startsWith("/")) commandTexts.push(text);
    }
    if (commandTexts.length === 0) return null;
    if (commandTexts.length > 1) throwInvalidParams("ACP prompts can include only one slash command.");
    const text = commandTexts[0];
    if (/\r?\n/.test(text)) throwInvalidParams("ACP slash command prompts must contain only the command line.");
    const [name = "", ...args] = text.slice(1).trim().split(/\s+/).filter(Boolean);
    if (!name) throwInvalidParams("Slash command name is required.");
    return { name, args };
}

async function buildAcpAvailableCommands(
    runtime: AcpCatalogRuntime,
    runtimeSessionId: string,
    catalog?: AcpCommandCatalog,
) {
    const snapshot = runtime.getSessionSnapshot(runtimeSessionId);
    const cwd = snapshot?.cwd;
    if (!cwd) return buildAcpCommandCatalog(catalog);
    const [templates, skills] = await Promise.all([
        runtime.listSessionPromptTemplates(runtimeSessionId),
        runtime.listSessionSkills(runtimeSessionId),
    ]);
    return buildAcpCommandCatalog(catalog, templates, skills);
}

async function notifyAcpCommandCatalog(
    context: AcpNotificationContext,
    runtime: AcpCatalogRuntime,
    runtimeSessionId: string,
    acpSessionId: string,
    catalog?: AcpCommandCatalog,
) {
    await notifyClient(context, methods.client.session.update, {
        sessionId: acpSessionId,
        update: {
            sessionUpdate: "available_commands_update",
            availableCommands: await buildAcpAvailableCommands(runtime, runtimeSessionId, catalog),
        },
    });
}

async function notifyAcpModelOptions(
    context: AcpNotificationContext,
    acpSessionId: string,
    selection: AcpModelSelection,
    models?: AcpServerModelHost,
) {
    if (!models) return;
    await notifyClient(context, methods.client.session.update, {
        sessionId: acpSessionId,
        update: {
            sessionUpdate: "config_option_update",
            configOptions: await buildAcpModelOptions(selection, () => models.list()),
        },
    });
}

async function dispatchAcpBuiltinCommand(options: AcpBuiltinCommandOptions): Promise<PromptResponse> {
    const operation = createLiveOperation(options);
    options.onOperation(operation);
    operation.start(options.context, `command-${crypto.randomUUID()}`);
    const execution = options.trackWork(() =>
        options.commands.execute({
            commandName: options.commandName,
            args: options.args,
            requestId: options.requestId,
            get runtimeSessionId() {
                return operation.runtimeSessionId;
            },
            get cancelled() {
                return operation.cancelled;
            },
            sendMessage: (text, isError = false) =>
                operation.sendMessage(text, { command: options.commandName, level: isError ? "error" : "info" }),
            replaceRuntimeSession: operation.replaceRuntimeSession,
        }),
    );
    const settlement = execution.then(
        () => operation.settle({ ok: true }),
        (error) => operation.settle(null, error),
    );
    return await operation.waitForRequest(options.context, settlement);
}

function validateOpenSessionParams<Value>(params: Value, method: string, optionalMcp = false) {
    const request: JsonRecord = isRecord(params) ? params : {};
    const cwd = request.cwd;
    if (typeof cwd !== "string" || !isAbsolute(cwd)) {
        throwInvalidParams(`${method} requires an absolute cwd`, { cwd });
    }
    const runwieldMcpServers =
        optionalMcp && request.mcpServers === undefined ? [] : validateAcpMcpServers(request.mcpServers);
    if (request.systemPrompt != null) throwInvalidParams(`${method} does not support systemPrompt`);
    const extraDirectories = request.additionalDirectories;
    if (
        (isJsonArray(extraDirectories) && extraDirectories.length > 0) ||
        (isRecord(extraDirectories) && Object.keys(extraDirectories).length > 0)
    ) {
        throwInvalidParams("RunWield ACP MVP does not support additionalDirectories yet", {
            field: "additionalDirectories",
        });
    }
    return { cwd, runwieldMcpServers, _meta: request._meta };
}

function validateNewSessionParams<Value>(params: Value) {
    const request: JsonRecord = isRecord(params) ? params : {};
    const validated = validateOpenSessionParams(request, "session/new");
    const metadata = request._meta;
    const runwield = isRecord(metadata) ? metadata.runwield : undefined;
    const persistedSessionId = isRecord(runwield) ? runwield.persistedSessionId : undefined;
    if (
        persistedSessionId !== undefined &&
        (typeof persistedSessionId !== "string" || !persistedSessionId.trim() || isAcpLiveId(persistedSessionId))
    ) {
        throwInvalidParams("session/new _meta.runwield.persistedSessionId must identify saved history", {
            field: "persistedSessionId",
        });
    }
    return { ...validated, persistedSessionId };
}

function validateExistingSessionParams<Value>(params: Value, method: string) {
    const request: JsonRecord = isRecord(params) ? params : {};
    const validated = validateOpenSessionParams(request, method, method === "session/resume");
    const sessionId = request.sessionId;
    if (typeof sessionId !== "string" || !sessionId) {
        throwInvalidParams(`${method} requires sessionId`, { sessionId });
    }
    const metadata = request._meta;
    const runwield = isRecord(metadata) ? metadata.runwield : undefined;
    const sessionPath = isRecord(runwield) ? runwield.sessionPath : undefined;
    if (sessionPath !== undefined && typeof sessionPath !== "string") {
        throwInvalidParams(`${method} _meta.runwield.sessionPath must be a string`, { field: "sessionPath" });
    }
    return { ...validated, sessionId, sessionPath };
}

function validateCloseSessionParams<Value>(params: Value) {
    const sessionId = isRecord(params) ? params.sessionId : undefined;
    if (typeof sessionId !== "string" || !sessionId) {
        throwInvalidParams("session/close requires sessionId", { sessionId });
    }
    return { sessionId };
}

type AcpSessionCloser = Pick<AcpServerRuntime, "cancelSession" | "closeSessionWhenIdle">;

async function closeMappedSession(runtime: AcpSessionCloser, sessionMap: AcpSessionMap, acpSessionId: string) {
    const record = sessionMap.getRecord(acpSessionId);
    if (!record) return { ok: false, closed: false, error: "not_found" };
    const runtimeSessionId = sessionMap.getRuntimeSessionId(acpSessionId);
    sessionMap.markCancelled(acpSessionId);
    if (runtimeSessionId) {
        runtime.cancelSession(runtimeSessionId);
        await runtime.closeSessionWhenIdle(runtimeSessionId);
    }
    sessionMap.deleteRecord(acpSessionId);
    return { ok: true, closed: Boolean(runtimeSessionId), record };
}

async function adoptOpenedSession<Result>(
    runtime: AcpServerRuntime,
    sessionMap: AcpSessionMap,
    runtimeSessionId: string,
    adopt: () => Result,
): Promise<Result> {
    const existing = sessionMap.getAcpSessionIdForRuntimeSession(runtimeSessionId);
    if (existing) throw new RequestError(ACP_INVALID_STATE, `ACP session already exists: ${existing}`);
    try {
        return adopt();
    } catch (error) {
        await runtime.closeSessionWhenIdle(runtimeSessionId);
        throw error;
    }
}

/**
 * Map one Runtime event for an ACP Session, folding usage cost into the Session total.
 *
 * The Runtime reports the cost of a single assistant message; ACP wants the cumulative
 * Session cost. Local live and setup events add to the total for their wire binding.
 */
function mapEventWithSessionCost(
    sessionMap: AcpSessionMap,
    acpSessionId: string,
    event: SessionRuntimeEvent,
    contextUsage: AcpContextUsage | null,
    commandCatalog?: AcpCommandCatalog,
) {
    const sessionCostUsd =
        event.type === RuntimeEventTypes.USAGE
            ? sessionMap.addUsageCost(acpSessionId, event.usage?.costUsd)
            : sessionMap.getRecord(acpSessionId)?.usageCostUsd || 0;
    return mapRuntimeEventToAcpSessionNotification(acpSessionId, event, sessionCostUsd, contextUsage, commandCatalog);
}

function releasePromptsAfterResponses(
    stream: AcpStream,
    promptReleases: Map<string, () => void>,
    signal: AbortSignal,
): AcpStream {
    const writer = stream.writable.getWriter();
    return {
        readable: stream.readable,
        writable: new WritableStream({
            async write(message) {
                const responseId =
                    "id" in message && ("result" in message || "error" in message) ? String(message.id) : null;
                const detached = Promise.withResolvers<never>();
                const abort = () => detached.reject(signal.reason);
                signal.addEventListener("abort", abort, { once: true });
                try {
                    signal.throwIfAborted();
                    await Promise.race([writer.write(message), detached.promise]);
                } finally {
                    signal.removeEventListener("abort", abort);
                    if (responseId) {
                        const release = promptReleases.get(responseId);
                        if (release) {
                            promptReleases.delete(responseId);
                            release();
                        }
                    }
                }
            },
            close() {
                return writer.close();
            },
            abort(reason) {
                return writer.abort(reason);
            },
        }),
    };
}

async function replaySetupEvents(
    context: AcpNotificationContext,
    runtime: AcpServerRuntime,
    sessionMap: AcpSessionMap,
    runtimeSessionId: string,
    acpSessionId: string,
    commandCatalog?: AcpCommandCatalog,
) {
    const pendingNotifications: Array<void | Promise<void>> = [];
    const unsubscribe = runtime.subscribeSessionEvents(runtimeSessionId, (event) => {
        const contextUsage = runtime.getSessionSnapshot(runtimeSessionId)?.contextUsage || null;
        const notification = mapEventWithSessionCost(sessionMap, acpSessionId, event, contextUsage, commandCatalog);
        if (!notification) return;
        const pending = notifyClient(context, methods.client.session.update, notification);
        pendingNotifications.push(pending);
        return pending;
    });
    try {
        await runtime.replaySession(runtimeSessionId);
        await Promise.allSettled(pendingNotifications);
    } finally {
        unsubscribe();
    }
}

/**
 * One live Runtime turn may serve several ACP prompt requests. Only the request's
 * response owns activePrompt; the operation owns its adapter and event subscription.
 */
function createLiveOperation(options: AcpLiveOperationOptions) {
    const {
        runtime,
        sessionMap,
        acpSessionId,
        clientCapabilities,
        transportSignal,
        releasePromptAfterResponse,
        commandCatalog,
        models,
        review,
    } = options;
    let runtimeSessionId = options.runtimeSessionId;
    let attached: AcpNotificationContext | null = null;
    let initialContext: AcpNotificationContext | null = null;
    let prompt: AcpPromptRecord | null = null;
    let unsubscribe: () => void = () => {};
    let releasePresenter: () => void = () => {};
    const undelivered: PendingNotification[] = [];
    let tail: Promise<void> = Promise.resolve();
    let wake: PromiseWithResolvers<void> = Promise.withResolvers();
    let question: AcpPendingQuestion | null = null;
    let settled = false;
    let cancelled = false;
    let result: AcpTurnResult | null = null;
    let failure: Error | null = null;
    const started: PromiseWithResolvers<void> = Promise.withResolvers();
    let completed: PromiseWithResolvers<void> = Promise.withResolvers();
    let generatedTurnActive = false;
    let stopped = false;

    function signalWake() {
        wake.resolve();
        wake = Promise.withResolvers();
    }

    function queue(send: PendingNotification) {
        if (stopped || transportSignal.aborted) return;
        if (!attached) {
            undelivered.push(send);
            return;
        }
        const context = attached;
        tail = tail.then(() => {
            transportSignal.throwIfAborted();
            return send(context);
        });
        void tail.catch(() => {});
        return tail;
    }
    function deliverQuestion() {
        if (!question || question.queued || !attached) return;
        const current = question;
        current.queued = true;
        void queue((context) =>
            notifyClient(context, methods.client.session.update, {
                sessionId: acpSessionId,
                update: {
                    sessionUpdate: "agent_message_chunk",
                    content: { type: "text", text: formatChatQuestion(current.interaction) },
                },
            }),
        )?.then(
            () => {
                current.delivered = true;
                signalWake();
            },
            () => {},
        );
    }
    function installAdapter(context: AcpNotificationContext) {
        releasePresenter = runtime.attachInteractionPresenter(
            runtimeSessionId,
            createAcpInteractionAdapter({
                context,
                acpSessionId,
                clientCapabilities,
                review,
                presentChatQuestion: (interaction, signal) => {
                    if (cancelled || signal?.aborted) {
                        return Promise.resolve({
                            outcome: RuntimeInteractionOutcomes.CANCELED,
                            message: "Interaction canceled.",
                        });
                    }
                    const answered: PromiseWithResolvers<RuntimeInteractionResponse> = Promise.withResolvers();
                    const current = { interaction, delivered: false, queued: false };
                    question = current;
                    const abort = () => {
                        if (question === current) question = null;
                        answered.resolve({
                            outcome: RuntimeInteractionOutcomes.CANCELED,
                            message: "Interaction canceled.",
                        });
                    };
                    if (signal?.aborted) abort();
                    else signal?.addEventListener("abort", abort, { once: true });
                    deliverQuestion();
                    return answered.promise.finally(() => signal?.removeEventListener("abort", abort));
                },
            }),
        );
    }
    function releaseBinding() {
        unsubscribe();
        unsubscribe = () => {};
        releasePresenter();
        releasePresenter = () => {};
    }
    function stop() {
        if (stopped) return;
        stopped = true;
        releaseBinding();
    }
    // Answers are sent to the broker's existing callback, not to the adapter's
    // presentation Promise. Its abort listener dismisses the losing surface.
    function replaceRuntimeSession(nextId: string) {
        if (nextId === runtimeSessionId) return;
        sessionMap.replaceRuntimeSession(acpSessionId, {
            sessionId: nextId,
            cwd: runtime.getSessionSnapshot(nextId)?.cwd,
        });
        releaseBinding();
        runtimeSessionId = nextId;
        const context = attached || initialContext;
        if (stopped || transportSignal.aborted) return;
        if (context) installAdapter(context);
        subscribe();
    }
    function subscribe() {
        unsubscribe = runtime.subscribeSessionEvents(runtimeSessionId, (event) => {
            if (stopped) return;
            if (event.type === RuntimeEventTypes.SESSION_REPLACED) {
                replaceRuntimeSession(event.newSessionId);
                return;
            }
            if (event.type === RuntimeEventTypes.COMMAND_CATALOG_CHANGED) {
                queue((context) =>
                    notifyAcpCommandCatalog(context, runtime, runtimeSessionId, acpSessionId, commandCatalog),
                );
                return;
            }
            if (event.type === RuntimeEventTypes.USER_MESSAGE && event.origin === "background_task_result") {
                generatedTurnActive = true;
                settled = false;
                completed = Promise.withResolvers();
            }
            if (event.type === RuntimeEventTypes.BUSY_CHANGED && !event.busy && generatedTurnActive) {
                generatedTurnActive = false;
                settled = true;
                completed.resolve();
                signalWake();
            }
            const snapshot = runtime.getSessionSnapshot(runtimeSessionId);
            const notification = mapEventWithSessionCost(
                sessionMap,
                acpSessionId,
                event,
                snapshot?.contextUsage || null,
                commandCatalog,
            );
            if (
                event.type === RuntimeEventTypes.MODEL_CHANGED ||
                event.type === RuntimeEventTypes.AGENT_CHANGED ||
                event.type === RuntimeEventTypes.THINKING_LEVEL_CHANGED
            ) {
                // The managed session may return to its dormant snapshot while the catalog loads.
                const selection: AcpModelSelection = {
                    activeModel:
                        event.type === RuntimeEventTypes.MODEL_CHANGED
                            ? { model: event.model, provider: event.provider }
                            : snapshot?.activeModel,
                    thinkingLevel:
                        event.type === RuntimeEventTypes.THINKING_LEVEL_CHANGED
                            ? event.thinkingLevel
                            : snapshot?.thinkingLevel,
                };
                queue((context) => notifyAcpModelOptions(context, acpSessionId, selection, models));
            }
            if (notification) queue((context) => notifyClient(context, methods.client.session.update, notification));
        });
    }
    async function flush(context: AcpNotificationContext) {
        transportSignal.throwIfAborted();
        if (undelivered.length) {
            const updates = undelivered.splice(0);
            for (const update of updates) {
                tail = tail.then(() => {
                    transportSignal.throwIfAborted();
                    return update(context);
                });
                void tail.catch(() => {});
            }
        }
        try {
            // New notifications can be queued while an earlier write is pending.
            let pending;
            do {
                pending = tail;
                await pending;
            } while (pending !== tail);
        } catch (error) {
            // A failed write ends delivery. The Runtime operation has its own lifetime.
            tail = Promise.resolve();
            throw error;
        }
    }
    async function finishCancellation(
        context: AcpNotificationContext,
        settlement: Promise<void>,
    ): Promise<PromptResponse> {
        await settlement;
        await flush(context);
        return { stopReason: "cancelled" };
    }
    async function waitForQuestionOrSettlement(
        context: AcpNotificationContext,
        settlement: Promise<void>,
        answeredQuestion: typeof question = null,
    ) {
        while (true) {
            const nextWake = wake.promise;
            await flush(context);
            if (cancelled || prompt?.cancelled || settled || (question !== answeredQuestion && question?.delivered)) {
                return;
            }
            await Promise.race([nextWake, settlement]);
        }
    }
    function attachRequest(context: AcpPromptContext) {
        attached = context;
        wake = Promise.withResolvers();
        prompt = sessionMap.beginPrompt(
            acpSessionId,
            crypto.randomUUID(),
            context.requestId === undefined ? undefined : String(context.requestId),
        );
        if (!prompt) throwUnknownSession(acpSessionId);
        // The old request has already flushed its response before this can run.
        // The caller replays detached events before presenting a new question.
    }
    function finishRequest() {
        const current = prompt;
        if (!current) return;
        const release = () => {
            sessionMap.endPrompt(acpSessionId, current);
            if (prompt === current) {
                prompt = null;
                attached = transportSignal.aborted ? null : initialContext;
                if (attached) void flush(attached).catch(() => {});
            }
        };
        // Hold updates until the SDK has written the prompt response.
        attached = null;
        if (!transportSignal.aborted && current.requestId !== undefined && releasePromptAfterResponse) {
            releasePromptAfterResponse(current.requestId, release);
        } else release();
    }
    async function waitForRequest(
        context: AcpPromptContext,
        operationSettlement: Promise<void>,
    ): Promise<PromptResponse> {
        // onTurnStarted can run after the Runtime's asynchronous setup.
        if (!prompt) await Promise.race([operationSettlement, started.promise]);
        if (transportSignal.aborted) return { stopReason: "end_turn" };
        try {
            if (prompt) await waitForQuestionOrSettlement(context, operationSettlement);
            else await flush(context);
            if (cancelled || prompt?.cancelled) {
                return await finishCancellation(context, operationSettlement);
            }
            if (question?.delivered && !settled) return { stopReason: "end_turn" };
            if (failure) throw failure;
            if (!result?.ok) {
                throw new RequestError(ACP_INVALID_STATE, result?.error || "ACP prompt was rejected", {
                    sessionId: acpSessionId,
                });
            }
            return { stopReason: "end_turn" };
        } catch (error) {
            if (cancelled || prompt?.cancelled) {
                return await finishCancellation(context, operationSettlement);
            }
            if (error instanceof SessionTurnInProgressError) {
                throw new RequestError(ACP_INVALID_STATE, `ACP session already has an active prompt: ${acpSessionId}`);
            }
            throw error;
        } finally {
            finishRequest();
        }
    }
    return {
        replaceRuntimeSession,
        get runtimeSessionId() {
            return runtimeSessionId;
        },
        sendMessage(text: string, metadata: AcpCommandMessageMetadata) {
            queue((context) =>
                notifyClient(context, methods.client.session.update, {
                    sessionId: acpSessionId,
                    update: {
                        sessionUpdate: "agent_message_chunk",
                        content: { type: "text", text },
                        _meta: { runwield: metadata },
                    },
                }),
            );
        },
        get question() {
            return question;
        },
        get settled() {
            return settled;
        },
        get cancelled() {
            return cancelled;
        },
        async replay(context: AcpPromptContext) {
            attachRequest(context);
            try {
                await flush(context);
            } finally {
                finishRequest();
            }
        },
        start(context: AcpPromptContext, turnId: string) {
            started.resolve();
            if (transportSignal.aborted) return;
            attached = context;
            initialContext = context;
            prompt = sessionMap.beginPrompt(
                acpSessionId,
                turnId,
                context.requestId === undefined ? undefined : String(context.requestId),
            );
            if (!prompt) throwUnknownSession(acpSessionId);
            installAdapter(context);
            subscribe();
        },
        detach() {
            stop();
            attached = null;
            initialContext = null;
            question = null;
            undelivered.length = 0;
            if (prompt) sessionMap.endPrompt(acpSessionId, prompt);
            prompt = null;
            signalWake();
        },
        stop,
        settle(value: AcpTurnResult | null, error?: Error | null) {
            settled = true;
            result = value;
            failure = error instanceof Error ? error : error ? new Error(String(error)) : null;
            question = null;
            signalWake();
            completed.resolve();
        },
        cancel() {
            cancelled = true;
        },
        async attach(
            context: AcpPromptContext,
            expectedInteractionId: string | undefined,
            reply: RuntimeInteractionResponse | null | undefined,
            feedback?: string,
        ): Promise<PromptResponse> {
            attachRequest(context);
            try {
                await flush(context);
                if (cancelled || prompt?.cancelled) {
                    return await finishCancellation(context, completed.promise);
                }
                let answeredQuestion = null;
                if (question && !question.delivered) {
                    deliverQuestion();
                } else if (reply && question?.interaction.id !== expectedInteractionId) {
                    // Another surface won; never apply the old reply to its successor.
                } else if (!reply && question) {
                    queue((context) =>
                        notifyClient(context, methods.client.session.update, {
                            sessionId: acpSessionId,
                            update: {
                                sessionUpdate: "agent_message_chunk",
                                content: { type: "text", text: feedback || "An answer is required." },
                            },
                        }),
                    );
                    await flush(context);
                    if (cancelled || prompt?.cancelled) {
                        return await finishCancellation(context, completed.promise);
                    }
                } else if (question && reply) {
                    const current = question;
                    if (runtime.answerInteraction(runtimeSessionId, expectedInteractionId || "", reply, "acp")) {
                        answeredQuestion = current;
                    } else {
                        queue((context) =>
                            notifyClient(context, methods.client.session.update, {
                                sessionId: acpSessionId,
                                update: {
                                    sessionUpdate: "agent_message_chunk",
                                    content: { type: "text", text: "This question was answered elsewhere." },
                                },
                            }),
                        );
                        await flush(context);
                        if (cancelled || prompt?.cancelled) {
                            return await finishCancellation(context, completed.promise);
                        }
                    }
                }
                await waitForQuestionOrSettlement(context, completed.promise, answeredQuestion);
                if (cancelled || prompt?.cancelled) {
                    return await finishCancellation(context, completed.promise);
                }
                if (question?.delivered && !settled) return { stopReason: "end_turn" };
                if (failure) throw failure;
                if (settled && !result?.ok) {
                    throw new RequestError(ACP_INVALID_STATE, result?.error || "ACP prompt failed");
                }
                return { stopReason: "end_turn" };
            } catch (error) {
                if (cancelled || prompt?.cancelled) {
                    return await finishCancellation(context, completed.promise);
                }
                throw error;
            } finally {
                finishRequest();
            }
        },
        waitForRequest,
    };
}

/**
 * Create the RunWield ACP agent app.
 */
function modelOptions(selection: AcpModelSelection | null, models: AcpServerModelHost | undefined) {
    return models ? buildAcpModelOptions(selection, () => models.list()) : Promise.resolve([]);
}

function createRunWieldAcpServer(server: AcpServerContext): AgentApp {
    const app = agent({ name: "RunWield ACP MVP" });
    const {
        runtime,
        sessionMap,
        releasePromptAfterResponse,
        commandCatalog,
        commands,
        models,
        review,
        describeProjectRefusal,
        trackSessionChange,
        workspace,
        isShuttingDown,
        trackWork,
        transportSignal,
    } = server;
    const { operations, liveBindings, listSavedSessions } = server;
    let clientCapabilities: ClientCapabilities | null = null;
    let previousOpen = Promise.resolve();
    function serializeOpen<Result>(start: () => Promise<Result>) {
        const opened = trackSessionChange(() => previousOpen.then(start));
        previousOpen = opened.then(
            () => {},
            () => {},
        );
        return opened;
    }
    function throwOpenError(error: Error, cwd: string, sessionId: string): never {
        if (error instanceof RequestError) throw error;
        throwProjectRuntimeRefusal(error, cwd, describeProjectRefusal);
        if (isAuthenticationSetupFailure(error.message)) throwAuthenticationRequired(cwd);
        throw new RequestError(ACP_NOT_FOUND, `Unable to open saved ACP session: ${sessionId}`, { sessionId, cwd });
    }
    async function openSaved(
        request: Pick<ReturnType<typeof validateExistingSessionParams>, "cwd" | "runwieldMcpServers" | "sessionPath">,
        persistedId: string,
        independentOperation = false,
    ) {
        try {
            const opened = await runtime.resumeSession({
                cwd: request.cwd,
                sessionId: normalizeAcpSessionIdForLoad(persistedId),
                sessionPath: request.sessionPath,
                mcpServers: request.runwieldMcpServers,
                independentOperation,
            });
            if (!opened) throwUnknownSession(persistedId);
            // Keep a saved selection even when its provider is unavailable. An empty selection needs setup.
            if (
                models &&
                !runtime.getSessionSnapshot(opened.sessionId)?.activeModel.model &&
                !models.isReady(opened.cwd)
            ) {
                await runtime.closeSessionWhenIdle(opened.sessionId);
                throwAuthenticationRequired(opened.cwd);
            }
            return opened;
        } catch (error) {
            throwOpenError(error instanceof Error ? error : new Error(String(error)), request.cwd, persistedId);
        }
    }

    if (listSavedSessions) {
        app.onRequest(methods.agent.session.list, async ({ params }) => {
            if (workspace?.projects.active)
                return workspace.sessions.listStandard(JSON.stringify(params ?? {})).catch(rethrowWorkspaceError);
            const cwd = params?.cwd ?? undefined;
            if (cwd !== undefined && (typeof cwd !== "string" || !isAbsolute(cwd))) {
                throwInvalidParams("session/list cwd must be an absolute path");
            }
            if (params?.cursor != null) throwInvalidParams("session/list does not return pagination cursors");
            const [saved, targets] = await Promise.all([listSavedSessions(cwd), liveSession.discover({ cwd })]);
            return {
                sessions: [
                    ...saved,
                    ...targets.map((target) => ({
                        sessionId: acpLiveId(target),
                        cwd: target.cwd,
                        title:
                            saved.find((row) => row.sessionId === target.runwieldSessionId)?.title ?? "Live operation",
                        _meta: { runwield: acpLiveMetadata(target) },
                    })),
                ],
            };
        });
    } else registerUnimplementedRequest(app, methods.agent.session.list);

    app.onRequest(methods.agent.initialize, (context) => {
        clientCapabilities = context.params?.clientCapabilities || null;
        const response = createInitializeResponse(context.params, server);
        const capability = workspace?.projects.initialize(
            parseWorkspaceRequest(JSON.stringify(clientCapabilities ?? {})),
            !!workspace.plans,
            !!workspace.workflow,
            !!workspace.codeReview,
        );
        if (capability) {
            response._meta = { ...response._meta, [WORKSPACE_EXTENSION]: capability };
            if (response.agentCapabilities?.sessionCapabilities)
                response.agentCapabilities.sessionCapabilities.list = {};
        }
        return response;
    });

    // The SDK's default parser silently drops malformed MCP definitions. Validate
    // the original request so a client never receives a Session missing its tools.
    app.onRequest(methods.agent.session.new, validateNewSessionParams, async (context) => {
        const request = context.params;
        if (workspace?.projects.active) {
            if (request.runwieldMcpServers?.length) throwInvalidParams("Workspace Sessions do not accept MCP servers.");
            return await workspace.sessions
                .open(parseStandardRequest(JSON.stringify(request)), false)
                .catch(rethrowWorkspaceError);
        }
        if (!request.persistedSessionId && models && !models.isReady(request.cwd))
            throwAuthenticationRequired(request.cwd);
        const record = await trackSessionChange(async () => {
            const persistedId = request.persistedSessionId;
            const created = persistedId
                ? await openSaved({ ...request, sessionPath: undefined }, persistedId, true)
                : await runtime
                      .createSession({
                          cwd: request.cwd,
                          selectDefaultAgent: true,
                          mcpServers: request.runwieldMcpServers,
                      })
                      .catch((error: Error) => {
                          throwProjectRuntimeRefusal(error, request.cwd, describeProjectRefusal);
                          throw error;
                      });
            return adoptOpenedSession(runtime, sessionMap, created.sessionId, () => {
                const snapshot = runtime.getSessionSnapshot(created.sessionId);
                if (!snapshot) throwUnknownSession(created.sessionId);
                const stableId = snapshot.managed?.runwieldSessionId || snapshot.sessionManagerId || created.sessionId;
                return sessionMap.createRecord(
                    { sessionId: created.sessionId, cwd: snapshot.cwd },
                    {
                        // Independent contexts from saved history must never reuse a wire ID.
                        ...(persistedId && { acpSessionId: `acp-context-${crypto.randomUUID()}` }),
                        persistedSessionId: stableId,
                        openedCwd: request.cwd,
                        mcpRequestKey: JSON.stringify(request.runwieldMcpServers),
                    },
                );
            });
        });
        context.signal.throwIfAborted();
        if (!request.persistedSessionId) {
            await replaySetupEvents(
                context,
                runtime,
                sessionMap,
                record.runtimeSessionId,
                record.acpSessionId,
                commandCatalog,
            );
        }
        const configOptions = await modelOptions(runtime.getSessionSnapshot(record.runtimeSessionId), models);
        queueMicrotask(() => {
            void notifyAcpCommandCatalog(
                context,
                runtime,
                record.runtimeSessionId,
                record.acpSessionId,
                commandCatalog,
            ).catch(() => {});
        });
        return {
            sessionId: record.acpSessionId,
            configOptions,
            _meta: {
                runwield: {
                    runtimeSessionId: record.runtimeSessionId,
                    persistedSessionId: record.persistedSessionId,
                    cwd: record.cwd,
                },
            },
        };
    });

    interface OpenAcpContext extends AcpPromptContext {
        params: ReturnType<typeof validateExistingSessionParams>;
        signal: AbortSignal;
    }
    async function openAcpSession(context: OpenAcpContext, replay: boolean) {
        const request = context.params;
        if (workspace?.projects.active) {
            if (request.runwieldMcpServers?.length || request.sessionPath) {
                throwInvalidParams("Workspace Sessions load committed history by Session ID.");
            }
            return await workspace.sessions
                .open(parseStandardRequest(JSON.stringify(request)), true)
                .catch(rethrowWorkspaceError);
        }
        const { sessionId, cwd, runwieldMcpServers } = request;
        if (isAcpLiveId(sessionId)) {
            if (request.sessionPath || runwieldMcpServers.length) {
                throwInvalidParams(
                    "Live attachment keeps the owner's history, settings, and MCP servers. Remove the requested overrides.",
                    { sessionId },
                );
            }
            const binding = await serializeOpen(async () => {
                transportSignal.throwIfAborted();
                const existing = liveBindings.get(sessionId);
                if (existing) {
                    if (existing.ended || existing.target.cwd !== cwd) throw liveUnavailable(sessionId);
                    return existing;
                }
                const target =
                    listSavedSessions &&
                    (await liveSession.discover({ cwd })).find((candidate) => acpLiveId(candidate) === sessionId);
                if (!target) throw liveUnavailable(sessionId);
                const attachment = await liveSession.attach(target).catch((error: Error) => {
                    if (error instanceof LiveSessionUnavailableError) throw liveUnavailable(sessionId);
                    throw error;
                });
                if (transportSignal.aborted) {
                    attachment.close();
                    transportSignal.throwIfAborted();
                }
                const binding = createAcpLiveBinding({
                    attachment,
                    context,
                    notify: (update) => notifyClient(context, methods.client.session.update, { sessionId, update }),
                    clientCapabilities,
                    models,
                    review,
                });
                liveBindings.set(sessionId, binding);
                const start = () => {
                    if (!transportSignal.aborted) void binding.start();
                };
                if (context.requestId != null) releasePromptAfterResponse(String(context.requestId), start);
                else start();
                return binding;
            });
            return {
                configOptions: await binding.configOptions(),
                _meta: { runwield: { ...binding.metadata, replayedUpdates: 0 } },
            };
        }
        const record = await serializeOpen(async () => {
            transportSignal.throwIfAborted();
            const existing = sessionMap.getRecord(sessionId);
            if (existing) {
                if (existing.openedCwd !== cwd && existing.cwd !== cwd) {
                    throwInvalidParams("The ACP binding was opened in a different working directory", { sessionId });
                }
                if (request.sessionPath && request.sessionPath !== existing.sessionPath) {
                    throwInvalidParams("The ACP binding was opened with a different saved transcript", { sessionId });
                }
                if (runwieldMcpServers.length && JSON.stringify(runwieldMcpServers) !== existing.mcpRequestKey) {
                    throwInvalidParams(
                        "The ACP binding already has its MCP configuration. Use session/new for independent settings.",
                        { sessionId },
                    );
                }
                return existing;
            }
            const opened = await openSaved(request, sessionId);
            return adoptOpenedSession(runtime, sessionMap, opened.sessionId, () => {
                const snapshot = runtime.getSessionSnapshot(opened.sessionId);
                return sessionMap.createRecord(
                    { sessionId: opened.sessionId, cwd: opened.cwd },
                    {
                        acpSessionId: sessionId,
                        loaded: true,
                        openedCwd: cwd,
                        mcpRequestKey: JSON.stringify(runwieldMcpServers),
                        persistedSessionId: snapshot?.managed?.runwieldSessionId || opened.sessionManagerId,
                        sessionPath: opened.sessionPath,
                    },
                );
            });
        });
        context.signal.throwIfAborted();
        let replayedUpdates = 0;
        if (replay) {
            const snapshot = runtime.getSessionSnapshot(record.runtimeSessionId);
            // Replaying the same binding must not count the same saved costs twice.
            let replayCost = 0;
            const replayResult = await runtime.replaySession(record.runtimeSessionId, {
                signal: context.signal,
                onEvent: async (event) => {
                    if (event.type === RuntimeEventTypes.USAGE) replayCost += event.usage.costUsd ?? 0;
                    const notification = mapRuntimeEventToAcpSessionNotification(
                        sessionId,
                        event,
                        replayCost,
                        snapshot?.contextUsage || null,
                        commandCatalog,
                    );
                    if (notification) {
                        await notifyClient(context, methods.client.session.update, notification);
                        replayedUpdates += 1;
                    }
                },
            });
            if (!replayResult.ok) {
                context.signal.throwIfAborted();
                throw new RequestError(ACP_INVALID_STATE, `Unable to replay saved ACP session: ${replayResult.error}`, {
                    sessionId,
                });
            }
            record.usageCostUsd = Math.max(record.usageCostUsd, replayCost);
        }
        const configOptions = await modelOptions(runtime.getSessionSnapshot(record.runtimeSessionId), models);
        queueMicrotask(() => {
            void notifyAcpCommandCatalog(context, runtime, record.runtimeSessionId, sessionId, commandCatalog).catch(
                () => {},
            );
        });
        return {
            configOptions,
            _meta: {
                runwield: {
                    runtimeSessionId: record.runtimeSessionId,
                    persistedSessionId: record.persistedSessionId,
                    sessionPath: record.sessionPath,
                    cwd: record.cwd,
                    replayedUpdates,
                },
            },
        };
    }
    app.onRequest(
        methods.agent.session.load,
        (params) => validateExistingSessionParams(params, "session/load"),
        (context) => openAcpSession(context, true),
    );
    app.onRequest(
        methods.agent.session.resume,
        (params) => validateExistingSessionParams(params, "session/resume"),
        (context) => openAcpSession(context, false),
    );

    app.onRequest(methods.agent.session.setConfigOption, async (context) => {
        if (workspace?.projects.active) {
            return await workspace.sessions
                .setConfig(parseStandardConfigRequest(JSON.stringify(context.params)))
                .catch(rethrowWorkspaceError);
        }
        const { sessionId, configId, value } = context.params;
        if (typeof sessionId !== "string" || !sessionId) {
            throwInvalidParams("session/set_config_option requires sessionId");
        }
        const live = liveBindings.get(sessionId);
        if (live) {
            if (live.ended) throw liveUnavailable(sessionId);
            throw new RequestError(ACP_INVALID_STATE, "Live operation settings are read-only on this connection.", {
                sessionId,
            });
        }
        const runtimeSessionId = sessionMap.getRuntimeSessionId(sessionId);
        if (!runtimeSessionId) throwUnknownSession(sessionId);
        if (typeof configId !== "string" || typeof value !== "string") {
            throwInvalidParams("Expected a select config option with a string value");
        }
        const exposedOptions = await modelOptions(runtime.getSessionSnapshot(runtimeSessionId), models);
        const option = exposedOptions.find((candidate) => candidate.id === configId);
        if (!option || option.type !== "select") {
            throwInvalidParams(`Config option is not available: ${configId}=${value}`, { configId, value });
        }
        const optionValues = option.options
            .flatMap((entry) => ("options" in entry ? entry.options : [entry]))
            .map((entry) => entry.value);
        if (!optionValues.includes(value)) {
            throwInvalidParams(`Config option is not available: ${configId}=${value}`, { configId, value });
        }
        if (
            sessionMap.getRecord(sessionId)?.activePrompt ||
            (operations.has(sessionId) && !operations.get(sessionId)?.settled)
        ) {
            throw new RequestError(
                ACP_INVALID_STATE,
                "Wait for the active turn to finish before changing configuration",
                {
                    sessionId,
                },
            );
        }
        if (configId === "model") {
            const selectableModels = await models?.list();
            const selected = selectableModels?.find((model) => `${model.provider}/${model.id}` === value);
            if (!models || !selected) throwInvalidParams(`Model is not available: ${value}`, { configId, value });
            transportSignal.throwIfAborted();
            const result = await trackWork(() => models.select(runtimeSessionId, selected.id, selected.provider));
            if (!result.ok) {
                throw new RequestError(ACP_INVALID_STATE, result.error || "Model switch failed", {
                    sessionId,
                    configId,
                    value,
                });
            }
        } else if (configId === "thought_level") {
            if (!isAcpThinkingLevel(value)) {
                throwInvalidParams(`Reasoning level is not available: ${value}`, { configId, value });
            }
            transportSignal.throwIfAborted();
            const result = await trackWork(() => runtime.setSessionThinkingLevel(runtimeSessionId, value));
            if (!result?.ok) {
                throw new RequestError(ACP_INVALID_STATE, result?.error || "Reasoning level switch failed", {
                    sessionId,
                    configId,
                    value,
                });
            }
        }
        const configOptions = await modelOptions(runtime.getSessionSnapshot(runtimeSessionId), models);
        await notifyClient(context, methods.client.session.update, {
            sessionId,
            update: { sessionUpdate: "config_option_update", configOptions },
        });
        return { configOptions };
    });

    app.onRequest(ACP_STEERING_METHOD, decodeAcpSteeringRequest, async (context): Promise<AcpSteeringResponse> => {
        const request = context.params;
        if (workspace?.projects.active) {
            const { text, images } = convertAcpPrompt(request.prompt);
            await workspace.sessions
                .steer({ ...parseStandardRequest(JSON.stringify(request)), text, images })
                .catch(rethrowWorkspaceError);
            return { outcome: "injected" };
        }
        const live = liveBindings.get(request.sessionId);
        if (live) {
            if (live.questionPending) return { outcome: "promptRequired", reason: "questionPending" };
            if (extractAcpBuiltinCommand(request.prompt)) {
                throw new RequestError(ACP_INVALID_STATE, "Slash commands cannot steer a running turn.");
            }
            return await trackWork(() => live.steer(request.prompt));
        }
        const runtimeSessionId = sessionMap.getRuntimeSessionId(request.sessionId);
        if (!runtimeSessionId) throwUnknownSession(request.sessionId);
        const { text, images } = convertAcpPrompt(request.prompt);
        if (operations.get(request.sessionId)?.question) {
            return { outcome: "promptRequired", reason: "questionPending" };
        }
        if (extractAcpBuiltinCommand(request.prompt)) {
            throw new RequestError(ACP_INVALID_STATE, "Slash commands cannot steer a running turn.");
        }
        const result = await trackWork(() => runtime.steerSession(runtimeSessionId, text, images));
        if (result.ok && result.queued) return { outcome: "injected" };
        if (result.ok && result.reason === "not_streaming") {
            return { outcome: "promptRequired", reason: "noRunningTurn" };
        }
        throw new RequestError(ACP_INVALID_STATE, result.error || result.reason || "ACP steering was not accepted", {
            sessionId: request.sessionId,
        });
    });

    app.onRequest(methods.agent.session.prompt, async (context) => {
        const request = (context.params || {}) as PromptRequest;
        if (workspace?.projects.active) {
            const adapter = createAcpInteractionAdapter({
                context,
                acpSessionId: request.sessionId,
                clientCapabilities,
                review,
            });
            return await workspace.sessions
                .prompt(
                    parseStandardRequest(JSON.stringify(request)),
                    async (interaction) => await adapter.requestInteraction(interaction),
                )
                .catch(rethrowWorkspaceError);
        }
        const acpSessionId = request.sessionId;
        if (!acpSessionId || typeof acpSessionId !== "string") {
            throwInvalidParams("session/prompt requires sessionId");
        }
        const live = liveBindings.get(acpSessionId);
        if (live) {
            const command = !live.chatQuestionPending ? extractAcpBuiltinCommand(request.prompt) : null;
            return await trackWork(() =>
                live.prompt(
                    request.prompt,
                    command && command.args.length === 0 ? command.name : command ? "other" : null,
                ),
            );
        }
        const runtimeSessionId = sessionMap.getRuntimeSessionId(acpSessionId);
        if (!runtimeSessionId) throwUnknownSession(acpSessionId);
        // A pending question owns its reply, even when that text looks like a malformed command.
        const requestedCommand =
            commands && !operations.get(acpSessionId)?.question ? extractAcpBuiltinCommand(request.prompt) : null;
        if (commands && requestedCommand?.name === "plan-review" && requestedCommand.args.length === 0) {
            const snapshot = runtime.getSessionSnapshot(runtimeSessionId);
            if (snapshot?.livePlanReview) {
                const result = await trackWork(() => commands.reopenPlanReview(runtimeSessionId));
                await notifyClient(context, methods.client.session.update, {
                    sessionId: acpSessionId,
                    update: {
                        sessionUpdate: "agent_message_chunk",
                        content: {
                            type: "text",
                            text: result.url ? `${result.message} ${result.url}` : result.message,
                        },
                        _meta: { runwield: { command: "plan-review", ...(result.url && { reviewUrl: result.url }) } },
                    },
                });
                return { stopReason: "end_turn" };
            }
            if (
                sessionMap.getRecord(acpSessionId)?.activePrompt ||
                (operations.has(acpSessionId) && !operations.get(acpSessionId)?.settled)
            ) {
                await commands.recordBusyPlanReview?.(runtimeSessionId);
                await notifyClient(context, methods.client.session.update, {
                    sessionId: acpSessionId,
                    update: {
                        sessionUpdate: "agent_message_chunk",
                        content: { type: "text", text: "This Session is busy with other work." },
                        _meta: { runwield: { command: "plan-review" } },
                    },
                });
                return { stopReason: "end_turn" };
            }
        }
        if (sessionMap.getRecord(acpSessionId)?.activePrompt) {
            throw new RequestError(ACP_INVALID_STATE, `ACP session already has an active prompt: ${acpSessionId}`, {
                sessionId: acpSessionId,
            });
        }
        const operation = operations.get(acpSessionId);
        if (operation) {
            const pending = operation.question;
            if (pending && !pending.delivered) {
                return await operation.attach(context, pending.interaction.id, undefined);
            }
            if (!operation.settled) {
                if (operation.cancelled || !pending) {
                    throw new RequestError(ACP_INVALID_STATE, "Wait for the operation to settle", {
                        sessionId: acpSessionId,
                    });
                }
                const { reply, feedback } = parseAcpChatPrompt(pending.interaction, request.prompt);
                return await operation.attach(context, pending.interaction.id, reply, feedback);
            }
            await operation.replay(context);
            // Keep receiving Background Task results until the new turn installs its subscription.
        }
        const builtinCommand = commands ? extractAcpBuiltinCommand(request.prompt) : null;
        if (commands && builtinCommand) {
            const isBuiltInName = Boolean(commandCatalog?.isReserved(builtinCommand.name));
            const [templates, skills] = isBuiltInName
                ? [[], []]
                : await Promise.all([
                      runtime.listSessionPromptTemplates(runtimeSessionId),
                      runtime.listSessionSkills(runtimeSessionId),
                  ]);
            const isResourceName =
                templates.some((template) => template.name === builtinCommand.name) ||
                skills.some((skill) => `skill:${skill.name}` === builtinCommand.name);
            transportSignal.throwIfAborted();
            if (!isResourceName) {
                return await dispatchAcpBuiltinCommand({
                    context,
                    runtime,
                    sessionMap,
                    acpSessionId,
                    runtimeSessionId,
                    clientCapabilities,
                    trackWork,
                    transportSignal,
                    onOperation: (next) => {
                        operation?.stop();
                        operations.set(acpSessionId, next);
                    },
                    commands,
                    commandCatalog,
                    models,
                    review,
                    commandName: builtinCommand.name,
                    args: builtinCommand.args,
                    requestId: context.requestId === undefined ? undefined : String(context.requestId),
                    releasePromptAfterResponse,
                });
            }
        }
        transportSignal.throwIfAborted();
        const { text: promptText, images: promptImages } = convertAcpPrompt(request.prompt);
        const interview = createLiveOperation({
            runtime,
            sessionMap,
            acpSessionId,
            runtimeSessionId,
            clientCapabilities,
            transportSignal,
            releasePromptAfterResponse,
            commandCatalog,
            models,
            review,
        });
        const runtimePrompt = trackWork(() =>
            runtime.promptUserTurn(runtimeSessionId, {
                initialRequest: promptText,
                initialImages: promptImages,
                onTurnStarted: ({ turnId }) => {
                    operation?.stop();
                    interview.start(context, turnId);
                    if (isShuttingDown()) runtime.cancelSession(runtimeSessionId);
                    if (!transportSignal.aborted) operations.set(acpSessionId, interview);
                    // Notifications and interactions can continue after this prompt settles.
                    return () => {};
                },
            }),
        );
        // The operation stays alive after a question's response. The request does not.
        const settled = Promise.resolve(runtimePrompt).then(
            (result) => interview.settle(result),
            (error) => interview.settle(null, error),
        );
        // Keep the subscription until the next prompt or session close.
        return await interview.waitForRequest(context, settled);
    });

    app.onRequest(methods.agent.session.delete, (requestContext) =>
        trackSessionChange(async () => {
            if (workspace?.projects.active) {
                return await workspace.sessions
                    .archive(parseStandardRequest(JSON.stringify(requestContext.params)))
                    .catch(rethrowWorkspaceError)
                    .catch(rethrowWorkspaceLifecycleRefusal);
            }
            const sessionId = requestContext.params?.sessionId;
            if (typeof sessionId !== "string" || !sessionId) {
                throwInvalidParams("session/delete requires sessionId");
            }
            if (!runtime.canArchiveSavedSessions()) throwUnimplemented(methods.agent.session.delete);
            const record = sessionMap.getRecord(sessionId);
            const snapshot = record ? runtime.getSessionSnapshot(record.runtimeSessionId) : null;
            const liveTarget = isAcpLiveId(sessionId)
                ? (liveBindings.get(sessionId)?.target ??
                  (listSavedSessions &&
                      (await liveSession.discover()).find((target) => acpLiveId(target) === sessionId)))
                : undefined;
            const persistedId =
                liveTarget?.runwieldSessionId ||
                snapshot?.managed?.runwieldSessionId ||
                record?.persistedSessionId ||
                (isAcpLiveId(sessionId) ? undefined : normalizeAcpSessionIdForLoad(sessionId));
            if (persistedId) await runtime.archiveSavedSession(persistedId);
            return {};
        }),
    );

    app.onRequest(methods.agent.session.close, (context) =>
        trackSessionChange(async () => {
            if (workspace?.projects.active) {
                return await workspace.sessions
                    .closeSession(parseStandardRequest(JSON.stringify(context.params)))
                    .catch(rethrowWorkspaceError)
                    .catch(rethrowWorkspaceLifecycleRefusal);
            }
            const request = validateCloseSessionParams(context.params);
            const live = liveBindings.get(request.sessionId);
            if (live) {
                await live.close();
                liveBindings.delete(request.sessionId);
                return { _meta: { runwield: { sessionId: request.sessionId, closed: true } } };
            }
            const record = sessionMap.getRecord(request.sessionId);
            if (!record) throwUnknownSession(request.sessionId);
            const operation = operations.get(request.sessionId);
            operation?.cancel();
            const result = await closeMappedSession(runtime, sessionMap, request.sessionId);
            operation?.stop();
            operations.delete(request.sessionId);
            if (!result.ok) throwUnknownSession(request.sessionId);
            return { _meta: { runwield: { sessionId: request.sessionId, closed: result.closed } } };
        }),
    );

    app.onNotification(methods.agent.session.cancel, async (context) => {
        if (workspace?.projects.active) {
            await workspace.sessions
                .stop(parseStandardRequest(JSON.stringify(context.params)))
                .catch(rethrowWorkspaceError);
            return;
        }
        const sessionId = context.params?.sessionId;
        if (!sessionId || typeof sessionId !== "string") return;
        const live = liveBindings.get(sessionId);
        if (live) {
            void trackWork(() => live.cancel()).catch(() => {});
            return;
        }
        const runtimeSessionId = sessionMap.getRuntimeSessionId(sessionId);
        if (!runtimeSessionId) return;
        sessionMap.markCancelled(sessionId);
        operations.get(sessionId)?.cancel();
        runtime.cancelSession(runtimeSessionId);
    });

    registerUnimplementedRequest(app, methods.agent.authenticate);
    registerUnimplementedRequest(app, methods.agent.logout);
    registerUnimplementedRequest(app, methods.agent.providers.list);
    registerUnimplementedRequest(app, methods.agent.providers.set);
    registerUnimplementedRequest(app, methods.agent.providers.disable);
    registerUnimplementedRequest(app, methods.agent.session.fork);
    registerUnimplementedRequest(app, methods.agent.session.setMode);
    // NES has a separate SDK entrypoint. Keep its existing unsupported-method response.
    for (const method of [nesMethods.agent.nes.start, nesMethods.agent.nes.suggest, nesMethods.agent.nes.close]) {
        app.onRequest(
            method,
            () => ({}),
            () => throwUnimplemented(method),
        );
    }

    if (workspace?.codeReview) {
        const codeReview = workspace.codeReview;
        for (const operation of WORKSPACE_CODE_REVIEW_OPERATIONS) {
            app.onRequest(
                `${WORKSPACE_CODE_REVIEW_PREFIX}${operation}`,
                (params) => params,
                (context) => operation === "decide"
                    ? trackWork(() => codeReview.dispatch(operation, JSON.stringify(context.params)))
                    : codeReview.dispatch(operation, JSON.stringify(context.params)),
            );
        }
    }
    if (workspace?.workflow) {
        const workflow = workspace.workflow;
        for (const operation of WORKSPACE_WORKFLOW_OPERATIONS) {
            app.onRequest(
                `${WORKSPACE_WORKFLOW_PREFIX}${operation}`,
                (params) => params,
                (context) => operation === "act"
                    ? trackWork(() => workflow.dispatch(operation, JSON.stringify(context.params)))
                    : workflow.dispatch(operation, JSON.stringify(context.params)),
            );
        }
    }
    if (workspace?.plans) {
        const plans = workspace.plans;
        for (const operation of WORKSPACE_PLAN_OPERATIONS) {
            app.onRequest(
                `${WORKSPACE_PLAN_PREFIX}${operation}`,
                (params) => params,
                (context) => plans.dispatch(operation, JSON.stringify(context.params)),
            );
        }
    }
    if (workspace) {
        for (const operation of WORKSPACE_PROJECT_OPERATIONS) {
            app.onRequest(
                `${WORKSPACE_PROJECT_PREFIX}${operation}`,
                (params) => params,
                (context) =>
                    workspace.projects.project(operation, parseWorkspaceRequest(JSON.stringify(context.params))),
            );
        }
        for (const operation of WORKSPACE_SESSION_OPERATIONS) {
            app.onRequest(
                `${WORKSPACE_SESSION_PREFIX}${operation}`,
                (params) => params,
                (context) => workspace.sessions.dispatch(operation, JSON.stringify(context.params)),
            );
        }
    }
    return app;
}

/** Connect ACP to the caller's Runtime. A lost transport detaches; an explicit close stops mapped Sessions. */
export function connectAcpServer(options: AcpServerOptions): AcpServerConnection {
    const promptReleases = new Map<string, () => void>();
    const sessionMap = new AcpSessionMap();
    const operations = new Map<string, ReturnType<typeof createLiveOperation>>();
    const liveBindings = new Map<string, ReturnType<typeof createAcpLiveBinding>>();
    const transport = new AbortController();
    const pendingSessionChanges = new Set<Promise<void>>();
    const pendingWork = new Set<Promise<void>>();
    const detached = Promise.withResolvers<void>();
    const { runtime } = options;
    let shutdown: Promise<void> | undefined;
    let shuttingDown = false;
    function track<Result>(pending: Set<Promise<void>>, start: () => Result | Promise<Result>) {
        const work = Promise.resolve(start());
        const settled = work.then(
            () => {},
            () => {},
        );
        pending.add(settled);
        void settled.then(() => pending.delete(settled));
        return work;
    }
    const app = createRunWieldAcpServer({
        ...options,
        sessionMap,
        operations,
        liveBindings,
        transportSignal: transport.signal,
        isShuttingDown: () => shuttingDown,
        trackSessionChange: (start) => track(pendingSessionChanges, start),
        trackWork: (start) => track(pendingWork, start),
        releasePromptAfterResponse: (requestId, release) => {
            if (transport.signal.aborted) release();
            else promptReleases.set(requestId, release);
        },
    });
    const stream = releasePromptsAfterResponses(
        ndJsonStream(options.transport.writable, options.transport.readable),
        promptReleases,
        transport.signal,
    );
    const connection = app.connect(stream);
    connection.signal.addEventListener(
        "abort",
        () => {
            transport.abort(connection.signal.reason);
            for (const operation of operations.values()) operation.detach();
            operations.clear();
            for (const binding of liveBindings.values()) binding.detach();
            liveBindings.clear();
            for (const release of promptReleases.values()) release();
            promptReleases.clear();
            detached.resolve();
        },
        { once: true },
    );

    async function closeMappedSessions() {
        // Opening and archival can outlive the wire request.
        await Promise.all(pendingSessionChanges);
        const results = await Promise.allSettled(
            sessionMap.listRecords().map((record) => closeMappedSession(runtime, sessionMap, record.acpSessionId)),
        );
        const failures = results.flatMap((result) => (result.status === "rejected" ? [result.reason] : []));
        try {
            await options.workspace?.sessions.close();
        } catch (error) {
            failures.push(error instanceof Error ? error : new Error(String(error)));
        }
        if (failures.length) throw new AggregateError(failures, "ACP Session cleanup failed");
    }
    return {
        signal: connection.signal,
        client: connection.client,
        detached: detached.promise,
        close(error) {
            if (!shuttingDown) {
                shuttingDown = true;
                for (const operation of operations.values()) operation.cancel();
                const liveStops = Promise.allSettled([...liveBindings.values()].map((binding) => binding.cancel()));
                connection.close(error);
                shutdown = Promise.all([closeMappedSessions(), liveStops]).then(() => {});
                void shutdown.catch(() => {});
            }
        },
        closed: detached.promise.then(async () => {
            await Promise.all(pendingSessionChanges);
            if (!shuttingDown && options.workspace?.projects.active) await options.workspace.sessions.close();
            await Promise.all(pendingWork);
            await shutdown;
        }),
    };
}
