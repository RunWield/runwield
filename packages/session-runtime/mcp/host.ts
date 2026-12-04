import { remotePersonalResourcesActive } from "@runwield/resources/personal";
import type { McpIntegrationStartOptions } from "@runwield/pi-ai/mcp";
import {
    type AdmittedMcpServer,
    type McpRequestServer,
    type McpWarning,
    readPersonalMcpConfig,
    readProjectMcpConfig,
} from "./config.ts";
import { readForwardedMcpConfig } from "./relay.ts";

export { type AdmittedMcpServer, type McpRequestServer, type McpSourceKind, type McpWarning } from "./config.ts";
export { configureRemoteMcpConnection, LaptopMcpBridge, type RemoteMcpConnection } from "./relay.ts";

/** Inputs from the owning Session host. */
export interface ResolveMcpConfigOptions {
    /** Session execution directory, used to locate the primary project checkout. */
    cwd: string;
    /** Validated stdio definitions for this Session. Configured names take precedence. */
    requestServers?: readonly McpRequestServer[];
}

/** Effective definitions, diagnostics, and transport selection for Pi to install. */
export interface ResolveMcpConfigResult {
    /** Admitted servers in configuration order. Laptop entries contain an empty stdio placeholder. */
    servers: AdmittedMcpServer[];
    /** Redacted warnings safe to show in the Session. */
    warnings: McpWarning[];
    /** Opens a fresh connection-scoped relay for a selected laptop name; other servers use local stdio. */
    createTransport?: McpIntegrationStartOptions["createTransport"];
}

/** Merge personal, safe primary-project, and additive Session request definitions. */
export async function resolveMcpConfig(options: ResolveMcpConfigOptions): Promise<ResolveMcpConfigResult> {
    const remote = remotePersonalResourcesActive();
    const forwarded = await readForwardedMcpConfig();
    if (remote && !forwarded) throw new Error("Personal MCP requires the laptop control service");
    const personal = forwarded ?? (await readPersonalMcpConfig());
    const warnings = [...personal.warnings];
    const resolved = new Map(personal.servers.map((server) => [server.name, server]));

    const project = await readProjectMcpConfig(options.cwd);
    if (project.warning) warnings.push(project.warning);
    const placement = forwarded ? { location: "remote" as const } : {};
    for (const [name, entry] of project.entries) {
        if (entry.disabled) resolved.delete(name);
        else if (entry.definition) {
            resolved.set(name, { ...entry.definition, source: "project", ...placement });
        }
    }

    for (const { name, command, args, env } of options.requestServers ?? []) {
        if (resolved.has(name)) {
            warnings.push({
                source: "request",
                stage: "merge",
                serverName: name,
                message: "Request MCP server name duplicates configured server; request server was skipped.",
            });
            continue;
        }
        resolved.set(name, { name, command, args, env, source: "request", ...placement });
    }
    const servers = [...resolved.values()];
    const laptopNames = new Set(servers.filter((server) => server.location === "laptop").map((server) => server.name));
    return {
        servers,
        warnings,
        ...(forwarded && laptopNames.size
            ? { createTransport: (name: string) => (laptopNames.has(name) ? forwarded.transportFor(name) : undefined) }
            : {}),
    };
}
