import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import { agentRegistry } from "@runwield/agents";
import type { JsonRecord, JsonValue } from "@runwield/parsing/jsonc";
import { assertModelExecutionBackendSupported } from "@runwield/pi-ai";
import { codingAgent } from "@runwield/pi-ai/coding-agent";
import { invocationModels } from "@runwield/pi-ai/invocation-models";
import { modelPreferences } from "@runwield/pi-ai/model-presets";
import { getModelRuntime } from "@runwield/pi-ai/models";
import { getSettingsDir, getSettingsManager } from "@runwield/pi-ai/settings";
import { parseProjectId, type ProjectId } from "@runwield/projects";
import { ensurePrivateDir, openNativeFileLock, writeJsonAtomically } from "@runwield/resources/fs";
import { toolRegistry, type TriageOutcome } from "@runwield/tools";
import { assembleNativeSystemPrompt } from "./native-system-prompt.ts";
import { createTriageReportTool } from "./native-tools/triage-report.ts";
import {
    parseFactoryGitHubCommentReceipt,
    parseFactoryGitHubPublication,
    publishFactoryGitHubComment,
} from "./factory-github-publication.ts";
import { FactoryRouterRequestError, type FactoryRouterRequest, type FactoryRouterResponse } from "./factory.ts";

const triageReport = toolRegistry.get("triage_report");

interface FactoryRouterReceipt {
    request: FactoryRouterRequest;
    result?: TriageOutcome;
    response?: FactoryRouterResponse;
}

function record(value: JsonValue | undefined): JsonRecord {
    if (!value || typeof value !== "object" || Array.isArray(value)) {
        throw new FactoryRouterRequestError("Factory request requires a JSON record");
    }
    return value;
}

function textField(value: JsonValue | undefined, name: string): string {
    if (typeof value !== "string" || !value.trim()) throw new FactoryRouterRequestError(`Invalid factory ${name}`);
    return value;
}

function parseFactoryRouterRequest(value: JsonValue): FactoryRouterRequest {
    const request = record(value);
    if (request.version !== 1 || request.loop !== "router") {
        throw new FactoryRouterRequestError("Factory supports version 1 and loop router");
    }
    const cwd = textField(request.cwd, "cwd");
    if (!isAbsolute(cwd)) throw new FactoryRouterRequestError("Factory cwd must be absolute");
    const projectId = parseProjectId(textField(request.projectId, "projectId"));
    if (!projectId) throw new FactoryRouterRequestError("Invalid Factory Project ID");
    return {
        version: 1,
        operationId: textField(request.operationId, "operationId"),
        projectId,
        loop: "router",
        cwd,
        input: { prompt: textField(record(request.input).prompt, "input.prompt") },
        ...(request.model === undefined ? {} : { model: textField(request.model, "model") }),
        ...(request.publication === undefined
            ? {}
            : { publication: parseFactoryGitHubPublication(request.publication, FactoryRouterRequestError) }),
    };
}

function validatedReport(outcome: TriageOutcome | null): TriageOutcome {
    // The Go worker also treats Unicode whitespace such as U+0085 as blank.
    if (!outcome || !/[^\p{White_Space}\uFEFF]/u.test(outcome.summary)) {
        throw new Error("Factory Router requires a triage_report with a nonblank summary");
    }
    return outcome;
}

function savedOutcome(value: JsonValue | undefined): TriageOutcome {
    const result = record(value);
    const outcome = triageReport.normalizeOutcome({
        routingIntent: textField(result.routingIntent, "receipt routingIntent"),
        complexity: textField(result.complexity, "receipt complexity"),
        summary: typeof result.summary === "string" ? result.summary : undefined,
        ...(result.workKind === undefined ? {} : { workKind: textField(result.workKind, "receipt workKind") }),
        ...(result.sessionName === undefined
            ? {}
            : { sessionName: textField(result.sessionName, "receipt sessionName") }),
    });
    return validatedReport(outcome);
}

/** Classify the supplied input in an in-memory Pi session. */
async function runRouter(request: FactoryRouterRequest): Promise<TriageOutcome> {
    const report = createTriageReportTool();
    const outcomes: TriageOutcome[] = [];
    const customTools = [
        {
            ...report,
            async execute(...args: Parameters<typeof report.execute>) {
                const result = await report.execute(...args);
                outcomes.push(result.details);
                return result;
            },
        },
    ];
    const tools = [triageReport.definition.name];
    const agentId = agentRegistry.ids.primary.ROUTER;
    const agentDef = await agentRegistry.get(agentId, request.cwd);
    const selection = await invocationModels.resolve({
        projectRoot: request.cwd,
        agent: agentDef,
        agentName: agentId,
        modelOverride: request.model,
    });
    if (!selection.ok) throw selection.error;
    const { model } = selection;
    assertModelExecutionBackendSupported(model, true);
    const modelRuntime = await getModelRuntime();
    const { prompt } = await assembleNativeSystemPrompt({
        agent: {
            ...agentDef,
            systemPrompt: agentDef.systemPrompt.replaceAll(
                /{{(?:GLOBAL_AGENTSMD|PROJECT_AGENTSMD|PROJECT_STATE_CONTEXT|MEMORIES|SKILLS|BUNDLED_AGENT_DEFS_DIR)}}/g,
                "",
            ),
        },
        toolNames: tools,
        customTools,
        cwd: request.cwd,
    });
    const settingsManager = getSettingsManager(request.cwd);
    const agentDir = getSettingsDir("global");
    const resourceLoader = await codingAgent.loadResources({
        cwd: request.cwd,
        agentDir,
        settingsManager: SettingsManager.inMemory(),
        noExtensions: true,
        noContextFiles: true,
        noPromptTemplates: true,
        noSkills: true,
        noThemes: true,
        systemPrompt: [
            prompt,
            "Use the supplied input to classify this Factory Router request. The working directory belongs to the worker.",
            "No repository discovery or inspection is available. State material uncertainty in the triage_report summary.",
        ].join("\n\n"),
        appendSystemPrompt: [],
    });
    const { session } = await codingAgent.create({
        cwd: request.cwd,
        agentDir,
        modelRuntime,
        model,
        settingsManager,
        resourceLoader,
        sessionManager: SessionManager.inMemory(request.cwd),
        noTools: "all",
        tools,
        excludeTools: ["mcp__*"],
        customTools,
    });
    try {
        codingAgent.configureProvider(session, {
            temperature: modelPreferences.forAgent(request.cwd, agentId).temperature ?? agentDef.temperature,
        });
        await codingAgent.prompt(session, { text: request.input.prompt }, { expandPromptTemplates: false });
        await session.agent.waitForIdle();
        if (outcomes.length !== 1) throw new Error("Factory Router must produce exactly one triage_report");
        return validatedReport(outcomes[0]);
    } finally {
        session.dispose();
    }
}

interface FactoryRouterBinding {
    projectId: ProjectId;
    cwd: string;
    directory: string;
}

/** Replay settled receipts. An interrupted model turn runs again from its original input. */
export async function executeFactoryRouter(
    input: JsonValue,
    { projectId, cwd, directory }: FactoryRouterBinding,
): Promise<FactoryRouterResponse> {
    const request = parseFactoryRouterRequest(input);
    if (request.projectId !== projectId) {
        throw new FactoryRouterRequestError("Factory Project ID does not match the worker binding");
    }
    if (request.cwd !== cwd) {
        throw new FactoryRouterRequestError("Factory cwd does not match the worker workspace");
    }
    ensurePrivateDir(directory);
    const key = createHash("sha256").update(request.operationId).digest("hex");
    const path = join(directory, `${key}.json`);
    const lock = openNativeFileLock(`${path}.lock`);
    try {
        await lock.lock(true);
        let saved: JsonRecord | undefined;
        try {
            saved = record(JSON.parse(await readFile(path, "utf8")));
        } catch (error) {
            if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
        }
        if (saved) {
            const admitted = parseFactoryRouterRequest(saved.request);
            if (JSON.stringify(admitted) !== JSON.stringify(request)) {
                throw new FactoryRouterRequestError("Factory operationId was already used with different inputs");
            }
            if (saved.response !== undefined) {
                const response = record(saved.response);
                const outcome = savedOutcome(response.result);
                if (
                    response.phase !== "Completed" ||
                    response.operationId !== request.operationId ||
                    response.projectId !== request.projectId ||
                    response.version !== 1 ||
                    response.loop !== "router"
                ) {
                    throw new Error("Invalid saved Factory Router receipt");
                }
                if (Boolean(request.publication) !== (response.publication !== undefined)) {
                    throw new Error("Invalid saved Factory publication receipt");
                }
                return {
                    version: 1,
                    operationId: request.operationId,
                    projectId: request.projectId,
                    loop: "router",
                    phase: "Completed",
                    result: outcome,
                    ...(response.publication === undefined
                        ? {}
                        : {
                              publication: parseFactoryGitHubCommentReceipt(response.publication),
                          }),
                };
            }
        } else {
            writeJsonAtomically<FactoryRouterReceipt>(path, { request });
        }
        const result = saved?.result === undefined ? await runRouter(request) : savedOutcome(saved.result);
        // Save the report before publication so a retry can reuse the result.
        writeJsonAtomically<FactoryRouterReceipt>(path, { request, result });
        const publication = request.publication
            ? await publishFactoryGitHubComment(request.operationId, request.publication, result)
            : undefined;
        const response: FactoryRouterResponse = {
            version: 1,
            operationId: request.operationId,
            projectId: request.projectId,
            loop: "router",
            phase: "Completed",
            result,
            ...(publication ? { publication } : {}),
        };
        writeJsonAtomically<FactoryRouterReceipt>(path, { request, result, response });
        return response;
    } finally {
        lock.close();
    }
}
