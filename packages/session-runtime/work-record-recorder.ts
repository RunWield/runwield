import { defineTool, SessionManager } from "@earendil-works/pi-coding-agent";
import { agentRegistry } from "@runwield/agents";
import type {
    GeneratedWorkRecordSections,
    WorkRecordRecorder,
    WorkRecordRecorderTask,
} from "@runwield/workflow/work-record-recording";
import { toolRegistry } from "@runwield/tools";
import { workflowEvents } from "@runwield/workflow/events";
import { runAgentUntilWorkflowEvent, type IsolatedAgentSessionPort } from "./agent-workflow-step.ts";
import { HostedSession } from "./hosted-session.ts";

class NativeRecorderSubmissionError extends Error {}

const workRecordCompleted = toolRegistry.get("work_record_completed");

function createWorkRecordCompletedTool(
    hostedSession: HostedSession,
    acceptSections: WorkRecordRecorderTask["acceptSections"],
) {
    return defineTool({
        ...workRecordCompleted.definition,

        async execute(toolCallId, sections) {
            let accepted;
            try {
                const problem = workRecordCompleted.validateSections(sections);
                if (problem) throw new Error(problem);
                accepted = await acceptSections(sections);
            } catch (error) {
                return {
                    content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }],
                    details: { accepted: false },
                    terminate: false,
                };
            }
            workflowEvents(hostedSession).publish({ toolCallId, kind: "work_record_completed", payload: accepted });
            return {
                content: [{ type: "text", text: "Work Record sections accepted." }],
                details: { accepted: true, ...accepted },
                terminate: true,
            };
        },
    });
}

/** Prepared evidence for a native Recorder turn. The Plan Store owns the Work Record ID and saved output. */
export interface NativeWorkRecordRecorderRequest {
    cwd: string;
    prompt: string;
    signal?: AbortSignal;
    acceptSections: WorkRecordRecorderTask["acceptSections"];
}

/** Run the Recorder in an isolated Session and return the sections accepted by its completion tool. */
export async function runNativeWorkRecordRecorder(
    { cwd, prompt, signal, acceptSections }: NativeWorkRecordRecorderRequest,
    isolatedSessions: IsolatedAgentSessionPort,
): Promise<GeneratedWorkRecordSections> {
    const hostedSession = new HostedSession({ id: crypto.randomUUID(), cwd });
    try {
        const sessionManager = SessionManager.inMemory(cwd);
        for (let attempt = 1; attempt <= 2; attempt++) {
            signal?.throwIfAborted();
            const { event, messages } = await runAgentUntilWorkflowEvent(
                isolatedSessions,
                {
                    hostedSession,
                    signal,
                    cwd,
                    agentName: agentRegistry.ids.primary.RECORDER,
                    userRequest:
                        attempt === 1
                            ? prompt
                            : "No work_record_completed submission was accepted. Use the source already provided to call " +
                              "work_record_completed now. Correct any rejected arguments; do not return JSON as text.",
                    sessionManager,
                    customTools: [createWorkRecordCompletedTool(hostedSession, acceptSections)],
                    includeEditFallback: false,
                },
                "work_record_completed",
            );
            if (event) {
                workflowEvents(hostedSession).settle(event);
                return event.payload as GeneratedWorkRecordSections;
            }
            const lastAssistant = messages.findLast((message) => message.role === "assistant");
            // Keep only protocol metadata, never provider text or private reasoning.
            const stopped = lastAssistant?.stopReason;
            const diagnostic =
                stopped === "error" || stopped === "aborted" || stopped === "length"
                    ? `turn ended with ${stopped}`
                    : "turn ended without an accepted work_record_completed call";
            if (attempt === 2 || stopped === "error" || stopped === "aborted") {
                throw new NativeRecorderSubmissionError(
                    `Recorder submission failed after ${attempt} attempt(s): ${diagnostic}`,
                );
            }
        }
        throw new NativeRecorderSubmissionError("Recorder submission attempts exhausted.");
    } finally {
        await hostedSession.dispose();
    }
}

/** Bind the native Agent executor and keep provider failures out of the recording diagnostic. */
export function bindNativeWorkRecordRecorder(isolatedSessions: IsolatedAgentSessionPort): WorkRecordRecorder {
    return async ({ cwd, prompt, acceptSections }, signal) => {
        try {
            return {
                kind: "submitted",
                sections: await runNativeWorkRecordRecorder({ cwd, prompt, signal, acceptSections }, isolatedSessions),
            };
        } catch (error) {
            return {
                kind: "failed",
                error: signal?.aborted
                    ? "Recorder turn canceled."
                    : error instanceof NativeRecorderSubmissionError
                      ? error.message
                      : "Recorder turn failed.",
            };
        }
    };
}
