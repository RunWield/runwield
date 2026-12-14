import { getCwd } from "@runwield/resources/home";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { MnemotecaToolHost } from "./operations.ts";
import { createMnemotecaTools } from "./tools.ts";

/**
 * Register Mnemoteca lifecycle hooks and memory tools.
 */
export default function mnemotecaExtension(pi: ExtensionAPI): void {
    const host: MnemotecaToolHost = {
        cwd: getCwd(),
        exec(command, args, options) {
            return pi.exec(command, args, options);
        },
    };

    pi.on("session_start", (_event, ctx) => {
        host.cwd = ctx.cwd;
    });

    for (const tool of createMnemotecaTools(host)) {
        pi.registerTool(tool);
    }
}
