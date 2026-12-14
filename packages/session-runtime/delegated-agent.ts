import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { DelegatedRoleId, DelegatedSubAgentDefinitionId } from "@runwield/agents";
import type { BashAllowedCommands } from "@runwield/parsing/shell-selectors";
import type { HostedSession } from "./hosted-session.ts";
import type { ThinkingLevel } from "./named-invocation-record.ts";

export interface DelegatedAgentSessionOptions {
    hostedSession: HostedSession;
    agentName: string;
    userRequest: string;
    cwd: string;
    subAgentDefinition: {
        id: DelegatedSubAgentDefinitionId;
        options: { delegatedRole: DelegatedRoleId };
    };
    toolNames: string[];
    inheritedBashAllowedCommands?: BashAllowedCommands;
    includeEditFallback: boolean;
    modelOverride?: string;
    thinkingLevelOverride?: ThinkingLevel;
    projectStateContext: string;
    background?: boolean;
    signal?: AbortSignal;
    parentToolCallId?: string;
    parentExecutionId?: string;
    taskId?: string;
}

export type RunDelegatedAgentSession = (opts: DelegatedAgentSessionOptions) => Promise<AgentMessage[]>;
