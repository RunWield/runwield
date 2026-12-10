import {
    confirmWorkRecordSupersessionProposal,
    rejectWorkRecordSupersessionProposal,
} from "@runwield/plans/work-record-supersession";
import type { WorkRecordSupersessionCandidate } from "@runwield/plans/work-records";
import type { WorkRecordMnemotecaPort } from "@runwield/plans/work-record-mnemoteca";
import { bindNativeWorkRecordRecorder } from "@runwield/session-runtime/work-record-recorder";
import { openWorkRecordRecording } from "@runwield/workflow/work-record-recording";

const runRecorder = bindNativeWorkRecordRecorder({
    async runIsolatedAgentSession(options) {
        const { runIsolatedAgentSession } = await import("@runwield/session-runtime/host/native-agent-turns");
        return runIsolatedAgentSession(options);
    },
});

/** Compose the headless native Recorder with the Session Runtime's isolated Agent turn. */
export function openNativeWorkRecordRecording(
    checkout: string,
    localIndexProcess?: WorkRecordMnemotecaPort,
    signal?: AbortSignal,
) {
    return openWorkRecordRecording(checkout, { runRecorder, localIndexProcess, signal });
}

export type WorkRecordSupersessionDecision = "confirm" | "reject" | "later";

export interface ResolveWorkRecordSupersessionProposalsOptions {
    projectRoot: string;
    successorRecordId: string;
    proposals: WorkRecordSupersessionCandidate[];
    mnemotecaPort: WorkRecordMnemotecaPort;
    choose: (proposal: WorkRecordSupersessionCandidate) => Promise<WorkRecordSupersessionDecision | null>;
    notify: (message: string, warning?: boolean) => void;
}

/** Prompt for and apply decisions without making a completed workflow non-terminal. */
export async function resolveWorkRecordSupersessionProposals({
    projectRoot,
    successorRecordId,
    proposals,
    mnemotecaPort,
    choose,
    notify,
}: ResolveWorkRecordSupersessionProposalsOptions): Promise<void> {
    for (const proposal of proposals) {
        let decision: WorkRecordSupersessionDecision | null = null;
        try {
            decision = await choose(proposal);
            if (decision === "confirm") {
                const result = await confirmWorkRecordSupersessionProposal(projectRoot, {
                    successorRecordId,
                    predecessorRecordId: proposal.recordId,
                    mnemotecaPort,
                });
                notify(`Confirmed Work Record supersession: ${proposal.recordId} -> ${successorRecordId}.`);
                if (result.indexWarning) notify(result.indexWarning, true);
                continue;
            }
            if (decision === "reject") {
                const result = await rejectWorkRecordSupersessionProposal(projectRoot, {
                    successorRecordId,
                    predecessorRecordId: proposal.recordId,
                    mnemotecaPort,
                });
                notify(`Rejected Work Record supersession proposal: ${proposal.recordId} -> ${successorRecordId}.`);
                if (result.indexWarning) notify(result.indexWarning, true);
                continue;
            }
        } catch (error) {
            const reason = error instanceof Error ? error.message : String(error);
            notify(`Could not resolve supersession proposal for ${proposal.recordId}: ${reason}`, true);
        }
        notify(
            `Supersession proposal remains pending: ${proposal.recordId} -> ${successorRecordId}. Run wld wr supersede ${successorRecordId}.`,
        );
    }
}
