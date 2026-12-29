/** Saved delivery evidence shared by the terminal and Workspace session surfaces. */
import { isUserVerifiedWithoutChanges } from "@runwield/plan-lifecycle";
import type { Plan, ReviewIssueCounts, ValidationCounts, WorkRecord } from "@runwield/plan-store";
import { isArtifactKind, type ArtifactKind } from "@runwield/resources/artifact-kind";
import type { ValidationCheck } from "./host-contract.ts";
import type { GuidedReviewMode } from "./guided-review.ts";
import type { getCodeReviewMode } from "./review-settings.ts";
import type { ScenarioEvidence, ScenarioEvidenceRow } from "./scenario-evidence.ts";
import type { TriageMeta } from "./state.ts";
import type { ValidationAttemptCheckpoint } from "./validation-attempt.ts";

import { buildValidationUserMessage } from "./validation-user-messages.ts";

export type DeliveryEvidenceKind =
    | "ci"
    | "ci-skip"
    | "ai"
    | "ai-skip"
    | "human"
    | "ci-repair"
    | "ai-repair"
    | "human-revision"
    | "publication-preserved";

/** Receipts can include kinds written by other RunWield versions. */
export interface DeliveryEvidenceEntry {
    version: 1;
    kind: string;
    outcome: string;
    recordedAt: string;
    detail: string;
    coverage?: ValidationCheck;
}

export function latestMechanicalEvidence(entries: readonly DeliveryEvidenceEntry[] | undefined) {
    return entries?.findLast(({ kind }) => kind === "ci" || kind === "ci-skip");
}

export interface DeliveryEvidenceSummary {
    entries: DeliveryEvidenceEntry[];
    artifacts: DeliveryReportArtifact[];
}
export interface DeliveryReportArtifact {
    title: string;
    kind: ArtifactKind;
    path: string;
    artifactId?: string;
}
export interface DeliveryReportRow {
    label: string;
    outcome: string;
    detail: string;
    tone: "success" | "warning" | "neutral";
}
export interface DeliveryReport {
    version: 1;
    planName: string;
    planId?: string;
    heading: string;
    checkedCommit?: string;
    deliveredCommit?: string;
    targetBranch?: string;
    rows: DeliveryReportRow[];
    scenarios?: ScenarioEvidenceRow[];
    artifacts: DeliveryReportArtifact[];
    settings: string;
    workRecordFailed: boolean;
    validationCounts?: ValidationCounts;
    validationEvidence?: DeliveryEvidenceEntry[];
}
interface DeliveryReportAttributes {
    planId?: string;
    targetBranch?: string;
    deliveryBranch?: string;
    parentPlan?: string;
    executionMode?: "worktree" | "non_git_in_place";
    validatedCommit?: string;
    humanReviewMode?: string;
    humanReviewDecision?: string;
    humanReviewedAt?: string;
    userVerifiedAt?: string;
    userVerificationNote?: string;
    workRecord?: { status: DeliveryReportRecording["status"]; path?: string; detail?: string };
}

interface DeliveryReportPublication {
    landingBranch: string;
    publishedCommit: string;
    validatedCommit?: string;
    verifiedAt: string;
}

export interface DeliveryReportInput {
    planName: string;
    attrs: DeliveryReportAttributes;
    planPath?: string;
    publication?: DeliveryReportPublication;
    guidedReview: GuidedReviewMode;
    codeReview: string;
    workRecordFailed: boolean;
    semanticRequired: boolean;
    withoutRepositoryChanges?: boolean;
    cleanupWarning?: string;
    validationCounts?: ValidationCounts;
    evidence?: DeliveryEvidenceSummary;
    scenarioEvidence?: ScenarioEvidence;
}
export type DeliveryReportRecording =
    | { status: "generated" | "linked"; recordId: string }
    | { status: "skipped"; reason: string }
    | { status: "disabled" | "failed" };

interface DeliveryReportFacts extends Pick<TriageMeta, "targetBranch" | "deliveryBranch"> {
    codeReview: ReturnType<typeof getCodeReviewMode>;
    guidedReview: GuidedReviewMode;
    workRecords: WorkRecord[];
    recording?: DeliveryReportRecording;
}

export function deliveryReportInput(
    plan: Plan,
    checkpoint: ValidationAttemptCheckpoint,
    facts: DeliveryReportFacts,
): DeliveryReportInput {
    const { targetBranch, deliveryBranch, codeReview, guidedReview, workRecords, recording } = facts;
    const { publication, completion, execution } = plan.state;
    const withoutRepositoryChanges = isUserVerifiedWithoutChanges(plan.state);
    const existing = workRecords.find(({ sourceKey }) => sourceKey === `plan:${plan.id}`);
    const outcome = recording ?? (existing && { status: "generated" as const, recordId: existing.id });
    const workRecord = outcome && {
        status: outcome.status,
        path: "recordId" in outcome ? `work-records/${outcome.recordId}` : undefined,
        detail: outcome.status === "skipped" ? outcome.reason : undefined,
    };
    return {
        withoutRepositoryChanges,
        cleanupWarning: checkpoint.cleanupWarning,
        planName: plan.name,
        planPath: `plans/${plan.id}`,
        attrs: {
            planId: plan.id,
            parentPlan: plan.parentId,
            targetBranch,
            deliveryBranch,
            executionMode: execution?.mode,
            validatedCommit:
                checkpoint.head ?? (execution?.mode === "worktree" ? execution.implementationCommit : undefined),
            humanReviewMode: codeReview,
            humanReviewDecision: checkpoint.codeReview?.decision,
            humanReviewedAt: checkpoint.codeReview?.recordedAt,
            userVerifiedAt: completion?.kind === "user" ? completion.at : undefined,
            userVerificationNote: completion?.kind === "user" ? completion.note : undefined,
            workRecord,
        },
        publication:
            publication.status === "published" && completion?.kind === "runwield"
                ? {
                      landingBranch: publication.landingBranch,
                      publishedCommit: publication.commit,
                      verifiedAt: completion.at,
                  }
                : undefined,
        codeReview,
        guidedReview,
        workRecordFailed: outcome?.status === "failed",
        semanticRequired: true,
        validationCounts: plan.validationCounts,
        scenarioEvidence: checkpoint.scenarioEvidence,
        evidence: {
            entries: checkpoint.deliveryEvidence,
            artifacts: [{ title: "Delivery Report", kind: "report", path: `delivery/${plan.id}` }],
        },
    };
}

export function parseDeliveryReport(json: string): DeliveryReport {
    const report: DeliveryReport = JSON.parse(json);
    if (
        report?.version !== 1 ||
        typeof report.planName !== "string" ||
        typeof report.heading !== "string" ||
        typeof report.settings !== "string" ||
        typeof report.workRecordFailed !== "boolean" ||
        [report.planId, report.checkedCommit, report.deliveredCommit, report.targetBranch].some(
            (value) => value !== undefined && typeof value !== "string",
        ) ||
        !Array.isArray(report.rows) ||
        report.rows.some(
            (row) =>
                typeof row?.label !== "string" ||
                typeof row.outcome !== "string" ||
                typeof row.detail !== "string" ||
                !["success", "warning", "neutral"].includes(row.tone),
        ) ||
        (report.scenarios !== undefined &&
            (!Array.isArray(report.scenarios) ||
                report.scenarios.some(
                    (row) =>
                        typeof row?.id !== "string" ||
                        typeof row.result !== "string" ||
                        (row.sources !== undefined &&
                            (!Array.isArray(row.sources) ||
                                row.sources.some((source) => typeof source !== "string"))) ||
                        !Array.isArray(row.matches) ||
                        row.matches.some(
                            (match) =>
                                typeof match !== "string" &&
                                (typeof match?.name !== "string" ||
                                    typeof match.className !== "string" ||
                                    !["passed", "failed", "skipped"].includes(match.status)),
                        ),
                ))) ||
        !Array.isArray(report.artifacts) ||
        report.artifacts.some(
            (artifact) =>
                typeof artifact?.title !== "string" ||
                typeof artifact.path !== "string" ||
                !isArtifactKind(artifact.kind) ||
                (artifact.artifactId !== undefined && typeof artifact.artifactId !== "string"),
        )
    )
        throw new Error("The saved Delivery Report is invalid.");
    return report;
}

function singleLine(value: string): string {
    return value.replace(/[\p{Cc}\p{Zl}\p{Zp}]/gu, " ");
}

export function formatScenarioMatch(match: ScenarioEvidenceRow["matches"][number]): string {
    if (typeof match === "string") return singleLine(match);
    const name = match.className ? `${match.className}: ${match.name}` : match.name;
    return `${singleLine(name)} (${match.status})`;
}

export function formatScenarioTable(rows: ScenarioEvidenceRow[], formatCell = singleLine): string {
    const cell = (value: string) => formatCell(value).replaceAll("|", "\\|");
    return [
        "Scenario ID | Result | Matching tests or files | Sources",
        "--- | --- | --- | ---",
        ...rows.map(({ id, result, matches, sources }) =>
            [id, result, matches.map(formatScenarioMatch).join(", ") || "—", sources?.join(", ") || "—"]
                .map(cell)
                .join(" | "),
        ),
    ].join("\n");
}

export function scenarioSummary({
    rows,
    resultsSource,
    duplicateDeclarations,
    diagnostics,
}: ScenarioEvidence): DeliveryReportRow {
    if (!rows.length) {
        return {
            label: "Scenarios",
            outcome: "None claimed",
            detail: "No scenario IDs were claimed.",
            tone: "neutral",
        };
    }
    const counts = new Map<ScenarioEvidenceRow["result"], number>();
    for (const { result } of rows) counts.set(result, (counts.get(result) ?? 0) + 1);
    const sourceDetail = {
        junit: "Fresh JUnit results.",
        stale: "Stale JUnit results ignored.",
        none: "No fresh JUnit results.",
    }[resultsSource];
    const hasWarning = counts.has("test failed") || duplicateDeclarations.length || diagnostics?.length;
    return {
        label: "Scenarios",
        outcome: `${rows.length} claimed: ${[...counts].map(([result, count]) => `${count} ${result}`).join(", ")}`,
        detail: [
            sourceDetail,
            ...duplicateDeclarations.map(({ id, paths }) => `Duplicate declaration of ${id}: ${paths.join(", ")}.`),
            ...(diagnostics ?? []),
        ]
            .map(singleLine)
            .join(" "),
        tone: hasWarning ? "warning" : counts.get("test passed") === rows.length ? "success" : "neutral",
    };
}

function formatIssueCounts(counts: ReviewIssueCounts): string {
    return `${counts.findings} findings (${counts.newIssues} new, ${counts.stillFailing} still failing, ${counts.reopened} reopened), ${counts.recurring} recurring`;
}

/** Report the saved completion and any checks recorded for it. */
export function buildDeliveryReport(input: DeliveryReportInput): DeliveryReport {
    const { attrs, publication, withoutRepositoryChanges } = input;
    const checkRow = (row: DeliveryReportRow): DeliveryReportRow =>
        withoutRepositoryChanges
            ? { label: row.label, outcome: "Not run", detail: "No repository files changed.", tone: "neutral" }
            : row;
    const confirmed = Boolean(publication?.verifiedAt && publication.publishedCommit);
    const landingBranch = publication?.landingBranch || attrs.deliveryBranch || attrs.targetBranch;
    const intendedTarget = attrs.targetBranch?.trim();
    const readyForMerge =
        confirmed &&
        !attrs.parentPlan &&
        Boolean(attrs.deliveryBranch) &&
        Boolean(intendedTarget) &&
        landingBranch !== intendedTarget?.replace(/^origin\//, "");
    const humanApproved = attrs.humanReviewDecision === "approved" && Boolean(attrs.humanReviewedAt);
    const mode = attrs.humanReviewMode || input.codeReview;
    const skipped = attrs.humanReviewDecision === "skipped" || attrs.humanReviewDecision === "not_required";
    const humanVerified = Boolean(attrs.userVerifiedAt && attrs.userVerificationNote);
    const { workRecord } = attrs;
    const workRecordPath =
        workRecord?.status === "generated" || workRecord?.status === "linked" ? workRecord.path : undefined;
    const workRecordOutcome = input.workRecordFailed ? "failed" : (workRecord?.status ?? "unavailable");
    const workRecordDetails: Record<typeof workRecordOutcome, Omit<DeliveryReportRow, "label">> = {
        generated: { outcome: "Created", detail: "Generated Work Record attached.", tone: "success" },
        linked: { outcome: "Linked", detail: "Existing Work Record attached.", tone: "success" },
        disabled: { outcome: "Disabled", detail: "Automatic Work Record generation is disabled.", tone: "neutral" },
        skipped: {
            outcome: "Skipped",
            detail: workRecord?.detail ?? "Work Record generation was skipped.",
            tone: "neutral",
        },
        failed: {
            outcome: "Failed",
            detail: "Retry regenerates this record. wld wr backfill regenerates missing or failed records across completed Plans.",
            tone: "warning",
        },
        unavailable: {
            outcome: "Unavailable",
            detail: "No generated Work Record backlink is available.",
            tone: "neutral",
        },
    };
    const missingRecordPath = (workRecordOutcome === "generated" || workRecordOutcome === "linked") && !workRecordPath;
    const entries = withoutRepositoryChanges ? [] : input.evidence?.entries || [];
    const counts = withoutRepositoryChanges ? undefined : input.validationCounts;
    const scenarios = withoutRepositoryChanges ? undefined : input.scenarioEvidence;
    const codeReviewRounds = entries.filter(({ kind }) => kind === "human").length;
    const codeReviewRevisions = entries.filter(({ kind }) => kind === "human-revision").length;
    const ciRuns = entries.filter((entry) => entry.kind === "ci");
    const ci = latestMechanicalEvidence(entries);
    const ciLogs = ciRuns.filter(({ detail }) => detail).map(({ outcome, detail }) => `${outcome}: ${detail}`);
    const ciPassed = ci?.outcome === "Exit 0";
    const ciSkipped = ci?.kind === "ci-skip";
    const affected = ciPassed && ci.coverage?.coverage === "affected" ? ci.coverage : undefined;
    const earlierFullPass =
        affected && ciRuns.some(({ outcome, coverage }) => outcome === "Exit 0" && coverage?.coverage !== "affected");
    const semantic = entries.filter((entry) => entry.kind === "ai" || entry.kind === "ai-skip").at(-1);
    const rows: DeliveryReportRow[] = [
        checkRow({
            label: "Mechanical tests / CI",
            outcome: ciSkipped
                ? "Skipped"
                : affected
                  ? "Passed (affected tests)"
                  : ciPassed
                    ? "Passed"
                    : "Evidence unavailable",
            tone: ciPassed ? "success" : "neutral",
            detail: [
                ciSkipped && ci.detail,
                affected && `${affected.tests} affected test ${affected.tests === 1 ? "file" : "files"}.`,
                earlierFullPass && "An earlier full run passed.",
                ci?.coverage?.coverage === "full" && ci.coverage.fallbackReason,
                counts
                    ? `${counts.ciRuns} / ${counts.ciRepairs} recorded runs / repair cycles started.`
                    : "Run and repair totals unavailable.",
                input.evidence?.artifacts.some((a) => a.title === "Test results")
                    ? "Test results attached."
                    : ciLogs.length
                      ? `Validation logs: ${ciLogs.join("; ")}`
                      : !ciSkipped && "Detailed test results unavailable.",
            ]
                .filter(Boolean)
                .join(" "),
        }),
        ...(scenarios?.rows.length ? [scenarioSummary(scenarios)] : []),
        checkRow({
            label: "AI Code Review",
            outcome: !input.semanticRequired
                ? "Not required"
                : semantic?.kind === "ai-skip"
                  ? semantic.outcome === "Human takeover"
                      ? "Handed to user"
                      : "Skipped"
                  : semantic?.outcome === "Approved"
                    ? "Passed"
                    : "Evidence unavailable",
            tone: input.semanticRequired && semantic?.outcome === "Approved" ? "success" : "neutral",
            detail: [
                counts &&
                    `${counts.fullReviews} full, ${counts.shortReviews} short; ${counts.aiRepairs} AI repairs started.`,
                counts && `${formatIssueCounts(counts)}.`,
                semantic?.kind === "ai-skip" && semantic.detail,
                input.evidence?.artifacts.some((artifact) => artifact.title === "Reviewer findings") &&
                    "Reviewer findings attached.",
                !input.semanticRequired && "This workflow does not require AI review.",
                !counts && "Run and repair totals unavailable.",
            ]
                .filter(Boolean)
                .join(" "),
        }),
        ...(counts?.reviewRounds.length
            ? [
                  {
                      label: "AI review rounds",
                      outcome: "Recorded",
                      tone: "neutral" as const,
                      detail: counts.reviewRounds
                          .map(
                              (round, index) =>
                                  `#${index + 1} ${round.scope === "full" ? "full" : "short"}: ${formatIssueCounts(round)}`,
                          )
                          .join("; "),
                  },
              ]
            : []),
        checkRow({
            label: "Code Review",
            outcome: humanApproved ? "Approved" : skipped ? "Skipped" : "Not recorded",
            tone: humanApproved ? "success" : "warning",
            detail: humanApproved
                ? `Decision recorded ${attrs.humanReviewedAt}. ${
                      codeReviewRounds || codeReviewRevisions
                          ? `${codeReviewRounds} / ${codeReviewRevisions} recorded rounds / revisions started.`
                          : "Rounds and revisions unavailable."
                  }`
                : mode === "none"
                  ? "Reason: codereview = Never (stored: none). Rounds and revisions unavailable."
                  : skipped
                    ? "Skipped by user. Rounds and revisions unavailable."
                    : "No recorded user approval. Rounds and revisions unavailable.",
        }),
        {
            label: "User verification",
            outcome: humanVerified ? "Attested by user" : "Not recorded",
            tone: humanVerified ? "success" : "warning",
            detail: humanVerified
                ? `${attrs.userVerifiedAt}: ${attrs.userVerificationNote}`
                : "No recorded evidence of a person exercising the result.",
        },
        checkRow({
            label: withoutRepositoryChanges ? "Publication" : "Merge",
            outcome: confirmed
                ? "Confirmed"
                : attrs.executionMode === "non_git_in_place"
                  ? "Not applicable"
                  : "Evidence unavailable",
            tone: confirmed ? "success" : "neutral",
            detail: [
                confirmed
                    ? `Published commit confirmed on ${landingBranch}.` +
                      (readyForMerge
                          ? ` Merge ${landingBranch} into ${intendedTarget}, or open a PR to ${intendedTarget}.`
                          : "")
                    : "A completed status alone is not proof of a merge.",
                ...(input.evidence?.entries ?? [])
                    .filter(({ kind }) => kind === "publication-preserved")
                    .map(({ detail }) =>
                        buildValidationUserMessage({ kind: "publication_files_preserved", path: detail }),
                    ),
            ].join(" "),
        }),
        ...(input.cleanupWarning
            ? [
                  {
                      label: "Worktree cleanup",
                      outcome: "Incomplete",
                      detail: input.cleanupWarning,
                      tone: "warning" as const,
                  },
              ]
            : []),
        { label: "Work Record", ...workRecordDetails[missingRecordPath ? "unavailable" : workRecordOutcome] },
    ];
    return {
        version: 1,
        planName: input.planName,
        planId: attrs.planId,
        heading: withoutRepositoryChanges
            ? "User Verified"
            : readyForMerge
              ? "Ready for your merge/PR"
              : confirmed
                ? "Code delivered"
                : "Workflow complete",
        checkedCommit: withoutRepositoryChanges
            ? undefined
            : publication?.validatedCommit || attrs.validatedCommit || undefined,
        deliveredCommit: confirmed ? publication?.publishedCommit : undefined,
        targetBranch: withoutRepositoryChanges ? undefined : landingBranch,
        rows,
        ...(scenarios?.rows.length ? { scenarios: scenarios.rows } : {}),
        artifacts: [
            ...(input.evidence?.artifacts || []),
            ...(input.planPath ? [{ title: "Plan", kind: "plan" as const, path: input.planPath }] : []),
            ...(workRecordPath && !input.evidence?.artifacts.some((artifact) => artifact.kind === "work-record")
                ? [{ title: "Work Record", kind: "work-record" as const, path: workRecordPath }]
                : []),
        ],
        settings: `codereview = ${
            mode === "none" ? "Never (stored: none)" : mode
        }; guidedReview = ${input.guidedReview} (effective). Policy does not mean verification was performed.`,
        workRecordFailed: input.workRecordFailed,
        validationCounts: counts,
        validationEvidence: withoutRepositoryChanges ? undefined : input.evidence?.entries,
    };
}
export function deliveryRowArtifacts(report: DeliveryReport, label: string): DeliveryReportArtifact[] {
    const titles: Record<string, string[]> = {
        "Mechanical tests / CI": ["Test results"],
        "AI Code Review": ["Reviewer findings"],
        "Code Review": ["Review decisions", "Human decisions"],
        // Saved delivery reports retain their original row labels.
        "Human code review": ["Review decisions", "Human decisions"],
        "Semantic AI review": ["Reviewer findings"],
        Merge: ["Merge confirmation", "Delivery Report"],
        "Work Record": ["Work Record"],
    };
    return report.artifacts.filter((artifact) => titles[label]?.includes(artifact.title));
}

/** Render the report as plain text for the CLI and artifact reader. */
export function formatDeliveryReportText(report: DeliveryReport): string {
    return [
        report.heading,
        `Plan: ${report.planName}`,
        `Checked candidate: ${report.checkedCommit || "Unavailable"}`,
        `Delivered commit: ${report.deliveredCommit || "Unavailable"}`,
        `Landing branch: ${report.targetBranch || "Not applicable / unavailable"}`,
        ...report.rows.map((row) => `${row.label}: ${row.outcome}\n  ${row.detail}`),
        ...(report.scenarios?.length ? [formatScenarioTable(report.scenarios)] : []),
        `Settings: ${report.settings}`,
    ].join("\n");
}
