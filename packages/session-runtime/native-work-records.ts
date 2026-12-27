import { openPlanStore, type PlanStore, type WorkRecordProposal } from "@runwield/plan-store";
import { projects } from "@runwield/projects";
import { openWorkRecordRecording, type WorkRecordRecorder } from "@runwield/workflow/work-record-recording";

const runRecorder: WorkRecordRecorder = async (task, signal) => {
    const [{ bindNativeWorkRecordRecorder }, { runIsolatedAgentSession }] = await Promise.all([
        import("./work-record-recorder.ts"),
        import("@runwield/session-runtime/host/native-agent-turns"),
    ]);
    return bindNativeWorkRecordRecorder({ runIsolatedAgentSession })(task, signal);
};

interface NativeWorkRecordOptions {
    signal?: AbortSignal;
    store?: PlanStore;
}

/** Compose recording with the Session Runtime's isolated Recorder turn. */
export function openNativeWorkRecordRecording(checkout: string, options?: NativeWorkRecordOptions) {
    return openWorkRecordRecording(checkout, { runRecorder, ...options });
}

export type WorkRecordSupersessionDecision = "confirm" | "reject" | "later";

export interface ResolveWorkRecordSupersessionProposalsOptions {
    projectRoot: string;
    successorRecordId: string;
    proposals: WorkRecordProposal[];
    store?: PlanStore;
    choose: (proposal: WorkRecordProposal) => Promise<WorkRecordSupersessionDecision | null>;
    notify: (message: string, warning?: boolean) => void;
}

/** Prompt for decisions while keeping the completed workflow terminal. */
export async function resolveWorkRecordSupersessionProposals({
    projectRoot,
    successorRecordId,
    proposals,
    store,
    choose,
    notify,
}: ResolveWorkRecordSupersessionProposalsOptions): Promise<void> {
    const project = store ? undefined : projects.inspect(projectRoot);
    const workRecords = (store ?? (project && openPlanStore(project)))?.workRecords;
    for (const proposal of proposals) {
        try {
            const decision = await choose(proposal);
            if (decision === "confirm" || decision === "reject") {
                if (!workRecords) throw new Error("No saved Project for this folder.");
                await workRecords.decide(successorRecordId, proposal.recordId, decision);
                const action = decision === "confirm" ? "Confirmed" : "Rejected";
                notify(`${action} Work Record supersession: ${proposal.recordId} -> ${successorRecordId}.`);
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
