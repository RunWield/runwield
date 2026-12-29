/** Shared conversation renderer. It consumes live or replay events, never a Runtime. */
import { formatReviewLink } from "./blocks.ts";
import { deliveryReportMarkdown, sessionArtifactLink } from "./delivery-report-markdown.ts";
import type { ToolResult } from "@runwield/pi-ai/turn";
import type { JsonValue } from "@runwield/parsing/jsonc";
import type { AgentMessageAppender, ToolExecutionBlockApi, UiAPI } from "./api.ts";
import { isStandaloneWorkflowToolCall } from "@runwield/workflow-presentation/tools";
import {
    RuntimeEventTypes,
    type RuntimeToolIdentity,
    type SessionRuntimeEvent,
} from "@runwield/session-runtime/events";

import type { ProjectedRuntimeEvent } from "@runwield/session-runtime/transcript";

const HIDDEN_TOOL_BLOCK_NAMES = new Set(["task_completed", "review_complete", "triage_report", "user_interview"]);

interface RuntimeDisplayImage {
    base64: string;
    mimeType: string;
}

type RuntimeDisplayEvent = SessionRuntimeEvent | ProjectedRuntimeEvent;

function collectDetailDisplayImage(image: JsonValue): RuntimeDisplayImage[] {
    if (!image || typeof image !== "object" || Array.isArray(image)) return [];
    return typeof image.base64 === "string" && typeof image.mimeType === "string"
        ? [{ base64: image.base64, mimeType: image.mimeType }]
        : [];
}

function collectRuntimeDisplayImages(event: ToolResult): RuntimeDisplayImage[] {
    const contentImages = Array.isArray(event.content)
        ? event.content.flatMap((block) =>
              block?.type === "image" && typeof block.data === "string" && typeof block.mimeType === "string"
                  ? [{ base64: block.data, mimeType: block.mimeType }]
                  : [],
          )
        : [];
    const details = Array.isArray(event.details) ? null : event.details;
    const detailImages = Array.isArray(details?.runwieldDisplayImages)
        ? details.runwieldDisplayImages.flatMap(collectDetailDisplayImage)
        : [];
    const images: RuntimeDisplayImage[] = [];
    const seen = new Set();
    for (const image of [...contentImages, ...detailImages]) {
        const key = `${image.mimeType}:${image.base64}`;
        if (seen.has(key)) continue;
        seen.add(key);
        images.push(image);
    }
    return images;
}

function interviewSummary(details: ToolResult["details"]): string {
    if (!details || Array.isArray(details) || !Array.isArray(details.answers)) return "";
    return details.answers
        .flatMap((answer) => {
            if (!answer || typeof answer !== "object" || Array.isArray(answer) || typeof answer.prompt !== "string")
                return [];
            const { prompt, value, valueLabel, otherText } = answer;
            if (typeof value !== "string" && typeof value !== "boolean") return [];
            const selection = typeof valueLabel === "string" ? valueLabel : String(value);
            const response = typeof otherText === "string" ? `Other: ${otherText}` : selection;
            return [`${prompt}\nAnswer: ${response}`];
        })
        .join("\n\n");
}

function toolBlockTitle(toolName: string, title: string, isPlanReview: boolean): string {
    if (toolName === "plan_written") return title.replace(/^plan_written\b/, "write_plan");
    return isPlanReview ? `write_plan · ${title}` : title;
}

export function createTuiDisplayConsumer(uiAPI: UiAPI, sessionId?: string) {
    const planReviewCalls = new Set<string>();
    const updatePlanToolTitle = (block: ToolExecutionBlockApi, event: RuntimeToolIdentity) => {
        if (event.toolName !== "read_plan" && event.toolName !== "write_plan") return;
        const title = toolBlockTitle(event.toolName, event.title, planReviewCalls.has(event.toolCallId));
        if (title !== block.headerText) block.setTitle(title);
    };
    const assistantMessages = new Map<string, AgentMessageAppender>();
    const thinkingMessages = new Map<string, ReturnType<NonNullable<UiAPI["appendThinkingStart"]>>>();
    return {
        consume(event: RuntimeDisplayEvent) {
            const value = event;
            switch (value.type) {
                case RuntimeEventTypes.USER_MESSAGE:
                    if (!(typeof value.text === "string" && value.text.startsWith("!") && value.images.length === 0)) {
                        uiAPI.appendUserMessage?.(value.text);
                        // Older named invocations can retain image references without embedded data.
                        for (const image of value.images) {
                            if (image.base64 && image.mimeType) uiAPI.appendImage?.(image.base64, image.mimeType);
                        }
                    }
                    break;
                case RuntimeEventTypes.ASSISTANT_TEXT_DELTA: {
                    const messageId = value.messageId;
                    let appender = assistantMessages.get(messageId);
                    if (!appender) {
                        appender = uiAPI.appendAgentMessageStart(value.agentName);
                        assistantMessages.set(messageId, appender);
                    }
                    appender.appendText(value.delta);
                    break;
                }
                case RuntimeEventTypes.ASSISTANT_THINKING_DELTA: {
                    if (value._meta?.replay) break;
                    if (!uiAPI.appendThinkingStart) break;
                    const messageId = value.messageId;
                    let appender = thinkingMessages.get(messageId);
                    if (!appender) {
                        appender = uiAPI.appendThinkingStart();
                        thinkingMessages.set(messageId, appender);
                    }
                    appender.appendDelta(value.delta);
                    break;
                }
                case RuntimeEventTypes.ASSISTANT_THINKING_END: {
                    if (value._meta?.replay) break;
                    const messageId = value.messageId;
                    thinkingMessages.get(messageId)?.end();
                    thinkingMessages.delete(messageId);
                    break;
                }
                case RuntimeEventTypes.TOOL_START: {
                    if (!uiAPI.startToolExecution || HIDDEN_TOOL_BLOCK_NAMES.has(value.toolName)) break;
                    const { toolCallId, toolName, args } = value;
                    const isPlanReview = toolName === "write_plan" && isStandaloneWorkflowToolCall(toolName, args);
                    if (isPlanReview) planReviewCalls.add(toolCallId);
                    uiAPI.startToolExecution(
                        toolCallId,
                        toolName,
                        toolBlockTitle(toolName, value.title, isPlanReview),
                        args,
                    );
                    break;
                }
                case RuntimeEventTypes.TOOL_UPDATE: {
                    const block = uiAPI.getActiveToolBlock?.(value.toolCallId);
                    if (!block) break;
                    updatePlanToolTitle(block, value);
                    const details = Array.isArray(value.details) ? null : value.details;
                    const url = value.toolName === "write_plan" && !value._meta?.replay ? details?.reviewUrl : null;
                    if (typeof url === "string" && url) {
                        block.setOutput(formatReviewLink("Review Plan", url));
                        uiAPI.requestRender();
                    } else {
                        block.setOutput(value.output);
                    }
                    break;
                }
                case RuntimeEventTypes.TOOL_END: {
                    if (value.toolName === "user_interview") {
                        const summary = interviewSummary(value.details);
                        if (summary) uiAPI.appendSystemMessage(summary);
                        break;
                    }
                    const block = uiAPI.getActiveToolBlock?.(value.toolCallId);
                    const images = collectRuntimeDisplayImages(value);
                    if (
                        !block &&
                        value.toolName === "task_completed" &&
                        !Array.isArray(value.details) &&
                        value.details?.outcome === "pair_completion_checkpoint" &&
                        value.output
                    ) {
                        uiAPI.appendSystemMessage(value.output, false, "Pair checkpoint");
                    }
                    if (block) {
                        updatePlanToolTitle(block, value);
                        block.setOutput(value.output);
                        for (const image of images) block.appendDisplayImage?.(image.base64, image.mimeType);
                        block.endExecution(value.isError, value.durationMs);
                    } else {
                        for (const image of images) uiAPI.appendImage?.(image.base64, image.mimeType);
                    }
                    planReviewCalls.delete(value.toolCallId);
                    break;
                }
                case RuntimeEventTypes.TURN_END:
                    assistantMessages.clear();
                    for (const appender of thinkingMessages.values()) appender.end();
                    thinkingMessages.clear();
                    break;
                case RuntimeEventTypes.SYSTEM_STATUS: {
                    const report = value.validationProgress?.deliveryReport;
                    const link = value.artifactLink;
                    uiAPI.appendSystemMessage(
                        report
                            ? deliveryReportMarkdown(report, sessionId)
                            : link
                              ? `${value.message} ${sessionArtifactLink(link.title, link.artifactId, sessionId)}`
                              : value.message,
                        value.level === "error",
                        value.header,
                        report ? { deliveryReport: true } : undefined,
                        report ? value.messageId : undefined,
                    );
                    break;
                }
                case RuntimeEventTypes.CANCELLATION:
                    if (value.message) uiAPI.appendSystemMessage(value.message, false, "RunWield");
                    break;
                case RuntimeEventTypes.TERMINAL_ERROR:
                    if (!value.messageAlreadyReported) uiAPI.appendSystemMessage(value.message, true);
                    break;
            }
        },
        dispose() {
            planReviewCalls.clear();
            for (const appender of thinkingMessages.values()) appender.end();
            thinkingMessages.clear();
            assistantMessages.clear();
        },
    };
}
