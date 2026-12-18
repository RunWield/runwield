import { switchActiveAgent } from "./active-agent.ts";
import { runRootTurnUntilRootWorkflowEvent } from "./root-workflow-turn.ts";
import { selectPlanningCheckout } from "./planning-checkout.ts";
import { recoverSequencePlanningOutcome } from "@runwield/session-runtime/host/plan-submission";
import { workflowEvents } from "@runwield/workflow/events";
import type { SessionManager } from "@earendil-works/pi-coding-agent";
import type { HostedSession } from "@runwield/session-runtime/host";
import type { TriageMeta } from "@runwield/workflow/state";
import type { RuntimePlanningOptions } from "@runwield/session-runtime/services";

type PlanOutcomeResult = import("@runwield/workflow/events").PlanWrittenEventPayload;

/** The Agent, request, and known Plan context for a native planning turn. */
export interface RunPlanningAgentOptions extends Omit<RuntimePlanningOptions, "triageMeta"> {
    agentName: string;
    initialRequest: string;
    hostedSession: HostedSession;
    triageMeta?: TriageMeta;
    sessionManager?: SessionManager;
}

/**
 * Run a root Planner or Architect. Record the known Plan before starting the
 * turn so a compacted Session can find its draft. Only resume may recover a
 * saved Sequence Run for that Plan.
 */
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
    const planId = typeof triageMeta?.planId === "string" ? triageMeta.planId : "";
    if (planName && planId) hostedSession.setWorkflowExecutionContext({ planName, triageMeta });
    else if (planName) hostedSession.setWorkflowPlanName(planName);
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
    // Bind tools to the planning checkout before the Agent reads any code. Review never creates one.
    const planningCwd =
        (await selectPlanningCheckout(hostedSession, {
            planId: planId || undefined,
            create: associationPurpose !== "review",
        })) ?? cwd;
    signal?.throwIfAborted();
    await switchActiveAgent(hostedSession, {
        agentName,
        images,
        sessionManager,
        triageMeta,
        ...(planningCwd ? { cwd: planningCwd } : {}),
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
