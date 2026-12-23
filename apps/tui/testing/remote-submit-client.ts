import { stdinStream } from "../../../test-support/stdin-stream.ts";
import { processLines } from "../../cli/cmd/remote/testing/remote-runtime-lines.ts";
import { configureRemotePersonalResources } from "../../cli/cmd/remote/personal-resources.ts";
import { configureRemoteSettingsConnection } from "@runwield/pi-ai/settings/remote";
import { configureRemoteModelConnection } from "@runwield/pi-ai/models";
import { configureRemoteMcpConnection } from "@runwield/session-runtime/mcp/host";
import { configureRemoteClipboardConnection } from "../clipboard.ts";
import { RemoteSessionControl, type RemoteSessionControlConnection } from "@runwield/session-runtime/remote";
import { recordInitOffered } from "../../cli/cmd/init/init-state.ts";
import { projects } from "@runwield/projects";
import { NO_OPEN_BROWSER_PORT } from "@runwield/resources/browser";
import { type InteractiveLifecycleHandle, startInteractiveSession } from "../chat-session.ts";
import { initTUIWithPair, RunWieldTui, stopTUI } from "../tui.ts";
import { VirtualTerminal } from "./virtual-terminal.ts";

export interface RemoteSubmitInput {
    connection: RemoteSessionControlConnection;
    resources: string;
    laptopHome: string;
    cwd: string;
}
export interface RemoteSubmitCommand {
    text?: string;
    expect?: string;
    key?: string;
    close?: boolean;
    waitForIdle?: boolean;
}
export interface RemoteSubmitReport {
    screen: string;
    processing: boolean;
    sessionId: string;
}
const lines = processLines(stdinStream());
const input: RemoteSubmitInput = JSON.parse((await lines.read()).value || "{}");
configureRemotePersonalResources({
    globalRoot: input.resources,
    personalOwner: { kind: "managed-remote", identity: input.laptopHome },
});
configureRemoteSettingsConnection(input.connection);
const clearMcp = configureRemoteMcpConnection(input.connection);
const clearClipboard = configureRemoteClipboardConnection(input.connection);
const clearModels = await configureRemoteModelConnection(input.connection);
await recordInitOffered((await projects.open(input.cwd)).id);
const terminal = new VirtualTerminal({ columns: 120, rows: 40 });
initTUIWithPair({ terminal, tui: new RunWieldTui(terminal) });
let lifecycle: InteractiveLifecycleHandle | undefined;
let sessionId = "";
const report = async () => {
    await terminal.flush();
    console.log(
        JSON.stringify({
            screen: terminal.getScreenText(),
            processing: lifecycle?.isProcessingSubmission() || false,
            sessionId,
        }),
    );
};
try {
    await startInteractiveSession(null, {
        remoteSessionControl: new RemoteSessionControl(input.connection),
        browser: NO_OPEN_BROWSER_PORT,
        onLifecycleReady: (handle) => (lifecycle = handle),
        onSessionReady: (id) => (sessionId = id),
        onSessionReplaced: (id) => (sessionId = id),
    });
    await report();
    while (true) {
        const next = await lines.read();
        if (next.done) break;
        const command: RemoteSubmitCommand = JSON.parse(next.value);
        if (command.close) break;
        if (command.text) terminal.typeText(command.text);
        terminal.input(command.key || "\r");
        const deadline = Date.now() + 5000;
        do {
            await new Promise((resolve) => setTimeout(resolve, 20));
            await terminal.flush();
        } while (
            Date.now() < deadline &&
            ((command.waitForIdle !== false && lifecycle?.isProcessingSubmission()) ||
                (command.expect && !terminal.getScreenText().includes(command.expect)))
        );
        await report();
    }
} finally {
    await lifecycle?.dispose();
    clearClipboard();
    await clearMcp();
    clearModels();
    stopTUI();
}
