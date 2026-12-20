/**
 * @module acp/interaction-mapper
 * Maps SessionRuntime interaction requests to ACP client elicitation requests.
 */

import { methods } from "@agentclientprotocol/sdk/unstable";
import type {
    ClientCapabilities,
    CreateElicitationRequest,
    ElicitationAcceptAction,
    ElicitationSchema,
    SessionNotification,
    SendRequestOptions,
} from "@agentclientprotocol/sdk/unstable";
import type {
    RuntimeInteractionAdapter,
    RuntimeInteractionRequest,
    RuntimeInteractionResponse,
    RuntimeInteractionSurface,
} from "@runwield/session-runtime/interactions";
import {
    InteractionPresenterUnavailableError,
    isApprovalAcceptedValue,
    RuntimeInteractionOutcomes,
    RuntimeInteractionTypes,
} from "@runwield/session-runtime/interactions";

export interface AcpElicitationResponse extends ElicitationAcceptAction {
    action?: string;
}

export interface AcpInteractionClient {
    request?(
        method: string,
        params: CreateElicitationRequest,
        options?: SendRequestOptions,
    ): Promise<AcpElicitationResponse | null | undefined>;
    notify?(method: string, params: SessionNotification): void | Promise<void>;
}

export interface AcpInteractionContext extends AcpInteractionClient {
    client?: AcpInteractionClient;
}

/** The pending ACP interaction and the HTTP handler for its answer. */
export interface AcpBrowserQuestionOptions {
    interaction: RuntimeInteractionRequest;
    acpSessionId: string;
    /** Handle the response submitted by the browser. */
    answerQuestion(request: Request): Response | Promise<Response>;
}

/** A browser question served by the host until the client answers or disconnects. */
export interface AcpBrowserQuestionServer {
    url: string;
    /** Close the question server and optionally drain its active requests. */
    shutdown(options?: { drain?: boolean }): Promise<void>;
}

/** Callbacks an interactive host uses to present a local review and collect its decision. */
export interface AcpReviewInteractionOptions {
    /** Notify the ACP client when the review has a URL. */
    onSurfaceReady(surface: string | RuntimeInteractionSurface): void | Promise<void>;
    /** Ask the client for the decision on a reviewed artifact. */
    requestArtifactDecision(url: string): Promise<RuntimeInteractionResponse>;
}

/** Local review surfaces provided by the host. */
export interface AcpReviewServices {
    /** Start a browser question for the current interaction. */
    startBrowserQuestionServer(options: AcpBrowserQuestionOptions): AcpBrowserQuestionServer;
    /** Present the review to the user and return the decision to the connection. */
    requestLocalReviewInteraction(
        interaction: RuntimeInteractionRequest,
        signal: AbortSignal | undefined,
        options: AcpReviewInteractionOptions,
    ): Promise<RuntimeInteractionResponse>;
}

export interface AcpInteractionAdapterOptions {
    context: AcpInteractionContext;
    acpSessionId: string;
    clientCapabilities?: Pick<ClientCapabilities, "elicitation"> | null;
    review?: AcpReviewServices;
    onReviewSurfaceReady?: (url: string) => void;
    presentChatQuestion?: (
        interaction: RuntimeInteractionRequest,
        signal?: AbortSignal,
    ) => Promise<RuntimeInteractionResponse>;
}

interface BrowserQuestionOptions extends Pick<AcpInteractionAdapterOptions, "context" | "acpSessionId"> {
    interaction: RuntimeInteractionRequest;
    signal?: AbortSignal;
}

function supportsFormElicitation(capabilities: AcpInteractionAdapterOptions["clientCapabilities"]) {
    const value = capabilities || {};
    return Boolean(value.elicitation?.form);
}

function requestClient(
    context: AcpInteractionContext,
    method: string,
    params: CreateElicitationRequest,
    signal?: AbortSignal,
): Promise<AcpElicitationResponse | null | undefined> {
    const options = { cancellationSignal: signal, stopWaitingOnCancel: true };
    if (typeof context.request === "function") return context.request(method, params, options);
    if (context.client && typeof context.client.request === "function") {
        return context.client.request(method, params, options);
    }
    throw new InteractionPresenterUnavailableError();
}

function notifyClient(context: AcpInteractionContext, method: string, params: SessionNotification) {
    if (typeof context.notify === "function") return Promise.resolve(context.notify(method, params));
    if (context.client && typeof context.client.notify === "function") {
        return Promise.resolve(context.client.notify(method, params));
    }
    return Promise.reject(new InteractionPresenterUnavailableError());
}

async function deliver<Result>(send: () => Result | Promise<Result>): Promise<Result> {
    try {
        return await send();
    } catch (error) {
        throw new InteractionPresenterUnavailableError(error instanceof Error ? error : undefined);
    }
}

async function requestBrowserQuestion(
    review: AcpReviewServices,
    options: BrowserQuestionOptions,
): Promise<RuntimeInteractionResponse> {
    const answered = Promise.withResolvers<RuntimeInteractionResponse>();
    let used = false;
    let origin = "";

    const answerQuestion = async (request: Request) => {
        const requestOrigin = request.headers.get("origin");
        if (!requestOrigin || requestOrigin !== origin) return new Response("Wrong origin", { status: 403 });
        if (used || options.signal?.aborted) return new Response("This question is no longer open.", { status: 409 });
        const form = await request.formData();
        if (used || options.signal?.aborted) return new Response("This question is no longer open.", { status: 409 });
        if (form.get("cancel")) {
            used = true;
            answered.resolve({
                outcome: RuntimeInteractionOutcomes.CANCELED,
                message: "Browser question canceled.",
            });
            return new Response("Question canceled. You can close this tab.");
        }
        const value = String(form.get("answer") ?? "");
        if (options.interaction.type === RuntimeInteractionTypes.TEXT) {
            if (!options.interaction.allowEmpty && !value.trim()) {
                return new Response("An answer is required.", { status: 400 });
            }
            used = true;
            answered.resolve({ outcome: RuntimeInteractionOutcomes.TEXT, value });
            return new Response("Answer submitted. You can close this tab.");
        }
        const option = (options.interaction.options || []).find((item) => item.value === value);
        if (!option) return new Response("Choose one of the listed options.", { status: 400 });
        used = true;
        if (options.interaction.type === RuntimeInteractionTypes.APPROVAL) {
            answered.resolve(
                isApprovalAcceptedValue(options.interaction, value)
                    ? { outcome: RuntimeInteractionOutcomes.ACCEPTED, value: true, valueLabel: option.label }
                    : {
                          outcome: RuntimeInteractionOutcomes.CANCELED,
                          value: false,
                          valueLabel: option.label,
                          message: "Approval was not accepted.",
                      },
            );
        } else {
            answered.resolve({ outcome: RuntimeInteractionOutcomes.SELECTED, value, valueLabel: option.label });
        }
        return new Response("Answer submitted. You can close this tab.");
    };
    const question = review.startBrowserQuestionServer({
        interaction: options.interaction,
        acpSessionId: options.acpSessionId,
        answerQuestion,
    });
    origin = new URL(question.url).origin;
    const questionUrl = question.url;
    let pageResponse;
    try {
        pageResponse = await fetch(questionUrl, { signal: options.signal });
    } catch (error) {
        await question.shutdown();
        if (options.signal?.aborted) {
            return { outcome: RuntimeInteractionOutcomes.CANCELED, message: "Interaction canceled." };
        }
        throw error;
    }
    await pageResponse.body?.cancel();
    if (!pageResponse.ok) {
        await question.shutdown();
        return {
            outcome: RuntimeInteractionOutcomes.UNSUPPORTED,
            message: `RunWield could not open the browser question page (${pageResponse.status}). Use an ACP client with form elicitation or rebuild Workspace assets.`,
        };
    }
    const abort = () =>
        answered.resolve({ outcome: RuntimeInteractionOutcomes.CANCELED, message: "Interaction canceled." });
    if (options.signal?.aborted) abort();
    else options.signal?.addEventListener("abort", abort, { once: true });
    try {
        const delivery = deliver(() =>
            notifyClient(options.context, methods.client.session.update, {
                sessionId: options.acpSessionId,
                update: {
                    sessionUpdate: "agent_message_chunk",
                    content: {
                        type: "text",
                        text: `Open this RunWield question to continue: ${questionUrl}`,
                    },
                    _meta: {
                        runwield: {
                            interactionId: options.interaction.id,
                            interactionType: options.interaction.type,
                            questionUrl,
                        },
                    },
                },
            }),
        );
        return await Promise.race([delivery.then(() => answered.promise), answered.promise]);
    } finally {
        options.signal?.removeEventListener("abort", abort);
        await question.shutdown({ drain: used && !options.signal?.aborted });
    }
}

function buildSchema(interaction: RuntimeInteractionRequest): ElicitationSchema {
    if (interaction.type === RuntimeInteractionTypes.SELECT || interaction.type === RuntimeInteractionTypes.APPROVAL) {
        const oneOf = (interaction.options || []).map((option) => ({ const: option.value, title: option.label }));
        return {
            type: "object",
            title: interaction.prompt,
            properties: {
                answer: {
                    type: "string",
                    title: "Answer",
                    ...(oneOf.length ? { oneOf } : {}),
                },
                ...(interaction.otherOptionValue
                    ? {
                          otherAnswer: {
                              type: "string",
                              title: "Other answer",
                              description: "Fill this in when you select Other. Otherwise leave it empty.",
                          },
                      }
                    : {}),
            },
            required: ["answer"],
        };
    }
    return {
        type: "object",
        title: interaction.prompt,
        properties: {
            answer: {
                type: "string",
                title: "Answer",
                ...(interaction.defaultValue ? { default: interaction.defaultValue } : {}),
                ...(interaction.placeholder ? { description: interaction.placeholder } : {}),
            },
        },
        required: interaction.allowEmpty ? [] : ["answer"],
    };
}

export function createAcpInteractionAdapter({
    context,
    acpSessionId,
    clientCapabilities,
    review,
    onReviewSurfaceReady,
    presentChatQuestion,
}: AcpInteractionAdapterOptions): RuntimeInteractionAdapter {
    return {
        detachable: true,
        supportsInteraction(type) {
            return (
                type === RuntimeInteractionTypes.SELECT ||
                type === RuntimeInteractionTypes.TEXT ||
                type === RuntimeInteractionTypes.APPROVAL ||
                Boolean(
                    review &&
                    (type === RuntimeInteractionTypes.PLAN_REVIEW ||
                        type === RuntimeInteractionTypes.CODE_REVIEW ||
                        type === RuntimeInteractionTypes.ARTIFACT_REVIEW),
                )
            );
        },
        async requestInteraction(interaction, signal) {
            if (interaction.type === RuntimeInteractionTypes.PAIR_CHECKPOINT) {
                return {
                    outcome: RuntimeInteractionOutcomes.UNSUPPORTED,
                    message: "Pair checkpoints use ordinary ACP prompts, not structured interactions.",
                };
            }

            if (
                interaction.type === RuntimeInteractionTypes.PLAN_REVIEW ||
                interaction.type === RuntimeInteractionTypes.CODE_REVIEW ||
                interaction.type === RuntimeInteractionTypes.ARTIFACT_REVIEW
            ) {
                if (!review) {
                    return { outcome: RuntimeInteractionOutcomes.UNSUPPORTED, message: "Local review is unavailable." };
                }
                const deliveryFailure = Promise.withResolvers<never>();
                const controller = new AbortController();
                const reviewSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
                const notifySurfaceReady = (surface: string | RuntimeInteractionSurface) => {
                    if (reviewSignal.aborted) return;
                    const reviewUrl = typeof surface === "string" ? surface : surface.url;
                    onReviewSurfaceReady?.(reviewUrl);
                    // Plan and code review servers do not await the URL callback.
                    void deliver(() =>
                        notifyClient(context, methods.client.session.update, {
                            sessionId: acpSessionId,
                            update: {
                                sessionUpdate: "agent_message_chunk",
                                content: {
                                    type: "text",
                                    text: `Open this RunWield review to continue: ${reviewUrl}`,
                                },
                                _meta: {
                                    runwield: {
                                        interactionId: interaction.id,
                                        interactionType: interaction.type,
                                        ...(interaction.otherOptionValue
                                            ? { otherOptionValue: interaction.otherOptionValue }
                                            : {}),
                                        reviewUrl,
                                    },
                                },
                            },
                        }),
                    ).catch((error) => {
                        deliveryFailure.reject(error);
                        controller.abort();
                    });
                };
                return await Promise.race([
                    deliveryFailure.promise,
                    review.requestLocalReviewInteraction(interaction, reviewSignal, {
                        onSurfaceReady: notifySurfaceReady,
                        requestArtifactDecision: async () => {
                            const decision: RuntimeInteractionRequest = {
                                ...interaction,
                                type: RuntimeInteractionTypes.TEXT,
                                prompt: interaction.prompt,
                                allowEmpty: true,
                                placeholder: interaction.placeholder || "Feedback (leave empty to accept)",
                            };
                            return await requestBrowserQuestion(review, {
                                context,
                                acpSessionId,
                                interaction: decision,
                                signal: reviewSignal,
                            });
                        },
                    }),
                ]);
            }
            if (
                interaction.type !== RuntimeInteractionTypes.SELECT &&
                interaction.type !== RuntimeInteractionTypes.TEXT &&
                interaction.type !== RuntimeInteractionTypes.APPROVAL
            ) {
                return {
                    outcome: RuntimeInteractionOutcomes.UNSUPPORTED,
                    message: `ACP interaction type is unsupported: ${interaction.type}`,
                };
            }
            if (!supportsFormElicitation(clientCapabilities)) {
                return presentChatQuestion
                    ? await presentChatQuestion(interaction, signal)
                    : {
                          outcome: RuntimeInteractionOutcomes.UNSUPPORTED,
                          message: "Chat questions are unavailable.",
                      };
            }
            const response = await deliver(() =>
                requestClient(
                    context,
                    methods.client.elicitation.create,
                    {
                        mode: "form",
                        sessionId: acpSessionId,
                        message: interaction.prompt,
                        requestedSchema: buildSchema(interaction),
                        _meta: {
                            runwield: {
                                interactionId: interaction.id,
                                interactionType: interaction.type,
                                ...(interaction.otherOptionValue
                                    ? { otherOptionValue: interaction.otherOptionValue }
                                    : {}),
                            },
                        },
                    },
                    signal,
                ),
            );
            const action = response?.action;
            if (action === "cancel" || action === "decline") {
                return { outcome: RuntimeInteractionOutcomes.CANCELED, message: `ACP elicitation ${action}.` };
            }
            if (action !== "accept") {
                throw new InteractionPresenterUnavailableError();
            }
            const value = response?.content?.answer;
            if (interaction.type === RuntimeInteractionTypes.TEXT) {
                const text = typeof value === "undefined" ? "" : String(value);
                if (!interaction.allowEmpty && !text.trim()) {
                    return {
                        outcome: RuntimeInteractionOutcomes.UNSUPPORTED,
                        message: "An answer is required.",
                    };
                }
                return {
                    outcome: RuntimeInteractionOutcomes.TEXT,
                    value: text,
                };
            }
            const valueText = typeof value === "undefined" ? "" : String(value);
            const option = (interaction.options || []).find((item) => item.value === valueText);
            if ((interaction.options || []).length && !option) {
                return {
                    outcome: RuntimeInteractionOutcomes.UNSUPPORTED,
                    message: `ACP elicitation returned invalid option: ${valueText}`,
                };
            }
            if (interaction.type === RuntimeInteractionTypes.APPROVAL) {
                if (!isApprovalAcceptedValue(interaction, valueText)) {
                    return {
                        outcome: RuntimeInteractionOutcomes.CANCELED,
                        value: false,
                        valueLabel: option?.label || valueText,
                        message: "Approval was not accepted.",
                    };
                }
                return {
                    outcome: RuntimeInteractionOutcomes.ACCEPTED,
                    value: true,
                };
            }
            return {
                outcome: RuntimeInteractionOutcomes.SELECTED,
                value: valueText,
                valueLabel: option?.label || valueText,
                ...(interaction.otherOptionValue && valueText === interaction.otherOptionValue
                    ? { otherText: String(response?.content?.otherAnswer ?? "") }
                    : {}),
            };
        },
    };
}
