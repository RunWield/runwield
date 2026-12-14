import { openWorkRecordRecording } from "@runwield/workflow/work-record-recording";
import { bindNativeWorkRecordRecorder } from "../work-record-recorder.ts";
import type { HostedSession } from "../host.ts";
import { emitSystemStatus } from "../event-publication.ts";

/** Retry a delivered Plan's Work Record within the current managed capability. */
export async function retrySessionWorkRecord(session: HostedSession, planName: string) {
    const { runIsolatedAgentSession } = await import("@runwield/session-runtime/host/native-agent-turns");
    const controller = new AbortController();
    const interactionId = `work-record-retry:${crypto.randomUUID()}`;
    const capabilitySignal = session.getManagedOperationCapability()?.signal;
    const abort = () => controller.abort();
    capabilitySignal?.addEventListener("abort", abort, { once: true });
    if (capabilitySignal?.aborted) abort();
    session.addActiveInteraction(interactionId, { abortController: controller });
    try {
        emitSystemStatus(session, `Retrying the Work Record for ${planName}.`);
        return await openWorkRecordRecording(session.cwd, {
            runRecorder: bindNativeWorkRecordRecorder({ runIsolatedAgentSession }),
            signal: controller.signal,
        }).retry(planName);
    } finally {
        capabilitySignal?.removeEventListener("abort", abort);
        session.removeActiveInteraction(interactionId);
    }
}
