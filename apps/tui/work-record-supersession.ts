import type { WorkRecordProposal } from "@runwield/plan-store";
import { buildValidationUserMessage } from "@runwield/workflow/decisions";
import {
    resolveWorkRecordSupersessionProposals,
    type WorkRecordSupersessionDecision,
} from "@runwield/session-runtime/host/work-records";
import type { UiAPI } from "./api.ts";

export interface ResolveWorkRecordSupersessionProposalsWithUiOptions {
    projectRoot: string;
    successorRecordId: string;
    proposals: WorkRecordProposal[];
    uiAPI: Pick<UiAPI, "promptSelect" | "appendSystemMessage">;
}

/** Resolve generated proposals on a direct TUI surface. */
export function resolveWorkRecordSupersessionProposalsWithUi({
    projectRoot,
    successorRecordId,
    proposals,
    uiAPI,
}: ResolveWorkRecordSupersessionProposalsWithUiOptions): Promise<void> {
    return resolveWorkRecordSupersessionProposals({
        projectRoot,
        successorRecordId,
        proposals,
        choose: async (proposal) => {
            const answer = await uiAPI.promptSelect(
                buildValidationUserMessage({
                    kind: "work_record_prompt",
                    recordId: proposal.recordId,
                    reason: proposal.reason,
                }),
                [
                    { value: "confirm", label: "Confirm supersession" },
                    { value: "reject", label: "Reject proposal" },
                    { value: "later", label: "Decide later" },
                ],
            );
            return ["confirm", "reject", "later"].includes(String(answer))
                ? (answer as WorkRecordSupersessionDecision)
                : null;
        },
        notify: (message, warning = false) =>
            uiAPI.appendSystemMessage(
                buildValidationUserMessage({ kind: "work_record_notice", message }),
                warning,
                "RunWield",
            ),
    });
}
