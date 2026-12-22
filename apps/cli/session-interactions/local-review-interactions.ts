// @ts-nocheck: Local review interaction metadata has implicit types.
/**
 * @module shared/session/local-review-interactions
 * Runs local browser review surfaces for adapter-neutral Runtime interactions.
 */

import { NO_OPEN_BROWSER_PORT } from "@runwield/resources/browser";
import { isArtifactKind } from "@runwield/resources/artifact-kind";
import { RuntimeInteractionOutcomes, RuntimeInteractionTypes } from "@runwield/session-runtime/interactions";
import { runCodeReview } from "@runwield/browser-review/code-review";
import { submitPlanForReview } from "@runwield/browser-review/plan-review";
import { startArtifactReadSurface } from "@runwield/browser-review/review-launcher";

/**
 * @param {import("@runwield/session-runtime/interactions").RuntimeInteractionRequest} request
 * @param {AbortSignal | undefined} signal
 * @param {{ onSurfaceReady?: (url: string) => void | Promise<void>, requestArtifactDecision?: (url: string) => Promise<import("@runwield/session-runtime/interactions").RuntimeInteractionResponse> }} [options]
 * @returns {Promise<import("@runwield/session-runtime/interactions").RuntimeInteractionResponse>}
 */
export async function requestLocalReviewInteraction(request, signal, options = {}) {
    const meta = request._meta || {};
    if (request.type === RuntimeInteractionTypes.PLAN_REVIEW) {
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
            onSurfaceReady: async (surface) => {
                await meta.onSurfaceReady?.(surface);
                await options.onSurfaceReady?.(surface.url);
            },
            signal,
            browser: NO_OPEN_BROWSER_PORT,
        });
        return {
            outcome: result.canceled
                ? RuntimeInteractionOutcomes.CANCELED
                : result.approved || (meta.changed && result.documentRevision)
                  ? RuntimeInteractionOutcomes.ACCEPTED
                  : RuntimeInteractionOutcomes.SELECTED,
            _meta: result,
        };
    }
    if (request.type === RuntimeInteractionTypes.CODE_REVIEW) {
        const result = await runCodeReview({
            planName: meta.planName,
            planTitle: meta.planTitle,
            diffText: meta.diffText,
            readCodeReviewPatch: meta.readCodeReviewPatch,
            planContent: meta.planContent,
            planAttrs: meta.planAttrs,
            executionCwd: meta.executionCwd,
            targetBranch: typeof meta.targetBranch === "string" ? meta.targetBranch : undefined,
            targetBaseRef: typeof meta.targetBaseRef === "string" ? meta.targetBaseRef : undefined,
            initialTargetCommit: typeof meta.initialTargetCommit === "string" ? meta.initialTargetCommit : undefined,
            guidedReview: meta.guidedReview,
            reviewConversation: meta.reviewConversation,
            agentLabel: typeof meta.agentLabel === "string" ? meta.agentLabel : undefined,
            signal,
            browser: NO_OPEN_BROWSER_PORT,
            onSurfaceReady: (surface) => {
                meta.onSurfaceReady?.(surface);
                options.onSurfaceReady?.(surface.url);
            },
        });
        return {
            outcome:
                result.canceled || result.exit
                    ? RuntimeInteractionOutcomes.CANCELED
                    : result.approved
                      ? RuntimeInteractionOutcomes.ACCEPTED
                      : RuntimeInteractionOutcomes.SELECTED,
            _meta: result,
        };
    }
    if (request.type === RuntimeInteractionTypes.ARTIFACT_REVIEW) {
        const artifactKind = isArtifactKind(meta.artifactKind) ? meta.artifactKind : "report";
        const surface = await startArtifactReadSurface({
            cwd: meta.cwd,
            markdown: meta.markdown,
            artifactKind,
            title: meta.title,
            path: meta.artifactPath,
            browser: NO_OPEN_BROWSER_PORT,
        });
        try {
            await options.onSurfaceReady?.(surface.url);
            if (!options.requestArtifactDecision) {
                return {
                    outcome: RuntimeInteractionOutcomes.UNSUPPORTED,
                    message: `Review ${surface.url} and then send feedback or approval in the client.`,
                    _meta: { url: surface.url },
                };
            }
            const decision = await options.requestArtifactDecision(surface.url);
            return { ...decision, _meta: { ...(decision._meta || {}), url: surface.url } };
        } finally {
            await surface.stop();
        }
    }
    return {
        outcome: RuntimeInteractionOutcomes.UNSUPPORTED,
        message: `Unsupported review interaction type: ${request.type}`,
    };
}
