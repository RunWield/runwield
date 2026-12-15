import { dirname } from "node:path";
import { syncSessionPlanRegistry } from "./persistence/session-plan-registry.ts";
import type { SegmentHandoffPayload } from "@runwield/workflow/segment-handoff";
import { appendExecutionWorkflowSnapshot, type ExecutionWorkflowSnapshot } from "./execution-workflow-snapshot.ts";
import type { ManagedSessionMetadata, MinimalSessionManagerLike, SessionManagerExtensions } from "./hosted-session.ts";
import { syncTranscriptFileAndParent } from "./persistence/file-session-storage.ts";
import type {
    FileActivationProof,
    LocalFileSessionStore,
    ProcessKind,
} from "./persistence/file-session-store-types.ts";
import { requireLocalSessionWriter } from "./persistence/local-writer.ts";
import { createRootSessionManager, resolveCreatedRootSessionPath } from "./persistence/local-root-session.ts";
import { REMOTE_SESSION_IDENTITY_ENTRY } from "./persistence/segment-lineage.ts";
import { captureTranscriptEvidence } from "./persistence/transcript-evidence.ts";
import { recordTutorialContext, type TutorialContext } from "./tutorial-context-session.ts";
import {
    recordNormalizedWorkflowContext,
    recordPendingSegmentContinuation,
    recordSegmentLineageEvidence,
} from "./workflow-context-session.ts";

/** Cross-surface input for a fresh execution or semantic-repair segment. */
export interface SegmentRolloverRequest {
    kind: "execution" | "semantic_repair";
    transcriptCwd?: string;
    continuation: SegmentHandoffPayload;
    expectedGeneration?: number | null;
    lineageGroupKey?: string | null;
}
/** Committed successor identity and continuation, safe to return over SSH. */
export interface CommittedSegmentRollover {
    runwieldSessionId: string;
    projectId: string;
    predecessorSegmentId: string;
    successorSegmentId: string;
    piSessionId: string;
    generation: number;
    continuation: SegmentHandoffPayload;
}

/** Live or laptop-hosted Session state needed to transfer the transcript writer. */
export interface SegmentRolloverHost {
    cwd: string;
    getManagedMetadata(): ManagedSessionMetadata | null;
    getActiveExecutionWorkflow(): ExecutionWorkflowSnapshot["workflow"];
    getTutorialContext(): TutorialContext | null;
    getRootSessionManager(): MinimalSessionManagerLike | null;
    dehydrateManagedSession(): void;
    setManagedMetadata(metadata: ManagedSessionMetadata): void;
}

interface NativeSegmentRolloverOptions extends SegmentRolloverRequest {
    hostedSession: SegmentRolloverHost;
    ownerCoordinationStore: LocalFileSessionStore;
    now?: () => string;
}

/** Rollover under a new standalone managed activation. */
export interface ManagedSegmentRolloverOptions extends NativeSegmentRolloverOptions {
    ownerInstanceId: string;
    ownerProcessKind: ProcessKind;
    operationId?: string;
}

/** Rollover under the native activation already held by the laptop owner. */
export interface ActiveSegmentRolloverOptions extends NativeSegmentRolloverOptions {
    activeProof: FileActivationProof;
    successorSessionDir?: string;
    retainActivation?: boolean;
}

/** Committed segment identity plus native details for the trusted writer host. */
export interface SegmentRolloverResult extends CommittedSegmentRollover {
    successorProof?: FileActivationProof;
    transcriptPath: string;
}

/** Native transcript rollover operations for the managed runtime and laptop writer. */
export interface SessionTranscriptRollover {
    /** Acquire a writer, commit the successor and release the writer. */
    rollManaged(options: ManagedSegmentRolloverOptions): Promise<SegmentRolloverResult>;
    /** Commit under an existing writer and transfer its lock when requested. */
    rollActive(options: ActiveSegmentRolloverOptions): Promise<SegmentRolloverResult>;
}

type RolloverOptions = ManagedSegmentRolloverOptions | ActiveSegmentRolloverOptions;

async function disposeManager(manager: ReturnType<SegmentRolloverHost["getRootSessionManager"]>) {
    await Promise.resolve(manager?.dispose?.());
}

async function rollSessionTranscriptSegment(options: RolloverOptions): Promise<SegmentRolloverResult> {
    requireLocalSessionWriter();
    const active = "activeProof" in options ? options : undefined;
    let proof: FileActivationProof | undefined;
    const writer = options.ownerCoordinationStore;
    try {
        const managed = options.hostedSession.getManagedMetadata();
        if (!managed) throw new Error("Session metadata is required for transcript rollover");
        const predecessor = writer
            .listSessionTranscriptSegments(managed.runwieldSessionId)
            .find((segment) => segment.segmentId === managed.currentSegmentId);
        if (!predecessor) throw new Error("The current Session transcript segment is unavailable");

        const transcriptCwd = options.transcriptCwd || options.hostedSession.cwd;
        const tutorialContext = options.hostedSession.getTutorialContext();
        const workflow = options.hostedSession.getActiveExecutionWorkflow();

        if ("activeProof" in options) {
            const supplied = options.activeProof;
            if (
                supplied.runwieldSessionId !== managed.runwieldSessionId ||
                supplied.projectId !== managed.projectId ||
                supplied.expectedCurrentSegmentId !== predecessor.segmentId ||
                (supplied.phase !== "preparing" && supplied.phase !== "hydrated")
            ) {
                throw new Error("Rollover writer identity was rejected");
            }
            if (
                options.expectedGeneration !== undefined &&
                options.expectedGeneration !== supplied.expectedGeneration
            ) {
                throw new Error("Session generation changed; refresh and retry");
            }
            // A proof can authorize settlement only once it matches this rollover and the held native writer.
            writer.readActiveSessionTranscript(supplied);
            proof = supplied;
        } else {
            proof = writer.acquireSessionActivation({
                runwieldSessionId: managed.runwieldSessionId,
                projectId: managed.projectId,
                ownerInstanceId: options.ownerInstanceId,
                ownerProcessKind: options.ownerProcessKind,
                operationId: options.operationId,
                expectedGeneration: options.expectedGeneration ?? managed.generation,
                expectedCurrentSegmentId: predecessor.segmentId,
                phase: "preparing",
            });
        }
        await disposeManager(options.hostedSession.getRootSessionManager());
        options.hostedSession.dehydrateManagedSession();
        await syncTranscriptFileAndParent(predecessor.transcriptPath);
        const predecessorEvidence = await captureTranscriptEvidence({
            transcriptPath: predecessor.transcriptPath,
            transcriptCwd: predecessor.transcriptCwd,
        });

        if (proof.phase === "preparing") {
            proof = writer.changeSessionActivationPhase(proof, "hydrated");
        }
        proof = writer.changeSessionActivationPhase(proof, "checkpointing");
        const successorSessionDir = active?.successorSessionDir ?? dirname(predecessor.transcriptPath);
        const successorManager = await createRootSessionManager("new", transcriptCwd, successorSessionDir);
        const successorPiSessionId = successorManager.getSessionId();
        const successorTranscriptPath = await resolveCreatedRootSessionPath(
            transcriptCwd,
            successorManager,
            successorSessionDir,
        );
        const successorSegmentId = crypto.randomUUID();
        if (active?.successorSessionDir) {
            recordNormalizedWorkflowContext(successorManager, managed.workflowContext);
            successorManager.appendCustomEntry(REMOTE_SESSION_IDENTITY_ENTRY, {
                projectId: managed.projectId,
                currentSegmentId: successorSegmentId,
                piSessionId: successorPiSessionId,
            });
        }
        recordSegmentLineageEvidence(successorManager, {
            segmentId: successorSegmentId,
            runwieldSessionId: managed.runwieldSessionId,
            parentSegmentId: predecessor.segmentId,
            parentPiSessionId: predecessor.piSessionId,
            lineageGroupKey: options.lineageGroupKey ?? predecessor.lineageGroupKey ?? predecessor.segmentId,
            kind: options.kind,
        });
        recordPendingSegmentContinuation(successorManager, options.continuation);
        appendExecutionWorkflowSnapshot(successorManager, workflow);
        recordTutorialContext(successorManager, tutorialContext);
        await disposeManager(successorManager as typeof successorManager & SessionManagerExtensions);
        await syncTranscriptFileAndParent(successorTranscriptPath);
        const successorEvidence = await captureTranscriptEvidence({
            transcriptPath: successorTranscriptPath,
            transcriptCwd,
        });
        const successorSafeLocator = await writer.validateSuccessorSegmentLocator({
            runwieldSessionId: managed.runwieldSessionId,
            projectId: managed.projectId,
            piSessionId: successorPiSessionId,
            transcriptPath: successorTranscriptPath,
            transcriptCwd,
        });
        const generation = (proof.expectedGeneration ?? -1) + 1;
        const committed = writer.commitSegmentRolloverAndPublish(proof, {
            retainActivation: active?.retainActivation,
            predecessorSegmentId: predecessor.segmentId,
            predecessorEvidence,
            successor: {
                runwieldSessionId: managed.runwieldSessionId,
                projectId: managed.projectId,
                piSessionId: successorPiSessionId,
                transcriptPath: successorTranscriptPath,
                transcriptCwd,
                kind: options.kind,
                lineageParentSegmentId: predecessor.segmentId,
                lineageParentPiSessionId: predecessor.piSessionId,
                lineageGroupKey: options.lineageGroupKey ?? predecessor.lineageGroupKey ?? predecessor.segmentId,
                idFactory: () => successorSegmentId,
                now: options.now,
            },
            successorSafeLocator,
            generationEvidence: {
                generation,
                byteLength: successorEvidence.byteLength,
                terminalEntryId: successorEvidence.terminalEntryId,
                digestHex: successorEvidence.digestHex,
                currentSegmentId: successorSegmentId,
            },
            now: options.now,
        });
        if (!active?.successorSessionDir) await syncSessionPlanRegistry(writer, proof, generation);
        const successor = committed.successor;
        const nextManaged = options.hostedSession.getManagedMetadata();
        if (nextManaged) {
            options.hostedSession.setManagedMetadata({
                ...nextManaged,
                piSessionId: successor.piSessionId,
                transcriptPath: successor.transcriptPath,
                currentSegmentId: successor.segmentId,
                generation,
                acknowledgedGeneration: generation,
                acknowledgedEventId: null,
                acknowledgedEventOrdinal: null,
            });
        }
        return {
            ...(committed.successorProof ? { successorProof: committed.successorProof } : {}),
            runwieldSessionId: managed.runwieldSessionId,
            projectId: managed.projectId,
            predecessorSegmentId: predecessor.segmentId,
            successorSegmentId: successor.segmentId,
            piSessionId: successor.piSessionId,
            transcriptPath: successor.transcriptPath,
            generation,
            continuation: options.continuation,
        };
    } catch (error) {
        try {
            if (proof) {
                writer.markSessionUncertain(proof, {
                    reason: error instanceof Error ? error.message : String(error),
                });
            }
        } catch {
            // If the activation was already released or never acquired, preserve the original failure.
        }
        throw error;
    }
}

export const sessionTranscriptRollover: SessionTranscriptRollover = Object.freeze({
    rollManaged: rollSessionTranscriptSegment,
    rollActive: rollSessionTranscriptSegment,
});
