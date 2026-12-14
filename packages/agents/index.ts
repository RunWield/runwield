import { createAgentRegistry, type AgentRegistry } from "./registry.ts";

export { createAgentRegistry };
export type { AgentDelegationRegistry, AgentRegistry, AgentRegistryIds, IsolatedAgentRegistry } from "./registry.ts";
export type {
    AgentContextContract,
    AgentDefinition,
    AgentRolePrompt,
    AgentVisibility,
    LoadedAgentDefinition,
} from "./roles.ts";
export type {
    DelegatedAuthority,
    DelegatedRole,
    DelegatedRoleId,
    DelegatedSubAgentDefinitionId,
    LoadSubAgentDefinitionOptions,
    ResolvedDelegation,
    ReviewerSubAgentMode,
    SubAgentDefinitionId,
} from "./isolated.ts";

/** Shared registry for effective definitions and their presentation metadata. */
export const agentRegistry: AgentRegistry = createAgentRegistry();
