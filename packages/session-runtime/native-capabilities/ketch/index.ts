import { getCwd } from "@runwield/resources/home";
import { createKetchTools } from "./tools.ts";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function ketchExtension(pi: ExtensionAPI, { codemodeActive = false } = {}): void {
    const host = {
        cwd: getCwd(),
        exec(command: string, args: string[], options: { cwd: string; signal?: AbortSignal }) {
            return pi.exec(command, args, options);
        },
    };

    pi.on("session_start", (_event, ctx) => {
        host.cwd = ctx.cwd;
    });

    for (const tool of createKetchTools(host, { codemodeActive })) {
        pi.registerTool(tool);
    }
}
