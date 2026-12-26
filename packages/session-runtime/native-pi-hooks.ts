import type { ExtensionFactory, SessionManager } from "@earendil-works/pi-coding-agent";
import { codingAgent } from "@runwield/pi-ai/coding-agent";
import type { HostedSession } from "./hosted-session.ts";
import { createPiCapabilityExtensions } from "./native-capability-tools.ts";
import { createRunWieldCodemodeExtension } from "./native-pi-hooks/codemode.ts";
import reAnchorExtension from "./native-pi-hooks/re-anchor.ts";
import { checkPlanningCheckoutWriter, isPlanningCheckoutMutation } from "./planning-checkout.ts";
import snipExtension from "./native-pi-hooks/snip.ts";

/** Session state and optional integrations for one native Pi Agent. */
export interface NativePiExtensionOptions {
    /** Records auxiliary model usage in the active Pi Session. */
    sessionManager: SessionManager;
    /** Identifies the Agent whose Plan or Epic can be re-anchored. */
    agentName: string;
    cwd?: string;
    /** Supplies the live workflow context and execution association, when present. */
    hostedSession?: HostedSession | null;
    /** Registers tools from the MCP connection bound to this Agent. */
    mcpExtension?: ExtensionFactory;
    /** Enables the Snip hook when the host permits unrestricted bash and has Snip available. */
    snipEnabled: boolean;
}

/** Supply the built-in factories in the order used to load a native Pi Agent Session. */
export function createNativePiExtensions(options: NativePiExtensionOptions): ExtensionFactory[] {
    const extensions = [
        createRunWieldCodemodeExtension(options.sessionManager),
        ...createPiCapabilityExtensions(),
        // Replace the leading instructions each turn after a Session switches Agents.
        codingAgent.systemPromptExtension,
        (pi) => reAnchorExtension(pi, options),
    ] satisfies ExtensionFactory[];

    const { cwd, hostedSession, agentName } = options;
    if (cwd && hostedSession) {
        extensions.push((pi) => {
            pi.on("tool_call", async ({ toolName }) => {
                if (!isPlanningCheckoutMutation(toolName)) return;
                try {
                    await checkPlanningCheckoutWriter(hostedSession, cwd, agentName);
                } catch (error) {
                    return { block: true, reason: error instanceof Error ? error.message : String(error) };
                }
            });
        });
    }
    if (options.mcpExtension) extensions.push(options.mcpExtension);
    if (options.snipEnabled) extensions.push(snipExtension);
    return extensions;
}
