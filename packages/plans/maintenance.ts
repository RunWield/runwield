export interface DoctorIssue {
    kind: string;
    message: string;
    planName?: string;
    worktreeId?: string;
    repairable?: boolean;
    /**
     * Commands for this exact occurrence, ready to paste. Instance-specific paths
     * and ids belong here; `IssueGuidance.nextSteps` covers the general advice.
     */
    commands?: string[];
    /** What --repair did, or would do. Printed so the action is never a surprise. */
    repairSummary?: string;
}

export type RetentionKind = "plans" | "records";

export interface PruneCopy {
    repositoryId: string;
    path: string;
    digest: string;
    sourcePath?: string;
}

export interface PruneResult {
    deleted: boolean;
    indexWarning?: string;
    copies: PruneCopy[];
}
