import { defineTool, type AgentToolResult } from "@earendil-works/pi-coding-agent";
import { approvalHash, openPlanStore, planRevision, PlanInUse, type PlanWriter } from "@runwield/plan-store";
import type { PlanDeviation } from "@runwield/plan-lifecycle";
import { projects } from "@runwield/projects";
import { toolRegistry } from "@runwield/tools";
import type { ActiveExecutionWorkflow } from "@runwield/workflow/state";
import type { HostedSession } from "../hosted-session.ts";
import { requestHostedSessionInteraction, supportsHostedSessionInteraction } from "../interaction-broker.ts";
import { RuntimeInteractionOutcomes, RuntimeInteractionTypes } from "../interactions.ts";
import { acceptedTakeover, planTakeoverRequest, withReviewWriter } from "../plan-review.ts";

const planDeviation = toolRegistry.get("record_plan_deviation");
const { definition } = planDeviation;

type PlanDeviationDetails =
    | { decision: "inactive"; reason: "plan_execution_inactive" | "missing_execution_context" }
    | { decision: "canceled"; reason: "deviation_confirmation_canceled" }
    | { decision: "unsupported"; reason: "plan_deviation_confirmation_unavailable" }
    | { decision: "stale"; reason: "plan_revision_changed" | "execution_context_changed" | "requirement_not_unique" }
    | { decision: "recorded"; entry: PlanDeviation; alreadyCommitted: boolean };

type PlanDeviationResult = AgentToolResult<PlanDeviationDetails> & { terminate: boolean };

interface PlanDeviationToolOptions {
    hostedSession: HostedSession;
}

function deviationResult(text: string, details: PlanDeviationDetails, terminate = false): PlanDeviationResult {
    return { content: [{ type: "text", text }], details, terminate };
}

function findRequirement(body: string, quote: string) {
    if (!quote) return;
    const position = body.indexOf(quote);
    if (position !== -1) {
        if (body.indexOf(quote, position + 1) === -1) return { position, text: quote };
        return;
    }

    // Accept wrapped prose, but preserve the saved span and do not match across blank lines.
    const space = /(?:[\t ]*\r?\n[\t ]*|[\t ]+)/;
    const words = quote.split(space);
    if (words.includes("")) return;
    const pattern = words.map(RegExp.escape).join(space.source);
    const matches = body.matchAll(new RegExp(`(?=(${pattern}))`, "g"));
    const first = matches.next();
    if (!first.done && matches.next().done) return { position: first.value.index, text: first.value[1] };
}

function active(workflow: ActiveExecutionWorkflow | null): workflow is ActiveExecutionWorkflow {
    return Boolean(
        workflow && workflow.executionStarted !== false && !workflow.pairPauseReason && !workflow.pairStopRequested,
    );
}

export function createPlanDeviationTool({ hostedSession }: PlanDeviationToolOptions) {
    return defineTool<typeof definition.parameters, PlanDeviationDetails>({
        ...definition,
        async execute(toolCallId, params, signal): Promise<PlanDeviationResult> {
            const workflow = hostedSession.getActiveExecutionWorkflow();
            if (!active(workflow))
                return deviationResult("Plan Deviation recording requires an active execution.", {
                    decision: "inactive",
                    reason: "plan_execution_inactive",
                });
            const planId = workflow.triageMeta.planId;
            const project = workflow.project ?? projects.inspect(workflow.projectRoot || hostedSession.cwd);
            if (!planId || !project)
                return deviationResult(
                    "The execution Plan is unavailable.",
                    {
                        decision: "inactive",
                        reason: "missing_execution_context",
                    },
                    true,
                );

            const capability = hostedSession.getManagedOperationCapability();
            const request = (prompt: Parameters<typeof requestHostedSessionInteraction>[1]) =>
                requestHostedSessionInteraction(hostedSession, prompt, signal, capability);
            const { plans } = openPlanStore(project);
            const { supersededRequirement, replacementRequirement, reason } = planDeviation.prepare(params);
            const confirmationReason = reason || `Replace "${supersededRequirement}" with "${replacementRequirement}".`;
            const save = async (writer: PlanWriter) => {
                const current = await plans.review(planId);
                if (workflow.executionId && current.plan.state.executionId !== workflow.executionId) {
                    return deviationResult(
                        "The Plan is now running in a different execution.",
                        {
                            decision: "stale",
                            reason: "execution_context_changed",
                        },
                        true,
                    );
                }
                const body = current.plan.body;
                if (!body.includes(supersededRequirement)) {
                    const existing = current.plan.state.deviations.find(
                        (item) => item.acceptedHash === current.hash && item.reason === confirmationReason,
                    );
                    if (existing && body.includes(replacementRequirement))
                        return deviationResult("This Plan Deviation was already recorded.", {
                            decision: "recorded",
                            entry: existing,
                            alreadyCommitted: true,
                        });
                }
                if (current.changed) {
                    return deviationResult(
                        "The saved Plan differs from the approved Plan. Review the saved changes before proposing a replacement.",
                        { decision: "stale", reason: "plan_revision_changed" },
                        true,
                    );
                }
                const match = findRequirement(body, supersededRequirement);
                if (!match) {
                    return deviationResult(
                        "The quoted requirement does not identify one unique passage. Copy one exact passage from the saved Plan below and retry.\n\n" +
                            body,
                        { decision: "stale", reason: "requirement_not_unique" },
                    );
                }
                const proposed =
                    body.slice(0, match.position) +
                    replacementRequirement +
                    body.slice(match.position + match.text.length);
                const proposedHash = approvalHash(proposed);
                if (proposedHash === current.hash) {
                    return deviationResult("The replacement leaves the approved Plan unchanged.", {
                        decision: "canceled",
                        reason: "deviation_confirmation_canceled",
                    });
                }
                const unsupported = () => {
                    if (workflow.collaborationStyle === "pair")
                        hostedSession.setActiveExecutionWorkflow({ ...workflow, pairPauseReason: "canceled" });
                    return deviationResult(
                        "This Session cannot confirm a Plan Deviation. Pause the work.",
                        {
                            decision: "unsupported",
                            reason: "plan_deviation_confirmation_unavailable",
                        },
                        true,
                    );
                };
                if (
                    !supportsHostedSessionInteraction(
                        hostedSession,
                        RuntimeInteractionTypes.PLAN_DEVIATION_CONFIRMATION,
                    )
                )
                    return unsupported();
                const response = await request({
                    type: RuntimeInteractionTypes.PLAN_DEVIATION_CONFIRMATION,
                    prompt: [
                        "Confirm the change to the approved Plan.",
                        `Superseded requirement: ${match.text}`,
                        `Replacement requirement: ${replacementRequirement}`,
                        reason ? `Reason: ${reason}` : "",
                    ]
                        .filter(Boolean)
                        .join("\n\n"),
                    options: [
                        { value: "confirm", label: "Confirm Plan Deviation" },
                        { value: "cancel", label: "Keep the approved Plan" },
                    ],
                    toolCallId,
                    _meta: {
                        planId,
                        planName: current.plan.name,
                        expectedRevision: current.hash,
                        supersededRequirement: match.text,
                        replacementRequirement,
                        reason,
                    },
                });
                if (
                    response.outcome === RuntimeInteractionOutcomes.UNSUPPORTED ||
                    response.outcome === RuntimeInteractionOutcomes.BLOCKED
                )
                    return unsupported();
                if (
                    response.outcome !== RuntimeInteractionOutcomes.ACCEPTED &&
                    !(response.outcome === RuntimeInteractionOutcomes.SELECTED && response.value === "confirm")
                ) {
                    return deviationResult("The original requirement still applies.", {
                        decision: "canceled",
                        reason: "deviation_confirmation_canceled",
                    });
                }
                const latestWorkflow = hostedSession.getActiveExecutionWorkflow();
                if (
                    !active(latestWorkflow) ||
                    latestWorkflow.triageMeta.planId !== planId ||
                    latestWorkflow.executionId !== workflow.executionId ||
                    latestWorkflow.executionCwd !== workflow.executionCwd ||
                    latestWorkflow.writer?.token !== workflow.writer?.token
                ) {
                    return deviationResult(
                        "The active execution changed. Ask the user to confirm the replacement again.",
                        {
                            decision: "stale",
                            reason: "execution_context_changed",
                        },
                    );
                }
                const latest = await plans.get(planId);
                if (
                    latest.body !== body ||
                    latest.state.executionId !== current.plan.state.executionId ||
                    latest.state.approvedHash !== current.plan.state.approvedHash
                ) {
                    return deviationResult(
                        "The Plan changed during confirmation. Read the current Plan before making a new request.",
                        {
                            decision: "stale",
                            reason: "plan_revision_changed",
                        },
                    );
                }
                capability?.assertLive();
                signal?.throwIfAborted();
                const accepted = await plans.saveConfirmedDeviation(
                    writer,
                    planRevision(latest),
                    proposed,
                    confirmationReason,
                );
                const entry = accepted.state.deviations.at(-1);
                if (!entry) throw new Error("The accepted Plan Deviation is missing.");
                return deviationResult("Plan Deviation recorded. Continue with the confirmed replacement.", {
                    decision: "recorded",
                    entry,
                    alreadyCommitted: false,
                });
            };
            if (workflow.writer?.id === planId) return save(workflow.writer);
            try {
                const plan = await plans.get(planId);
                return await withReviewWriter(
                    plans,
                    plan,
                    "Plan Deviation",
                    async (name, owner) => {
                        const prompt = planTakeoverRequest(name, owner);
                        return acceptedTakeover(prompt, await request(prompt));
                    },
                    save,
                );
            } catch (error) {
                if (!(error instanceof PlanInUse)) throw error;
                return deviationResult(
                    error.message,
                    { decision: "canceled", reason: "deviation_confirmation_canceled" },
                    true,
                );
            }
        },
    });
}
