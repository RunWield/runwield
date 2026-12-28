/** Progress evidence from a stored attempt or a live Session. */
export interface WorkflowProgressFact {
    kind: "validation_checkpoint" | "publication" | "registry" | "session";
    phase?: string | null;
    state?: string | null;
    status?: string | null;
    repairKind?: string | null;
    updatedAt?: string | null;
    failure?: boolean | null;
    message?: string | null;
}
