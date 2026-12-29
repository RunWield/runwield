import { defineTool, type AgentToolResult } from "@earendil-works/pi-coding-agent";
import {
    approvalHash,
    openPlanStore,
    planRevision,
    PlanInUse,
    PlanReviewConflict,
    type PlanStore,
    type PlanWriter,
} from "@runwield/plan-store";
import type { EpicFindingDecision, PlanDeviation } from "@runwield/plan-lifecycle";
import { projects } from "@runwield/projects";
import { toolRegistry } from "@runwield/tools";
import { openEpicFindings } from "@runwield/workflow/epic-integration";
import type { ActiveExecutionWorkflow, TriageMeta } from "@runwield/workflow/state";
import type { HostedSession } from "../hosted-session.ts";
import { requestHostedSessionInteraction, supportsHostedSessionInteraction } from "../interaction-broker.ts";
import { RuntimeInteractionOutcomes, RuntimeInteractionTypes } from "../interactions.ts";
import { acceptedTakeover, planTakeoverRequest, withReviewWriter } from "../plan-review.ts";

const planDeviation = toolRegistry.get("record_plan_deviation");
const { definition } = planDeviation;

type PlanDeviationDetails =
    | {
          decision: "inactive";
          reason: "plan_execution_inactive" | "missing_execution_context" | "parent_epic_unavailable";
      }
    | { decision: "canceled"; reason: "deviation_confirmation_canceled" }
    | { decision: "unsupported"; reason: "plan_deviation_confirmation_unavailable" }
    | { decision: "stale"; reason: "plan_revision_changed" | "execution_context_changed" | "requirement_not_unique" }
    | {
          decision: "stale";
          reason: "finding_not_open";
          openFindings: Array<Pick<EpicFindingDecision, "findingId" | "title">>;
      }
    | {
          decision: "recorded";
          entry?: PlanDeviation;
          epicName?: string;
          findingDecisions?: EpicFindingDecision[];
          alreadyCommitted: boolean;
      };

type PlanDeviationResult = AgentToolResult<PlanDeviationDetails> & { terminate: boolean };

interface PlanDeviationToolOptions {
    hostedSession: HostedSession;
    triageMeta?: TriageMeta;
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

async function readCurrentPlan(plans: PlanStore["plans"], id: string) {
    try {
        const plan = await plans.readSavedById(id);
        return plan.archived ? undefined : plan;
    } catch (error) {
        if (error instanceof Error && error.message === `Document not found: ${id}`) return;
        throw error;
    }
}

function sameExecution(previous: ActiveExecutionWorkflow, latest: ActiveExecutionWorkflow | null) {
    return (
        active(latest) &&
        latest.triageMeta.planId === previous.triageMeta.planId &&
        latest.executionId === previous.executionId &&
        latest.executionCwd === previous.executionCwd &&
        latest.writer?.token === previous.writer?.token
    );
}

export function createPlanDeviationTool({ hostedSession, triageMeta }: PlanDeviationToolOptions) {
    return defineTool<typeof definition.parameters, PlanDeviationDetails>({
        ...definition,
        async execute(toolCallId, params, signal): Promise<PlanDeviationResult> {
            const {
                target,
                supersededRequirement,
                replacementRequirement,
                reason,
                findingDecisions = [],
            } = planDeviation.prepare(params);
            const observedWorkflow = hostedSession.getActiveExecutionWorkflow();
            const workflow = active(observedWorkflow) ? observedWorkflow : undefined;
            const epicTarget = target === "epic";
            if (!epicTarget && !workflow)
                return deviationResult(
                    'Plan Deviation recording requires an active execution. To edit a draft, use write_plan. To change the parent Epic, use target: "epic".',
                    { decision: "inactive", reason: "plan_execution_inactive" },
                );
            const inactiveEpic = () =>
                deviationResult("The current Plan has no saved parent Epic.", {
                    decision: "inactive",
                    reason: "parent_epic_unavailable",
                });
            const planId = workflow ? workflow.triageMeta.planId : triageMeta?.planId;
            const project = workflow?.project ?? projects.inspect(workflow?.projectRoot || hostedSession.cwd);
            if (!planId || !project)
                return epicTarget
                    ? inactiveEpic()
                    : deviationResult(
                          "The execution Plan is unavailable.",
                          { decision: "inactive", reason: "missing_execution_context" },
                          true,
                      );

            const { plans } = openPlanStore(project);
            const currentPlan = epicTarget ? await readCurrentPlan(plans, planId) : undefined;
            const epic = currentPlan?.parentId ? await readCurrentPlan(plans, currentPlan.parentId) : undefined;
            if (epicTarget && epic?.type !== "epic") return inactiveEpic();
            const targetId = epic?.id ?? planId;
            const capability = hostedSession.getManagedOperationCapability();
            const request = (prompt: Parameters<typeof requestHostedSessionInteraction>[1]) =>
                requestHostedSessionInteraction(hostedSession, prompt, signal, capability);
            const confirmTakeover = async (name: string, owner: string) => {
                const prompt = planTakeoverRequest(name, owner);
                return acceptedTakeover(prompt, await request(prompt));
            };
            const revisionChanged = () =>
                deviationResult(
                    `The ${epicTarget ? "Epic" : "Plan"} changed during confirmation. Read the current text before making a new request.`,
                    { decision: "stale", reason: "plan_revision_changed" },
                );
            const unsupported = () => {
                if (workflow?.collaborationStyle === "pair")
                    hostedSession.setActiveExecutionWorkflow({ ...workflow, pairPauseReason: "canceled" });
                return deviationResult(
                    "This Session cannot confirm a Plan Deviation. Pause the work.",
                    { decision: "unsupported", reason: "plan_deviation_confirmation_unavailable" },
                    true,
                );
            };
            const executionChanged = () =>
                deviationResult("The active execution changed. Ask the user to confirm the change again.", {
                    decision: "stale",
                    reason: "execution_context_changed",
                });

            const confirmAndSave = async (planWriter?: PlanWriter) => {
                const current = await plans.review(targetId);
                if (!epicTarget && workflow?.executionId && current.plan.state.executionId !== workflow.executionId)
                    return deviationResult(
                        "The Plan is now running in a different execution.",
                        { decision: "stale", reason: "execution_context_changed" },
                        true,
                    );
                const { body, state } = current.plan;
                if (current.changed) {
                    return deviationResult(
                        "The saved Plan differs from the approved Plan. Review the saved changes before proposing a replacement.",
                        { decision: "stale", reason: "plan_revision_changed" },
                        true,
                    );
                }

                const open = findingDecisions.length ? openEpicFindings(current.plan) : [];
                const pendingFindings: Omit<EpicFindingDecision, "decidedAt">[] = [];
                const savedFindings: EpicFindingDecision[] = [];
                for (const input of findingDecisions) {
                    const item = open.find(({ id }) => id === input.findingId);
                    if (item) {
                        pendingFindings.push({ ...input, title: item.title });
                        continue;
                    }
                    const saved = state.findingDecisions.find(
                        (decision) =>
                            decision.findingId === input.findingId &&
                            decision.decision === input.decision &&
                            decision.reason === input.reason,
                    );
                    if (!saved) {
                        const openFindings = open.map(({ id, title }) => ({ findingId: id, title }));
                        const listing = openFindings
                            .map(({ findingId, title }) => `${findingId} — ${title}`)
                            .join("\n");
                        return deviationResult(
                            `Finding ${input.findingId} is not open. Open Epic findings:\n${listing || "(none)"}`,
                            { decision: "stale", reason: "finding_not_open", openFindings },
                        );
                    }
                    savedFindings.push(saved);
                }

                let existing: PlanDeviation | undefined;
                let proposed:
                    | { body: string; supersededRequirement: string; replacementRequirement: string; reason: string }
                    | undefined;
                if (supersededRequirement && replacementRequirement) {
                    const changeReason =
                        reason || `Replace "${supersededRequirement}" with "${replacementRequirement}".`;
                    const match = findRequirement(body, supersededRequirement);
                    if (body.includes(replacementRequirement)) {
                        existing = [...state.deviations].reverse().find((entry) => {
                            if (entry.reason !== changeReason) return false;
                            if (
                                entry.supersededRequirement &&
                                entry.replacementRequirement === replacementRequirement
                            ) {
                                const sameQuote =
                                    findRequirement(entry.supersededRequirement, supersededRequirement)?.text ===
                                    entry.supersededRequirement;
                                return sameQuote && (entry.acceptedHash === current.hash || (epicTarget && !match));
                            }
                            return (
                                !epicTarget &&
                                !entry.supersededRequirement &&
                                !body.includes(supersededRequirement) &&
                                entry.acceptedHash === current.hash
                            );
                        });
                    }
                    if (!existing) {
                        if (!match) {
                            return deviationResult(
                                "The quoted requirement does not identify one unique passage. Copy one exact passage from the saved Plan below and retry.\n\n" +
                                    body,
                                { decision: "stale", reason: "requirement_not_unique" },
                            );
                        }
                        const changed =
                            body.slice(0, match.position) +
                            replacementRequirement +
                            body.slice(match.position + match.text.length);
                        if (approvalHash(changed) === current.hash) {
                            return deviationResult("The replacement leaves the approved Plan unchanged.", {
                                decision: "canceled",
                                reason: "deviation_confirmation_canceled",
                            });
                        }
                        proposed = {
                            body: changed,
                            supersededRequirement: match.text,
                            replacementRequirement,
                            reason: changeReason,
                        };
                    }
                }
                if (!proposed && !pendingFindings.length) {
                    return deviationResult("This Plan Deviation was already recorded.", {
                        decision: "recorded",
                        ...(existing && { entry: existing }),
                        ...(epicTarget && { epicName: current.plan.name }),
                        ...(savedFindings.length && { findingDecisions: savedFindings }),
                        alreadyCommitted: true,
                    });
                }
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
                        epicTarget
                            ? `Confirm the Plan Deviation for Epic ${current.plan.name}.`
                            : "Confirm the change to the approved Plan.",
                        proposed ? `Superseded requirement: ${proposed.supersededRequirement}` : "",
                        proposed ? `Replacement requirement: ${proposed.replacementRequirement}` : "",
                        proposed && reason ? `Reason: ${reason}` : "",
                        existing
                            ? `Replacement already recorded: ${existing.supersededRequirement} → ${existing.replacementRequirement}`
                            : "",
                        ...[...savedFindings, ...pendingFindings].map(
                            (finding) =>
                                `${finding.findingId} — ${finding.title}: ${finding.decision === "deferred" ? "Defer" : "Won't fix"}. ${finding.reason}`,
                        ),
                    ]
                        .filter(Boolean)
                        .join("\n\n"),
                    options: [
                        { value: "confirm", label: "Confirm Plan Deviation" },
                        { value: "cancel", label: "Keep the approved Plan" },
                    ],
                    toolCallId,
                    _meta: {
                        planId: targetId,
                        planName: current.plan.name,
                        expectedRevision: current.hash,
                        supersededRequirement: proposed?.supersededRequirement,
                        replacementRequirement: proposed?.replacementRequirement,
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
                    return deviationResult(
                        epicTarget
                            ? "No changes were recorded on the Epic."
                            : "The original requirement still applies.",
                        {
                            decision: "canceled",
                            reason: "deviation_confirmation_canceled",
                        },
                    );
                }

                const recheck = async () => {
                    const latestWorkflow = hostedSession.getActiveExecutionWorkflow();
                    if (workflow ? !sameExecution(workflow, latestWorkflow) : active(latestWorkflow))
                        return executionChanged();
                    if (epicTarget && (await readCurrentPlan(plans, planId))?.parentId !== targetId)
                        return revisionChanged();
                    const latest = epicTarget ? await readCurrentPlan(plans, targetId) : await plans.getById(targetId);
                    if (
                        !latest ||
                        (epicTarget
                            ? planRevision(latest) !== planRevision(current.plan)
                            : latest.body !== body ||
                              latest.state.executionId !== state.executionId ||
                              latest.state.approvedHash !== state.approvedHash)
                    )
                        return revisionChanged();
                    return latest;
                };
                if (epicTarget) {
                    const checked = await recheck();
                    if ("details" in checked) return checked;
                }

                const save = async (writer: PlanWriter) => {
                    // The owner may have waited to take over the Epic after confirming the change.
                    let latest = await recheck();
                    if ("details" in latest) return latest;
                    capability?.assertLive();
                    signal?.throwIfAborted();
                    let entry = existing;
                    if (proposed) {
                        const { body, reason, ...replacement } = proposed;
                        latest = await plans.saveConfirmedDeviation(
                            writer,
                            planRevision(latest),
                            body,
                            reason,
                            replacement,
                        );
                        entry = latest.state.deviations.at(-1);
                        if (!entry) throw new Error("The accepted Plan Deviation is missing.");
                    }
                    if (pendingFindings.length) {
                        capability?.assertLive();
                        signal?.throwIfAborted();
                        const decidedAt = new Date().toISOString();
                        const decisions = pendingFindings.map((finding) => ({ ...finding, decidedAt }));
                        await plans.saveFindingDecisions(writer, planRevision(latest), decisions);
                        savedFindings.push(...decisions);
                    }
                    return deviationResult(
                        epicTarget
                            ? `Plan Deviation recorded on Epic ${current.plan.name}.`
                            : "Plan Deviation recorded. Continue with the confirmed replacement.",
                        {
                            decision: "recorded",
                            ...(entry && { entry }),
                            ...(epicTarget && { epicName: current.plan.name }),
                            ...(savedFindings.length && { findingDecisions: savedFindings }),
                            alreadyCommitted: false,
                        },
                    );
                };
                return planWriter
                    ? save(planWriter)
                    : withReviewWriter(plans, current.plan, "Plan Deviation", confirmTakeover, save);
            };

            try {
                if (epicTarget) return await confirmAndSave();
                if (workflow?.writer?.id === targetId) return await confirmAndSave(workflow.writer);
                const plan = await plans.getById(targetId);
                return await withReviewWriter(plans, plan, "Plan Deviation", confirmTakeover, confirmAndSave);
            } catch (error) {
                if (error instanceof PlanReviewConflict) return revisionChanged();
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
