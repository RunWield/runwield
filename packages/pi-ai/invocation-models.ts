import { AGENTS } from "@runwield/agents/role-ids";
import { assertModelExecutionBackendSupported } from "./model-execution.ts";
import { modelPreferences } from "./model-presets.ts";
import {
    discoverProviderModel,
    getNativeModelRegistry,
    type RunWieldModel,
    type RunWieldModelRegistry,
} from "./model-registry.ts";
import { parseProviderModel } from "./model-validation.ts";
import { isRemovedAgyProvider, removedAgyModelError } from "./removed-providers.ts";

/** Model and thinking fields from an Agent definition or another caller-owned role. */
export interface InvocationAgentModel {
    name: string;
    displayName?: string;
    model?: string;
    thinkingLevel?: string;
}

/** Project and role inputs shared by interactive and headless model selection. */
export interface InvocationModelOptions {
    projectRoot: string;
    agent: InvocationAgentModel;
    /** Override the Agent definition name when the caller uses a different settings key. */
    agentName?: string;
    modelOverride?: string;
    /** An already scoped manual choice from the current Session Agent. */
    manualModel?: string;
    /** Reuse an admitted registry when the caller already has one. */
    registry?: RunWieldModelRegistry;
}

/** Effective thinking level for an invocation, independent of the Session manager. */
export interface InvocationThinkingOptions {
    projectRoot: string;
    agent: InvocationAgentModel;
    /** Override the Agent definition name when the caller uses a different settings key. */
    agentName?: string;
    thinkingLevelOverride?: string;
}

export interface InvocationThinkingSelection {
    resolvedThinkingLevel?: string;
    thinkingLevelSource?: string;
}

interface CandidateEvaluation {
    source: string;
    strict: boolean;
    parsed: boolean;
    selected: boolean;
    found?: boolean;
    discovered?: boolean;
    provider?: string;
    model?: string;
    authConfigured?: boolean;
    selectable?: boolean;
    failedReason?: "invalid_candidate" | "discovery_error" | "unknown_candidate" | "missing_auth";
}

interface SelectionResolution {
    source: string;
    provider: string;
    model: string;
    discovered: boolean;
}

interface SelectionFailure {
    reason: "invalid_candidate" | "unknown_candidate" | "missing_auth" | "no_configured_model";
    source?: string;
    parsed?: boolean;
    provider?: string;
    model?: string;
    candidateCount?: number;
}

/** Ordered facts available to the host's existing model-selection telemetry. */
export type InvocationModelObservation = { category: "model_selection"; agentName?: string } & (
    | { event: "candidate_evaluated"; details: CandidateEvaluation }
    | { event: "selection_resolved"; details: SelectionResolution }
    | { event: "selection_failed"; details: SelectionFailure }
);

interface SelectionFacts {
    observations: InvocationModelObservation[];
    engineerFallback?: string;
}

interface SelectedModel {
    model: RunWieldModel;
    source: string;
}

/** A selected model or the original selection error plus facts observed in either case. */
export type InvocationModelSelection = SelectionFacts & (({ ok: true } & SelectedModel) | { ok: false; error: Error });

/** Model policy that can run before creating any interactive or durable Session. */
export interface InvocationModels {
    /** Resolve strict choices and eligible fallbacks using the native credential-aware registry. */
    resolve(options: InvocationModelOptions): Promise<InvocationModelSelection>;
    /** Resolve override, Agent preferences, Project defaults, and role thinking level. */
    resolveThinking(options: InvocationThinkingOptions): InvocationThinkingSelection;
    /** Check explicit reasoning and backend rules for a named invocation. */
    assertNamedThinking(model: ThinkingModel | undefined, thinkingLevel: string | undefined, explicit: boolean): void;
}

type ThinkingModel = Partial<Pick<RunWieldModel, "provider" | "id" | "reasoning" | "executionBackend">>;

interface ModelCandidate {
    model: string;
    source: string;
    strict: boolean;
}

function resolveThinking(options: InvocationThinkingOptions): InvocationThinkingSelection {
    const agentName = options.agentName ?? options.agent.name;
    let thinkingLevelSource = undefined;
    let resolvedThinkingLevel = options.thinkingLevelOverride;
    if (resolvedThinkingLevel) {
        thinkingLevelSource = "invocation thinking level override";
    }
    if (!resolvedThinkingLevel) {
        resolvedThinkingLevel = agentName
            ? modelPreferences.forAgent(options.projectRoot, agentName).thinkingLevel
            : undefined;
        if (resolvedThinkingLevel) {
            thinkingLevelSource = "settings agent thinking level";
        }
    }
    if (!resolvedThinkingLevel && agentName === AGENTS.REVIEWER_FEEDBACK_ENGINEER) {
        resolvedThinkingLevel = modelPreferences.forAgent(options.projectRoot, AGENTS.ENGINEER).thinkingLevel;
        if (resolvedThinkingLevel) {
            thinkingLevelSource = "Engineer fallback thinking level";
        }
    }
    if (!resolvedThinkingLevel) {
        resolvedThinkingLevel = modelPreferences.defaults(options.projectRoot).thinkingLevel;
        if (resolvedThinkingLevel) thinkingLevelSource = "settings default thinking level";
    }
    if (!resolvedThinkingLevel) {
        resolvedThinkingLevel = options.agent.thinkingLevel;
        if (resolvedThinkingLevel) thinkingLevelSource = "agent definition thinking level";
    }
    return { resolvedThinkingLevel, thinkingLevelSource };
}

function assertNamedThinking(model: ThinkingModel | undefined, thinkingLevel: string | undefined, explicit: boolean) {
    if (!thinkingLevel || thinkingLevel === "off") return;
    if (explicit && model?.reasoning !== true) {
        throw new Error(
            `Model ${model?.provider || ""}/${model?.id || ""} does not support thinkingLevel "${thinkingLevel}".`,
        );
    }
    if (model?.executionBackend === "claude-cli") {
        throw new Error(
            `Model ${model?.provider || ""}/${model?.id || ""} uses Claude CLI, which does not support thinkingLevel "${thinkingLevel}" for RunWield named invocations.`,
        );
    }
}

async function selectModel(
    {
        projectRoot,
        agent: agentDef,
        agentName = agentDef.name,
        modelOverride,
        manualModel,
        registry: modelRegistry = getNativeModelRegistry(),
    }: InvocationModelOptions,
    facts: SelectionFacts,
): Promise<SelectedModel> {
    if (!projectRoot) throw new Error("resolveModel: projectRoot is required");
    await modelRegistry.ready();
    function recordModelMetric(observation: InvocationModelObservation) {
        facts.observations.push(observation);
    }

    const candidateModels: ModelCandidate[] = [];
    if (manualModel) candidateModels.push({ model: manualModel, source: "manual /model override", strict: true });

    if (modelOverride) {
        candidateModels.push({ model: modelOverride, source: "invocation model override", strict: true });
    }

    // Config-driven per-agent model override (agents.<name>.model or active preset)
    const configured = modelPreferences.forAgent(projectRoot, agentName);
    if (candidateModels.length === 0 && configured.retiredPreset) {
        throw removedAgyModelError(
            `Built-in preset ${configured.retiredPreset}`,
            "Change or remove activeModelPreset, or choose a supported model with /model.",
        );
    }
    if (agentName) {
        const configuredModel = configured.model;
        if (configuredModel) {
            candidateModels.push({
                model: configuredModel,
                source: `settings model for agent "${agentName}"`,
                strict: true,
            });
        } else if (candidateModels.length === 0 && agentName.toLowerCase() !== AGENTS.ENGINEER) {
            const engineerModel = modelPreferences.forAgent(projectRoot, AGENTS.ENGINEER).model;
            if (engineerModel) {
                facts.engineerFallback = engineerModel;
                candidateModels.push({
                    model: engineerModel,
                    source: `Engineer fallback model for agent "${agentName}"`,
                    strict: true,
                });
            }
        }
    }

    // Settings default is still a settings value, so it wins over layered agent definitions.
    const { model: defaultModelId, provider: defaultProvider } = modelPreferences.defaults(projectRoot);
    if (defaultModelId) {
        candidateModels.push({
            model: defaultProvider ? `${defaultProvider}/${defaultModelId}` : defaultModelId,
            source: "settings default model",
            strict: true,
        });
    }

    if (agentDef.model) {
        candidateModels.push({
            model: agentDef.model,
            source: `agent definition model for "${agentDef.displayName || agentName || agentDef.name}"`,
            strict: false,
        });
    }

    for (const candidate of candidateModels) {
        const parsed = parseProviderModel(candidate.model);
        if (!parsed.ok) {
            recordModelMetric({
                category: "model_selection",
                event: "candidate_evaluated",
                agentName,
                details: {
                    source: candidate.source,
                    strict: candidate.strict,
                    parsed: false,
                    selected: false,
                    failedReason: "invalid_candidate",
                },
            });
            if (candidate.strict) {
                recordModelMetric({
                    category: "model_selection",
                    event: "selection_failed",
                    agentName,
                    details: { reason: "invalid_candidate", source: candidate.source },
                });
                throw new Error(`Invalid ${candidate.source}: ${candidate.model}. Use provider/id.`);
            }
            continue;
        }

        if (isRemovedAgyProvider(parsed.provider)) {
            throw removedAgyModelError(
                candidate.model,
                `Replace the ${candidate.source} or choose a supported model with /model.`,
            );
        }
        // Reject remote CLI selections from every source before discovery or a backend can start.
        assertModelExecutionBackendSupported({ provider: parsed.provider, id: parsed.id });
        let found = modelRegistry.find(parsed.provider, parsed.id);
        let discovered = false;
        if (!found) {
            try {
                found = await discoverProviderModel(modelRegistry, parsed.provider, parsed.id);
                discovered = Boolean(found);
            } catch (error) {
                recordModelMetric({
                    category: "model_selection",
                    event: "candidate_evaluated",
                    agentName,
                    details: {
                        source: candidate.source,
                        strict: candidate.strict,
                        parsed: true,
                        found: false,
                        discovered: false,
                        selected: false,
                        failedReason: "discovery_error",
                    },
                });
                if (candidate.strict) {
                    const message = error instanceof Error ? error.message : String(error);
                    recordModelMetric({
                        category: "model_selection",
                        event: "selection_failed",
                        agentName,
                        details: { reason: "unknown_candidate", source: candidate.source, parsed: true },
                    });
                    throw new Error(`Unknown ${candidate.source}: ${candidate.model}. ${message}`);
                }
            }
        }

        if (!found) {
            recordModelMetric({
                category: "model_selection",
                event: "candidate_evaluated",
                agentName,
                details: {
                    source: candidate.source,
                    strict: candidate.strict,
                    parsed: true,
                    found: false,
                    discovered: false,
                    selected: false,
                    failedReason: "unknown_candidate",
                },
            });
            if (candidate.strict) {
                recordModelMetric({
                    category: "model_selection",
                    event: "selection_failed",
                    agentName,
                    details: { reason: "unknown_candidate", source: candidate.source, parsed: true },
                });
                throw new Error(`Unknown ${candidate.source}: ${candidate.model}`);
            }
            continue;
        }

        const authConfigured = modelRegistry.hasConfiguredAuth(found);
        const selectable =
            typeof modelRegistry.isSelectable === "function" ? modelRegistry.isSelectable(found) : authConfigured;
        if (!selectable) {
            recordModelMetric({
                category: "model_selection",
                event: "candidate_evaluated",
                agentName,
                details: {
                    source: candidate.source,
                    strict: candidate.strict,
                    provider: found.provider,
                    model: found.id,
                    parsed: true,
                    found: true,
                    discovered,
                    authConfigured,
                    selectable: false,
                    selected: false,
                    failedReason: "missing_auth",
                },
            });
            if (candidate.strict) {
                recordModelMetric({
                    category: "model_selection",
                    event: "selection_failed",
                    agentName,
                    details: {
                        reason: "missing_auth",
                        source: candidate.source,
                        provider: found.provider,
                        model: found.id,
                    },
                });
                throw new Error(`No API key configured for ${candidate.source}: ${found.provider}/${found.id}`);
            }
            continue;
        }

        recordModelMetric({
            category: "model_selection",
            event: "candidate_evaluated",
            agentName,
            details: {
                source: candidate.source,
                strict: candidate.strict,
                provider: found.provider,
                model: found.id,
                parsed: true,
                found: true,
                discovered,
                authConfigured,
                selectable: true,
                selected: true,
            },
        });
        recordModelMetric({
            category: "model_selection",
            event: "selection_resolved",
            agentName,
            details: {
                source: candidate.source,
                provider: found.provider,
                model: found.id,
                discovered,
            },
        });
        return { model: found, source: candidate.source };
    }

    recordModelMetric({
        category: "model_selection",
        event: "selection_failed",
        agentName,
        details: { reason: "no_configured_model", candidateCount: candidateModels.length },
    });
    throw new Error(
        `No configured model found${agentName ? ` for agent "${agentName}"` : ""}. Select one with /model, ` +
            "or configure activeModelPreset/modelPresets, agents.<agent>.model, defaultProvider/defaultModel, " +
            "or an agent definition model.",
    );
}

async function resolve(options: InvocationModelOptions): Promise<InvocationModelSelection> {
    const facts: SelectionFacts = { observations: [] };
    try {
        const selected = await selectModel(options, facts);
        return { ok: true, ...selected, ...facts };
    } catch (error) {
        return { ok: false, error: error instanceof Error ? error : new Error(String(error)), ...facts };
    }
}

export const invocationModels: InvocationModels = Object.freeze({
    resolve,
    resolveThinking,
    assertNamedThinking,
});
