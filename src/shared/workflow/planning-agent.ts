// @ts-nocheck: Callback parameters and result shapes are implicit.
import { switchActiveAgent } from "../session/agent-switching.ts";
import { runRootTurnUntilRootWorkflowEvent } from "../session/root-workflow-turn.ts";
import { recoverSequencePlanningOutcome } from "@runwield/session-runtime/host/plan-submission";
import { workflowEvents } from "@runwield/workflow/events";
import type { SessionManager } from "@earendil-works/pi-coding-agent";
import type { HostedSession } from "@runwield/session-runtime/host";
import type { PlanFrontMatter } from "@runwield/plans";
import type { RuntimePlanningOptions } from "@runwield/session-runtime/services";

/**
 * @typedef {"approved_execute" | "approved_decompose" | "saved" | "conversation" | "feedback" | "canceled" | "repair_required" | "no_call"} PlanOutcome
 */

/**
 * @typedef {Object} PlanOutcomeResult
 * @property {PlanOutcome} outcome
 * @property {string} [planName]
 * @property {import("@runwield/workflow/state").TriageMeta} [triageMeta]
 * @property {string} [feedback]
 * @property {Array<{base64: string, mimeType: string}>} [images]
 */

type PlanOutcomeResult = import("@runwield/workflow/events").PlanWrittenEventPayload;

export interface RunPlanningAgentOptions extends Omit<RuntimePlanningOptions, "triageMeta"> {
    agentName: string;
    initialRequest: string;
    hostedSession: HostedSession;
    triageMeta?: Partial<PlanFrontMatter>;
    sessionManager?: SessionManager;
}

export async function runPlanningAgent({
    agentName,
    initialRequest,
    triageMeta,
    sessionManager,
    hostedSession,
    images,
    planName,
    intent = "plan",
    associationPurpose = intent === "review" ? "review" : "planning",
    cwd,
    signal,
}: RunPlanningAgentOptions): Promise<PlanOutcomeResult> {
    if (!hostedSession) throw new Error("runPlanningAgent: hostedSession is required");

    // Callers resuming or re-reviewing an existing Plan already know its name.
    // Recording it before the turn is what makes the draft reachable after
    // compaction: the transcript is lossy, so a pointer parsed back out of it is
    // exactly the thing that goes missing.
    if (planName) hostedSession.setWorkflowPlanName(planName);
    const planId = typeof triageMeta?.planId === "string" ? triageMeta.planId : "";
    if (planName && planId && hostedSession.getManagedOperationCapability?.()) {
        hostedSession.recordPlanAssociation({ planId, planName, purpose: associationPurpose });
    }

    signal?.throwIfAborted();
    if (planName && intent === "resume" && associationPurpose !== "review") {
        const recovered = await recoverSequencePlanningOutcome(
            hostedSession,
            planName,
            cwd ?? hostedSession.cwd,
            agentName,
        );
        if (recovered) return recovered;
    }
    const turnId = hostedSession.getActiveTurnId?.() || undefined;
    signal?.throwIfAborted();
    await switchActiveAgent(hostedSession, {
        agentName,
        images,
        sessionManager,
        triageMeta,
        ...(cwd ? { cwd } : {}),
    });
    signal?.throwIfAborted();
    const { event: terminalEvent } = await runRootTurnUntilRootWorkflowEvent({
        hostedSession,
        agentName,
        userRequest: initialRequest,
        images,
        rootAgentSession: hostedSession.getRootAgentSession(),
        signal,
    });
    const event =
        terminalEvent?.kind === "plan_written"
            ? terminalEvent
            : workflowEvents(hostedSession).claim({
                  kinds: ["plan_written"],
                  owningSession: null,
                  ...(turnId ? { turnId } : {}),
              });
    if (event?.kind !== "plan_written") return { outcome: "no_call" as const };
    workflowEvents(hostedSession).settle(event);
    return event.payload as PlanOutcomeResult;
}
