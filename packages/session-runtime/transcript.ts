export { captureTranscriptEvidence } from "./persistence/transcript-evidence.ts";
export {
    buildProjectedSessionInfo,
    createReplayEvents,
    getCommittedTranscriptAuthorityFacts,
    projectCommittedTranscript,
    selectProjectedEventsAfterCursor,
    summarizeProjectedEntries,
    summarizeResumableTranscript,
    validateExpiredControlTranscriptEvidence,
} from "./session-transcript-projection.ts";
export type { ProjectedRuntimeEvent, ResumableTranscriptSummary } from "./session-transcript-projection.ts";
export type { TranscriptEntry, TranscriptRecord } from "./transcript-records.ts";
export {
    projectAggregateTranscript,
    projectSegmentReplayEvents,
    readVerifiedTranscriptSegments,
} from "./session-transcript-manifest.ts";
export type { ProjectedSessionSnapshot, VerifiedTranscriptSegment } from "./session-transcript-manifest.ts";

export {
    findExecutionPlanAssociationIndex,
    normalizePlanAssociation,
    planAssociationAtTime,
    readPlanAssociations,
} from "./plan-association.ts";
export { readNamedInvocationContextEntry, readNamedInvocationText } from "./named-invocation-record.ts";
export type { NamedInvocationContextData, NamedInvocationImageReference } from "./named-invocation-record.ts";
export type {
    AssociationPurpose,
    AssociationTimeScope,
    ManifestPlanAssociation,
    PlanAssociation,
} from "./plan-association.ts";
export { readPersistedTutorialContext, recordTutorialContext } from "./tutorial-context-session.ts";
export {
    normalizeSegmentLineageEvidence,
    normalizeWorkflowPlanName,
    PENDING_SEGMENT_CONTINUATION_CUSTOM_TYPE,
    readPersistedWorkflowContext,
    recordNormalizedWorkflowContext,
    recordPendingSegmentContinuation,
    recordSegmentLineageEvidence,
    SEGMENT_LINEAGE_CUSTOM_TYPE,
} from "./workflow-context-session.ts";
export type { SessionSegmentLineageEvidence } from "./workflow-context-session.ts";
export { readRetainedExecutionAssociation } from "./execution-workflow-session.ts";
export { appendExecutionWorkflowSnapshot, readExecutionWorkflowSnapshot } from "./execution-workflow-snapshot.ts";
export type { ExecutionWorkflowSnapshot } from "./execution-workflow-snapshot.ts";
export { createSessionContextProjection, estimateContextTextTokens } from "./session-context-report.ts";
export type {
    ContextProjectionCategory,
    ContextProjectionItem,
    SessionContextProjection,
    SessionContextReport,
} from "./session-context-report.ts";
export {
    readPersistedActiveAgentName,
    readPersistedManualModelState,
    recordRootAgentSelection,
    recordManualModelSelection,
} from "./session-agent-selection.ts";
export {
    findPlanAssociatedSessions,
    verifyPlanAssociatedSession,
    type PlanAssociatedSession,
} from "./plan-session-lookup.ts";
export { readCommittedSessionExport } from "./session-export.ts";
export type { SessionExport, SessionExportDocument, SessionExportTimelineEvent } from "./session-export.ts";
export {
    extractAssistantOutput,
    readLatestTaskCompletedMessage,
    type AgentOutputMessage,
} from "./session-agent-output.ts";
