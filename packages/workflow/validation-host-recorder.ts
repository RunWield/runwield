import { toolRegistry } from "@runwield/tools";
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
import {
    openWorkRecordRecording,
    type GeneratedWorkRecordSections,
    type WorkRecordRecorderResult,
    type WorkRecordResult,
} from "./work-record-recording.ts";
import { emitStatus } from "./validation-feedback.ts";

function parseSections(raw: string): GeneratedWorkRecordSections {
    const submitted: GeneratedWorkRecordSections = JSON.parse(raw);
    const { deviationsFromPlan, deferredWork, ...common } = submitted;
    const problem = toolRegistry.get("work_record_completed").validateSections(common);
    if (problem) throw new Error(problem);
    if (
        (deviationsFromPlan !== undefined && typeof deviationsFromPlan !== "string") ||
        (deferredWork !== undefined && typeof deferredWork !== "string")
    )
        throw new Error("Deviations and deferred work must be text.");
    return submitted;
}

/** Claimed validation checkpoint and the host capabilities needed for Recorder. */
export interface HostRecorderContext extends ValidationCheckpointContext, Pick<ValidationPhaseInput, "hostTurn"> {
    session: Pick<ValidationSessionPort, "cwd" | "getActiveWorkflow" | "emitStatus">;
}

/**
 * Record a completed delivery.
 * A pending request yields through ValidationHostWait. Matching submissions
 * update the claimed checkpoint before recording continues. The final result
 * also emits the Work Record status through the host.
 */
export async function runHostRecorder(
    args: HostRecorderContext,
    cwd: string,
    planRef = args.planName,
): Promise<WorkRecordResult> {
    const result = await openWorkRecordRecording(cwd, {
        signal: args.hostTurn?.signal,
        runRecorder: async ({ cwd, prompt, plan, acceptSections }, signal): Promise<WorkRecordRecorderResult> => {
            assertHostValidationLive(signal);
            const recordId = plan.id;
            const checkpoint = args.validationCheckpoint;
            if (!checkpoint) throw new Error("Validation checkpoint is missing.");
            let saved = checkpoint.hostRecorder;
            if (saved && saved.recordId.toLowerCase() !== recordId.toLowerCase()) throw new ValidationHostRejected();
            if (!saved) {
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
                            prompt +
                            "\n\nRead execution_report using your workflow and action IDs. Read any remaining pages if the report is truncated. " +
                            "Return the work_record_completed sections to the coordinator.",
                    },
                };
                await validationHostEvidence.saveCheckpoint(args, { hostRecorder: saved });
            }
            if (saved.sections) return { kind: "submitted", sections: parseSections(saved.sections) };
            if (saved.failure) return { kind: "failed", error: saved.failure };
            const turn = args.hostTurn;
            const resume = turn?.resume;
            if (!turn || resume?.kind !== "recorder" || turn.consumed) throw new ValidationHostWait(saved.request);
            if (!sameHostIdentity(saved.request.identity, resume.identity)) throw new ValidationHostRejected();
            turn.consumed = true;
            let sections: GeneratedWorkRecordSections;
            try {
                sections = await acceptSections(parseSections(resume.sections));
            } catch (error) {
                const message = error instanceof Error ? error.message : String(error);
                const invalidSubmissions = saved.invalidSubmissions + 1;
                const request = {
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
            await validationHostEvidence.saveCheckpoint(args, {
                hostRecorder: { ...saved, sections: JSON.stringify(sections) },
            });
            return { kind: "submitted", sections };
        },
    }).automatic(planRef);
    emitStatus(args, result.message, result.status === "failed" ? "warning" : "info");
    return result;
}
