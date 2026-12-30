import { codingAgent, type CodingAgent } from "@runwield/pi-ai/coding-agent";
import { opendir } from "node:fs/promises";
import { stat as fsStat } from "node:fs/promises";
import { type AgentSession, SessionManager } from "@earendil-works/pi-coding-agent";
import { isAbsolute, join } from "node:path";
import { type RunWieldModel, RunWieldModelRegistry } from "@runwield/pi-ai/models";
import { assembleNativeSystemPrompt } from "@runwield/session-runtime/host/native-system-prompt";
import type { InvocationAgentModel } from "@runwield/pi-ai/invocation-models";
import { hostedInvocationModel } from "@runwield/session-runtime/host/invocation-model";
import { getPromptTemplatePaths } from "@runwield/session-runtime/native-commands";
import { agentRegistry, type AgentDefinition } from "@runwield/agents";
import { assertModelExecutionBackendSupported } from "@runwield/pi-ai";
import { parseProviderModel } from "@runwield/pi-ai";
import { sessionImageAttachments } from "@runwield/session-runtime/host/image-attachments";
import { modelPreferences } from "@runwield/pi-ai/model-presets";
import { getSettingsManager } from "@runwield/pi-ai/settings";
import { createSeeImageTool } from "@runwield/session-runtime/host/native-tools/see-image";
import { sessionExecutionRecording } from "@runwield/session-runtime/execution-recording";
import {
    getPackagePromptTemplatePaths,
    mappedRemotePackageSettings,
    resolveInstalledPackagePromptResources,
} from "@runwield/pi-ai/package-resources";
import {
    createRemoteModelRuntime,
    fetchRemoteModelCatalog,
    type RemoteModelConnection,
} from "@runwield/pi-ai/remote-models";
import {
    assertPersonalResourcePath,
    configureRemotePersonalResources,
    personalGlobalRoot,
    remotePersonalResourcesActive,
    type RemotePersonalResources,
} from "./personal-resources.ts";
import { configureRemoteSettingsConnection } from "@runwield/pi-ai/settings/remote";
import type { RemoteMount } from "./sftp-mount.ts";

interface BoundedModelSelection {
    cwd: string;
    /** A saved model identity, when supplied, is an explicit strict choice. */
    provider?: string;
    modelId?: string;
    /** Invocation choices take priority over settings and the agent definition. */
    modelOverride?: string;
    agentName?: string;
    agentDef?: InvocationAgentModel;
}

/** Verify a bounded remote choice against the laptop catalog using the normal selection rules. */
export async function resolveBoundedRemoteModelSelection(
    registry: RunWieldModelRegistry,
    selection: BoundedModelSelection,
): Promise<RunWieldModel> {
    if (!registry.remote) throw new Error("Bounded remote model selection requires a remote registry");
    if (Boolean(selection.provider) !== Boolean(selection.modelId)) {
        throw new Error("Saved remote model identity requires both provider and modelId");
    }
    if (selection.modelOverride && selection.provider) {
        throw new Error("Specify either a saved remote model or an invocation override");
    }
    const agentName = selection.agentName || "engineer";
    const agentDef = selection.agentDef || {
        name: agentName,
        displayName: agentName,
        model: "",
        description: "",
        tools: [],
        systemPrompt: "",
    };
    const override = selection.provider ? `${selection.provider}/${selection.modelId}` : selection.modelOverride;
    const { model } = await hostedInvocationModel.select({
        projectRoot: selection.cwd,
        agent: agentDef,
        agentName,
        modelOverride: override,
        registry,
    });
    assertModelExecutionBackendSupported(model, true);
    // Never replace a saved selection with another catalog entry.
    if (selection.provider && (model.provider !== selection.provider || model.id !== selection.modelId)) {
        throw new Error(`Remote model identity changed: ${selection.provider}/${selection.modelId}`);
    }
    return model;
}

/**
 * Integration-only bootstrap. Call after supervisor authentication and mount verification.
 * This does not start a turn, expose tools, or open a laptop save channel.
 * The caller must dispose the returned session when the connection closes.
 */
export async function createBoundedRemoteModelSession(options: {
    mount: RemoteMount;
    personalOwner?: RemotePersonalResources["personalOwner"];
    connection: RemoteModelConnection;
    cwd: string;
    provider?: string;
    modelId?: string;
    modelOverride?: string;
    agentName?: string;
    agentDef?: AgentDefinition;
    /** Synthetic project tools for bounded integration checks; this does not enable remote user turns. */
    customTools?: Parameters<CodingAgent["create"]>[0]["customTools"];
}): Promise<{ session: AgentSession; registry: RunWieldModelRegistry }> {
    if (remotePersonalResourcesActive()) throw new Error("Remote personal resources are already configured");
    if (
        !isAbsolute(options.cwd) ||
        !options.mount.globalRoot ||
        !Number.isInteger(options.connection.port) ||
        options.connection.port < 1 ||
        options.connection.port > 65535 ||
        !/^[a-f0-9]{64}$/.test(options.connection.credential)
    ) {
        throw new Error("Remote model session requires verified mount and control connection");
    }
    // Refuse explicit CLI selections before requesting a catalog or starting a process.
    if (Boolean(options.provider) !== Boolean(options.modelId)) {
        throw new Error("Saved remote model identity requires both provider and modelId");
    }
    if (options.provider && options.modelId) {
        assertModelExecutionBackendSupported({ provider: options.provider, id: options.modelId }, true);
    }
    if (options.modelOverride) {
        const parsed = parseProviderModel(options.modelOverride);
        if (parsed.ok) assertModelExecutionBackendSupported({ provider: parsed.provider, id: parsed.id }, true);
    }
    configureRemotePersonalResources({
        globalRoot: options.mount.globalRoot,
        agentsRoot: options.mount.agentsRoot,
        packageRoots: options.mount.packageRoots,
        personalOwner: options.personalOwner,
    });
    configureRemoteSettingsConnection(options.connection);
    const catalog = await fetchRemoteModelCatalog(options.connection);
    // This loader disables extensions, so Pi's request/response hooks are no-ops.
    // Other callers must not discard custom hooks silently.
    const runtime = await createRemoteModelRuntime({ ...options.connection, callbackPolicy: "no-extensions" }, catalog);
    const registry = new RunWieldModelRegistry({ remote: true, runtime, configDir: personalGlobalRoot() });
    const agentName = options.agentName ?? "engineer";
    const agentDef = options.agentDef ?? (await agentRegistry.get(agentName, options.cwd));
    const model = await resolveBoundedRemoteModelSelection(registry, { ...options, agentDef });
    const customTools = [...(options.customTools ?? [])];
    const sessionManager = SessionManager.inMemory(options.cwd);
    if (
        !sessionImageAttachments.modelSupportsImages(model) &&
        modelPreferences.visionFallback(options.cwd) &&
        !customTools.some((tool) => tool.name === "see_image")
    ) {
        const fallback = await sessionImageAttachments.resolveVisionFallback(registry, options.cwd);
        if (fallback) {
            customTools.push(
                createSeeImageTool({
                    cwd: options.cwd,
                    remoteModel: fallback.model,
                    completeTurn: (model, input, options) =>
                        codingAgent.complete(model, input, { ...options, runtime }),
                    onModelStart: options.personalOwner
                        ? async () => {
                              // Capture consent and identity per request.
                              const recorder = sessionExecutionRecording.create({
                                  projectRoot: options.cwd,
                                  sessionId: sessionManager.getSessionId(),
                                  agentName,
                                  dispatchKind: "auxiliary",
                                  userInitiated: false,
                              });
                              await recorder.recordExecutionStart();
                              return {
                                  async finish(observation, outcome) {
                                      try {
                                          await recorder.recordModelUsage(observation);
                                      } finally {
                                          await recorder.settleExecution(outcome, "vision_completed");
                                      }
                                  },
                              };
                          }
                        : undefined,
                }),
            );
        }
    }
    const toolNames = customTools.map((tool) => tool.name);
    const { prompt: systemPrompt } = await assembleNativeSystemPrompt({
        agent: agentDef,
        toolNames,
        customTools,
        cwd: options.cwd,
        mode: "bounded-remote",
    });
    const settingsManager = getSettingsManager(options.cwd);
    const packagePrompts = await resolveInstalledPackagePromptResources({ cwd: options.cwd });
    const promptPaths = [...getPromptTemplatePaths(options.cwd), ...getPackagePromptTemplatePaths(packagePrompts)];
    // Pi reads symlink targets directly. Check every personal template before passing paths to its loader.
    for (const path of promptPaths) {
        await assertPersonalResourcePath(path, "prompt template path");
        const stat = await fsStat(path).catch((error) => {
            if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
            throw error;
        });
        if (!stat?.isDirectory()) continue;
        for await (const entry of await opendir(path)) {
            if ((entry.isFile() || entry.isSymbolicLink()) && entry.name.endsWith(".md")) {
                await assertPersonalResourcePath(join(path, entry.name), "prompt template");
            }
        }
    }
    const loader = await codingAgent.loadResources({
        cwd: options.cwd,
        agentDir: personalGlobalRoot(),
        settingsManager: mappedRemotePackageSettings(settingsManager),
        noExtensions: true,
        noContextFiles: true,
        noPromptTemplates: true,
        additionalPromptTemplatePaths: promptPaths,
        noSkills: true,
        noThemes: true,
        systemPromptOverride: () => systemPrompt,
    });
    const { session } = await codingAgent.create({
        cwd: options.cwd,
        agentDir: personalGlobalRoot(),
        modelRuntime: runtime,
        model,
        settingsManager,
        resourceLoader: loader,
        sessionManager,
        tools: toolNames,
        customTools,
        ...(customTools.length ? {} : { noTools: "all" }),
    });
    codingAgent.configureProvider(session, {
        openaiSpeed: () => modelPreferences.openaiSpeed(options.cwd, agentName),
        temperature: modelPreferences.forAgent(options.cwd, agentName).temperature ?? agentDef.temperature,
    });
    return { session, registry };
}
