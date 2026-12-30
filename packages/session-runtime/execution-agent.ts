import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { SessionManager } from "@earendil-works/pi-coding-agent";
import type { ImageAttachment } from "./image-attachment.ts";
import type { DisposableLike, HostedSession } from "./host.ts";
import type { ExecutionSegmentContinuation, PrototypeHandoffAnnotation } from "@runwield/workflow/segment-handoff";
import type { ActiveExecutionWorkflow } from "@runwield/workflow/state";
import { executionRoles } from "@runwield/workflow/decisions";
import { agentRegistry } from "@runwield/agents";
import { emitSystemStatus } from "@runwield/session-runtime/host";
import { runActiveAgentTurn } from "./active-agent.ts";
import { createPairCheckpointTool } from "@runwield/session-runtime/host/pair-checkpoint";
import { buildEngineerPausedMessage, buildPairPausedMessage, workflowPrompts } from "@runwield/workflow/prompts";
import { claimPendingTaskCompletion, type PendingTaskCompletionClaim } from "@runwield/workflow/completion-outbox";
import { pairCheckpointForWorkflow, readCurrentPairCheckpoint } from "@runwield/session-runtime/pair-checkpoints";

const { primary: primaryAgentIds } = agentRegistry.ids;

interface NativeExecutionRoot extends DisposableLike {
    agent?: { state?: { messages?: AgentMessage[] } };
}

/** Reports the accepted completion or checkpoint for a native Engineer turn. */
export interface EngineerTurnResult {
    completed: boolean;
    messages: AgentMessage[];
    checkpointPending?: boolean;
    checkpointId?: string;
    paused?: boolean;
    pauseReason?: ActiveExecutionWorkflow["pairPauseReason"];
    completionReport?: string;
    completionClaim?: PendingTaskCompletionClaim;
    error?: string;
}

/** Run the execution owner against an approved Plan in the prepared checkout. */
export async function runEngineerWithPlan(
    planName: string,
    planBody: string,
    sessionManager: SessionManager | undefined,
    executionCwd: string,
    hostedSession: HostedSession,
    projectRoot: string | undefined,
    routerMessage?: string,
    reviewFeedback?: string,
    reviewImages?: ImageAttachment[],
    executionAgent: string = primaryAgentIds.ENGINEER,
    resumePreviousRequest = false,
    prototypeAnnotations?: readonly PrototypeHandoffAnnotation[],
): Promise<EngineerTurnResult> {
    if (!hostedSession) throw new Error("runEngineerWithPlan: hostedSession is required");
    const workflow = hostedSession.getActiveExecutionWorkflow?.();
    const runtimeAgent = executionRoles.planRuntimeAgent(executionAgent);
    const collaborationStyle = workflow?.collaborationStyle || "autonomous";
    const customTools = collaborationStyle === "pair" ? [createPairCheckpointTool({ hostedSession })] : undefined;
    let messages;
    try {
        messages = await runActiveAgentTurn({
            hostedSession,
            agentName: runtimeAgent,
            userRequest: `${workflowPrompts.engineerRequest({
                planName,
                planBody,
                reviewFeedback,
                prototypeAnnotations,
                collaborationStyle,
                routerMessage,
                worktreeRecreated: workflow?.worktreeRecreated,
            })}\n\nExecution owner: ${runtimeAgent}.`,
            images: reviewImages,
            sessionManager,
            cwd: executionCwd,
            dispatchKind: "plan_execution",
            resumePreviousRequest,
            taskId: planName,
            ...(customTools ? { customTools } : {}),
        });
    } catch (error) {
        const errorMessage = error instanceof Error ? error.message : String(error);
        const hostedRootSession = hostedSession.getRootAgentSession() as NativeExecutionRoot | null;
        const rootMessages = hostedRootSession?.agent?.state?.messages || [];
        emitSystemStatus(
            hostedSession,
            buildEngineerPausedMessage(
                error ? errorMessage : undefined,
                projectRoot || hostedSession?.cwd,
                runtimeAgent,
            ),
            { level: "error", header: "RunWield" },
        );
        return { completed: false, messages: rootMessages, error: errorMessage };
    }

    const pauseReason = hostedSession.getActiveExecutionWorkflow?.()?.pairPauseReason;
    const currentPairCheckpoint = readCurrentPairCheckpoint(hostedSession);
    const pairCheckpoint =
        currentPairCheckpoint && workflow ? pairCheckpointForWorkflow(currentPairCheckpoint, workflow) : null;
    const activeOwnerSession = hostedSession.getActiveSteeringTargetSession?.() || null;
    const rootOwnerSession = hostedSession.getRootAgentSession() || null;
    const acceptedCompletion = !pauseReason
        ? claimPendingTaskCompletion(hostedSession, activeOwnerSession) ||
          claimPendingTaskCompletion(hostedSession, rootOwnerSession)
        : null;
    const completed = Boolean(acceptedCompletion);
    const completionReport = acceptedCompletion?.report || undefined;
    if (!completed && !pairCheckpoint) {
        emitSystemStatus(
            hostedSession,
            pauseReason
                ? buildPairPausedMessage(pauseReason, projectRoot || hostedSession?.cwd, runtimeAgent)
                : buildEngineerPausedMessage(undefined, projectRoot || hostedSession?.cwd, runtimeAgent),
            { header: "RunWield" },
        );
    }

    return {
        completed,
        messages,
        ...(pairCheckpoint ? { checkpointPending: true, checkpointId: pairCheckpoint.report.checkpointId } : {}),
        ...(pauseReason ? { paused: true, pauseReason } : {}),
        ...(completionReport ? { completionReport } : {}),
        ...(acceptedCompletion ? { completionClaim: acceptedCompletion } : {}),
    };
}

interface EngineerSegmentHandoff {
    continuation: ExecutionSegmentContinuation;
    sessionManager?: SessionManager;
    hostedSession: HostedSession;
}

export async function runEngineerWithSegmentHandoff({
    continuation,
    sessionManager,
    hostedSession,
}: EngineerSegmentHandoff): Promise<EngineerTurnResult> {
    const workflow = hostedSession.getActiveExecutionWorkflow?.();
    // Continuations written by this version already carry a runtime identity, but
    // one persisted before the split says `engineer`. Resolving is idempotent and
    // keeps a resumed pre-split segment under Plan Engineer.
    const runtimeAgent = executionRoles.planRuntimeAgent(continuation.executionOwner);
    const collaborationStyle = continuation.collaboration?.style || workflow?.collaborationStyle || "autonomous";
    const customTools = collaborationStyle === "pair" ? [createPairCheckpointTool({ hostedSession })] : undefined;
    const userRequest = `${workflowPrompts.engineerRequest({
        planName: continuation.plan.planName,
        planBody: continuation.plan.markdown,
        reviewFeedback: continuation.approval?.feedback,
        prototypeAnnotations: continuation.approval?.prototypeAnnotations,
        collaborationStyle,
        worktreeRecreated: continuation.activeWorkflow.worktreeRecreated,
    })}\n\nExecution owner: ${runtimeAgent}.`;
    let messages;
    try {
        messages = await runActiveAgentTurn({
            hostedSession,
            agentName: runtimeAgent,
            userRequest,
            images: continuation.approval?.images,
            sessionManager,
            cwd: workflow?.executionCwd || hostedSession.cwd,
            dispatchKind: "plan_execution",
            resumePreviousRequest: true,
            taskId: continuation.plan.planName,
            ...(customTools ? { customTools } : {}),
        });
    } catch (error) {
        const errorMessage = error instanceof Error ? error.message : String(error);
        const hostedRootSession = hostedSession.getRootAgentSession() as NativeExecutionRoot | null;
        const rootMessages = hostedRootSession?.agent?.state?.messages || [];
        emitSystemStatus(
            hostedSession,
            buildEngineerPausedMessage(
                error ? errorMessage : undefined,
                workflow?.projectRoot || hostedSession?.cwd,
                runtimeAgent,
            ),
            { level: "error", header: "RunWield" },
        );
        return { completed: false, messages: rootMessages, error: errorMessage };
    }
    const pauseReason = hostedSession.getActiveExecutionWorkflow?.()?.pairPauseReason;
    const currentPairCheckpoint = readCurrentPairCheckpoint(hostedSession);
    const pairCheckpoint =
        currentPairCheckpoint && workflow ? pairCheckpointForWorkflow(currentPairCheckpoint, workflow) : null;
    const activeOwnerSession = hostedSession.getActiveSteeringTargetSession?.() || null;
    const rootOwnerSession = hostedSession.getRootAgentSession() || null;
    const acceptedCompletion = !pauseReason
        ? claimPendingTaskCompletion(hostedSession, activeOwnerSession) ||
          claimPendingTaskCompletion(hostedSession, rootOwnerSession)
        : null;
    const completed = Boolean(acceptedCompletion);
    const completionReport = acceptedCompletion?.report || undefined;
    if (!completed && !pairCheckpoint) {
        emitSystemStatus(
            hostedSession,
            pauseReason
                ? buildPairPausedMessage(pauseReason, workflow?.projectRoot || hostedSession?.cwd, runtimeAgent)
                : buildEngineerPausedMessage(undefined, workflow?.projectRoot || hostedSession?.cwd, runtimeAgent),
            { header: "RunWield" },
        );
    }
    return {
        completed,
        messages,
        ...(pairCheckpoint ? { checkpointPending: true, checkpointId: pairCheckpoint.report.checkpointId } : {}),
        ...(pauseReason ? { paused: true, pauseReason } : {}),
        ...(completionReport ? { completionReport } : {}),
        ...(acceptedCompletion ? { completionClaim: acceptedCompletion } : {}),
    };
}
