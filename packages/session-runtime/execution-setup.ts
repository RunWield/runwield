import type { ExecutionPreparationHost } from "@runwield/workflow/host-contract";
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

/** Bind Workflow's preparation interactions and projections to the active Session. */
export function sessionExecutionPreparationHost(session: HostedSession): ExecutionPreparationHost {
    return {
        cwd: session.cwd,
        setupInteraction: sessionExecutionSetupInteraction(session),
        assertLive: () => session.getManagedOperationCapability()?.assertLive(),
        getActiveWorkflow: () => session.getActiveExecutionWorkflow(),
        setActiveWorkflow: (workflow) => session.setActiveExecutionWorkflow(workflow),
        setWorkflowContext: (details) => session.setWorkflowExecutionContext(details),
        recordPlanAssociation: (details) => {
            if (session.getManagedOperationCapability()) session.recordPlanAssociation(details);
        },
        emitStatus: (message, level) =>
            emitSystemStatus(session, message, { header: "RunWield", ...(level === "warning" && { level }) }),
        requestInteraction: async (request) => {
            const response = await requestHostedSessionInteraction(
                session,
                request,
                undefined,
                session.getManagedOperationCapability(),
            );
            return { ...response, value: typeof response.value === "string" ? response.value : undefined };
        },
    };
}
