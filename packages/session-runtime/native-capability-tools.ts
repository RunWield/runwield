import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import cymbalExtension from "./native-capabilities/cymbal/index.ts";
import ketchExtension from "./native-capabilities/ketch/index.ts";
import mnemotecaExtension from "./native-capabilities/mnemoteca/index.ts";

export { createClaudeCliCapabilityTools, type ClaudeCliCapabilityOptions } from "./native-capabilities/claude-tools.ts";

/** Supply the native helper extensions in Pi's registration order. */
export function createPiCapabilityExtensions({ codemodeActive = false } = {}): ExtensionFactory[] {
    return [
        mnemotecaExtension,
        (pi) => cymbalExtension(pi, { codemodeActive }),
        (pi) => ketchExtension(pi, { codemodeActive }),
    ];
}
