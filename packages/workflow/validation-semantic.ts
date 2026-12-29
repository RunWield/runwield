import { VALIDATION_PROTOCOL_CORRECTION_LIMIT } from "./validation-recovery.ts";
import { buildValidationUserMessage } from "./validation-user-messages.ts";
import { agentRegistry } from "@runwield/agents";
import type { InheritedReviewChange } from "@runwield/projects";
import { normalizeReviewOutcome } from "./review-outcome.ts";
import {
    ValidationHostRejected,
    type ValidationHostRequest,
    type ValidationHostResume,
    type ValidationReviewData,
    type ValidationReviewOutcome,
} from "./host-contract.ts";
import { ReviewInspection, type ReviewDiffSize } from "./review-inspection.ts";
import { buildDiffInspectionSection, inheritedReviewParent, requiredReviewDiffFiles } from "./review-diff.ts";
import { renderOpenItems, renderResolvedItems, unaccountedOpenItems, type ReviewLedger } from "./review-ledger.ts";
import type { LiveValidationSessionPort } from "./validation-types.ts";
import type { ScenarioEvidence } from "./scenario-evidence.ts";

type ReviewerRequest = Extract<ValidationHostRequest, { kind: "reviewer" }>;
type ReviewerResponse = Extract<ValidationHostResume, { kind: "reviewer" }>;

function requiredCoverage(request: ReviewerRequest) {
    const scope = request.requiredScope;
    const diff = scope === "full" ? request.fullDiff : request.repairDiff;
    const parentFor = inheritedReviewParent(scope === "full" ? request.inherited : undefined);
    const required: ReviewDiffSize[] = [];
    const readable = requiredReviewDiffFiles(diff).map((entry) => {
        const file = { scope, path: entry.path, byteLength: entry.byteLength };
        if (!parentFor(entry)) required.push(file);
        return file;
    });
    return { required, readable };
}

export function validateReviewerResponse(request: ReviewerRequest, response: ReviewerResponse, ledger: ReviewLedger) {
    if (!response.outcome || response.failure) return undefined;
    const { required, readable } = requiredCoverage(request);
    const inspection = ReviewInspection.fromRecorded(required, request.requiredScope, response.coverage, readable);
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
        inherited: request.inherited,
        requiredScope: request.requiredScope,
        inspection: new ReviewInspection(requiredCoverage(request).required),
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
    inherited?: InheritedReviewChange[],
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
        buildDiffInspectionSection(diff, { scope, inherited }),
    ]
        .filter(Boolean)
        .join("\n\n");
}
