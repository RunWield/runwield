import { openPlanStore } from "@runwield/plan-store";
import { projects } from "@runwield/projects";
import { isGitCheckout } from "@runwield/workflow/execution-git";
import { switchActiveAgent } from "./active-agent.ts";
import { runRootTurnUntilRootWorkflowEvent } from "./root-workflow-turn.ts";
import { withPlanningTurnCheckout } from "./planning-checkout.ts";
import { withReviewWriter } from "./plan-review.ts";
import { recoverSequencePlanningOutcome } from "@runwield/session-runtime/host/plan-submission";
import { workflowEvents } from "@runwield/workflow/events";
import type { SessionManager } from "@earendil-works/pi-coding-agent";
import type { HostedSession } from "@runwield/session-runtime/host";
import type { TriageMeta } from "@runwield/workflow/state";
import type { RuntimePlanningOptions } from "@runwield/session-runtime/services";

type PlanOutcomeResult = import("@runwield/workflow/events").PlanReviewEventPayload;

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
    const runTurn = async (): Promise<PlanOutcomeResult> => {
        const turnId = hostedSession.getActiveTurnId?.() || undefined;
        signal?.throwIfAborted();
        // A review response that runs Planner is a planning turn.
        await withPlanningTurnCheckout(hostedSession, agentName, planId || undefined, async (selectedCwd) => {
            signal?.throwIfAborted();
            await switchActiveAgent(hostedSession, {
                agentName,
                images,
                sessionManager,
                triageMeta,
                cwd: selectedCwd ?? cwd,
            });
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
            terminalEvent?.kind === "plan_review"
                ? terminalEvent
                : workflowEvents(hostedSession).claim({
                      kinds: ["plan_review"],
                      owningSession: null,
                      ...(turnId ? { turnId } : {}),
                  });
        if (event?.kind !== "plan_review") return { outcome: "no_call" as const };
        workflowEvents(hostedSession).settle(event);
        const payload = event.payload as PlanOutcomeResult;
        if (payload.outcome === "product_accepted_continue" && payload.productHandoff) {
            return await runPlanningAgent({
                agentName: payload.productHandoff.destination,
                initialRequest: payload.productHandoff.initialRequest,
                planName: payload.productHandoff.planName,
                triageMeta: payload.triageMeta ?? triageMeta,
                hostedSession,
                sessionManager,
                images: payload.images,
                intent: "resume",
                cwd,
                signal,
            });
        }
        return payload;
    };
    const managed = hostedSession.getManagedMetadata();
    if (!planId || !managed || hostedSession.independentOperation) return runTurn();
    const project = projects.inspect(hostedSession.cwd);
    if (!project || project.id !== managed.projectId || !(await isGitCheckout(project.root))) return runTurn();
    if (hostedSession.getPlanningWriter(project.id, planId)) return runTurn();
    const { plans } = openPlanStore(project);
    return withReviewWriter(
        plans,
        { id: planId, name: planName ?? planId },
        `${agentName} Session ${managed.runwieldSessionId}`,
        () => Promise.resolve(false),
        (writer, retain) => hostedSession.withPlanningWriter({ projectId: project.id, writer, retain }, runTurn),
    );
}
