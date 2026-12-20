import { fauxAssistantMessage, fauxText, fauxToolCall, type FauxResponseFactory } from "@earendil-works/pi-ai";
import { stat } from "node:fs/promises";
import { join } from "node:path";

export function turnMarker(root: string, label: string, stage: string) {
    return join(root, `${label}-${stage}`);
}

function quote(value: string) {
    return "'" + value.replaceAll("'", "'\\''") + "'";
}

/** The shell writes its cwd before waiting for the test to release the turn. */
export function gatedShellResponse(root: string, label: string) {
    const marker = (stage: string) => quote(turnMarker(root, label, stage));
    return fauxAssistantMessage(
        fauxToolCall("bash", {
            command: `pwd -P > ${marker("started")}; while [ ! -f ${marker("release")} ]; do sleep 0.02; done; printf 'finished' > ${marker("finished")}`,
        }),
    );
}

export function shellTurnResponses(
    root: string,
    label: string,
    history: string[],
): [FauxResponseFactory, FauxResponseFactory] {
    return [
        ({ messages }) => {
            history.push(JSON.stringify(messages));
            return gatedShellResponse(root, label);
        },
        ({ messages }) => {
            history.push(JSON.stringify(messages));
            return fauxAssistantMessage(fauxText(`${label} reply`));
        },
    ];
}

export async function waitForTurnMarker(path: string) {
    const until = Date.now() + 12_000;
    while (Date.now() < until) {
        try {
            if ((await stat(path)).size > 0) return;
        } catch (error) {
            if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
        }
        await new Promise((resolve) => setTimeout(resolve, 20));
    }
    throw new Error(`Timed out waiting for ${path}`);
}
