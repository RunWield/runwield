import {
    RequestError,
    type ClientCapabilities,
    type PromptResponse,
    type SessionUpdate,
} from "@agentclientprotocol/sdk/unstable";
import {
    liveSession,
    liveSessionTargetKey,
    LiveSessionUnavailableError,
    type LiveSessionAttachment,
    type LiveSessionOutcome,
    type LiveSessionTarget,
} from "@runwield/session-runtime/live/host";
import type { RuntimeInteractionRequest, RuntimeInteractionResponse } from "@runwield/session-runtime/interactions";
import { RuntimeInteractionTypes } from "@runwield/session-runtime/interactions";
import { formatChatQuestion, parseAcpChatPrompt } from "./chat-interaction.ts";
import { mapRuntimeEventToAcpUpdate } from "./event-mapper.ts";
import {
    createAcpInteractionAdapter,
    type AcpInteractionContext,
    type AcpReviewServices,
} from "./interaction-mapper.ts";
import { buildAcpModelOptions, type AcpModelSelection } from "./model-options.ts";
import { convertAcpPrompt, type AcpPromptBlock } from "./prompt-codec.ts";
import type { JsonValue } from "@runwield/parsing/jsonc";
import type { AcpServerModelHost } from "./server-host.ts";

const LIVE_ID_PREFIX = "acp-live-";

export function isAcpLiveId(sessionId: string) {
    return sessionId.startsWith(LIVE_ID_PREFIX);
}

export function acpLiveId(target: LiveSessionTarget) {
    return `${LIVE_ID_PREFIX}${liveSessionTargetKey(target)}`;
}

export function acpLiveMetadata(target: LiveSessionTarget) {
    return {
        kind: "live",
        persistedSessionId: target.runwieldSessionId,
        projectId: target.projectId,
        runtimeSessionId: target.runtimeSessionId,
        operationId: target.operationId,
        cwd: target.cwd,
    };
}

export function liveUnavailable(sessionId: string) {
    return new RequestError(-32001, "The selected live operation is no longer available.", { sessionId });
}

interface AcpLiveBindingOptions {
    attachment: LiveSessionAttachment;
    context: AcpInteractionContext;
    notify(update: SessionUpdate): void | Promise<void>;
    clientCapabilities: ClientCapabilities | null;
    models?: AcpServerModelHost;
    review?: AcpReviewServices;
}

interface PresentedInteraction {
    request: RuntimeInteractionRequest & { id: string };
    controller: AbortController;
    chat: boolean;
    notified: Promise<void>;
    reviewUrl?: string;
}

/** Bind one wire ID to one existing operation. The owner keeps the Runtime and its tools. */
export function createAcpLiveBinding({
    attachment,
    context,
    notify,
    clientCapabilities,
    models,
    review,
}: AcpLiveBindingOptions) {
    const { target, sessionInfo } = attachment.snapshot;
    const sessionId = acpLiveId(target);
    const interactions = new Map<string, PresentedInteraction>();
    const active = Promise.withResolvers<LiveSessionOutcome | null>();
    let wake = Promise.withResolvers<void>();
    let selection: AcpModelSelection = sessionInfo ?? {};
    let activeAgent = sessionInfo?.activeAgent ?? null;
    let ended = false;
    let tail = Promise.resolve();
    let replyInFlight = false;
    function changed() {
        wake.resolve();
        wake = Promise.withResolvers<void>();
    }
    function send(update: SessionUpdate) {
        const delivery = tail.then(() => notify(update));
        tail = delivery.catch(() => {});
        return delivery;
    }
    async function configOptions() {
        const options = await buildAcpModelOptions(selection, () => models?.list() ?? Promise.resolve([]));
        // ACP has no read-only select. Report only the current value and reject mutations.
        return options.map((option) =>
            option.type !== "select"
                ? option
                : {
                      ...option,
                      options: [{ value: option.currentValue, name: option.currentValue }],
                      _meta: { runwield: { readOnly: true } },
                  },
        );
    }
    function message(text: string, metadata?: JsonValue) {
        return send({
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text },
            ...(metadata && { _meta: { runwield: metadata } }),
        });
    }
    async function command(input: Parameters<typeof liveSession.command>[1]) {
        if (ended) throw liveUnavailable(sessionId);
        try {
            return await liveSession.command(target, input);
        } catch (error) {
            if (error instanceof LiveSessionUnavailableError) throw liveUnavailable(sessionId);
            throw new RequestError(-32002, error instanceof Error ? error.message : String(error), { sessionId });
        }
    }
    async function requireAccepted(input: Parameters<typeof liveSession.command>[1]) {
        const result = await command(input);
        if (!result.ok) {
            throw new RequestError(-32002, result.error || "The live operation rejected the request.", { sessionId });
        }
    }
    function answer(interaction: PresentedInteraction, response: RuntimeInteractionResponse) {
        return requireAccepted({
            action: "answer",
            interactionId: interaction.request.id,
            response,
            inputSurface: "acp",
        });
    }
    function present(request: PresentedInteraction["request"]) {
        if (interactions.has(request.id)) return;
        const controller = new AbortController();
        const generic =
            request.type === RuntimeInteractionTypes.SELECT ||
            request.type === RuntimeInteractionTypes.TEXT ||
            request.type === RuntimeInteractionTypes.APPROVAL;
        const chat = generic && !clientCapabilities?.elicitation?.form;
        const interaction: PresentedInteraction = { request, controller, chat, notified: Promise.resolve() };
        interactions.set(request.id, interaction);
        if (chat) interaction.notified = message(formatChatQuestion(request));
        else {
            const adapter = createAcpInteractionAdapter({
                context: {
                    request: context.client?.request?.bind(context.client) ?? context.request?.bind(context),
                    notify: (_method, { update }) => send(update),
                },
                acpSessionId: sessionId,
                clientCapabilities,
                review,
                onReviewSurfaceReady: (url) => {
                    interaction.reviewUrl = url;
                },
            });
            // The owner can close its review URL while this client stays attached.
            if (adapter.supportsInteraction?.(request.type)) {
                // Review conversation callbacks belong to the owner and cannot travel in JSON.
                const presentation = request._meta?.reviewConversation
                    ? { ...request, _meta: { ...request._meta, reviewConversation: undefined } }
                    : request;
                void Promise.resolve(adapter.requestInteraction(presentation, controller.signal))
                    .then(async (response) => {
                        if (!controller.signal.aborted) await answer(interaction, response);
                    })
                    .catch(async (error: Error) => {
                        if (!controller.signal.aborted) await message(error.message);
                    })
                    .catch(() => {});
            } else if (request.reviewUrl) {
                interaction.reviewUrl = request.reviewUrl;
                interaction.notified = message(`Open this RunWield review to continue: ${request.reviewUrl}`, {
                    reviewUrl: request.reviewUrl,
                    interactionId: request.id,
                });
            } else interaction.notified = message(`Answer this ${request.type} interaction on the owning surface.`);
        }
        void interaction.notified.catch(() => {});
        changed();
    }
    function dismiss(id: string) {
        interactions.get(id)?.controller.abort();
        interactions.delete(id);
        changed();
    }
    function finish() {
        ended = true;
        for (const id of interactions.keys()) dismiss(id);
        attachment.close();
        changed();
    }
    async function relay() {
        try {
            for (const interaction of attachment.snapshot.interactions) present(interaction.request);
            for await (const update of attachment.updates) {
                if (update.type === "terminal") {
                    finish();
                    await message(
                        update.outcome.status === "failed"
                            ? `Live operation failed: ${update.outcome.error}`
                            : `Live operation ${update.outcome.status}.`,
                        { type: "live_operation_outcome", operationId: target.operationId, outcome: update.outcome },
                    );
                    active.resolve(update.outcome);
                    return;
                }
                let { event } = update;
                if (event.eventId) continue; // Saved history belongs to session/load.
                if (event.type === "command_catalog_changed") continue; // These commands belong to the owner.
                if (
                    (event.type === "interaction_resolved" || event.type === "interaction_canceled") &&
                    interactions.has(event.interactionId)
                ) {
                    dismiss(event.interactionId);
                    if (!event.message) {
                        event = {
                            ...event,
                            message:
                                event.type === "interaction_canceled" ? "Question canceled." : "Question resolved.",
                        };
                    }
                }
                if (event.type === "agent_changed") activeAgent = event.agentName;
                if (event.type === "model_changed" || event.type === "thinking_level_changed") {
                    selection =
                        event.type === "model_changed"
                            ? { ...selection, activeModel: { model: event.model, provider: event.provider } }
                            : { ...selection, thinkingLevel: event.thinkingLevel };
                    await send({ sessionUpdate: "config_option_update", configOptions: await configOptions() });
                }
                // The stream starts mid-operation, so the receiving client does not know cumulative cost.
                const mapped = mapRuntimeEventToAcpUpdate(event, 0, update.contextUsage ?? null);
                if (mapped) await send(mapped);
                if (update.interaction) present(update.interaction.request);
            }
        } catch {
            if (!ended) {
                finish();
                await message("The selected live operation is no longer available.", {
                    type: "live_operation_unavailable",
                    operationId: target.operationId,
                }).catch(() => {});
            }
        } finally {
            active.resolve(null);
        }
    }
    return {
        target,
        get ended() {
            return ended;
        },
        get metadata() {
            return {
                ...acpLiveMetadata(target),
                settingsReadOnly: true,
                activeAgent,
                activeModel: selection.activeModel ?? null,
                thinkingLevel: selection.thinkingLevel ?? null,
                ...(attachment.snapshot.mcpTools && { mcpTools: attachment.snapshot.mcpTools }),
            };
        },
        configOptions,
        start: relay,
        detach() {
            finish();
            active.resolve(null);
        },
        async cancel() {
            if (!ended) await requireAccepted({ action: "cancel" });
        },
        async close() {
            try {
                if (!ended) await requireAccepted({ action: "stop" });
            } catch (error) {
                if (!(error instanceof RequestError) || error.code !== -32001) throw error;
            }
            if (!(await active.promise)) throw liveUnavailable(sessionId);
        },
        get questionPending() {
            return interactions.size > 0;
        },
        get chatQuestionPending() {
            return [...interactions.values()][0]?.chat === true;
        },
        async steer(blocks: readonly AcpPromptBlock[] | JsonValue) {
            if (interactions.size) return { outcome: "promptRequired", reason: "questionPending" } as const;
            const { text, images } = convertAcpPrompt(blocks);
            const result = await command({
                action: "steer",
                requestId: crypto.randomUUID(),
                text,
                images,
                inputSurface: "acp",
            });
            if (result.ok && result.queued) return { outcome: "injected" } as const;
            if (result.ok && result.reason === "not_streaming") {
                return { outcome: "promptRequired", reason: "noRunningTurn" } as const;
            }
            throw new RequestError(-32002, result.error || result.reason || "Live steering was not accepted.", {
                sessionId,
            });
        },
        async prompt(blocks: readonly AcpPromptBlock[], slashCommand: string | null): Promise<PromptResponse> {
            if (ended) throw liveUnavailable(sessionId);
            const pending = [...interactions.values()][0];
            if (pending?.chat) {
                if (replyInFlight)
                    throw new RequestError(-32002, "Wait for the previous answer to settle.", { sessionId });
                const { reply, feedback } = parseAcpChatPrompt(pending.request, blocks);
                replyInFlight = true;
                try {
                    await pending.notified;
                    if (!reply) {
                        await message(feedback);
                        return { stopReason: "end_turn" };
                    }
                    await answer(pending, reply);
                    // A reply can lead to another question instead of a terminal result.
                    while (!ended) {
                        const next = [...interactions.values()].find((item) => item !== pending && item.chat);
                        if (next) {
                            await next.notified;
                            return { stopReason: "end_turn" };
                        }
                        await wake.promise;
                    }
                    const outcome = await active.promise;
                    if (!outcome) throw liveUnavailable(sessionId);
                    if (outcome.status === "failed") throw new RequestError(-32002, outcome.error, { sessionId });
                    return { stopReason: outcome.status === "canceled" ? "cancelled" : "end_turn" };
                } finally {
                    replyInFlight = false;
                }
            }
            if (
                pending &&
                slashCommand === "plan-review" &&
                pending.request.type === RuntimeInteractionTypes.PLAN_REVIEW
            ) {
                await pending.notified;
                if (pending.reviewUrl) await message(`Open this RunWield review to continue: ${pending.reviewUrl}`);
                else await message("The Plan review is waiting in the browser. Use the review link when it appears.");
                return { stopReason: "end_turn" };
            }
            if (pending)
                throw new RequestError(-32002, "Answer the pending question before sending another message.", {
                    sessionId,
                });
            if (slashCommand)
                throw new RequestError(-32002, "Slash commands cannot steer a running turn.", { sessionId });
            const result = await this.steer(blocks);
            if (result.outcome !== "injected") {
                throw new RequestError(-32002, "The live operation is not accepting steering input.", { sessionId });
            }
            return { stopReason: "end_turn", _meta: { runwield: { queued: true } } };
        },
    };
}
