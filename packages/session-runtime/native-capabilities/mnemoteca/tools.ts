import { defineTool } from "@earendil-works/pi-coding-agent";
import { toolRegistry } from "@runwield/tools";
import { createMemoryExecutor, type MnemotecaToolHost } from "./operations.ts";

export function createMnemotecaTools(host: MnemotecaToolHost) {
    const { definition } = toolRegistry.get("memory");
    const execute = createMemoryExecutor(host);
    return [
        defineTool({
            ...definition,
            promptGuidelines: [...definition.promptGuidelines],
            execute: (_id, params, signal) => execute(params, signal),
        }),
    ];
}
