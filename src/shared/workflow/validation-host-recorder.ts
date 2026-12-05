import { writeDeliveryEvidenceArtifacts } from "@runwield/workflow/delivery-evidence";
import { parseRecorderSections, type GeneratedWorkRecordSections } from "@runwield/plans/work-records";
import {
    sameHostIdentity,
    ValidationHostRejected,
    ValidationHostShutdown,
    ValidationHostWait,
} from "@runwield/workflow/host-contract";
import { validationHostEvidence } from "@runwield/workflow/validation-host-evidence";
import { openWorkRecordRecording } from "@runwield/workflow/work-record-recording";
import { emitStatus } from "./validation-emit.ts";
import type { ValidationLoopArgs } from "./validation-types.ts";

/** Execute or resume the connected host's Recorder turn. */
export async function runHostRecorder(args: ValidationLoopArgs, cwd: string, pendingPublication: boolean) {
    const result = await openWorkRecordRecording(cwd, {
        localIndexProcess: args.workRecordMnemotecaPort,
        signal: args.hostTurn?.signal,
        runRecorder: async ({ cwd, recordId, declaredSupersedes, source, validateSections }, signal) => {
            if (signal?.aborted) throw new ValidationHostShutdown();
            let saved = args.validationCheckpoint!.hostRecorder;
            if (saved && saved.recordId.toLowerCase() !== recordId.toLowerCase()) throw new ValidationHostRejected();
            if (!saved) {
                const workflow = args.session.getActiveWorkflow();
                const evidence = await writeDeliveryEvidenceArtifacts(
                    args.session.cwd,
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
                        deliveryEvidencePaths: evidence.artifacts.map((artifact) => artifact.path),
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
                            attemptId: args.validationCheckpoint!.attemptId,
                            generation: `${args.validationCheckpoint!.generation}:recorder:${recordId}:0`,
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
            const resume = args.hostTurn?.resume;
            if (resume?.kind !== "recorder" || args.hostTurn?.consumed) throw new ValidationHostWait(saved.request);
            if (!sameHostIdentity(saved.request.identity, resume.identity)) throw new ValidationHostRejected();
            args.hostTurn!.consumed = true;
            let sections: GeneratedWorkRecordSections;
            try {
                sections = await validateSections(parseRecorderSections(resume.sections));
            } catch (error) {
                const message = error instanceof Error ? error.message : String(error);
                const invalidSubmissions = saved.invalidSubmissions + 1;
                const request = {
                    ...saved.request,
                    validationError: message,
                    identity: {
                        ...saved.request.identity,
                        generation: `${
                            args.validationCheckpoint!.generation
                        }:recorder:${saved.recordId}:${invalidSubmissions}`,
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
