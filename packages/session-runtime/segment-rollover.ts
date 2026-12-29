import type { SegmentHandoffPayload } from "@runwield/workflow/segment-handoff";
import { appendExecutionWorkflowSnapshot, type ExecutionWorkflowSnapshot } from "./execution-workflow-snapshot.ts";
import type { ManagedSessionMetadata, MinimalSessionManagerLike } from "./hosted-session.ts";
import { realpath } from "node:fs/promises";
import { sessionDirForCheckout, syncTranscriptFileAndParent } from "./persistence/file-session-storage.ts";
import type { LocalFileSessionStore } from "./persistence/file-session-store-types.ts";
import { createRootSessionManager, resolveCreatedRootSessionPath } from "./persistence/local-root-session.ts";
import { REMOTE_SESSION_IDENTITY_ENTRY } from "./persistence/segment-lineage.ts";
import { recordTutorialContext, type TutorialContext } from "./tutorial-context-session.ts";
import {
    recordNormalizedWorkflowContext,
    recordPendingSegmentContinuation,
    recordSegmentLineageEvidence,
} from "./workflow-context-session.ts";

export interface SegmentRolloverRequest {
    kind: "execution" | "semantic_repair" | "validation_repair";
    transcriptCwd?: string;
    continuation: SegmentHandoffPayload;
    lineageGroupKey?: string | null;
    sessionName?: string;
}

/** Successor identity and continuation, safe to return over SSH. */
export interface CommittedSegmentRollover {
    runwieldSessionId: string;
    projectId: string;
    predecessorSegmentId: string;
    successorSegmentId: string;
    piSessionId: string;
    continuation: SegmentHandoffPayload;
}

interface SegmentRolloverHost {
    cwd: string;
    getManagedMetadata(): ManagedSessionMetadata | null;
    getActiveExecutionWorkflow(): ExecutionWorkflowSnapshot["workflow"];
    getTutorialContext(): TutorialContext | null;
    replaceManagedTranscriptSegment(segment: {
        piSessionId: string;
        transcriptPath: string;
        currentSegmentId: string;
        sessionManager: MinimalSessionManagerLike;
    }): void;
}

interface SegmentRolloverOptions extends SegmentRolloverRequest {
    hostedSession: SegmentRolloverHost;
    store: LocalFileSessionStore;
    successorSessionDir?: string;
    successorSegmentId?: string;
}

/** Select a new segment for this execution. Other executions retain their predecessor. */
export async function rollSessionTranscriptSegment(options: SegmentRolloverOptions) {
    const { hostedSession, store, successorSessionDir } = options;
    const managed = hostedSession.getManagedMetadata();
    if (!managed) throw new Error("Session metadata is required for transcript rollover");
    const predecessor = store
        .listSessionTranscriptSegments(managed.runwieldSessionId)
        .find((segment) => segment.segmentId === managed.currentSegmentId && segment.projectId === managed.projectId);
    if (!predecessor) throw new Error("Selected predecessor is unavailable");
    const requestedCwd = options.transcriptCwd || hostedSession.cwd;
    const transcriptCwd = successorSessionDir ? requestedCwd : await realpath(requestedCwd);
    const directory =
        successorSessionDir ??
        sessionDirForCheckout(
            store.sessionStorageDirectory ?? store.path,
            store.requireSessionProjectRoot(managed.projectId),
        );
    const manager = await createRootSessionManager("new", transcriptCwd, directory);
    const piSessionId = manager.getSessionId();
    const segmentId = options.successorSegmentId ?? crypto.randomUUID();
    const lineageGroupKey = options.lineageGroupKey ?? predecessor.lineageGroupKey ?? predecessor.segmentId;
    recordSegmentLineageEvidence(manager, {
        segmentId,
        runwieldSessionId: managed.runwieldSessionId,
        parentSegmentId: predecessor.segmentId,
        parentPiSessionId: predecessor.piSessionId,
        lineageGroupKey,
        kind: options.kind,
    });
    if (options.sessionName) manager.appendSessionInfo(options.sessionName);
    if (successorSessionDir) {
        recordNormalizedWorkflowContext(manager, managed.workflowContext);
        manager.appendCustomEntry(REMOTE_SESSION_IDENTITY_ENTRY, {
            projectId: managed.projectId,
            currentSegmentId: segmentId,
            piSessionId,
        });
    }
    recordPendingSegmentContinuation(manager, options.continuation);
    appendExecutionWorkflowSnapshot(manager, hostedSession.getActiveExecutionWorkflow());
    recordTutorialContext(manager, hostedSession.getTutorialContext());
    const transcriptPath = await resolveCreatedRootSessionPath(transcriptCwd, manager, directory);
    await syncTranscriptFileAndParent(transcriptPath);
    const successor = await store.appendSessionTranscriptSegment({
        runwieldSessionId: managed.runwieldSessionId,
        projectId: managed.projectId,
        piSessionId,
        transcriptPath,
        transcriptCwd: manager.getCwd(),
        kind: options.kind,
        lineageParentSegmentId: predecessor.segmentId,
        lineageParentPiSessionId: predecessor.piSessionId,
        lineageGroupKey,
        idFactory: () => segmentId,
    });
    hostedSession.replaceManagedTranscriptSegment({
        piSessionId,
        transcriptPath: successor.transcriptPath,
        currentSegmentId: successor.segmentId,
        sessionManager: manager,
    });
    return {
        runwieldSessionId: managed.runwieldSessionId,
        projectId: managed.projectId,
        predecessorSegmentId: predecessor.segmentId,
        successorSegmentId: successor.segmentId,
        piSessionId,
        transcriptPath: successor.transcriptPath,
        continuation: options.continuation,
    };
}
