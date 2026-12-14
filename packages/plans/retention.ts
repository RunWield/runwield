import { previewPlanRetention, previewRecordRetention } from "./retention/operations.ts";
import { confirmPruneRequest, pendingPruneRequest, type ApprovedPrune } from "./retention/requests.ts";
import type { RetentionKind } from "./retention/policy.ts";
import type { WorkRecordMnemotecaPort } from "./work-record-mnemoteca.ts";

export type { ArchivedPlanUnit } from "./retention/legacy-archive.ts";
export type {
    PlanRetentionPreview,
    WorkRecordRetentionCandidate,
    WorkRecordRetentionPreview,
} from "./retention/operations.ts";
export type { ArchiveRetentionPolicy, RetentionKind } from "./retention/policy.ts";
export type { ApprovedPrune } from "./retention/requests.ts";

/** The display labels of approved entries that were deleted or skipped during revalidation. */
export interface ConfirmedPruneResult {
    deleted: string[];
    skipped: string[];
}

/** Local Project retention for archived Plan families and Work Records. */
export const projectRetention = {
    /** Read Project policy and classify archived families without making changes. */
    previewPlans: previewPlanRetention,
    /** Read Project policy and list eligible Work Records without making changes. */
    previewRecords: previewRecordRetention,
    /** Read the remaining approval in this checkout after an interrupted prune. */
    pending: pendingPruneRequest,
    /**
     * After explicit approval, persist the batch and apply it under the owning locks.
     * Retry resumes the saved batch. Each token is checked against current eligibility.
     */
    confirm(
        projectRoot: string,
        kind: RetentionKind,
        approved: readonly ApprovedPrune[],
        mnemotecaPort?: WorkRecordMnemotecaPort,
    ): Promise<ConfirmedPruneResult> {
        return confirmPruneRequest(projectRoot, kind, approved, mnemotecaPort);
    },
};
