import { drainWorkflowMetrics, recordWorkflowMetric } from "@runwield/workflow-metrics-journal/workflow";

export type SlashCommandOutcome = "succeeded" | "failed" | "canceled" | "rejected";

export interface SlashCommandOptions {
    invocationId?: string;
    command: string;
    alias?: string;
    kind: "builtin" | "template" | "skill";
    surface: "tui" | "workspace" | "acp";
    projectRoot: string;
    sessionId?: string;
    requestId?: string;
    executionId?: string;
}

type SlashCommandStartPhase = "start" | "opened";

export interface SlashCommandObservationInput extends SlashCommandOptions {
    phase: SlashCommandStartPhase | "dispatched" | "finish";
    outcome?: SlashCommandOutcome;
    durationMs?: number;
    dispatched?: boolean;
    errorReason?: string | null;
}

export interface SlashCommandSettlement {
    outcome: SlashCommandOutcome;
    errorReason?: string | null;
    executionId?: string;
}

export interface SlashCommandInvocation {
    readonly invocationId: string;
    /** Record start or picker open and reset the duration clock. */
    recordStart(phase?: SlashCommandStartPhase): Promise<void>;
    /** Record the first dispatch before settlement. */
    recordDispatched(): Promise<void>;
    /** Record the first settlement and briefly drain queued writes. */
    recordFinish(settlement: SlashCommandSettlement): Promise<void>;
}

function commandInvocationId(invocationId?: string): string {
    return invocationId || `cmd_${crypto.randomUUID()}`;
}

export function trackSlashCommand(options: SlashCommandOptions): SlashCommandInvocation {
    const invocationId = commandInvocationId(options.invocationId);
    const command = { ...options, invocationId };
    let startedAt = Date.now();
    let dispatched = false;
    let finished = false;

    return {
        invocationId,
        async recordStart(phase = "start") {
            startedAt = Date.now();
            await recordSlashCommandObservation({ ...command, phase });
        },
        async recordDispatched() {
            if (finished || dispatched) return;
            dispatched = true;
            await recordSlashCommandObservation({ ...command, phase: "dispatched" });
        },
        async recordFinish(settlement) {
            if (finished) return;
            finished = true;
            await recordSlashCommandObservation({
                ...command,
                phase: "finish",
                dispatched,
                durationMs: Math.max(0, Date.now() - startedAt),
                executionId: settlement.executionId || command.executionId,
                outcome: settlement.outcome,
                errorReason: settlement.errorReason,
            });
        },
    };
}

export async function recordSlashCommandObservation(observation: SlashCommandObservationInput): Promise<void> {
    const { phase, command, alias, kind, surface, projectRoot, sessionId, requestId, executionId } = observation;
    const invocationId = commandInvocationId(observation.invocationId);
    const identity = {
        v: 2 as const,
        category: "command" as const,
        recorderId: invocationId,
        commandId: invocationId,
        command,
        ...(alias ? { alias } : {}),
        kind,
        sourceSurface: surface,
        ...(sessionId ? { sessionId } : {}),
        ...(requestId ? { requestId } : {}),
        ...(executionId ? { executionId } : {}),
    };
    if (phase === "finish") {
        await recordWorkflowMetric(
            {
                ...identity,
                event: "command_finished",
                seq: observation.dispatched ? 2 : 1,
                phase: observation.outcome === "rejected" ? "rejected" : "finish",
                outcome: observation.outcome || "succeeded",
                durationMs: observation.durationMs ?? 0,
                errorReason: observation.errorReason ?? null,
            },
            projectRoot,
        );
        await drainWorkflowMetrics(100);
        return;
    }

    await recordWorkflowMetric(
        {
            ...identity,
            event: phase === "dispatched" ? "command_dispatched" : "command_started",
            seq: phase === "dispatched" ? 1 : 0,
            phase,
        },
        projectRoot,
    );
}
