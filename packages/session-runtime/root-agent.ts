import type { LoadSubAgentDefinitionOptions, SubAgentDefinitionId } from "@runwield/agents";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { codingAgent } from "@runwield/pi-ai/coding-agent";
import type { DisposableLike } from "./hosted-session.ts";
import type { SessionContextProjection } from "./session-context-report.ts";

/** Input preserved for a reload of the registered root. */
export interface RootAgentRebuildOptions {
    cwd: string;
    subAgentDefinition?: { id: SubAgentDefinitionId; options?: LoadSubAgentDefinitionOptions };
    customTools: ToolDefinition[];
    toolNames: string[];
    projectStateContext: string;
}

/** The configuration used when executing a turn on the installed root. */
export interface RootAgentTurnConfiguration extends Pick<RootAgentRebuildOptions, "cwd" | "toolNames"> {
    contextProjection?: SessionContextProjection;
}

/** Configuration and backend resources bound to the installed root. */
export interface RootAgentRegistration extends RootAgentRebuildOptions, RootAgentTurnConfiguration {
    agentName: string;
    agentDisplayName: string;
    model?: string;
    mcpToolNames: string[];
    /** Read the active branch messages when a detailed context report is requested. */
    readContextMessages(): AgentMessage[];
    /** Remove the backend subscriptions associated with this registration. */
    detachObservers(): void;
    /** Agent object that accepts steering for the installed root. */
    steeringTarget: DisposableLike;
}

interface RootAgentBinding {
    session: DisposableLike;
    registration?: RootAgentRegistration;
    steeringTargetId?: string;
}

/** Owns the live root identity and the state registered with it. */
export class RootAgentState {
    #binding: RootAgentBinding | null = null;

    get session(): DisposableLike | null {
        return this.#binding?.session ?? null;
    }

    install(session: DisposableLike, registration?: RootAgentRegistration, steeringTargetId?: string): void {
        this.#binding = { session, registration, steeringTargetId };
    }

    detach(): RootAgentBinding | null {
        const binding = this.#binding;
        this.#binding = null;
        try {
            binding?.registration?.detachObservers();
        } catch {
            // Observer cleanup is best-effort.
        }
        return binding;
    }

    /** Read the Agent, model reference, and directory installed with the current root. */
    readSelection() {
        const root = this.#binding?.registration;
        return root ? { agentName: root.agentName, model: root.model, cwd: root.cwd } : null;
    }

    /** Reuse caller tools and omit MCP tools so reload can discover the current MCP catalog. */
    readRebuildOptions(): Partial<RootAgentRebuildOptions> {
        const root = this.#binding?.registration;
        if (!root) return {};
        const mcpToolNames = new Set(root.mcpToolNames);
        return {
            cwd: root.cwd,
            subAgentDefinition: root.subAgentDefinition,
            customTools: root.customTools.filter((tool) => !mcpToolNames.has(tool.name)),
            toolNames: root.toolNames.filter((name) => !mcpToolNames.has(name)),
            projectStateContext: root.projectStateContext,
        };
    }

    /** Combine the prompt projection with tokens estimated from the active backend messages. */
    readContextProjection() {
        const root = this.#binding?.registration;
        if (!root?.contextProjection) return null;
        return {
            projection: root.contextProjection,
            activeMessageTokens: codingAgent.estimateMessageTokens(root.readContextMessages()),
            agentName: root.agentName,
            agentDisplayName: root.agentDisplayName,
        };
    }

    /** Frequent snapshots read the static projection without rebuilding the conversation. */
    readStaticContextTokens(): number | null {
        const projection = this.#binding?.registration?.contextProjection;
        return projection ? Math.max(0, Number(projection.staticTokens) || 0) : null;
    }

    /** Read execution configuration only for the currently installed handle. */
    readTurnConfiguration(session: DisposableLike): RootAgentTurnConfiguration | null {
        const root = this.#binding?.session === session ? this.#binding.registration : undefined;
        if (!root) return null;
        return { cwd: root.cwd, toolNames: root.toolNames, contextProjection: root.contextProjection };
    }
}

/** The root state available to Session Runtime reads and Agent switching. */
export type RootAgentReads = Pick<
    RootAgentState,
    | "readSelection"
    | "readRebuildOptions"
    | "readContextProjection"
    | "readStaticContextTokens"
    | "readTurnConfiguration"
>;
