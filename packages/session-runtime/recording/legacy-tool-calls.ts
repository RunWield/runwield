import { workflowMetrics, type JournalResult } from "@runwield/workflow/metrics";
import { classifyToolSubUsage } from "./tool-measurements.ts";

interface ActiveToolCall {
    subUsage: string;
    startedAt: number;
}

const activeToolCalls = new Map<string, ActiveToolCall>();

/** Record legacy tool classification and retain its start time for settlement. */
export function recordToolCallStarted<Args>(
    toolCallId: string,
    toolName: string,
    args: Args,
    cwd: string,
    agentName?: string,
): Promise<JournalResult> {
    const subUsage = classifyToolSubUsage(toolName, args);
    activeToolCalls.set(toolCallId, { subUsage, startedAt: Date.now() });
    return workflowMetrics.recording.record(
        {
            category: "tool_usage",
            event: "tool_call_started",
            agentName,
            details: { toolName, subUsage },
        },
        cwd,
    );
}

/** Record the legacy completion, duration, and error flag for the tool call. */
export function recordToolCallFinished(
    toolCallId: string,
    toolName: string,
    isError: boolean,
    cwd: string,
    agentName?: string,
): Promise<JournalResult> {
    const started = activeToolCalls.get(toolCallId);
    activeToolCalls.delete(toolCallId);
    const now = Date.now();
    return workflowMetrics.recording.record(
        {
            category: "tool_usage",
            event: "tool_call_finished",
            agentName,
            details: {
                toolName,
                subUsage: started?.subUsage || classifyToolSubUsage(toolName),
                isError,
                durationMs: started ? now - started.startedAt : undefined,
            },
        },
        cwd,
    );
}
