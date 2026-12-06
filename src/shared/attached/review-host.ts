import { planReviewDocumentRevision } from "@runwield/plans/retained-plan-review";
import { checkoutPlanAccess } from "@runwield/plans/checkout-access";

/** Process-local browser hosting; the coordinator owns every durable review decision. */
import { type BrowserPort, SYSTEM_BROWSER_PORT } from "../browser-port.ts";
import type { ReviewSurface } from "../../ui/review/review-launcher.ts";
import type { ReviewConversation, ReviewConversationEvent } from "@runwield/session-runtime/interactions";
import type { ReviewDecision } from "../../ui/workspace/routes/api/review-handlers.ts";
import { readStatus, applyAttachedReviewDecision, openAttachedReviewRound } from "./coordinator.ts";
import type { AttachedReviewPayloadBasis } from "./coordinator.ts";
import { loadAttachedWorkflowRecord, locateAttachedWorkflows } from "./record-store.ts";
import type { AttachedChatReply, AttachedWorkflowView } from "./operations.ts";
import { ATTACHED_HOSTS, type AttachedHostId } from "./hosts.ts";

export interface HostedAttachedReview {
    url: string;
    round: number;
    guidance: string;
}

interface TransientAttachedReply {
    events: ReviewConversationEvent[];
    revision: number;
    delivered: boolean;
}

interface HostedRound {
    hostId: AttachedHostId;
    type: "plan" | "code";
    stale?: boolean;
    actionId: string;
    review: HostedAttachedReview;
    surface: ReviewSurface<ReviewDecision>;
    conversation: ReviewConversation;
    transientReply?: TransientAttachedReply;
}

const hosted = new Map<string, HostedRound>();
const opening = new Map<string, Promise<HostedAttachedReview | null>>();
const detachedStops = new Set<Promise<void>>();

/** A request on the retiring surface must finish before its graceful shutdown can finish. */
function stopDetached(surface: ReviewSurface<ReviewDecision>): void {
    const stopped = Promise.resolve()
        .then(() => surface.stop())
        .catch(() => {
            // The surface reports shutdown errors through its output channel.
        })
        .finally(() => detachedStops.delete(stopped));
    detachedStops.add(stopped);
}

/** This object belongs to the browser host, never to a serialized validation interaction. */
async function conversationFor(
    projectRoot: string,
    workflow: AttachedWorkflowView,
    type: "plan" | "code",
    browser: BrowserPort,
    hostId: AttachedHostId,
): Promise<ReviewConversation> {
    const host = ATTACHED_HOSTS[hostId];
    const prior = hosted.get(workflow.workflowId);
    const conversation: ReviewConversation =
        prior?.type === type
            ? prior.conversation
            : {
                  id: `attached-${type}:${workflow.workflowId}`,
                  agentLabel: host.agentLabel,
                  revision: 0,
                  events: [],
                  turns: [],
              };
    let sourceRevision = 0;
    const sourceKey =
        type === "plan"
            ? workflow.review?.actionId
            : workflow.nextAction.kind === "code_review"
              ? workflow.nextAction.actionId
              : undefined;
    conversation.completed = false;
    conversation.events = [];
    const sync = async () => {
        const loaded = await loadAttachedWorkflowRecord(locateAttachedWorkflows(projectRoot), workflow.workflowId);
        const record = loaded.status === "found" ? loaded.record : null;
        const key = type === "plan" ? record?.review?.actionId : record?.validation?.actionId;
        const chat = type === "plan" ? record?.review?.chat : record?.validation?.chat;
        conversation.turns =
            key === sourceKey
                ? (chat?.turns ?? []).map(({ turnId, message, reply }) => ({ turnId, message, reply }))
                : [];
        conversation.pending =
            conversation.turns.some((turn) => turn.reply === undefined) ||
            (type === "plan"
                ? record?.review?.status === "revising"
                : record?.state === "validating" &&
                  (Boolean(record.validation?.resume) || record.validation?.request?.kind !== "decision"));
        // Round closure purges text. A revision after a change is signaled only when the revised artifact is ready.
        if (key === sourceKey) {
            const revision = chat?.revision ?? sourceRevision;
            conversation.revision += Math.max(0, revision - sourceRevision);
            sourceRevision = revision;
            conversation.events = (chat?.turns ?? []).flatMap((turn) =>
                turn.reply === undefined
                    ? []
                    : [
                          {
                              type: "assistant_text_delta" as const,
                              delta: turn.reply,
                              messageId: turn.turnId,
                              agentName: host.agentLabel,
                          },
                      ],
            );
        } else {
            conversation.events = [];
        }
        const live = hosted.get(workflow.workflowId);
        if (live?.transientReply) {
            if (live.transientReply.delivered) {
                delete live.transientReply;
            } else {
                conversation.events = live.transientReply.events;
                if (conversation.revision > live.transientReply.revision) live.transientReply.delivered = true;
            }
        }
    };
    await sync();
    conversation.refresh = async () => {
        const status = await readStatus({ projectRoot, workflowId: workflow.workflowId });
        if (!status.ok) return;
        const action = status.workflow.nextAction;
        const key =
            action.kind === "review"
                ? status.workflow.review?.actionId
                : action.kind === "code_review"
                  ? action.actionId
                  : undefined;
        if (key && key !== sourceKey) {
            await ensureReviewHosted(projectRoot, status.workflow, browser, undefined, hostId);
            return;
        }
        await sync();
        if (status.workflow.state === "closed" || status.workflow.state === "plan_ready") {
            if (!conversation.completed) conversation.revision += 1;
            conversation.completed = true;
            conversation.pending = false;
            conversation.turns = [];
            conversation.events = [];
        }
    };
    return conversation;
}

/** Hosting and restoring never infer a user decision from the lifetime of a process. */
export async function ensureReviewHosted(
    projectRoot: string,
    workflow: AttachedWorkflowView,
    browser: BrowserPort = SYSTEM_BROWSER_PORT,
    reply?: AttachedChatReply,
    hostId: AttachedHostId = "claude-code",
): Promise<HostedAttachedReview | null> {
    if (workflow.plan && !checkoutPlanAccess.capture())
        return await checkoutPlanAccess.withWorkflow(projectRoot, workflow.plan.planName, () =>
            ensureReviewHostedInScope(projectRoot, workflow, browser, reply, hostId),
        );
    return await ensureReviewHostedInScope(projectRoot, workflow, browser, reply, hostId);
}

async function ensureReviewHostedInScope(
    projectRoot: string,
    workflow: AttachedWorkflowView,
    browser: BrowserPort,
    reply: AttachedChatReply | undefined,
    hostId: AttachedHostId,
): Promise<HostedAttachedReview | null> {
    const host = ATTACHED_HOSTS[hostId];
    const previous = hosted.get(workflow.workflowId);
    if (previous && previous.hostId !== hostId) {
        hosted.delete(workflow.workflowId);
        await previous.surface.stop();
    }
    const live = hosted.get(workflow.workflowId);
    if (live && reply) {
        live.transientReply = {
            events: [
                ...live.conversation.events.map((event) => ({ ...event, delta: "" })),
                {
                    type: "assistant_text_delta",
                    delta: reply.text,
                    messageId: reply.turnId,
                    agentName: host.agentLabel,
                },
            ],
            revision: live.conversation.revision,
            delivered: false,
        };
    }
    if (workflow.nextAction.kind === "code_review")
        return await ensureCodeReviewHosted(projectRoot, workflow, browser, hostId);
    if (workflow.recovery || workflow.review?.status !== "pending") return null;
    const pending = opening.get(workflow.workflowId);
    if (pending) return await pending;
    const existing = hosted.get(workflow.workflowId);
    if (workflow.state === "awaiting_review" && existing?.actionId === workflow.review.actionId && !existing.stale) {
        return existing.review;
    }
    const task = (async () => {
        const opened = await openAttachedReviewRound(projectRoot, workflow.workflowId);
        if (opened.kind !== "opened") {
            hosted.delete(workflow.workflowId);
            // A reload can be inside this server; let its response finish before shutdown waits for it.
            if (existing) stopDetached(existing.surface);
            return null;
        }
        const basis = opened.basis;
        const conversation = await conversationFor(projectRoot, workflow, "plan", browser, hostId);
        const onDecision = (displayed: AttachedReviewPayloadBasis) => async (decision: ReviewDecision) => {
            try {
                await applyAttachedReviewDecision(projectRoot, workflow.workflowId, displayed, decision);
            } catch (error) {
                const live = hosted.get(workflow.workflowId);
                if (live?.actionId === displayed.review.actionId) live.stale = true;
                throw error;
            }
        };
        const { startPlanReviewSurface } = await import("../../ui/review/review-launcher.ts");
        const surface = await startPlanReviewSurface<ReviewDecision>({
            reviewConversation: conversation,
            cwd: basis.documentRoot,
            plan: basis.displayedMarkdown,
            planPath: basis.planPath,
            sequenceDocuments: basis.sequenceDocuments,
            documentRevision: planReviewDocumentRevision(basis.displayedVersion),
            agentLabel: host.agentLabel,
            surfaceId: workflow.workflowId,
            browser,
            refreshPlanReview: async () => {
                const current = await openAttachedReviewRound(projectRoot, workflow.workflowId);
                if (current.kind !== "opened" || current.basis.review.actionId !== basis.review.actionId) {
                    return new Response(
                        `The Plan advanced in Core. Return to ${host.displayName} for its current position.`,
                        { status: 409 },
                    );
                }
                const displayed = current.basis;
                const live = hosted.get(workflow.workflowId);
                if (live?.actionId === displayed.review.actionId) live.stale = false;
                return {
                    plan: displayed.displayedMarkdown,
                    planPath: displayed.planPath,
                    planRevision: displayed.displayedVersion.revision,
                    documentRevision: planReviewDocumentRevision(displayed.displayedVersion)!,
                    frontmatter: displayed.attrs,
                    sequenceDocuments: displayed.sequenceDocuments,
                    onDecision: onDecision(displayed),
                };
            },
            onDecision: onDecision(basis),
        });
        const review: HostedAttachedReview = {
            url: surface.url,
            round: basis.review.round,
            guidance: basis.sequenceDocuments
                ? `The browser Sequence review is open. Poll status for the decision. Approve for Later saves the group. Approve & Run authorizes only the first eligible child; call start_execution for plan_ready. After publication, report Core's next-child guidance and wait for separate authorization. To review a saved group again, use ${host.sequenceReviewEntrypoint} with its parent Plan ID.`
                : `The browser review is open. Poll status for the durable outcome. Follow Planner instructions after feedback or cancellation; on plan_ready call start_execution immediately and dispatch the host worker. On plan_saved, report Ready For Work, saved for later, and stop. When the user invokes ${host.implementEntrypoint}, start_execution accepts either plan_ready or plan_saved.`,
        };
        hosted.set(workflow.workflowId, {
            ...existing,
            hostId,
            type: "plan",
            stale: false,
            actionId: basis.review.actionId,
            review,
            surface,
            conversation,
        });
        return review;
    })();
    opening.set(workflow.workflowId, task);
    try {
        return await task;
    } finally {
        opening.delete(workflow.workflowId);
    }
}

/** Used when the host transport closes, as well as by acceptance checks. */
export async function stopHostedAttachedReviews(): Promise<void> {
    await Promise.allSettled(opening.values());
    await Promise.all(detachedStops);
    const surfaces = Array.from(hosted.values());
    hosted.clear();
    await Promise.all(surfaces.map(({ surface }) => surface.stop()));
}

async function ensureCodeReviewHosted(
    projectRoot: string,
    workflow: AttachedWorkflowView,
    browser: BrowserPort,
    hostId: AttachedHostId,
): Promise<HostedAttachedReview | null> {
    const host = ATTACHED_HOSTS[hostId];
    const action = workflow.nextAction;
    if (workflow.recovery || action.kind !== "code_review") return null;
    const existing = hosted.get(workflow.workflowId);
    if (existing?.actionId === action.actionId && !existing.stale) return existing.review;
    const pending = opening.get(workflow.workflowId);
    if (pending) return await pending;
    const task = (async () => {
        const meta = action.request.interaction._meta;
        const conversation = await conversationFor(projectRoot, workflow, "code", browser, hostId);
        const { startCodeReviewSurface } = await import("../../ui/review/review-launcher.ts");
        const surface = await startCodeReviewSurface<ReviewDecision>({
            reviewConversation: conversation,
            rawPatch: String(meta?.diffText || ""),
            gitRef: String(meta?.targetBranch || ""),
            agentCwd: String(meta?.executionCwd || ""),
            targetBranch: String(meta?.targetBranch || ""),
            planName: workflow.plan?.planName,
            planTitle: String(meta?.planTitle || ""),
            planContent: String(meta?.planContent || ""),
            agentLabel: host.agentLabel,
            agentTurnOwner: "host",
            browser,
            surfaceId: `attached-code:${workflow.workflowId}`,
            onDecision: async (decision) => {
                try {
                    const { applyAttachedCodeReviewDecision } = await import("./code-review-decision.ts");
                    return await applyAttachedCodeReviewDecision(
                        projectRoot,
                        workflow.workflowId,
                        action.actionId,
                        decision,
                    );
                } catch (error) {
                    const live = hosted.get(workflow.workflowId);
                    if (live) live.stale = true;
                    throw error;
                }
            },
        });
        const review = {
            url: surface.url,
            round: 1,
            guidance: `Code review is open. Poll status for feedback or approval. Closing ${host.agentLabel} leaves the workflow resumable.`,
        };
        if (existing?.type === "plan") stopDetached(existing.surface);
        hosted.set(workflow.workflowId, {
            ...existing,
            hostId,
            type: "code",
            stale: false,
            actionId: action.actionId,
            review,
            surface,
            conversation,
        });
        return review;
    })();
    opening.set(workflow.workflowId, task);
    try {
        return await task;
    } finally {
        opening.delete(workflow.workflowId);
    }
}
