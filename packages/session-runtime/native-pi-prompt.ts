import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { agentRegistry, type AgentDefinition } from "@runwield/agents";
import { codingAgent } from "@runwield/pi-ai/coding-agent";
import { modelPreferences } from "@runwield/pi-ai/model-presets";
import { getNativeModelRegistry, type RunWieldModel } from "@runwield/pi-ai/models";
import { getCwd } from "@runwield/resources/home";
import { workflowMetrics, type WorkflowMetricResult } from "@runwield/workflow/metrics";
import { emitHostedSessionRuntimeEvent } from "./event-publication.ts";
import { RuntimeEventTypes, type ImageAttachment, type RuntimeQueuedMessage } from "./events.ts";
import type { SessionImageInput } from "./execution-backend.ts";
import type { HostedSession } from "./hosted-session.ts";
import { sessionImageAttachments } from "./image-attachments.ts";
import { nativePiPromptCompaction } from "./native-prompt-compaction.ts";
import { nativePiRequestGuards } from "./native-request-guards.ts";
import type { NativePiSessionEventSubscription } from "./native-session-events.ts";
import { appendDebugLog, shouldWriteDebugLog } from "./session-debug-log.ts";

const { primary: primaryAgentIds } = agentRegistry.ids;

export interface SessionModelContext {
    runWieldProjectRoot?: string;
    runWieldModelRegistry?: ReturnType<typeof getNativeModelRegistry>;
    modelRegistry?: ReturnType<typeof getNativeModelRegistry>;
}
interface LegacyTextBlock {
    text?: string;
}

interface RunPromptOptions {
    session: AgentSession;
    agentDef: AgentDefinition;
    agentName: string;
    userRequest: string;
    /** Used only for debug log. */
    finalSystemPrompt: string;
    images?: SessionImageInput[];
    nativeEvents: NativePiSessionEventSubscription;
    resolvedModel?: RunWieldModel;
    resolvedThinkingLevel?: string;
    cwd?: string;
    debugLogPath?: string;
    signal?: AbortSignal;
    disableAutoCompaction?: boolean;
    hostedSession?: HostedSession;
    transitionSteering?: AgentTransitionSteeringEntry[];
    onTransitionSteeringConsumed?: () => void;
    requestId?: string;
    beforeDispatch?: () => Promise<void>;
}

export interface AgentTransitionSteeringEntry {
    text: string;
    images: ImageAttachment[];
    message?: RuntimeQueuedMessage;
}

export function buildAgentTransitionPrompt(
    userRequest: string,
    images: ImageAttachment[],
    steering: AgentTransitionSteeringEntry[],
) {
    const steeringText = steering
        .map((entry) => entry.text.trim())
        .filter(Boolean)
        .join("\n\n");
    return {
        text: steeringText
            ? `${userRequest}\n\nUser steering received during Agent handoff:\n${steeringText}`
            : userRequest,
        images: [...images, ...steering.flatMap((entry) => entry.images || [])],
    };
}

function agentTransitionSteeringSignature(steering: AgentTransitionSteeringEntry[]) {
    return JSON.stringify(
        steering.map((entry) => ({
            id: entry.message?.id,
            text: entry.text,
            images: entry.images,
        })),
    );
}

/**
 * Run a single prompt() on an already-constructed AgentSession with attached subscribers.
 * Handles debug logging, defensive stream cleanup, and per-turn state reset.
 */
export async function runPrompt({
    session,
    agentDef,
    agentName,
    userRequest,
    finalSystemPrompt,
    images,
    nativeEvents,
    resolvedModel,
    resolvedThinkingLevel,
    cwd,
    debugLogPath,
    signal,
    disableAutoCompaction = false,
    hostedSession,
    transitionSteering = [],
    onTransitionSteeringConsumed,
    requestId = `prompt:${crypto.randomUUID()}`,
    beforeDispatch,
}: RunPromptOptions): Promise<AgentMessage[]> {
    const projectRoot = cwd || (session as SessionModelContext).runWieldProjectRoot || hostedSession?.cwd || getCwd();
    const baseImages = images || [];
    let transitionPrompt = buildAgentTransitionPrompt(userRequest, baseImages, transitionSteering);
    let rawText = transitionPrompt.text;
    let rawImages = transitionPrompt.images;
    let fallback =
        rawImages.length > 0 && !sessionImageAttachments.modelSupportsImages(session.model)
            ? await sessionImageAttachments.resolveVisionFallback(
                  (session as SessionModelContext).runWieldModelRegistry ||
                      (session as SessionModelContext).modelRegistry ||
                      getNativeModelRegistry(),
                  projectRoot,
              )
            : undefined;
    let preparedImages = sessionImageAttachments.prepareForTurn({
        text: rawText,
        images: rawImages,
        activeModel: session.model,
        fallbackModelRef: fallback?.modelRef,
    });
    if (!preparedImages.ok) throw new Error(preparedImages.message);

    const debugEnabled = shouldWriteDebugLog(debugLogPath);
    if (debugEnabled) {
        const startTitle =
            agentName === primaryAgentIds.ROUTER
                ? "ROUTER INVOCATION START"
                : `AGENT INVOCATION START: ${agentDef.name} (${agentName})`;
        const logEntry = [
            `Event: ${startTitle}`,
            `Timestamp: ${new Date().toISOString()}`,
            `Agent: ${agentDef.displayName} (${agentName})`,
            `Provider: ${resolvedModel?.provider || "(session default)"}`,
            `Model: ${resolvedModel?.id || "(session default)"}`,
            `Model Name: ${resolvedModel?.name || "(not available)"}`,
            `Thinking Level: ${resolvedThinkingLevel || "(default)"}`,
            `Execution CWD: ${cwd}`,
            `System Prompt:`,
            finalSystemPrompt,
            `User Request:`,
            preparedImages.text,
            "",
        ].join("\n");
        appendDebugLog(debugLogPath, logEntry);
    }

    let promptError: Error | null = null;
    const abortPrompt = () => {
        try {
            session.abort();
        } catch (_e) {
            // Cancellation is best effort; the active prompt still observes the AbortSignal check below.
        }
    };
    const maxModelRequests = modelPreferences.maxModelRequests(projectRoot, agentName);
    let limitMetric: Promise<WorkflowMetricResult> | undefined;
    const loopGuard = nativePiRequestGuards.attachRunawayLoopGuard({
        session,
        requestId,
        hostedSession,
        maxModelRequests,
        onModelRequestLimit(modelRequestCount) {
            limitMetric = workflowMetrics.recording.record(
                {
                    v: 2,
                    recorderId: crypto.randomUUID(),
                    seq: 0,
                    category: "execution",
                    event: "model_request_limit_reached",
                    requestId,
                    managedSessionId: hostedSession?.id,
                    agent: agentName,
                    backend: "pi",
                    provider: session.model?.provider,
                    model: session.model?.id,
                    modelRequestCount,
                    maxModelRequests,
                },
                projectRoot,
            );
        },
    });

    nativeEvents.resetTurn(signal);
    try {
        signal?.throwIfAborted();
        loopGuard.throwIfStopped();
        signal?.addEventListener("abort", abortPrompt, { once: true });
        while (true) {
            loopGuard.throwIfStopped();
            if (hostedSession) {
                await hostedSession.waitForAgentSteeringPreparations();
                signal?.throwIfAborted();
                hostedSession.assertGeneratedTaskDispatchAvailable();
                const availableSteering = hostedSession.listAgentTransitionSteering();
                transitionSteering.splice(0, transitionSteering.length, ...availableSteering);
                transitionPrompt = buildAgentTransitionPrompt(userRequest, baseImages, transitionSteering);
                rawText = transitionPrompt.text;
                rawImages = transitionPrompt.images;
                if (rawImages.length > 0 && !sessionImageAttachments.modelSupportsImages(session.model) && !fallback) {
                    fallback = await sessionImageAttachments.resolveVisionFallback(
                        (session as SessionModelContext).runWieldModelRegistry ||
                            (session as SessionModelContext).modelRegistry ||
                            getNativeModelRegistry(),
                        projectRoot,
                    );
                }
                preparedImages = sessionImageAttachments.prepareForTurn({
                    text: rawText,
                    images: rawImages,
                    activeModel: session.model,
                    fallbackModelRef: fallback?.modelRef,
                });
                if (!preparedImages.ok) throw new Error(preparedImages.message);
            }

            if (disableAutoCompaction) {
                nativePiPromptCompaction.requirePromptFit({
                    session,
                    prompt: preparedImages,
                    model: resolvedModel ?? session.model,
                });
            } else {
                await nativePiPromptCompaction.preparePrompt({ session, prompt: preparedImages, agentName });
            }
            signal?.throwIfAborted();
            if (!hostedSession) {
                if (beforeDispatch) await beforeDispatch();
                break;
            }

            await hostedSession.waitForAgentSteeringPreparations();
            signal?.throwIfAborted();
            if (hostedSession.hasAgentSteeringPreparations()) continue;
            const latestSteering = hostedSession.listAgentTransitionSteering();
            if (
                agentTransitionSteeringSignature(latestSteering) !==
                agentTransitionSteeringSignature(transitionSteering)
            )
                continue;
            loopGuard.throwIfStopped();
            // Claim the wake at dispatch so cancellation during preparation leaves user steering untouched.
            hostedSession.claimGeneratedTaskDispatch();
            const consumedSteering = hostedSession.consumeAgentTransitionSteering();
            try {
                if (beforeDispatch) await beforeDispatch();
            } catch (error) {
                hostedSession.restoreAgentTransitionSteering(consumedSteering);
                throw error;
            }
            transitionSteering.splice(0, transitionSteering.length, ...consumedSteering);
            publishTransitionSteeringConsumption(hostedSession, consumedSteering);
            onTransitionSteeringConsumed?.();
            const transitionId = hostedSession.getAgentTransitionId?.();
            if (transitionId) hostedSession.completeAgentTransition(transitionId);
            break;
        }
        loopGuard.throwIfStopped();
        await codingAgent.prompt(session, preparedImages);
        loopGuard.throwIfStopped();
        signal?.throwIfAborted();
        await session.agent.waitForIdle();
        loopGuard.throwIfStopped();
    } catch (error) {
        promptError = error instanceof Error ? error : new Error(String(error));
        throw error;
    } finally {
        loopGuard.dispose();
        signal?.removeEventListener("abort", abortPrompt);
        // Defensive cleanup handles abort/error paths where thinking_end may never fire.
        nativeEvents.endTurn();
        if (limitMetric) await limitMetric;

        if (debugEnabled) {
            const messages = session.agent.state.messages;
            const summary = extractAssistantSummary(messages);
            const invokedToolNames = nativeEvents.drainInvokedToolNames();
            const logEntry =
                agentName === primaryAgentIds.ROUTER
                    ? [
                          `Event: ROUTER INVOCATION END`,
                          `Timestamp: ${new Date().toISOString()}`,
                          `Provider: ${resolvedModel?.provider || "(session default)"}`,
                          `Model: ${resolvedModel?.id || "(session default)"}`,
                          `Thinking Level: ${resolvedThinkingLevel || "(default)"}`,
                          `Router Tools Used: ${invokedToolNames.join(", ") || "(none)"}`,
                          promptError ? `Status: ERROR (${promptError.message})` : `Status: OK`,
                          "",
                      ].join("\n")
                    : [
                          `Event: AGENT INVOCATION END: ${agentDef.name} (${agentName})`,
                          `Timestamp: ${new Date().toISOString()}`,
                          `Provider: ${resolvedModel?.provider || "(session default)"}`,
                          `Model: ${resolvedModel?.id || "(session default)"}`,
                          `Thinking Level: ${resolvedThinkingLevel || "(default)"}`,
                          `Tools Used: ${invokedToolNames.join(", ") || "(none)"}`,
                          promptError ? `Status: ERROR (${promptError.message})` : `Status: OK`,
                          `Summary:`,
                          summary || "(empty)",
                          "",
                      ].join("\n");
            appendDebugLog(debugLogPath, logEntry);
        }
    }

    return session.agent.state.messages;
}

export function publishTransitionSteeringConsumption(
    hostedSession: HostedSession,
    transitionSteering: AgentTransitionSteeringEntry[],
) {
    for (const entry of transitionSteering) {
        if (!entry.message) continue;
        emitHostedSessionRuntimeEvent(hostedSession, {
            type: RuntimeEventTypes.QUEUED_MESSAGE_CHANGED,
            status: "consumed",
            message: entry.message,
        });
        emitHostedSessionRuntimeEvent(hostedSession, {
            type: RuntimeEventTypes.USER_MESSAGE,
            messageId: entry.message.id,
            text: entry.message.text,
            images: entry.message.images.map((image) => ({ ...image })),
        });
    }
}

function extractAssistantSummary(messages: AgentMessage[]): string {
    for (let i = messages.length - 1; i >= 0; i--) {
        const message = messages[i];
        if (!message || message.role !== "assistant" || !Array.isArray(message.content)) continue;

        const text = message.content
            .map((contentBlock) => {
                if (!contentBlock || typeof contentBlock !== "object") return "";
                const block = contentBlock as LegacyTextBlock;
                return typeof block.text === "string" ? block.text : "";
            })
            .join(" ")
            .replace(/\s+/g, " ")
            .trim();

        if (!text) continue;
        if (text.length > 240) return `${text.slice(0, 237)}...`;
        return text;
    }

    return "";
}
