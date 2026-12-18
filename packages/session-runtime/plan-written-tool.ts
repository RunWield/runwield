import { createHash } from "node:crypto";
import { defineTool, type AgentToolResult } from "@earendil-works/pi-coding-agent";
import { openPlanStore, PlanInUse, type Plan, type PlanStore, type PlanWriter } from "@runwield/plan-store";
import { projects } from "@runwield/projects";
import { toolRegistry, type PlanWrittenExecutionPolicy } from "@runwield/tools";
import type { PlanWrittenEventPayload } from "@runwield/workflow/events";
import { initialPlanSettings, type TriageMeta } from "@runwield/workflow/state";
import { emitSystemStatus } from "./event-publication.ts";
import { requestHostedSessionInteraction } from "./interaction-broker.ts";
import { RuntimeInteractionTypes } from "./interactions.ts";
import {
    acceptedTakeover,
    buildPlanConversationRequest,
    capturePlanReview,
    decodePlanReview,
    planTakeoverRequest,
    planTriage,
    reviewFeedback,
    reviewAnswerReference,
    reviewRequest,
    ReviewChanged,
    saveReviewDecision,
    sequenceChildren,
    withReviewWriter,
    withSequenceWriters,
    type ReviewImage,
} from "./plan-review.ts";
import { requestPlanReviewRetryConfirmation, requestRecoverablePlanReview } from "./plan-review-recovery.ts";
import { claimPlanningCheckout, planningCheckoutTarget } from "./planning-checkout.ts";
import { rememberPlannedVerificationCommand } from "./plan-written-tool/planned-verification-command.ts";
import { approvedPlanOutcome, publishSequenceReviewHandoff } from "./plan-written-tool/sequence-review-handoff.ts";
import type { NativePlanSubmissionSession } from "./plan-written-tool/session.ts";

export {
    recoverSequencePlanningOutcome,
    publishSequenceReviewHandoff,
} from "./plan-written-tool/sequence-review-handoff.ts";

const planWritten = toolRegistry.get("plan_written");
type Plans = PlanStore["plans"];

interface ToolResultDetails extends PlanWrittenExecutionPolicy {
    planName?: string;
    planId?: string;
    outcome?: string;
    reason?: string;
    triageMeta?: TriageMeta;
    feedback?: string;
    imageCount?: number;
    reviewUrl?: string;
    planPath?: string;
    revision?: string;
    conversationTurn?: boolean;
    approved?: boolean;
    approvalAction?: string;
}

interface PlanWrittenOptions {
    /** The directory the Agent's tools use. Defaults to the Session's project root. */
    cwd?: string;
    triageMeta?: TriageMeta;
    agentName?: string;
    hostedSession?: NativePlanSubmissionSession;
    intent?: "submit" | "review";
}

export type PlanWrittenToolResult = AgentToolResult<ToolResultDetails | null> & { terminate?: boolean };

function textResult(
    text: string,
    details: ToolResultDetails | null = null,
    terminate = false,
    images: ReviewImage[] = [],
): PlanWrittenToolResult {
    return {
        content: [
            { type: "text", text },
            ...images.map(({ base64, mimeType }) => ({ type: "image" as const, data: base64, mimeType })),
        ],
        details,
        ...(terminate && { terminate }),
    };
}

const exactRevision = (body: string) => createHash("sha256").update(body).digest("hex");

async function orderedChildren(
    plans: Plans,
    parent: Plan,
    specified: readonly { planName: string }[],
): Promise<Plan[]> {
    const entries = (await plans.list()).filter(({ parentId }) => parentId === parent.id);
    const listed = specified.map(({ planName }) => {
        const entry = entries.find(({ id, name }) => id === planName || name === planName);
        if (!entry) throw new Error(`"${planName}" is not a child of "${parent.name}".`);
        return entry.id;
    });
    if (listed.length !== entries.length || new Set(listed).size !== entries.length)
        throw new Error("List every Sequence child exactly once.");
    return Promise.all(listed.map((id) => plans.get(id)));
}

async function saveSequenceOrder(plans: Plans, children: Plan[], writers: ReadonlyMap<string, PlanWriter>) {
    const positions = new Map(children.map(({ id }, index) => [id, index]));
    for (const [index, child] of children.entries()) {
        if (child.dependencies.some((id) => (positions.get(id) ?? -1) >= index))
            throw new Error(`"${child.name}" depends on a child listed after it. Put its prerequisites first.`);
    }
    for (const [index, child] of children.entries()) {
        const previous = children[index - 1];
        if (previous && !child.dependencies.includes(previous.id)) {
            await plans.write(
                {
                    id: child.id,
                    body: child.body,
                    expectedBody: child.body,
                    dependencies: [...child.dependencies, previous.id],
                },
                writers.get(child.id),
            );
        }
    }
}

export function createPlanWrittenTool({
    cwd: toolCwd,
    triageMeta,
    agentName = "planner",
    hostedSession,
    intent = "submit",
}: PlanWrittenOptions = {}) {
    if (!hostedSession) throw new Error("createPlanWrittenTool: hostedSession is required");
    const cwd = toolCwd ?? hostedSession.cwd;
    return defineTool<typeof planWritten.definition.parameters, ToolResultDetails | null>({
        ...planWritten.definition,
        async execute(toolCallId, params, signal, onUpdate) {
            const name = planWritten.normalizeName(params.planName);
            if (!name) return textResult("Give the Plan a name or stable ID.");
            const capability = hostedSession.getManagedOperationCapability();
            capability?.assertLive();
            const stopSignal = hostedSession.operationStopSignal;
            const request = async (
                interaction: Parameters<typeof requestHostedSessionInteraction>[1],
            ): ReturnType<typeof requestHostedSessionInteraction> => {
                if (stopSignal.aborted) return { outcome: "canceled" };
                return await requestHostedSessionInteraction(hostedSession, interaction, signal, capability);
            };
            const confirm = async (planName: string, owner: string) => {
                const prompt = planTakeoverRequest(planName, owner);
                return acceptedTakeover(prompt, await request(prompt));
            };
            const project = params.contextMarkdown === undefined ? projects.inspect(cwd) : await projects.open(cwd);
            if (!project) return textResult("Open a saved Project before reviewing a Plan.");
            const identity = hostedSession.getManagedMetadata();
            if (identity && identity.projectId !== project.id)
                throw new Error("The Session belongs to a different Project.");
            const { plans } = openPlanStore(project);
            const parent = params.parentPlan ? await plans.get(params.parentPlan) : undefined;
            const context = hostedSession.getWorkflowContext();
            const ref = context?.planName === name && context.planId ? context.planId : name;
            const entries = await plans.list();
            const entry =
                entries.find(({ id }) => id === ref) ??
                (parent
                    ? entries.find(({ name: candidate, parentId }) => candidate === ref && parentId === parent.id)
                    : entries.find(({ name: candidate }) => candidate === ref));
            let saved = entry ? await plans.get(ref === entry.id || parent ? entry.id : ref) : undefined;
            if (context?.planId === ref && !saved) return textResult(`Plan "${name}" no longer exists.`);

            if (params.readForRevision) {
                if (!saved) return textResult(`Plan "${name}" was not found.`);
                const revision = exactRevision(saved.body);
                return textResult(
                    `Plan name: ${saved.name}\nPlan ID: ${saved.id}\nexpectedRevision: ${revision}\n\n${saved.body}`,
                    {
                        planId: saved.id,
                        planName: saved.name,
                        revision,
                    },
                );
            }
            if (params.expectedRevision && params.contextMarkdown === undefined)
                return textResult("An expected revision requires replacement Markdown.");
            if (params.validationMarkdown !== undefined && params.contextMarkdown === undefined)
                return textResult("Include the Plan body when adding verification instructions.");
            const body =
                params.contextMarkdown === undefined
                    ? undefined
                    : [params.contextMarkdown.trim(), params.validationMarkdown?.trim()].filter(Boolean).join("\n\n");
            if (body === "") return textResult("Write a nonempty Plan body.");
            if (params.expectedRevision && !saved) return textResult(`Plan "${name}" was not found.`);
            if (saved && body !== undefined && !params.expectedRevision)
                return textResult(
                    `Call plan_written with planName "${saved.id}" and readForRevision true before replacing the saved Plan.`,
                );
            const dependencies =
                params.dependencies &&
                (await Promise.all(params.dependencies.map(async (dependency) => (await plans.get(dependency)).id)));
            if (!saved) {
                if (body === undefined)
                    return textResult(`Plan "${name}" was not found. Write or import the Plan before review.`);
                const settings = {
                    ...triageMeta,
                    ...params.definition,
                    ...planWritten.executionPolicyOverrides(params),
                    targetBranch:
                        params.targetBranch ??
                        (parent
                            ? undefined
                            : (triageMeta?.targetBranch ?? (await planningCheckoutTarget(project, cwd)))),
                    order: params.order,
                };
                const initialSettings = initialPlanSettings(settings);
                saved = await plans.createPlanningDraft(
                    {
                        name,
                        body,
                        type: params.planType,
                        parentId: parent?.id,
                        dependencies,
                        initialSettings,
                    },
                    cwd,
                );
            }

            const selected = saved;
            const writerOwner = `${agentName} Session ${identity?.runwieldSessionId || "review"}`;
            try {
                const review = async (writer: PlanWriter) => {
                    signal?.throwIfAborted();
                    capability?.assertLive();
                    let plan = await plans.checkWriter(writer);
                    if (plan.state.status === "draft") await claimPlanningCheckout(project, cwd, plan.id);
                    if (params.expectedRevision && body !== undefined) {
                        if (exactRevision(plan.body) !== params.expectedRevision)
                            return textResult("The saved Plan changed. Read the latest revision before replacing it.");
                        plan = await plans.write(
                            {
                                id: plan.id,
                                body,
                                expectedBody: plan.body,
                                dependencies,
                                review: true,
                            },
                            writer,
                        );
                    }
                    if (params.plans && plan.type !== "sequence")
                        return textResult("Submit a list of child Plans only when reviewing a Sequence.");
                    const children = params.plans
                        ? await orderedChildren(plans, plan, params.plans)
                        : await sequenceChildren(plans, plan);
                    if (plan.type === "sequence" && !children.length)
                        return textResult(`Write the child Plans before reviewing "${plan.name}".`);
                    return withSequenceWriters(plans, children, writer, writerOwner, confirm, async (writers) => {
                        capability?.assertLive();
                        signal?.throwIfAborted();
                        if (params.plans) await saveSequenceOrder(plans, children, writers);

                        for (const document of [plan, ...children]) {
                            try {
                                hostedSession.recordPlanAssociation({
                                    planId: document.id,
                                    planName: document.name,
                                    purpose: intent === "review" ? "review" : "planning",
                                });
                            } catch (error) {
                                emitSystemStatus(
                                    hostedSession,
                                    `Could not link "${document.name}" to this Session. ${error instanceof Error ? error.message : String(error)}`,
                                    {
                                        header: "RunWield",
                                        level: "warning",
                                    },
                                );
                            }
                        }
                        const meta = planTriage(plan, triageMeta);
                        hostedSession.setWorkflowPlanName(plan.name);
                        hostedSession.setWorkflowExecutionContext({ planName: plan.name, triageMeta: meta });
                        capability?.assertLive();
                        if (params.verificationCommand)
                            await rememberPlannedVerificationCommand(project.root, params.verificationCommand);
                        const details = {
                            planName: plan.name,
                            planId: plan.id,
                            triageMeta: meta,
                            planPath: `plan:${plan.id}`,
                        };
                        let outcome: PlanWrittenEventPayload;
                        let approved: boolean | undefined;
                        let conversationTurn = false;
                        let approvalAction: string | undefined;
                        let text: string;

                        while (true) {
                            let snapshot = await capturePlanReview(plans, plan.id, project);
                            const reviewed = await requestRecoverablePlanReview({
                                requestReview: async () => {
                                    snapshot = await capturePlanReview(plans, plan.id, project);
                                    const review = reviewRequest(snapshot, agentName, project.root, meta);
                                    return decodePlanReview(
                                        await request({
                                            type: RuntimeInteractionTypes.PLAN_REVIEW,
                                            prompt: `Review plan "${plan.name}"`,
                                            _meta: {
                                                ...review,
                                                refreshPlanReview: async () =>
                                                    reviewRequest(
                                                        await capturePlanReview(plans, plan.id, project),
                                                        agentName,
                                                        project.root,
                                                        meta,
                                                    ),
                                                onSurfaceReady: (surface) => {
                                                    const reviewUrl =
                                                        typeof surface === "string" ? surface : surface.url;
                                                    onUpdate?.(
                                                        textResult(`Waiting for review of "${plan.name}".`, {
                                                            ...details,
                                                            reviewUrl,
                                                        }),
                                                    );
                                                },
                                            },
                                        }),
                                    );
                                },
                                requestRetry: (round) =>
                                    requestPlanReviewRetryConfirmation(
                                        hostedSession,
                                        (_host, prompt) => request(prompt),
                                        round,
                                    ),
                            });
                            if (reviewed.kind === "complete") {
                                outcome = { outcome: "canceled", planName: plan.name, triageMeta: meta };
                                text = reviewed.message;
                                break;
                            }
                            const answer = reviewed.response;
                            const feedback = reviewFeedback(answer);
                            approved = answer.approved;
                            conversationTurn = answer.conversationTurn === true;
                            approvalAction = answer.approvalAction;
                            if (answer.remoteReview && answer.approved === undefined && !feedback) {
                                return textResult(
                                    `Review for "${plan.name}" is waiting for a remote decision.`,
                                    details,
                                );
                            }
                            capability?.assertLive();
                            signal?.throwIfAborted();
                            try {
                                if (
                                    answer.documentRevision &&
                                    answer.documentRevision !== snapshot.version.documentRevision
                                ) {
                                    const current = await capturePlanReview(plans, plan.id, project);
                                    if (current.version.documentRevision === answer.documentRevision)
                                        snapshot = current;
                                }
                                if (conversationTurn) {
                                    if (
                                        answer.plan !== undefined ||
                                        answer.sequenceDecision?.documents?.some(({ plan }) => plan !== undefined)
                                    ) {
                                        await saveReviewDecision(
                                            plans,
                                            snapshot,
                                            { ...answer, approved: undefined },
                                            writers,
                                        );
                                    }
                                    outcome = {
                                        outcome: "conversation",
                                        planName: plan.name,
                                        triageMeta: meta,
                                        feedback,
                                        images: answer.images,
                                    };
                                    text = buildPlanConversationRequest({ planName: plan.name, feedback });
                                    break;
                                }
                                const accepted = await saveReviewDecision(plans, snapshot, answer, writers);
                                if (approved) {
                                    if (!answer.committedPlanReview) {
                                        capability?.recordLastPlanReview?.({
                                            planId: accepted.id,
                                            planName: accepted.name,
                                            planningAgentName: agentName,
                                            submission: reviewAnswerReference(snapshot, answer),
                                            ...(hostedSession.localInputSurface === "workspace" && {
                                                workspaceSubmission: true,
                                            }),
                                        });
                                    }
                                    outcome = await approvedPlanOutcome(
                                        project.root,
                                        plans,
                                        accepted,
                                        answer,
                                        snapshot.version.operationId,
                                        triageMeta,
                                    );
                                    text =
                                        outcome.outcome === "approved_execute"
                                            ? `Plan "${outcome.planName}" approved for execution.`
                                            : outcome.outcome === "approved_decompose"
                                              ? `Plan "${accepted.name}" approved for decomposition.`
                                              : outcome.outcome === "repair_required"
                                                ? outcome.feedback || "Execution needs repair."
                                                : `Plan "${accepted.name}" approved and saved.`;
                                } else if (
                                    approved === false &&
                                    snapshot.documents.some((document) => document.changed)
                                ) {
                                    outcome = {
                                        outcome: "canceled",
                                        planName: accepted.name,
                                        triageMeta: planTriage(accepted),
                                    };
                                    text = `Changes to Plan "${accepted.name}" were declined.`;
                                } else {
                                    outcome = {
                                        outcome: "feedback",
                                        planName: plan.name,
                                        triageMeta: planTriage(accepted),
                                        feedback,
                                        images: answer.images,
                                    };
                                    text = feedback
                                        ? `Revise "${plan.name}" using this feedback, then call plan_written again.\n\n${feedback}`
                                        : `Plan "${plan.name}" was not approved.`;
                                }
                                break;
                            } catch (error) {
                                if (!(error instanceof ReviewChanged)) throw error;
                                emitSystemStatus(hostedSession, error.message, { header: "RunWield" });
                            }
                        }

                        const handoffError = publishSequenceReviewHandoff(hostedSession, toolCallId, outcome);
                        if (handoffError) return textResult(handoffError, { ...details, outcome: "repair_required" });
                        return textResult(
                            text,
                            {
                                ...details,
                                outcome: outcome.outcome,
                                feedback: outcome.feedback,
                                triageMeta: outcome.triageMeta,
                                approved,
                                conversationTurn,
                                approvalAction,
                                imageCount: outcome.images?.length,
                            },
                            ["approved_execute", "approved_decompose", "saved", "canceled"].includes(outcome.outcome),
                            outcome.images,
                        );
                    });
                };
                const retained = hostedSession.getPlanningWriter?.(project.id, selected.id);
                if (!retained) {
                    return await withReviewWriter(plans, selected, writerOwner, confirm, async (writer, retain) => {
                        const result = await review(writer);
                        if (result.details?.outcome === "feedback" || result.details?.outcome === "conversation")
                            await hostedSession.keepDraftOpen(project, { projectId: project.id, writer, retain });
                        return result;
                    });
                }
                const result = await review(retained);
                if (result.terminate) await hostedSession.leaveDraft?.();
                return result;
            } catch (error) {
                if (error instanceof PlanInUse)
                    return textResult(error.message, { planName: selected.name, outcome: "canceled" });
                throw error;
            }
        },
    });
}
