import type { RuntimeReads } from "../runtime/reads.ts";

export { appendLiveSessionEvent, clearLiveSessionEvents, liveSessionEventSequence } from "./event-sequence.ts";

export type LiveSessionInfo = Pick<
    NonNullable<ReturnType<RuntimeReads["getSessionSnapshot"]>>,
    | "name"
    | "sessionStats"
    | "contextUsage"
    | "systemContextTokens"
    | "activeAgent"
    | "activeModel"
    | "thinkingLevel"
    | "workflowContext"
    | "activeExecutionWorkflow"
    | "planAssociations"
>;
/** Only user-facing Session state crosses the live observation boundary. */
export function projectLiveSessionInfo(snapshot: LiveSessionInfo | null): LiveSessionInfo | null {
    if (!snapshot) return null;
    return {
        name: snapshot.name,
        sessionStats: snapshot.sessionStats,
        contextUsage: snapshot.contextUsage,
        systemContextTokens: snapshot.systemContextTokens,
        activeAgent: snapshot.activeAgent,
        activeModel: snapshot.activeModel,
        thinkingLevel: snapshot.thinkingLevel,
        workflowContext: snapshot.workflowContext,
        activeExecutionWorkflow: snapshot.activeExecutionWorkflow,
        planAssociations: snapshot.planAssociations,
    };
}
