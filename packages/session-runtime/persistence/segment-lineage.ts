export interface SessionSegmentLineageEvidence {
    segmentId: string;
    runwieldSessionId: string;
    parentSegmentId?: string | null;
    parentPiSessionId?: string | null;
    lineageGroupKey?: string | null;
    kind?: "planning" | "execution" | "semantic_repair" | "validation_repair";
}

/** Laptop Project and Pi segment identity embedded in a saved remote transcript. */
export const REMOTE_SESSION_IDENTITY_ENTRY = "runwield.remote_identity";

export const SEGMENT_LINEAGE_CUSTOM_TYPE = "runwield.segment_lineage";

export const PENDING_SEGMENT_CONTINUATION_CUSTOM_TYPE = "runwield.pending_segment_continuation";

export function normalizeSegmentLineageEvidence(
    lineage: SessionSegmentLineageEvidence | null | undefined,
): SessionSegmentLineageEvidence | null {
    if (!lineage || typeof lineage !== "object") return null;
    const segmentId = typeof lineage.segmentId === "string" ? lineage.segmentId.trim() : "";
    const runwieldSessionId = typeof lineage.runwieldSessionId === "string" ? lineage.runwieldSessionId.trim() : "";
    if (!segmentId || !runwieldSessionId) return null;
    return {
        segmentId,
        runwieldSessionId,
        parentSegmentId:
            typeof lineage.parentSegmentId === "string" && lineage.parentSegmentId.trim()
                ? lineage.parentSegmentId.trim()
                : null,
        parentPiSessionId:
            typeof lineage.parentPiSessionId === "string" && lineage.parentPiSessionId.trim()
                ? lineage.parentPiSessionId.trim()
                : null,
        lineageGroupKey:
            typeof lineage.lineageGroupKey === "string" && lineage.lineageGroupKey.trim()
                ? lineage.lineageGroupKey.trim()
                : null,
        kind:
            typeof lineage.kind === "string" &&
            ["planning", "execution", "semantic_repair", "validation_repair"].includes(lineage.kind)
                ? lineage.kind
                : undefined,
    };
}
