import { runAttachedMcpServer as runSharedAttachedMcpServer, type AttachedAdapterManifest } from "../mcp.ts";
import plugin from "../../../../../plugins/antigravity/plugin.json" with { type: "json" };
import descriptor from "../../../../../plugins/antigravity/runwield-adapter.json" with { type: "json" };

/** Antigravity's installed launch metadata overrides the descriptor used for direct development launches. */
export async function runAttachedMcpServer(
    projectRoot: string,
    version: string,
    adapter: AttachedAdapterManifest = { ...plugin, ...descriptor },
): Promise<void> {
    await runSharedAttachedMcpServer(projectRoot, version, "antigravity", adapter);
}
