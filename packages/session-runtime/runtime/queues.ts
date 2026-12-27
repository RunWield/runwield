import { AgentSession } from "@earendil-works/pi-coding-agent";
import type { HostedSession } from "../host.ts";
import { isPending, removePiSteering, submitSteering, type SteeringEntry } from "./steering.ts";
import { RuntimeEventTypes } from "../events.ts";

import { getRuntimeRootAgentSession, isRuntimeAgentSession, toRuntimeQueuedMessage } from "./support.ts";
import type { RuntimeAgentSession } from "./support.ts";
import type { QueueSourceSubscription, RuntimeQueuedMessageState } from "./types.ts";

import type { RuntimeServices } from "./base.ts";
import type { RuntimeEvents } from "./events.ts";
import { restoreSteering, type RuntimeImages } from "./images.ts";
import type { RuntimeManagedOperations } from "./managed-operations.ts";

type RuntimeEventsDependency = Pick<RuntimeEvents, "emitSessionEvent">;
type RuntimeImagesDependency = Pick<RuntimeImages, "prepareSteeringInputForAgentSession">;
type RuntimeManagedOperationsDependency = Pick<
    RuntimeManagedOperations,
    "currentCapability" | "rejectManagedPublicMutation" | "runManagedStandaloneMutation"
>;

export class RuntimeQueues {
    private events!: RuntimeEventsDependency;
    private images!: RuntimeImagesDependency;
    private managedOperations!: RuntimeManagedOperationsDependency;

    constructor(private readonly services: RuntimeServices) {}

    connect(
        events: RuntimeEventsDependency,
        images: RuntimeImagesDependency,
        managedOperations: RuntimeManagedOperationsDependency,
    ) {
        this.events = events;
        this.images = images;
        this.managedOperations = managedOperations;
    }
    private queuedMessages = new Map<string, RuntimeQueuedMessageState[]>();
    private queueSourceSubscriptions = new Map<string, Map<RuntimeAgentSession, QueueSourceSubscription>>();
    private transitionEventUnsubscribers = new Map<string, () => void>();
    private queueTails = new Map<string, Promise<void>>();
    private nextSteeringSubmissionOrder = 0;

    // Stop bypasses this queue. Backend writes that finish after Stop must discard their late input.
    private async mutateQueue<T>(sessionId: string, operation: () => T | Promise<T>): Promise<T> {
        const previous = this.queueTails.get(sessionId) ?? Promise.resolve();
        const result = previous.then(operation);
        const tail = result.then(
            () => {},
            () => {},
        );
        this.queueTails.set(sessionId, tail);
        try {
            return await result;
        } finally {
            if (this.queueTails.get(sessionId) === tail) this.queueTails.delete(sessionId);
        }
    }

    cleanupSession(sessionId: string) {
        this.removeAllQueueSourceSubscriptions(sessionId);
        this.transitionEventUnsubscribers.get(sessionId)?.();
        this.transitionEventUnsubscribers.delete(sessionId);
        this.queuedMessages.delete(sessionId);
        this.queueTails.delete(sessionId);
    }

    getQueuedMessages(sessionId: string) {
        return (this.queuedMessages.get(sessionId) || []).map(toRuntimeQueuedMessage);
    }

    getActiveSteeringTarget(hostedSession: HostedSession) {
        const candidate = hostedSession.getActiveSteeringTargetSession?.();
        return isRuntimeAgentSession(candidate) ? candidate : null;
    }

    ensureQueueSourceSubscription(hostedSession: HostedSession, sourceSession: RuntimeAgentSession) {
        let subscriptions = this.queueSourceSubscriptions.get(hostedSession.id);
        if (!subscriptions) {
            subscriptions = new Map();
            this.queueSourceSubscriptions.set(hostedSession.id, subscriptions);
        }
        if (subscriptions.has(sourceSession)) return;
        const unsubscribe = sourceSession.subscribe((event) => {
            if (event.type !== "queue_update") return;
            this.reconcileQueuedMessages(hostedSession, sourceSession, event.steering);
        });
        subscriptions.set(sourceSession, { sourceSession, unsubscribe });
    }

    reconcileQueuedMessages(
        hostedSession: HostedSession,
        sourceSession: RuntimeAgentSession,
        steering: readonly string[] | undefined,
    ) {
        const sourceMessages = (this.queuedMessages.get(hostedSession.id) || []).filter(
            (message) => message.sourceSession === sourceSession,
        );
        // A backend can consume steering without notifying us, or mix in native input.
        // Match repeated text from the end because backends drain older entries first.
        const remaining = [...(steering ?? [])];
        const consumed: RuntimeQueuedMessageState[] = [];
        for (const message of sourceMessages.reverse()) {
            if (!message.entry || !steering) continue;
            const index = remaining.lastIndexOf(message.entry.text);
            if (message.entry.native ? !isPending(sourceSession, message.entry) : index < 0) {
                consumed.push(message);
            } else if (index >= 0) {
                remaining.splice(index, 1);
            }
        }
        for (const message of consumed.reverse()) {
            if (
                hostedSession.isAgentTransitioning?.() &&
                hostedSession.queueAgentTransitionSteering(
                    message.text,
                    message.images,
                    toRuntimeQueuedMessage(message),
                    message.submissionOrder,
                )
            ) {
                delete message.sourceSession;
                delete message.entry;
                continue;
            }
            this.transitionQueuedMessage(hostedSession, message, "consumed");
        }
        const sourceStillQueued = (this.queuedMessages.get(hostedSession.id) || []).some(
            (message) => message.sourceSession === sourceSession,
        );
        if (!sourceStillQueued) this.removeQueueSourceSubscription(hostedSession.id, sourceSession);
    }

    reconcileQueuedMessageSources(hostedSession: HostedSession) {
        const subscriptions = this.queueSourceSubscriptions.get(hostedSession.id);
        if (!subscriptions) return;
        for (const { sourceSession } of [...subscriptions.values()]) {
            const activeSteering = sourceSession.getSteeringMessages?.();
            if (Array.isArray(activeSteering)) {
                this.reconcileQueuedMessages(hostedSession, sourceSession, activeSteering);
            }
        }
    }

    removeQueueSourceSubscription(sessionId: string, sourceSession: RuntimeAgentSession) {
        const subscriptions = this.queueSourceSubscriptions.get(sessionId);
        if (!subscriptions) return;
        const subscription = subscriptions.get(sourceSession);
        if (!subscription) return;
        subscription.unsubscribe();
        subscriptions.delete(sourceSession);
        if (subscriptions.size === 0) this.queueSourceSubscriptions.delete(sessionId);
    }

    removeAllQueueSourceSubscriptions(sessionId: string) {
        const subscriptions = this.queueSourceSubscriptions.get(sessionId);
        if (!subscriptions) return;
        for (const subscription of subscriptions.values()) subscription.unsubscribe();
        this.queueSourceSubscriptions.delete(sessionId);
    }

    ensureTransitionEventSubscription(hostedSession: HostedSession) {
        if (this.transitionEventUnsubscribers.has(hostedSession.id)) return;
        const unsubscribe = hostedSession.subscribeRuntimeEvents((event) => {
            const transition = event as {
                type?: string;
                status?: "consumed" | "dequeued";
                message?: { id?: string };
            };
            if (
                transition.type !== RuntimeEventTypes.QUEUED_MESSAGE_CHANGED ||
                (transition.status !== "consumed" && transition.status !== "dequeued") ||
                !transition.message?.id
            )
                return;
            const queue = this.queuedMessages.get(hostedSession.id);
            const message = queue?.find((entry) => entry.id === transition.message?.id);
            if (!queue || !message || message.sourceSession) return;
            queue.splice(queue.indexOf(message), 1);
            if (queue.length === 0) this.queuedMessages.delete(hostedSession.id);
        });
        this.transitionEventUnsubscribers.set(hostedSession.id, unsubscribe);
    }

    transitionQueuedMessage(
        hostedSession: HostedSession,
        message: RuntimeQueuedMessageState,
        status: "consumed" | "dequeued",
        reason: string = "",
    ) {
        const queue = this.queuedMessages.get(hostedSession.id);
        const index = queue?.indexOf(message) ?? -1;
        if (!queue || index < 0) return null;
        queue.splice(index, 1);
        if (queue.length === 0) this.queuedMessages.delete(hostedSession.id);
        const publicMessage = toRuntimeQueuedMessage(message);
        hostedSession.completeAgentSteeringPreparation?.(message.id);
        this.events.emitSessionEvent(hostedSession.id, {
            type: RuntimeEventTypes.QUEUED_MESSAGE_CHANGED,
            status,
            message: publicMessage,
            ...(reason ? { reason } : {}),
        });
        if (status === "consumed" && message.delivery === "steer") {
            this.events.emitSessionEvent(hostedSession.id, {
                type: RuntimeEventTypes.USER_MESSAGE,
                messageId: message.id,
                text: message.text,
                images: message.images.map((image) => ({ ...image })),
            });
        }
        return publicMessage;
    }

    async steerSession(
        sessionId: string,
        text: string,
        images: import("../events.ts").ImageAttachment[] = [],
        inputSurface: import("../events.ts").NotificationSurface = this.services.ownerProcessKind,
        assertTarget?: () => void,
    ): Promise<import("./types.ts").SteerSessionResult> {
        assertTarget?.();
        const hostedSession = this.services.sessionHost.getSession(sessionId);
        if (!hostedSession) return { ok: false, queued: false, error: "not_found" };
        if (
            !hostedSession.isAgentTransitioning?.() &&
            !this.getActiveSteeringTarget(hostedSession)?.isStreaming &&
            !getRuntimeRootAgentSession(hostedSession)?.isStreaming
        ) {
            return { ok: true, queued: false, reason: "not_streaming" };
        }
        const capability =
            this.managedOperations.currentCapability(sessionId) ||
            hostedSession.getManagedOperationCapability?.() ||
            null;
        const managedRejection = this.managedOperations.rejectManagedPublicMutation(
            hostedSession,
            "steerSession",
            capability,
        );
        if (managedRejection) return { ...managedRejection, queued: false };

        const message: RuntimeQueuedMessageState = {
            id: crypto.randomUUID(),
            text,
            images: images.map((image) => ({ ...image })),
            inputSurface,
            delivery: "steer",
            queuedAt: new Date().toISOString(),
            submissionOrder: this.nextSteeringSubmissionOrder++,
            preparing: true,
        };
        const publicMessage = this.trackQueuedMessage(hostedSession, message);
        hostedSession.beginAgentSteeringPreparation(message.id);

        return await this.mutateQueue(sessionId, async () => {
            try {
                assertTarget?.();
                if (!(this.queuedMessages.get(sessionId) || []).includes(message)) {
                    return { ok: true, queued: false, reason: "dequeued" };
                }

                let activeTarget = this.getActiveSteeringTarget(hostedSession);
                let rootSession = getRuntimeRootAgentSession(hostedSession);
                let expectedTarget = activeTarget?.isStreaming ? activeTarget : rootSession;
                if (!hostedSession.isAgentTransitioning?.() && !expectedTarget?.isStreaming) {
                    this.transitionQueuedMessage(hostedSession, message, "dequeued", "not_streaming");
                    return { ok: true, queued: false, reason: "not_streaming" };
                }

                while (true) {
                    if (
                        hostedSession.queueAgentTransitionSteering(text, images, publicMessage, message.submissionOrder)
                    ) {
                        delete message.preparing;
                        hostedSession.notificationSurface = inputSurface;
                        return { ok: true, queued: true, message: publicMessage };
                    }
                    activeTarget = this.getActiveSteeringTarget(hostedSession);
                    rootSession = getRuntimeRootAgentSession(hostedSession);
                    expectedTarget = activeTarget?.isStreaming ? activeTarget : rootSession;
                    if (!expectedTarget?.isStreaming) {
                        this.transitionQueuedMessage(hostedSession, message, "dequeued", "not_streaming");
                        return { ok: true, queued: false, reason: "not_streaming" };
                    }

                    const preparedInput = await this.images.prepareSteeringInputForAgentSession(
                        hostedSession,
                        text,
                        images,
                        expectedTarget,
                    );
                    assertTarget?.();
                    if (!preparedInput.ok) throw new Error(preparedInput.message);
                    if (!(this.queuedMessages.get(sessionId) || []).includes(message)) {
                        return { ok: true, queued: false, reason: "dequeued" };
                    }
                    if (hostedSession.isAgentTransitioning?.()) continue;

                    activeTarget = this.getActiveSteeringTarget(hostedSession);
                    rootSession = getRuntimeRootAgentSession(hostedSession);
                    const currentTarget = activeTarget?.isStreaming ? activeTarget : rootSession;
                    if (currentTarget !== expectedTarget) continue;

                    message.sourceSession = expectedTarget;
                    delete message.preparing;
                    this.ensureQueueSourceSubscription(hostedSession, expectedTarget);
                    const entry = await submitSteering(expectedTarget, preparedInput);
                    try {
                        assertTarget?.();
                    } catch (error) {
                        if (entry && entry !== "handled") await this.discardLateInput(expectedTarget, entry);
                        throw error;
                    }
                    if (!this.queuedMessages.get(sessionId)?.includes(message)) {
                        if (entry && entry !== "handled") await this.discardLateInput(expectedTarget, entry);
                        return { ok: true, queued: false, reason: "dequeued" };
                    }
                    if (!entry) {
                        this.transitionQueuedMessage(hostedSession, message, "dequeued", "not_streaming");
                    } else if (entry === "handled") {
                        this.transitionQueuedMessage(hostedSession, message, "consumed");
                    } else {
                        message.entry = entry;
                    }
                    this.reconcileQueuedMessages(hostedSession, expectedTarget, expectedTarget.getSteeringMessages?.());
                    if (!entry) return { ok: true, queued: false, reason: "not_streaming" };
                    hostedSession.notificationSurface = inputSurface;
                    return { ok: true, queued: true, message: publicMessage };
                }
            } catch (error) {
                if ((this.queuedMessages.get(sessionId) || []).includes(message)) {
                    this.transitionQueuedMessage(hostedSession, message, "dequeued", "delivery_failed");
                }
                throw error;
            } finally {
                hostedSession.completeAgentSteeringPreparation(message.id);
            }
        });
    }

    queueNextTurnMessage(
        sessionId: string,
        text: string,
        images: import("../events.ts").ImageAttachment[] = [],
        options: {
            inputSurface?: import("../events.ts").NotificationSurface;
        } = {},
    ): import("./types.ts").SteerSessionResult {
        const hostedSession = this.services.sessionHost.getSession(sessionId);
        if (!hostedSession) return { ok: false, queued: false, error: "not_found" };
        const message: RuntimeQueuedMessageState = {
            id: crypto.randomUUID(),
            text,
            images: images.map((image) => ({ ...image })),
            inputSurface: options.inputSurface || this.services.ownerProcessKind,
            delivery: "next_turn",
            queuedAt: new Date().toISOString(),
        };
        const publicMessage = this.trackQueuedMessage(hostedSession, message);
        hostedSession.notificationSurface = message.inputSurface || this.services.ownerProcessKind;
        return { ok: true, queued: true, message: publicMessage };
    }

    takeNextTurnMessage(sessionId: string) {
        const hostedSession = this.services.sessionHost.getSession(sessionId);
        if (!hostedSession) return { ok: false, message: null, error: "not_found" };
        const selected = (this.queuedMessages.get(hostedSession.id) || []).find(
            (message) => message.delivery === "next_turn",
        );
        if (!selected) return { ok: true, message: null };
        const publicMessage = this.transitionQueuedMessage(hostedSession, selected, "consumed");
        return { ok: true, message: publicMessage };
    }

    trackQueuedMessage(hostedSession: HostedSession, message: RuntimeQueuedMessageState) {
        this.ensureTransitionEventSubscription(hostedSession);
        let queue = this.queuedMessages.get(hostedSession.id);
        if (!queue) {
            queue = [];
            this.queuedMessages.set(hostedSession.id, queue);
        }
        queue.push(message);
        const publicMessage = toRuntimeQueuedMessage(message);
        this.events.emitSessionEvent(hostedSession.id, {
            type: RuntimeEventTypes.QUEUED_MESSAGE_CHANGED,
            status: "queued",
            message: publicMessage,
        });
        return publicMessage;
    }

    private async discardLateInput(target: RuntimeAgentSession, entry: SteeringEntry) {
        if (target instanceof AgentSession) {
            removePiSteering(target, entry);
            return;
        }
        const texts = target.getSteeringMessages?.();
        if (texts?.length !== 1 || texts[0] !== entry.text) return;
        if (target.removeSteeringMessage) await target.removeSteeringMessage(0);
        else if (!target.getFollowUpMessages?.().length) target.clearQueue?.();
    }

    removeBackgroundSteering(session: HostedSession, target: RuntimeAgentSession, entry: SteeringEntry) {
        return this.mutateQueue(session.id, () => this.removeSteering(session, target, entry));
    }

    async dequeueLastQueuedMessage(sessionId: string) {
        const session = this.services.sessionHost.getSession(sessionId);
        if (!session) return { ok: false, message: null, error: "not_found" };
        const queue = this.queuedMessages.get(sessionId);
        const latest = queue?.at(-1);
        if (!latest) return { ok: true, message: null };
        if (latest.delivery === "next_turn" || latest.preparing) {
            return { ok: true, message: this.transitionQueuedMessage(session, latest, "dequeued", "user_recall") };
        }

        const candidates = new Set(queue);
        const capability = this.managedOperations.currentCapability(sessionId) || null;
        const rejection = this.managedOperations.rejectManagedPublicMutation(
            session,
            "dequeueLastQueuedMessage",
            capability,
        );
        if (rejection) return { ...rejection, message: null };

        return await this.mutateQueue(sessionId, async () => {
            this.reconcileQueuedMessageSources(session);
            const selected = this.queuedMessages.get(sessionId)?.findLast((message) => candidates.has(message));
            if (!selected) return { ok: true, message: null };
            const target = selected.sourceSession;
            if (!target) {
                if (selected.delivery !== "next_turn" && !session.removeAgentTransitionSteering?.(selected.id)) {
                    return { ok: false, message: null, error: "queue_not_mutable" };
                }
                return {
                    ok: true,
                    message: this.transitionQueuedMessage(session, selected, "dequeued", "user_recall"),
                };
            }
            try {
                if (!selected.entry || !(await this.removeSteering(session, target, selected.entry, selected))) {
                    return { ok: false, message: null, error: "queue_not_mutable" };
                }
                return { ok: true, message: toRuntimeQueuedMessage(selected) };
            } catch (error) {
                return { ok: false, message: null, error: error instanceof Error ? error.message : String(error) };
            }
        });
    }

    private async removeSteering(
        session: HostedSession,
        target: RuntimeAgentSession,
        entry: SteeringEntry,
        selected?: RuntimeQueuedMessageState,
    ) {
        const texts = target.getSteeringMessages?.();
        if (!texts || !isPending(target, entry, texts)) return false;
        const queued = (this.queuedMessages.get(session.id) ?? []).filter(
            (message) => message.sourceSession === target,
        );
        this.removeQueueSourceSubscription(session.id, target);
        try {
            if (target instanceof AgentSession) {
                if (!removePiSteering(target, entry)) return false;
            } else {
                const exactOrder =
                    selected &&
                    texts.length === queued.length &&
                    queued.every((item, i) => item.entry?.text === texts[i]);
                const index = exactOrder ? queued.indexOf(selected) : texts.indexOf(entry.text);
                if (index < 0 || (!exactOrder && index !== texts.lastIndexOf(entry.text))) return false;
                if (!target.removeSteeringMessage) {
                    return await this.rebuildQueue(session, target, texts, index, queued, selected);
                }
                if (!(await target.removeSteeringMessage(index))) return false;
            }
            return !selected || Boolean(this.transitionQueuedMessage(session, selected, "dequeued", "user_recall"));
        } finally {
            if (this.queuedMessages.get(session.id)?.some((message) => message.sourceSession === target)) {
                this.ensureQueueSourceSubscription(session, target);
                this.reconcileQueuedMessages(session, target, target.getSteeringMessages?.());
            }
        }
    }

    // Text alone cannot restore native attachments. Rebuild only when we own all retained entries.
    private async rebuildQueue(
        session: HostedSession,
        target: RuntimeAgentSession,
        texts: readonly string[],
        index: number,
        queued: RuntimeQueuedMessageState[],
        selected?: RuntimeQueuedMessageState,
    ) {
        const keep = queued.filter((message) => message !== selected);
        const retained = texts.filter((_, i) => i !== index);
        if (
            !target.clearQueue ||
            target.getFollowUpMessages?.().length ||
            retained.length !== keep.length ||
            keep.some((item, i) => item.entry?.text !== retained[i])
        )
            return false;
        const cleared = target.clearQueue();
        if (selected) this.transitionQueuedMessage(session, selected, "dequeued", "user_recall");
        let stopped = false;
        for (const message of keep) {
            if (!this.queuedMessages.get(session.id)?.includes(message)) return true;
            const restored =
                !stopped && (await restoreSteering(target, message.text, message.images).catch(() => null));
            if (!this.queuedMessages.get(session.id)?.includes(message)) {
                if (restored && message.entry) await this.discardLateInput(target, message.entry);
                return true;
            }
            if (restored) {
                if (message.entry && !isPending(target, message.entry))
                    this.transitionQueuedMessage(session, message, "consumed");
                continue;
            }
            // Keep this and later submissions in order with their original IDs, attachments and surfaces.
            stopped = true;
            delete message.sourceSession;
            delete message.entry;
            message.delivery = "next_turn";
            this.events.emitSessionEvent(session.id, {
                type: RuntimeEventTypes.QUEUED_MESSAGE_CHANGED,
                status: "queued",
                message: toRuntimeQueuedMessage(message),
            });
        }
        for (const text of cleared?.followUp ?? []) {
            if (!stopped && target.isStreaming && target.followUp) await target.followUp(text);
            else this.queueNextTurnMessage(session.id, text);
        }
        return true;
    }

    async clearQueuedMessages(sessionId: string, reason: string = "cleared") {
        const hostedSession = this.services.sessionHost.getSession(sessionId);
        if (!hostedSession) return { ok: false, cleared: 0, error: "not_found" };
        const requested = new Set(this.queuedMessages.get(sessionId));
        const clear = (session: HostedSession) =>
            this.mutateQueue(sessionId, () => this.clearQueuedMessagesInternal(session, reason, requested));
        const managed = hostedSession.getManagedMetadata?.();
        if (managed && !hostedSession.getRootSessionManager?.()) {
            return await this.managedOperations.runManagedStandaloneMutation(sessionId, "submit_user_turn", clear, {
                activateAgent: false,
            });
        }
        const managedRejection = this.managedOperations.rejectManagedPublicMutation(
            hostedSession,
            "clearQueuedMessages",
        );
        if (managedRejection) return { ...managedRejection, cleared: 0 };
        return clear(hostedSession);
    }

    clearQueuedMessagesInternal(
        hostedSession: HostedSession,
        reason: string,
        requested?: Set<RuntimeQueuedMessageState>,
    ) {
        const messages = (this.queuedMessages.get(hostedSession.id) ?? []).filter(
            (message) => !requested || requested.has(message),
        );
        const sources = new Set(messages.map((message) => message.sourceSession).filter(Boolean));
        const clearedSources = new Set();
        for (const sourceSession of sources) {
            if (!sourceSession || typeof sourceSession.clearQueue !== "function") continue;
            this.removeQueueSourceSubscription(hostedSession.id, sourceSession);
            try {
                sourceSession.clearQueue();
                clearedSources.add(sourceSession);
            } catch {
                this.ensureQueueSourceSubscription(hostedSession, sourceSession);
            }
        }
        const transitionMessageIds = requested
            ? new Set(
                  messages
                      .filter((message) => hostedSession.removeAgentTransitionSteering(message.id))
                      .map((message) => message.id),
              )
            : new Set(hostedSession.clearAgentTransitionSteering().map((entry) => entry.message?.id));
        const clearedMessages = messages.filter(
            (message) =>
                message.delivery === "next_turn" ||
                message.preparing ||
                transitionMessageIds.has(message.id) ||
                (message.sourceSession && clearedSources.has(message.sourceSession)),
        );
        for (const message of clearedMessages) {
            this.transitionQueuedMessage(hostedSession, message, "dequeued", reason);
        }
        return { ok: true, cleared: clearedMessages.length };
    }
}
