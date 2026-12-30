/**
 * @module apps/tui/runtime-interaction-adapter
 * TUI implementation of the adapter-neutral SessionRuntime interaction port.
 */

import { isArtifactKind } from "@runwield/resources/artifact-kind";
import {
    isApprovalAcceptedValue,
    RuntimeInteractionOutcomes,
    RuntimeInteractionTypes,
} from "@runwield/session-runtime/interactions";
import { runCodeReview } from "@runwield/browser-review/code-review";
import { submitPlanForReview } from "@runwield/browser-review/plan-review";
import { startArtifactReadSurface } from "@runwield/browser-review/review-launcher";

import type { BrowserPort } from "@runwield/resources/browser";
import type { RuntimeInteractionAdapter } from "@runwield/session-runtime/interactions";
import type { UiAPI } from "./api.ts";
import { formatReviewLink } from "./blocks.ts";

export interface TuiInteractionPorts {
    browser: BrowserPort;
}

type ArtifactReadOptions = Parameters<typeof startArtifactReadSurface>[0];

/** Metadata is supplied by the JavaScript SessionRuntime interaction broker. */
export interface TuiArtifactReviewMetadata extends Omit<ArtifactReadOptions, "browser" | "path"> {
    artifactPath?: ArtifactReadOptions["path"];
}

export type TuiPlanReviewMetadata = Omit<Parameters<typeof submitPlanForReview>[0], "browser" | "signal">;
export type TuiCodeReviewMetadata = Omit<Parameters<typeof runCodeReview>[0], "browser" | "signal">;

type TuiInteractionUi = Pick<
    UiAPI,
    | "appendSystemMessage"
    | "getActiveToolBlock"
    | "promptSelect"
    | "promptText"
    | "setBusy"
    | "setValidationPanelVisible"
    | "startToolExecution"
> &
    Partial<Pick<UiAPI, "abortActivePrompt" | "requestRender">>;

async function waitForPrompt(
    uiAPI: Pick<TuiInteractionUi, "abortActivePrompt">,
    signal: AbortSignal | undefined,
    openPrompt: () => Promise<string | null>,
): Promise<string | null> {
    if (signal?.aborted) return null;
    const abort = () => uiAPI.abortActivePrompt?.();
    signal?.addEventListener("abort", abort, { once: true });
    try {
        return await openPrompt();
    } finally {
        signal?.removeEventListener("abort", abort);
    }
}

export function createTuiInteractionAdapter(
    uiAPI: TuiInteractionUi,
    ports: TuiInteractionPorts,
): RuntimeInteractionAdapter {
    return {
        supportsInteraction(type) {
            return (
                type === RuntimeInteractionTypes.PLAN_DEVIATION_CONFIRMATION ||
                type === RuntimeInteractionTypes.ARTIFACT_REVIEW
            );
        },
        async requestInteraction(request, signal) {
            // The interview tool result records the final answers, including any Other follow-up.
            const isInterview = request._meta?.source === "user_interview";
            if (request.type === RuntimeInteractionTypes.SELECT || request.type === RuntimeInteractionTypes.APPROVAL) {
                const value = await waitForPrompt(uiAPI, signal, () =>
                    uiAPI.promptSelect(
                        request.prompt,
                        request.options || [],
                        isInterview || request._meta?.presentation === "code_review_offer"
                            ? { persistResult: false }
                            : undefined,
                    ),
                );
                if (value === null) return { outcome: RuntimeInteractionOutcomes.CANCELED };
                const option = (request.options || []).find((item) => item.value === value);
                if ((request.options || []).length && !option) {
                    return {
                        outcome: RuntimeInteractionOutcomes.UNSUPPORTED,
                        message: `Select prompt returned invalid option: ${value}`,
                    };
                }
                if (request.type === RuntimeInteractionTypes.APPROVAL) {
                    if (!isApprovalAcceptedValue(request, value)) {
                        return {
                            outcome: RuntimeInteractionOutcomes.CANCELED,
                            value: false,
                            valueLabel: option?.label || String(value),
                            message: "Approval was not accepted.",
                        };
                    }
                    return { outcome: RuntimeInteractionOutcomes.ACCEPTED, value: true };
                }
                return {
                    outcome: RuntimeInteractionOutcomes.SELECTED,
                    value,
                    valueLabel: option?.label || String(value),
                };
            }
            if (request.type === RuntimeInteractionTypes.TEXT) {
                const value = await waitForPrompt(uiAPI, signal, () =>
                    uiAPI.promptText(request.prompt, {
                        defaultValue: request.defaultValue,
                        placeholder: request.placeholder,
                        allowEmpty: request.allowEmpty,
                        persistResult: !isInterview,
                    }),
                );
                if (value === null) return { outcome: RuntimeInteractionOutcomes.CANCELED };
                return { outcome: RuntimeInteractionOutcomes.TEXT, value };
            }
            if (request.type === RuntimeInteractionTypes.ARTIFACT_REVIEW) {
                const meta = (request._meta || {}) as TuiArtifactReviewMetadata;
                const artifactKind = isArtifactKind(meta.artifactKind) ? meta.artifactKind : "report";
                uiAPI.setBusy?.(false);
                const surface = await startArtifactReadSurface({
                    cwd: meta.cwd,
                    markdown: meta.markdown,
                    artifactKind,
                    title: meta.title,
                    path: meta.artifactPath,
                    browser: ports.browser,
                });
                try {
                    const feedback = await uiAPI.promptText(request.prompt, {
                        placeholder: request.placeholder,
                        allowEmpty: true,
                    });
                    if (feedback === null) return { outcome: RuntimeInteractionOutcomes.CANCELED };
                    return { outcome: RuntimeInteractionOutcomes.TEXT, value: feedback };
                } finally {
                    await surface.stop();
                    uiAPI.setBusy?.(true);
                }
            }
            if (request.type === RuntimeInteractionTypes.PLAN_DEVIATION_CONFIRMATION) {
                const prompt = [
                    "Plan Deviation confirmation",
                    typeof request.prompt === "string" ? request.prompt.trim() : "",
                ]
                    .filter(Boolean)
                    .join("\n\n");
                const options =
                    request.options && request.options.length
                        ? request.options
                        : [
                              { value: "confirm", label: "Confirm Plan Deviation" },
                              { value: "cancel", label: "Cancel; keep the original Plan requirement" },
                          ];
                const value = await uiAPI.promptSelect(prompt, options);
                if (value === null || value === "cancel") return { outcome: RuntimeInteractionOutcomes.CANCELED };
                if (value !== "confirm") {
                    return {
                        outcome: RuntimeInteractionOutcomes.UNSUPPORTED,
                        message: `Plan Deviation prompt returned invalid option: ${value}`,
                    };
                }
                return { outcome: RuntimeInteractionOutcomes.ACCEPTED, value: true };
            }
            if (request.type === RuntimeInteractionTypes.PLAN_REVIEW) {
                const meta = request._meta ?? {};
                if (
                    !meta.cwd ||
                    !meta.planId ||
                    !meta.planName ||
                    typeof meta.planContent !== "string" ||
                    !meta.expectedRevision
                ) {
                    return {
                        outcome: RuntimeInteractionOutcomes.UNSUPPORTED,
                        message: "Plan Review requires a saved Plan and the revision to display.",
                    };
                }
                const toolBlock = request.toolCallId ? uiAPI.getActiveToolBlock?.(request.toolCallId) : undefined;
                const reviewBlock = toolBlock
                    ? undefined
                    : uiAPI.startToolExecution?.(
                          `plan-review:${request.id || crypto.randomUUID()}`,
                          "write_plan",
                          `write_plan: ${meta.planName}`,
                          { mode: "review" },
                      );
                const block = toolBlock ?? reviewBlock;
                block?.setOutput("Opening Plan review.");
                uiAPI.setBusy?.(false);
                let status = "Plan review could not be opened.";
                let failed = true;
                try {
                    // Keep the editor available for immediate commands; ordinary input stays queued.
                    const result = await submitPlanForReview({
                        cwd: meta.cwd,
                        sequenceDocuments: meta.sequenceDocuments,
                        displayedVersion: meta.displayedVersion,
                        refreshPlanReview: meta.refreshPlanReview,
                        planId: meta.planId,
                        planName: meta.planName,
                        planPath: meta.planPath,
                        planContent: meta.planContent,
                        expectedRevision: meta.expectedRevision,
                        changed: meta.changed,
                        previousPlan: meta.previousPlan,
                        reviewConversation: meta.reviewConversation,
                        agentLabel: typeof meta.agentLabel === "string" ? meta.agentLabel : undefined,
                        triageMeta: meta.triageMeta,
                        onOutput: typeof meta.onOutput === "function" ? meta.onOutput : undefined,
                        onSurfaceReady: (surface) => {
                            // Agent calls publish the URL through their tool update.
                            if (!toolBlock) {
                                const link = formatReviewLink("Review Plan", surface.url);
                                if (reviewBlock) {
                                    reviewBlock.setOutput(link);
                                    uiAPI.requestRender?.();
                                } else {
                                    uiAPI.appendSystemMessage(link);
                                }
                            }
                            return meta.onSurfaceReady?.(surface);
                        },
                        signal,
                        browser: ports.browser,
                    });
                    failed = false;
                    status =
                        result.canceled || result.exit
                            ? "Plan review ended without a decision."
                            : "Plan review finished.";
                    return {
                        outcome: result.canceled
                            ? RuntimeInteractionOutcomes.CANCELED
                            : result.approved || (meta.changed && result.documentRevision)
                              ? RuntimeInteractionOutcomes.ACCEPTED
                              : RuntimeInteractionOutcomes.SELECTED,
                        _meta: result,
                    };
                } finally {
                    // The tool call supplies its own final result. Do not keep showing the old URL.
                    block?.setOutput(status);
                    reviewBlock?.endExecution(failed, null);
                    uiAPI.setBusy?.(true);
                }
            }
            if (request.type === RuntimeInteractionTypes.CODE_REVIEW) {
                const meta = (request._meta || {}) as TuiCodeReviewMetadata;
                const block = uiAPI.startToolExecution?.(
                    `code-review:${request.id || crypto.randomUUID()}`,
                    "code_review",
                    "Code Review",
                );
                block?.setExpanded?.(true);
                block?.setOutput("Waiting for Code Review. Opening browser review UI.");
                uiAPI.setBusy?.(false);
                uiAPI.setValidationPanelVisible?.(false);
                let status = "Code Review ended without a decision.";
                let failed = false;
                try {
                    const result = await runCodeReview({
                        planName: meta.planName,
                        planTitle: meta.planTitle,
                        diffText: meta.diffText,
                        sourceTrees: meta.sourceTrees,
                        readCodeReviewSnapshot: meta.readCodeReviewSnapshot,
                        planContent: meta.planContent,
                        planAttrs: meta.planAttrs,
                        executionCwd: meta.executionCwd,
                        guidedReview: meta.guidedReview,
                        reviewConversation: meta.reviewConversation,
                        agentLabel: typeof meta.agentLabel === "string" ? meta.agentLabel : undefined,
                        signal,
                        browser: ports.browser,
                        onSurfaceReady: (surface) => {
                            const text = [
                                `Plan name: docs/plans/${meta.planName}.md`,
                                formatReviewLink("Review Code", surface.url),
                                "Status: Waiting for Code Review.",
                                surface.opened ? "Browser opened." : "Open the review link to continue.",
                            ].join("\n");
                            if (block) block.setOutput(text);
                            else uiAPI.appendSystemMessage(text);
                            if (typeof meta.onSurfaceReady === "function") meta.onSurfaceReady(surface);
                        },
                    });
                    status =
                        result.canceled || result.exit
                            ? `Code Review canceled; approval is still pending. Retry or /load-plan ${meta.planName} to reopen it.`
                            : result.approved
                              ? "Code Review approved."
                              : "Code Review feedback received.";
                    return {
                        outcome:
                            result.canceled || result.exit
                                ? RuntimeInteractionOutcomes.CANCELED
                                : result.approved
                                  ? RuntimeInteractionOutcomes.ACCEPTED
                                  : RuntimeInteractionOutcomes.SELECTED,
                        _meta: result,
                    };
                } catch (error) {
                    failed = true;
                    status = "Code Review could not be opened.";
                    throw error;
                } finally {
                    // A stopped surface must not leave an apparently live token in the card.
                    block?.setOutput(status);
                    block?.endExecution(failed, null);
                    uiAPI.setValidationPanelVisible?.(true);
                    uiAPI.setBusy?.(true);
                }
            }
            return {
                outcome: RuntimeInteractionOutcomes.UNSUPPORTED,
                message: `Unsupported interaction type: ${request.type}`,
            };
        },
        cancelAll() {
            uiAPI.abortActivePrompt?.();
        },
    };
}
