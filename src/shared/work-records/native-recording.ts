import type { WorkRecordMnemotecaPort } from "@runwield/plans/work-record-mnemoteca";
import { bindNativeWorkRecordRecorder } from "@runwield/session-runtime/work-record-recorder";
import { openWorkRecordRecording } from "@runwield/workflow/work-record-recording";

const runRecorder = bindNativeWorkRecordRecorder({
    async runIsolatedAgentSession(options) {
        const { runIsolatedAgentSession } = await import("@runwield/session-runtime/host/native-agent-turns");
        return runIsolatedAgentSession(options);
    },
});

/** Compose the headless native Recorder with the application's isolated Agent session. */
export function openNativeWorkRecordRecording(
    checkout: string,
    localIndexProcess?: WorkRecordMnemotecaPort,
    signal?: AbortSignal,
) {
    return openWorkRecordRecording(checkout, { runRecorder, localIndexProcess, signal });
}
