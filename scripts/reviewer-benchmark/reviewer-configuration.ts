import { agentRegistry } from "@runwield/agents";
import { invocationModels } from "@runwield/pi-ai/invocation-models";
import { modelPreferences } from "@runwield/pi-ai/model-presets";
import { getCwd } from "@runwield/resources/home";
import { hostedInvocationModel } from "@runwield/session-runtime/host/invocation-model";

const { primary: primaryAgentIds } = agentRegistry.ids;

/** Model selection is resolved against the caller's project, not the review project. */
export interface ReviewerConfigurationOptions {
    model?: string;
    configurationRoot?: string;
}

/** Resolve the production model and credentials without spending a model turn. */
export async function getReviewerConfiguration(options: ReviewerConfigurationOptions = {}) {
    const configurationRoot = options.configurationRoot ?? getCwd();
    // Production selection performs model and authentication checks without dispatching a model turn.
    // Resolve against the source project, not the intentionally neutral fixture project.
    const definition = await agentRegistry.isolated.load(agentRegistry.ids.isolated.REVIEWER, {
        reviewerMode: "discovery",
    });
    const { model: selected } = await hostedInvocationModel.select({
        projectRoot: configurationRoot,
        agent: definition,
        agentName: primaryAgentIds.REVIEWER,
        modelOverride: options.model,
    });
    const { resolvedThinkingLevel: thinkingLevel } = invocationModels.resolveThinking({
        agentName: primaryAgentIds.REVIEWER,
        projectRoot: configurationRoot,
        agent: definition,
    });
    const temperature = modelPreferences.forAgent(configurationRoot, primaryAgentIds.REVIEWER).temperature;
    return { model: selected.id, provider: selected.provider, thinkingLevel, temperature };
}
