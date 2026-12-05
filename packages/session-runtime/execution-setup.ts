import type { ExecutionSetupInteraction } from "@runwield/workflow/execution-setup";
import { emitSystemStatus } from "./event-publication.ts";
import type { HostedSession } from "./hosted-session.ts";
import { requestHostedSessionInteraction } from "./interaction-broker.ts";
import { RuntimeInteractionOutcomes, RuntimeInteractionTypes } from "./interactions.ts";

/** Present Workflow's setup prompts and status, and register setup with the Session's Stop action. */
export function sessionExecutionSetupInteraction(session: HostedSession): ExecutionSetupInteraction {
    return {
        async requestCommand(request) {
            const response = await requestHostedSessionInteraction(
                session,
                { ...request, type: RuntimeInteractionTypes.TEXT, allowEmpty: true },
                undefined,
                session.getManagedOperationCapability?.() || null,
            );
            return response.outcome === RuntimeInteractionOutcomes.TEXT ? String(response.value || "") : null;
        },
        emitStatus(message) {
            emitSystemStatus(session, message);
        },
        trackCancellation(abortController) {
            const interactionId = `execution-setup:${crypto.randomUUID()}`;
            session.addActiveInteraction(interactionId, { abortController });
            return () => session.removeActiveInteraction(interactionId);
        },
    };
}
