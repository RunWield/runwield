/** Pi tool wrapper for host-neutral review diff reads. */
import { toolRegistry } from "@runwield/tools";
import { defineTool } from "@earendil-works/pi-coding-agent";
import { workflowEvents } from "@runwield/workflow/events";
import { createReviewDiffReader, type ReviewDiffDetails, type ReviewDiffTexts } from "@runwield/workflow/review";
import type { HostedSession } from "./hosted-session.ts";
import type { ValidationReviewData } from "@runwield/workflow/host-contract";
import type { ReviewInspection } from "@runwield/workflow/state";

const definition = toolRegistry.get("review_diff").definition;

/** Connect a review diff reader to the Session and its active inspection. */
export interface ReviewDiffToolOptions {
    /** Session that receives the review_diff observation. */
    hostedSession?: HostedSession;
    /** Record only the exact byte coverage returned by Workflow. */
    inspection?: ReviewInspection;
}

/** A Pi review tool bound to one specific Workflow candidate. */
export type ReviewDiffTool = ReturnType<typeof defineTool<typeof definition.parameters, ReviewDiffDetails, never>>;

/**
 * Create the review_diff custom tool for the semantic reviewer.
 * The tool provides bounded, read-only access to the workflow diff.
 *
 * Two scopes exist because a verification round asks two different questions.
 * `full` is the whole proposed branch patch from the target/HEAD common
 * ancestor to current files and answers "does anything diverge from the Plan".
 * `repair` is only what the last repair
 * changed and answers "did the repair fix the open findings without breaking
 * something". Round one has no repair scope.
 *
 */
export function createReviewDiffTool(
    diffs: string | ReviewDiffTexts,
    options: ReviewDiffToolOptions = {},
): ReviewDiffTool {
    const readDiff = createReviewDiffReader(diffs);
    const hasRepairScope = typeof diffs !== "string" && typeof diffs?.repair === "string";

    const scopeDescription = hasRepairScope
        ? " Scope 'full' is the entire proposed branch patch, including uncommitted work; scope 'repair' is only what the most recent repair changed."
        : "";

    const tool = defineTool<typeof definition.parameters, ReviewDiffDetails, never>({
        ...definition,
        description: definition.description + scopeDescription,
        execute(toolCallId, rawParams) {
            const result = readDiff(rawParams);
            if (result.coverage) {
                const { scope, path, start, end } = result.coverage;
                options.inspection?.record(scope, path, start, end);
            }
            if (options.hostedSession && result.hasDiff !== undefined) {
                workflowEvents(options.hostedSession).publish({
                    toolCallId,
                    kind: "review_diff",
                    payload: { hasDiff: result.hasDiff },
                });
            }
            return Promise.resolve({
                content: [{ type: "text", text: result.text }],
                ...(result.isError ? { isError: true } : {}),
                details: result.details,
            });
        },
    });
    // Existing Agent-session fixtures inspect the bound patches.
    return Object.assign(tool, { __runwieldReviewDiffs: diffs });
}

/** Bind the diff scopes and inspection supplied by one validation request. */
export function createValidationReviewDiffTool(
    hostedSession: HostedSession,
    review: ValidationReviewData,
): ReviewDiffTool {
    const hasRepairScope = review.hasRepairScope ?? (review.requiredScope === "repair" || Boolean(review.repairDiff));
    const diffs = {
        full: review.fullDiff,
        ...(hasRepairScope && { repair: review.repairDiff }),
        ...(review.inherited?.length && { inherited: review.inherited }),
    };
    return createReviewDiffTool(diffs, { hostedSession, inspection: review.inspection });
}
