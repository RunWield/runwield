import { recordValidationLifecycleEvent } from "@runwield/workflow/validation-lifecycle";
import type { PlanHumanReviewMetadata } from "@runwield/plans/lifecycle";
import { readDeliveryEvidence, recordDeliveryEvidence } from "@runwield/workflow/delivery-evidence";
/**
 * @module shared/workflow/validation-human-review
 * The Code Review phase: asking the user to review the diff, handling
 * approval/feedback/closed-window, and persisting the review metadata.
 */

import { getCodeReviewMode, getGuidedReviewMode } from "../settings.ts";
import { agentRegistry } from "@runwield/agents";
import { recordPlanHumanReview } from "@runwield/plans/checkout-transitions";
import type { CodeReviewAnnotation, ValidationInteractionResponse } from "@runwield/workflow/host-contract";
import { ValidationInteractionTypes } from "@runwield/workflow/decisions";
import type { PhaseContext, ValidationLoopArgs, ValidationPhaseResult } from "./validation-types.ts";
import type { UserActionPause } from "@runwield/workflow/decisions";
import { getPlanAttrs, readSemanticRoundState } from "./validation-context.ts";
import { workflowMetrics } from "@runwield/workflow/metrics";
import { getWorktreeReviewDiff } from "@runwield/project-runtime/git-snapshot";
import { emitProgress } from "@runwield/workflow/validation-feedback";
import { pauseForUserAction, requestInteraction } from "@runwield/workflow/interactions";
import { dispatchReviewConversationTurn, dispatchReviewFeedbackRepair } from "./validation-semantic.ts";
import { buildValidationUserMessage } from "@runwield/workflow/decisions";

type HumanReviewAnnotations = CodeReviewAnnotation[];

type HumanReviewSurfaceReady = { url: string };

export function codeReviewPlanTitle(planContent: string, planName: string): string {
    const heading = planContent.split(/\r?\n/).find((line) => /^#\s+\S/.test(line));
    const title = heading ? heading.replace(/^#\s+/, "").trim() : "";
    return title || planName.trim();
}

export async function runHumanReviewPhase(
    args: ValidationLoopArgs,
    context: PhaseContext,
): Promise<ValidationPhaseResult> {
    const persistedMode = args.triageMeta.humanReviewMode;
    const mode =
        persistedMode === "always" || persistedMode === "ask" || persistedMode === "none"
            ? persistedMode
            : getCodeReviewMode(context.projectRoot);
    if (mode === "none") {
        await persistHumanReviewMetadata(args, context.executionCwd, {
            humanReviewMode: "none",
            humanReviewDecision: "not_required",
            humanReviewedAt: null,
        });
        return {
            kind: "paused",
            planName: args.planName,
            projectRoot: context.projectRoot,
            reason: "Code Review is not required.",
            continueValidation: true,
        };
    }

    // Asked once, not once per round. Someone who has already written feedback on this
    // diff does not need to be asked whether they want to see it again.
    if (mode === "ask" && args.triageMeta.humanReviewDecision !== "changes_requested") {
        const response = await requestInteraction(args, {
            type: ValidationInteractionTypes.SELECT,
            prompt: buildValidationUserMessage({ kind: "human_review_offer" }),
            _meta: { presentation: "code_review_offer" },
            options: [
                { value: "open", label: "Open code review" },
                { value: "skip", label: "Skip code review" },
                { value: "close", label: "Close and come back later" },
            ],
        });
        if (response.outcome !== "selected" || (response.value !== "open" && response.value !== "skip")) {
            emitProgress(
                args,
                buildValidationUserMessage({ kind: "human_review_pending", planName: args.planName }),
                "info",
                {
                    outcome: "paused",
                    stage: "terminal",
                    checks: { humanReview: "pending" },
                },
            );
            return {
                kind: "paused",
                planName: args.planName,
                projectRoot: context.projectRoot,
                awaitingUserAction: true,
                reason: `Code review is still waiting for your decision. Resume with /load-plan ${args.planName} to choose again.`,
            };
        }
        if (response.value === "skip") {
            await persistHumanReviewMetadata(args, context.executionCwd, {
                humanReviewMode: "ask",
                humanReviewDecision: "skipped",
                humanReviewedAt: null,
            });
            emitProgress(args, buildValidationUserMessage({ kind: "human_review_skipped" }), "info", {
                stage: "cycle",
                checks: { humanReview: "skipped" },
            });
            return {
                kind: "paused",
                planName: args.planName,
                projectRoot: context.projectRoot,
                reason: "Code Review skipped by user.",
                continueValidation: true,
            };
        }
    }

    let diffText = context.nonGitInPlace
        ? ""
        : await getWorktreeReviewDiff(context.executionCwd, context.worktreeBaseBranch || "", context.worktreeBaseRef);
    const planAttrs = getPlanAttrs(args.planContent);
    const planTitle = codeReviewPlanTitle(args.planContent, args.planName);
    const agentLabel = args.session.getAgentDisplayName(
        agentRegistry.ids.primary.REVIEWER_FEEDBACK_ENGINEER,
        context.projectRoot,
    );
    const conversationState = args.codeReviewConversation || { history: [] };
    const reviewConversation = (conversationState.conversation ||= {
        id: crypto.randomUUID(),
        agentLabel,
        revision: 0,
        events: [] as Array<{
            type: "assistant_text_delta";
            delta: string;
            messageId: string;
            agentName: string;
        }>,
    });
    const conversationHistory = conversationState.history;
    const guidedReview = {
        mode: getGuidedReviewMode(context.projectRoot),
        autoStart: false,
        reasons: [],
        score: 0,
        stats: {},
    };
    for (;;) {
        const outcome = await requestHumanReviewDecision();
        if (outcome.kind === "conversation") continue;
        if (outcome.kind === "decided") return outcome.result;
        // The review window closed with no answer in it. That is not a rejection, so
        // it must not throw the work back to the start — ask what the user meant.
        // Retry opens the same review again; Stop leaves the Plan ready to publish
        // whenever they come back, with the review still outstanding.
        emitProgress(args, outcome.pause.whatHappened, "info", {
            outcome: "paused",
            stage: "terminal",
            checks: { humanReview: "pending" },
        });
        if ((await pauseForUserAction(args, outcome.pause)) === "retry") continue;
        return {
            kind: "paused",
            planName: args.planName,
            projectRoot: context.projectRoot,
            awaitingUserAction: true,
            reason: `${outcome.pause.whatHappened} Resume with /load-plan ${args.planName} to reopen the review.`,
        };
    }

    async function requestHumanReviewDecision(): Promise<
        | { kind: "conversation" }
        | { kind: "decided"; result: ValidationPhaseResult }
        | { kind: "no_answer"; pause: UserActionPause }
    > {
        const humanReviewResponse = await requestInteraction(args, {
            type: ValidationInteractionTypes.CODE_REVIEW,
            prompt: buildValidationUserMessage({ kind: "human_review_prompt", planName: args.planName }),
            _meta: {
                planName: args.planName,
                planTitle,
                planContent: args.planContent,
                planAttrs,
                diffText,
                targetBranch: context.worktreeBaseBranch,
                targetBaseRef: context.worktreeBaseRef,
                executionCwd: context.executionCwd,
                guidedReview,
                reviewConversation,
                agentLabel,
                onSurfaceReady: (surface: HumanReviewSurfaceReady) => {
                    emitProgress(
                        args,
                        buildValidationUserMessage({ kind: "human_review_wait", reviewUrl: surface.url }),
                        "info",
                        {
                            outcome: "running",
                            stage: "human_review",
                            checks: { humanReview: "running" },
                        },
                    );
                },
            },
        });
        const humanReview = normalizeHumanReview(humanReviewResponse);
        // Cancellation carries status text, not a submitted decision or revision.
        // It must win even if an adapter also returns stale approval/draft fields.
        if (humanReview.canceled) return noAnswer(true);
        if (
            humanReview.approved ||
            ((!humanReview.conversationTurn || context.nonGitInPlace) &&
                (humanReview.feedback || humanReview.annotations.length || humanReview.images.length))
        ) {
            await recordDecision(humanReview);
        }
        if (humanReview.approved) {
            await recordDeliveryEvidence(
                context.projectRoot,
                args.planName,
                context.worktreeId || "in-place",
                "human",
                "Approved",
            );
            await persistHumanReviewMetadata(args, context.executionCwd, {
                humanReviewMode: mode,
                humanReviewDecision: "approved",
                humanReviewedAt: new Date().toISOString(),
            });
            emitProgress(args, buildValidationUserMessage({ kind: "human_review_approved" }), "success", {
                stage: "human_review",
                checks: { humanReview: "passed" },
            });
            return {
                kind: "decided",
                result: {
                    kind: "paused",
                    planName: args.planName,
                    projectRoot: context.projectRoot,
                    reason: "Code Review approved.",
                    continueValidation: true,
                },
            };
        }
        if (humanReview.feedback || humanReview.annotations.length || humanReview.images.length) {
            const feedbackText = buildHumanReviewFeedbackText(humanReview.feedback, humanReview.annotations);
            const conversationContext =
                humanReview.conversationTurn && conversationHistory.length > 0
                    ? [
                          "Prior Code Review conversation:",
                          ...conversationHistory.map(
                              (entry) => `${entry.role === "user" ? "User" : agentLabel}: ${entry.text}`,
                          ),
                          "",
                          "Current message:",
                          feedbackText,
                      ].join("\n")
                    : feedbackText;
            if (humanReview.conversationTurn && !context.nonGitInPlace && !args.hostTurn) {
                reviewConversation.error = undefined;
                // Capture after all RunWield writes, immediately before the isolated turn.
                const before = await getWorktreeReviewDiff(
                    context.executionCwd,
                    context.worktreeBaseBranch || "",
                    context.worktreeBaseRef,
                );
                const turn = await dispatchReviewConversationTurn(args, context, {
                    diffText: before,
                    findingsSection: conversationContext,
                    repairKind: "human_feedback",
                    images: humanReview.images,
                    reason: feedbackText,
                });
                const after = await getWorktreeReviewDiff(
                    context.executionCwd,
                    context.worktreeBaseBranch || "",
                    context.worktreeBaseRef,
                );
                const changed = before !== after;
                if (turn.report.trim()) {
                    conversationHistory.push(
                        { role: "user", text: feedbackText },
                        { role: "agent", text: turn.report },
                    );
                    reviewConversation.events.push({
                        type: "assistant_text_delta",
                        delta: turn.report,
                        messageId: `code-review-${crypto.randomUUID()}`,
                        agentName: agentLabel,
                    });
                }
                diffText = after;
                if (changed) {
                    await recordDecision(humanReview);
                    await recordDeliveryEvidence(
                        context.projectRoot,
                        args.planName,
                        context.worktreeId || "in-place",
                        "human",
                        "Changes requested",
                        feedbackText,
                    );
                    if (turn.completed) {
                        await recordDeliveryEvidence(
                            context.projectRoot,
                            args.planName,
                            context.worktreeId || "in-place",
                            "human-revision",
                            "Completed",
                            turn.report,
                        );
                    }
                    await persistHumanReviewMetadata(args, context.executionCwd, {
                        humanReviewMode: mode,
                        humanReviewDecision: "changes_requested",
                        humanReviewedAt: null,
                    });
                    await recordValidationLifecycleEvent(
                        args,
                        context.projectRoot,
                        "validation_failed",
                        "reviewed",
                        feedbackText,
                    );
                }
                // Plain text succeeds only for an unchanged patch. An edit still needs accepted completion.
                if (!changed && (turn.completed || turn.report.trim())) return { kind: "conversation" };
                if (!turn.completed) {
                    reviewConversation.error = turn.reason || "The review turn returned no answer. Retry the turn.";
                    if (!changed) return { kind: "conversation" };
                }
                return {
                    kind: "decided",
                    result: {
                        kind: "paused",
                        planName: args.planName,
                        projectRoot: context.projectRoot,
                        reason:
                            changed && turn.completed
                                ? "Code review feedback repair completed."
                                : turn.reason || "The review turn returned no answer. Retry the turn.",
                        ...(changed && turn.completed ? { continueValidation: true } : {}),
                    },
                };
            }
            await recordDeliveryEvidence(
                context.projectRoot,
                args.planName,
                context.worktreeId || "in-place",
                "human",
                "Changes requested",
                feedbackText,
            );
            // Editing invalidates the checked revision even if the Agent is interrupted.
            await persistHumanReviewMetadata(args, context.executionCwd, {
                humanReviewMode: mode,
                humanReviewDecision: "changes_requested",
                humanReviewedAt: null,
            });
            if (!args.hostTurn) {
                await recordValidationLifecycleEvent(
                    args,
                    context.projectRoot,
                    "validation_failed",
                    "reviewed",
                    feedbackText,
                );
            }
            const repair = await dispatchReviewFeedbackRepair(args, context, {
                diffText,
                findingsSection: conversationContext,
                repairKind: "human_feedback",
                images: humanReview.images,
                reason: `User code review returned feedback. Dispatching repair...\nUser Code Review Feedback:\n${feedbackText}`,
            });
            if (repair.completed) {
                if (humanReview.conversationTurn) {
                    const reply = repair.report.trim() || "I applied the requested changes and refreshed the diff.";
                    conversationHistory.push({ role: "user", text: feedbackText }, { role: "agent", text: reply });
                    reviewConversation.events.push({
                        type: "assistant_text_delta",
                        delta: reply,
                        messageId: `code-review-${crypto.randomUUID()}`,
                        agentName: agentLabel,
                    });
                    diffText = context.nonGitInPlace
                        ? ""
                        : await getWorktreeReviewDiff(
                              context.executionCwd,
                              context.worktreeBaseBranch || "",
                              context.worktreeBaseRef,
                          );
                }
                return {
                    kind: "decided",
                    result: {
                        kind: "paused",
                        planName: args.planName,
                        projectRoot: context.projectRoot,
                        reason: "Code review feedback repair dispatched.",
                        continueValidation: true,
                    },
                };
            }
            // The repair stopped on a blocker or an operational failure. Its own
            // text is the reason; the review is not reopened over work that could
            // not be done.
            return {
                kind: "decided",
                result: {
                    kind: "paused",
                    planName: args.planName,
                    projectRoot: context.projectRoot,
                    reason: repair.reason || "The human-feedback repair did not finish.",
                },
            };
        }

        return noAnswer(false);
    }

    async function recordDecision(humanReview: ReturnType<typeof normalizeHumanReview>): Promise<void> {
        const evidence = await readDeliveryEvidence(
            context.projectRoot,
            args.planName,
            context.worktreeId || "in-place",
        );
        const aiReview = evidence.findLast((entry) => entry.kind === "ai" || entry.kind === "ai-skip");
        const aiReviewOutcome =
            aiReview?.kind === "ai" && aiReview.outcome === "Approved"
                ? "approved"
                : aiReview?.kind === "ai-skip" && aiReview.outcome === "Human takeover"
                  ? "human_takeover"
                  : aiReview?.kind === "ai-skip" && aiReview.outcome === "Skipped"
                    ? "skipped"
                    : "unavailable";
        await workflowMetrics.recording.record(
            {
                category: "validation",
                event: "code_review_decision",
                planName: args.planName,
                details: {
                    decision: humanReview.approved ? "approved" : "changes_requested",
                    semanticRound: readSemanticRoundState(args, context).semanticRound,
                    aiReviewOutcome,
                    codeReviewRound: evidence.filter((entry) => entry.kind === "human").length + 1,
                    hasFeedback: Boolean(humanReview.feedback.trim()),
                    annotationCount: humanReview.annotations.length,
                },
            },
            context.projectRoot,
        );
    }

    function noAnswer(canceled: boolean): { kind: "no_answer"; pause: UserActionPause } {
        return {
            kind: "no_answer",
            pause: {
                whatHappened: canceled
                    ? `Code Review canceled. You closed the code review for "${args.planName}" without approving it or leaving notes. Approval is still pending; no revision was requested.`
                    : `The code review for "${args.planName}" ended without an approval or any notes. Approval is still pending.`,
                doThis: "Pick Retry to open it again, or Stop to come back to it later. Nothing has been thrown away.",
            },
        };
    }
}

export function normalizeHumanReview(response: ValidationInteractionResponse): {
    approved: boolean;
    feedback: string;
    annotations: HumanReviewAnnotations;
    images: Array<{ base64: string; mimeType: string }>;
    exit: boolean;
    canceled: boolean;
    conversationTurn: boolean;
} {
    const meta =
        response._meta && typeof response._meta === "object"
            ? (response._meta as {
                  approved?: boolean;
                  feedback?: string;
                  annotations?: HumanReviewAnnotations;
                  images?: Array<{ base64: string; mimeType: string }>;
                  exit?: boolean;
                  canceled?: boolean;
                  conversationTurn?: boolean;
              })
            : {};
    const canceled = meta.canceled === true || meta.exit === true || response.outcome === "canceled";
    if (canceled) {
        return {
            approved: false,
            feedback: "",
            annotations: [],
            images: [],
            exit: true,
            canceled: true,
            conversationTurn: false,
        };
    }
    return {
        approved: meta.approved === true || response.outcome === "approved",
        feedback: typeof meta.feedback === "string" ? meta.feedback : response.message || "",
        annotations: Array.isArray(meta.annotations) ? meta.annotations : [],
        images: Array.isArray(meta.images) ? meta.images : [],
        exit: meta.exit === true,
        canceled: false,
        conversationTurn: meta.conversationTurn === true,
    };
}

export function buildHumanReviewFeedbackText(feedback: string, annotations: HumanReviewAnnotations): string {
    const baseFeedback = feedback.trim() || "(no free-text feedback provided)";
    const missingAnnotations = feedback.trim()
        ? annotations.filter((annotation) => !feedbackIncludesAnnotation(feedback, annotation))
        : annotations;
    const annotationText = formatCodeReviewAnnotations(missingAnnotations);
    return [baseFeedback, annotationText ? `Annotations:\n${annotationText}` : ""].filter(Boolean).join("\n\n");
}

function feedbackIncludesAnnotation(feedback: string, annotation: HumanReviewAnnotations[number]): boolean {
    const text = annotation.text || annotation.body || "";
    const normalizedText = normalizeFeedbackText(text);
    if (!normalizedText) return true;
    return normalizeFeedbackText(feedback).includes(normalizedText);
}

function normalizeFeedbackText(text: string): string {
    return text.replace(/\s+/g, " ").trim();
}

export function formatCodeReviewAnnotations(annotations: HumanReviewAnnotations): string {
    return annotations
        .map((annotation, index) => {
            const location = [annotation.file, annotation.line]
                .filter((part) => part !== undefined && part !== "")
                .join(":");
            const text = annotation.text || annotation.body || "(no annotation text)";
            return `${index + 1}. ${location ? `${location}: ` : ""}${text}`;
        })
        .join("\n");
}

export async function persistHumanReviewMetadata(
    args: ValidationLoopArgs,
    projectRoot: string,
    metadata: PlanHumanReviewMetadata,
): Promise<void> {
    await recordPlanHumanReview(projectRoot, args.planName, metadata);
}
