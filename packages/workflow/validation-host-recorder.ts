import { relative, resolve } from "node:path";
import type { WorkRecordRecorderResult } from "@runwield/plans/checkout-work-records";
import type { PendingHostRecorder } from "@runwield/plans/controller-state";
import { writeDeliveryEvidenceArtifacts } from "./delivery-evidence.ts";
import { parseRecorderSections, type GeneratedWorkRecordSections } from "@runwield/plans/work-records";
import {
    sameHostIdentity,
    ValidationHostRejected,
    assertHostValidationLive,
    ValidationHostWait,
    type ValidationCheckpointContext,
    type ValidationPhaseInput,
    type ValidationSessionPort,
} from "./host-contract.ts";
import { validationHostEvidence } from "./validation-host-evidence.ts";
import { openWorkRecordRecording, type WorkRecordResult } from "./work-record-recording.ts";
import { emitStatus } from "./validation-feedback.ts";

/** Claimed validation checkpoint and the host capabilities needed for Recorder. */
export interface HostRecorderContext
    extends ValidationCheckpointContext, Pick<ValidationPhaseInput, "hostTurn" | "workRecordMnemotecaPort"> {
    session: Pick<ValidationSessionPort, "cwd" | "getActiveWorkflow" | "emitStatus">;
}

/**
 * Record a completed delivery or prepare its record before publication.
 * A pending request yields through ValidationHostWait. Matching submissions
 * update the claimed checkpoint before recording continues. The final result
 * also emits the Work Record status through the host.
 */
export async function runHostRecorder(
    args: HostRecorderContext,
    cwd: string,
    pendingPublication: boolean,
): Promise<WorkRecordResult> {
    const result = await openWorkRecordRecording(cwd, {
        localIndexProcess: args.workRecordMnemotecaPort,
        signal: args.hostTurn?.signal,
        runRecorder: async (
            { cwd, recordId, declaredSupersedes, source, validateSections },
            signal,
        ): Promise<WorkRecordRecorderResult> => {
            assertHostValidationLive(signal);
            const checkpoint = args.validationCheckpoint;
            if (!checkpoint) throw new Error("Validation checkpoint is missing.");
            let saved = checkpoint.hostRecorder;
            if (saved && saved.recordId.toLowerCase() !== recordId.toLowerCase()) throw new ValidationHostRejected();
            if (!saved) {
                const workflow = args.session.getActiveWorkflow();
                const projectRoot = args.session.cwd;
                const evidence = await writeDeliveryEvidenceArtifacts(
                    projectRoot,
                    args.planName,
                    workflow?.worktreeId || "in-place",
                );
                const references = JSON.stringify(
                    {
                        planPath: source.path,
                        childPlanPaths: source.childPaths,
                        executionCwd: cwd,
                        diffAvailableAt: cwd,
                        targetBranch: workflow?.worktreeBaseBranch,
                        // The exporter describes files from the Project root. The Recorder runs in cwd.
                        deliveryEvidencePaths: evidence.artifacts.map((artifact) =>
                            relative(cwd, resolve(projectRoot, artifact.path)).replaceAll("\\", "/"),
                        ),
                    },
                    null,
                    2,
                );
                const task = JSON.stringify({
                    successorRecordId: recordId,
                    settledSupersedes: declaredSupersedes,
                    source: {
                        name: source.name,
                        path: source.path,
                        planId: source.planId,
                        scope: source.scope,
                        completionMode: source.completionMode,
                        closureReason: source.closureReason,
                        userVerificationNote: source.userVerificationNote,
                        userVerifiedAt: source.userVerifiedAt,
                    },
                });
                saved = {
                    recordId,
                    invalidSubmissions: 0,
                    request: {
                        kind: "recorder",
                        identity: {
                            attemptId: checkpoint.attemptId,
                            generation: `${checkpoint.generation}:recorder:${recordId}:0`,
                        },
                        cwd,
                        prompt:
                            task +
                            "\nCanonical artifact references:\n" +
                            references +
                            "\nRead the complete Plan and listed evidence files; inspect the execution diff at the given worktree path. " +
                            "Read execution_report with MCP get_artifact using your workflow and action IDs; if available, continue pages until truncated is false. " +
                            "Never copy the Claude conversation. Return the work_record_completed sections to the coordinator.",
                    },
                };
                await validationHostEvidence.saveCheckpoint(args, { hostRecorder: saved });
            }
            if (saved.sections) return { kind: "submitted", sections: saved.sections };
            if (saved.failure) return { kind: "failed", error: saved.failure };
            const turn = args.hostTurn;
            const resume = turn?.resume;
            if (!turn || resume?.kind !== "recorder" || turn.consumed) throw new ValidationHostWait(saved.request);
            if (!sameHostIdentity(saved.request.identity, resume.identity)) throw new ValidationHostRejected();
            turn.consumed = true;
            let sections: GeneratedWorkRecordSections;
            try {
                sections = await validateSections(parseRecorderSections(resume.sections));
            } catch (error) {
                const message = error instanceof Error ? error.message : String(error);
                const invalidSubmissions = saved.invalidSubmissions + 1;
                const request: PendingHostRecorder = {
                    ...saved.request,
                    validationError: message,
                    identity: {
                        ...saved.request.identity,
                        generation: `${checkpoint.generation}:recorder:${saved.recordId}:${invalidSubmissions}`,
                    },
                };
                await validationHostEvidence.saveCheckpoint(args, {
                    hostRecorder: {
                        ...saved,
                        request,
                        invalidSubmissions,
                        ...(invalidSubmissions >= 2 ? { failure: message } : {}),
                    },
                });
                if (invalidSubmissions < 2) throw new ValidationHostWait(request);
                return {
                    kind: "failed",
                    error: `Recorder submission failed after two invalid submissions: ${message}`,
                };
            }
            await validationHostEvidence.saveCheckpoint(args, { hostRecorder: { ...saved, sections } });
            return { kind: "submitted", sections };
        },
    }).automatic(args.planName, pendingPublication ? "prepare_publication" : "completion");
    emitStatus(args, result.message, result.status === "failed" ? "warning" : "info");
    return result;
}
