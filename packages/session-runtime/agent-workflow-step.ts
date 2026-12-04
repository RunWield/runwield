import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { SessionManager, ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { LoadSubAgentDefinitionOptions, SubAgentDefinitionId } from "@runwield/agents";
import {
    workflowEvents,
    WorkflowStepCompleted,
    type WorkflowToolEvent,
    type WorkflowToolEventKind,
} from "@runwield/workflow/events";
import type { HostedSession } from "./hosted-session.ts";
import type { RequestDispatchKind } from "./request-attempts.ts";

/** Input for an Agent turn whose terminal tool is observed by the Session. */
export interface IsolatedAgentSessionOptions {
    signal?: AbortSignal;
    hostedSession: HostedSession;
    agentName: string;
    userRequest: string;
    images?: Array<{ base64: string; mimeType: string }>;
    cwd: string;
    resumePreviousRequest?: boolean;
    subAgentDefinition?: {
        id: SubAgentDefinitionId;
        options?: LoadSubAgentDefinitionOptions;
    };
    toolNames?: string[];
    customTools?: ToolDefinition[];
    includeEditFallback?: boolean;
    sessionManager?: SessionManager;
    dispatchKind?: RequestDispatchKind;
    /** Request identity owned by a controller that runs several attempts as one unfinished unit of work. */
    controllerRequestId?: string;
}

/** Executes the external Agent, including backend selection and provider calls. */
export interface IsolatedAgentSessionPort {
    runIsolatedAgentSession: (options: IsolatedAgentSessionOptions) => Promise<AgentMessage[]>;
}

type AgentWorkflowStepResult = {
    event: WorkflowToolEvent | null;
    diffEvent: WorkflowToolEvent | null;
    messages: AgentMessage[];
};

/** Complete the step when its terminal tool is accepted. */
export async function runAgentUntilWorkflowEvent(
    port: IsolatedAgentSessionPort,
    options: IsolatedAgentSessionOptions,
    terminalKind: WorkflowToolEventKind,
): Promise<AgentWorkflowStepResult> {
    const hostedSession = options.hostedSession;
    const excludeEventIds = workflowEvents(hostedSession)
        .pending()
        .map((event) => event.eventId);
    const waitController = new AbortController();
    const turnController = new AbortController();
    const scope = {
        owningSession: null as ReturnType<typeof hostedSession.getRootAgentSession>,
        excludeEventIds,
        sourceSessionId: options.sessionManager?.getSessionId(),
    };
    // Register before starting the external Agent, including synchronous tool acceptance.
    const eventPromise = workflowEvents(hostedSession).wait({
        kinds: [terminalKind],
        ...scope,
        signal: waitController.signal,
    });
    const turn = Promise.resolve().then(() =>
        port.runIsolatedAgentSession({
            ...options,
            signal: options.signal ? AbortSignal.any([options.signal, turnController.signal]) : turnController.signal,
        }),
    );
    try {
        const first = await Promise.race([
            eventPromise.then((event) => ({ kind: "event" as const, event })),
            turn.then((messages) => ({ kind: "ended" as const, messages })),
        ]);
        if (first.kind === "event") {
            // Stop the Agent before the caller acts on the accepted tool report.
            turnController.abort(new WorkflowStepCompleted());
            await turn.catch(() => undefined);
            const diffEvent = workflowEvents(hostedSession).claim({
                kinds: ["review_diff"],
                ...scope,
                owningSession: first.event.owningSession,
            });
            return { event: first.event, diffEvent, messages: [] };
        }
        return { event: null, diffEvent: null, messages: first.messages };
    } finally {
        waitController.abort();
        await eventPromise.catch(() => undefined);
    }
}
