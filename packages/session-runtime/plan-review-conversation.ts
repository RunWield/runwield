import type { TriageMeta } from "@runwield/workflow/state";

interface ReviewDocumentSource {
    attrs: TriageMeta;
    body: string;
}
import { RuntimeEventTypes, type HostedRuntimeEventObservation } from "./events.ts";
import type { ReviewConversation, ReviewConversationEvent } from "./interactions.ts";

function planningAgentLabel(agentName: string): string {
    return (
        agentName
            .trim()
            .split(/[-_\s]+/)
            .filter(Boolean)
            .map((part) => part[0]?.toUpperCase() + part.slice(1).toLowerCase())
            .join(" ") || "Planner"
    );
}

/** One session-owned conversation per container Plan identity, across review rounds. */
export class PlanReviewConversationOwner {
    private readonly conversations = new Map<string, SessionPlanReviewConversation>();
    private readonly reviewBases = new Map<string, ReviewDocumentSource>();

    getReviewBase(planId: string) {
        return this.reviewBases.get(planId);
    }

    rememberReviewBase(planId: string, base: ReviewDocumentSource): void {
        this.reviewBases.set(planId, base);
    }

    private activePlanId: string | null = null;
    private activeAgentName: string | null = null;
    private disposal?: Promise<void>;
    canceled = false;

    capture(event: HostedRuntimeEventObservation): void {
        if (
            !this.disposal &&
            this.activePlanId &&
            (event.type === RuntimeEventTypes.TERMINAL_ERROR ||
                (event.type === RuntimeEventTypes.SYSTEM_STATUS && "level" in event && event.level === "error")) &&
            (!event.agentName || event.agentName.toLowerCase() === this.activeAgentName) &&
            "message" in event &&
            typeof event.message === "string"
        ) {
            this.conversations.get(this.activePlanId)?.events.push({
                type: "assistant_text_delta",
                delta: `Agent error: ${event.message}`,
                messageId: event.messageId || crypto.randomUUID(),
                agentName: this.activeAgentName || event.agentName || "planner",
            });
            return;
        }
        if (
            this.disposal ||
            !this.activePlanId ||
            event.type !== RuntimeEventTypes.ASSISTANT_TEXT_DELTA ||
            typeof event.delta !== "string" ||
            typeof event.messageId !== "string" ||
            event.agentName?.toLowerCase() !== this.activeAgentName
        )
            return;
        const conversation = this.conversations.get(this.activePlanId);
        if (!conversation) return;
        conversation.events.push({
            type: "assistant_text_delta",
            delta: event.delta,
            messageId: event.messageId,
            agentName: event.agentName,
        });
    }

    select(planId: string, planningAgentName: string): ReviewConversation {
        if (this.disposal) throw new Error("Plan review conversation is disposed");
        let conversation = this.conversations.get(planId);
        if (!conversation) {
            conversation = new SessionPlanReviewConversation(planningAgentName);
            this.conversations.set(planId, conversation);
        }
        this.canceled = false;
        this.activePlanId = planId;
        this.activeAgentName = planningAgentName;
        conversation.agentLabel = planningAgentLabel(planningAgentName);
        delete conversation.error;
        return conversation;
    }

    failActive(message: string): void {
        const conversation = this.activePlanId ? this.conversations.get(this.activePlanId) : null;
        if (conversation) conversation.error = message;
    }

    /** Whether this Session is already discussing the selected Plan in review. */
    isCapturing(planId: string): boolean {
        return this.activePlanId === planId;
    }

    /** End capture after a final decision. A conversation turn is not final. */
    stopCapture(planId: string): void {
        if (this.activePlanId !== planId) return;
        this.activePlanId = null;
        this.activeAgentName = null;
    }

    dispose(): Promise<void> {
        if (this.disposal) return this.disposal;
        this.activePlanId = null;
        this.activeAgentName = null;
        const closing = [...this.conversations.values()].map((conversation) => conversation.close());
        this.conversations.clear();
        this.reviewBases.clear();
        this.disposal = Promise.all(closing).then(() => {});
        return this.disposal;
    }
}

type StopPlanReviewSurface = () => void | Promise<void>;

class SessionPlanReviewConversation implements ReviewConversation {
    readonly id = crypto.randomUUID();
    readonly events: ReviewConversationEvent[] = [];
    agentLabel: string;
    revision = 0;
    declare error?: string;
    readonly #surfaceStops = new Set<StopPlanReviewSurface>();
    #closed = false;

    constructor(planningAgentName: string) {
        this.agentLabel = planningAgentLabel(planningAgentName);
    }

    attachSurface(stop: StopPlanReviewSurface): (() => void) | null {
        if (this.#closed) return null;
        this.#surfaceStops.add(stop);
        return () => this.#surfaceStops.delete(stop);
    }

    async close(): Promise<void> {
        this.#closed = true;
        const stops = [...this.#surfaceStops];
        this.#surfaceStops.clear();
        // Each host closes its own surface. A shutdown failure must not prevent other Session cleanup.
        await Promise.all(
            stops.map((stop) =>
                Promise.resolve()
                    .then(stop)
                    .catch(() => {}),
            ),
        );
    }
}

/**
 * Register a local surface with its owning Session and return a detach function.
 * A closed Session returns null. Conversations supplied by other hosts have no local owner.
 */
export function attachPlanReviewSurface(
    conversation: ReviewConversation | undefined,
    stop: StopPlanReviewSurface,
): (() => void) | null | undefined {
    if (conversation instanceof SessionPlanReviewConversation) return conversation.attachSurface(stop);
    return undefined;
}
