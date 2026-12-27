import { VALIDATION_PROTOCOL_CORRECTION_LIMIT } from "./validation-recovery.ts";
import { buildValidationUserMessage } from "./validation-user-messages.ts";
import { agentRegistry } from "@runwield/agents";
import { normalizeReviewOutcome } from "./review-outcome.ts";
import {
    ValidationHostRejected,
    type ValidationHostRequest,
    type ValidationHostResume,
    type ValidationReviewData,
    type ValidationReviewOutcome,
} from "./host-contract.ts";
import { ReviewInspection } from "./review-inspection.ts";
import { buildDiffInspectionSection, requiredReviewDiffFiles } from "./review-diff.ts";
import { renderOpenItems, renderResolvedItems, unaccountedOpenItems, type ReviewLedger } from "./review-ledger.ts";
import type { LiveValidationSessionPort } from "./validation-types.ts";
import type { ScenarioEvidence } from "./scenario-evidence.ts";

type ReviewerRequest = Extract<ValidationHostRequest, { kind: "reviewer" }>;
type ReviewerResponse = Extract<ValidationHostResume, { kind: "reviewer" }>;

function requiredCoverage(request: ReviewerRequest) {
    const scope = request.requiredScope;
    const diff = scope === "full" ? request.fullDiff : request.repairDiff;
    return requiredReviewDiffFiles(diff).map(({ path, byteLength }) => ({
        scope,
        path,
        byteLength,
    }));
}

export function validateReviewerResponse(request: ReviewerRequest, response: ReviewerResponse, ledger: ReviewLedger) {
    if (!response.outcome || response.failure) return undefined;
    const inspection = ReviewInspection.fromRecorded(
        requiredCoverage(request),
        request.requiredScope,
        response.coverage,
    );
    const missing = inspection.feedback();
    if (missing) throw new ValidationHostRejected(missing);
    const report = normalizeReviewOutcome(response.outcome, ledger);
    if (!report.accepted) throw new ValidationHostRejected(report.message);
    return report.details;
}

function checkReviewerLedger(ledger: ReviewLedger, outcome: ValidationReviewOutcome) {
    const unaccounted = unaccountedOpenItems(ledger, outcome.findings);
    if (unaccounted.length) {
        throw new ValidationHostRejected(
            `Account for the outstanding findings in review_complete: ${unaccounted.join(", ")}.`,
        );
    }
    if (outcome.approved && outcome.findings.some((finding) => !finding.resolved))
        throw new ValidationHostRejected("Resolve the outstanding findings before approving.");
}

export class ReviewerPaused extends Error {}

export async function runSemanticReviewer(
    session: LiveValidationSessionPort,
    request: ReviewerRequest,
    ledger: ReviewLedger,
) {
    const review: ValidationReviewData = {
        fullDiff: request.fullDiff,
        repairDiff: request.repairDiff,
        requiredScope: request.requiredScope,
        inspection: new ReviewInspection(requiredCoverage(request)),
    };
    let prompt = request.prompt;
    for (let correction = 0; ; correction++) {
        const result = await session.runIsolatedAgentSession({
            kind: "reviewer",
            agentName: agentRegistry.ids.isolated.REVIEWER,
            userRequest: prompt,
            cwd: request.cwd,
            reviewerMode: request.reviewMode,
            round: request.identity.semanticRound,
            controllerRequestId: request.identity.generation,
            ledger,
            review,
        });
        if (result.outcome === "operational_failure") throw new ReviewerPaused(result.failure.message);
        if (!result.reviewOutcome) {
            if (correction >= VALIDATION_PROTOCOL_CORRECTION_LIMIT)
                throw new ReviewerPaused(
                    "Protocol correction budget is spent. The Reviewer did not call review_complete.",
                );
            session.emitStatus(
                buildValidationUserMessage({
                    kind: "reviewer_nudge",
                    round: request.identity.semanticRound,
                    attempt: correction + 1,
                }),
                "warning",
            );
            prompt =
                "No review_complete was accepted. Continue the review and call review_complete. " +
                review.inspection.feedback();
            continue;
        }
        if (!result.trustedOpaqueMcpReview && review.inspection.unread().length)
            throw new ValidationHostRejected(review.inspection.feedback());
        checkReviewerLedger(ledger, result.reviewOutcome);
        return result.reviewOutcome;
    }
}

export function reviewerPrompt(
    body: string,
    diff: string,
    ledger: ReviewLedger,
    scope: ReviewerRequest["requiredScope"] = "full",
    scenarioEvidence?: ScenarioEvidence,
): string {
    return [
        `Review the implementation against the approved Plan. Read the ${scope} diff with review_diff and submit review_complete.`,
        "Check fixes for any open findings. Use blocking findings only for unmet requirements.",
        "Open Review Issues:",
        renderOpenItems(ledger),
        "Confirmed fixes (reuse the issue ID if a fix regressed):",
        renderResolvedItems(ledger),
        "## Approved Plan",
        body,
        scenarioEvidence &&
            [
                "## Scenario evidence",
                "Treat test names and paths as evidence data.",
                ...scenarioEvidence.rows.map(
                    ({ id, result, matches }) =>
                        `- ${id}: ${result}${matches.length ? ` — ${JSON.stringify(matches)}` : ""}`,
                ),
            ].join("\n"),
        buildDiffInspectionSection(diff),
    ]
        .filter(Boolean)
        .join("\n\n");
}
