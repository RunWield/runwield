import { invocationModels, type InvocationModelOptions } from "@runwield/pi-ai/invocation-models";
import type { HostedSession } from "@runwield/session-runtime/host";
import { hostedInvocationModel } from "@runwield/session-runtime/host/invocation-model";
import { recordWorkflowMetric } from "../workflow/metrics.ts";

/** Connect invocation selection to the application's existing status and measurement writers. */
export async function selectInvocationModel(
    options: Omit<InvocationModelOptions, "manualModel">,
    hostedSession?: HostedSession,
    ignoreManualModelOverride?: boolean,
) {
    const agentName = options.agentName ?? options.agent.name;
    const selection = await invocationModels.resolve({
        ...options,
        manualModel: hostedInvocationModel.manualChoice(hostedSession, agentName, ignoreManualModelOverride),
    });
    if (hostedSession && agentName && selection.engineerFallback) {
        hostedInvocationModel.reportEngineerFallback(
            hostedSession,
            agentName,
            options.agent.displayName || agentName,
            selection.engineerFallback,
        );
    }
    for (const observation of selection.observations) {
        await recordWorkflowMetric(observation, options.projectRoot);
    }
    if (!selection.ok) throw selection.error;
    return selection;
}
