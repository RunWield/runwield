import { test } from "node:test";
import { assertEquals, assertStringIncludes } from "../../test-support/assertions.ts";
import { buildDeliveryReport, deliveryRowArtifacts, type DeliveryReportInput } from "./delivery-report.ts";
test("delivery evidence separates review, human verification and merge proof", () => {
    const report = buildDeliveryReport({
        planName: "example",
        attrs: { humanReviewDecision: "approved", humanReviewedAt: "2026-10-08T10:00:00Z" },
        guidedReview: "auto",
        codeReview: "always",
        workRecordFailed: false,
        semanticRequired: true,
    });
    assertEquals(report.rows.find((row) => row.label === "Code Review")?.outcome, "Approved");
    assertEquals(report.rows.find((row) => row.label === "User verification")?.outcome, "Not recorded");
    assertEquals(report.rows.find((row) => row.label === "Merge")?.outcome, "Evidence unavailable");
    assertEquals(report.deliveredCommit, undefined);
    assertStringIncludes(report.settings, "guidedReview = auto");
    assertStringIncludes(report.rows[0].detail, "totals unavailable");
});

test("user verification includes the attestation and makes no claim about CI or a Git merge", () => {
    const report = buildDeliveryReport({
        planName: "example",
        attrs: { userVerifiedAt: "2026-10-08T10:00:00Z", userVerificationNote: "Checked offline sync." },
        guidedReview: "auto",
        codeReview: "none",
        workRecordFailed: false,
        semanticRequired: true,
    });
    const user = report.rows.find((row) => row.label === "User verification");
    assertEquals(user?.outcome, "Attested by user");
    assertStringIncludes(user?.detail ?? "", "Checked offline sync.");
    assertEquals(report.rows[0].outcome, "Evidence unavailable");
    assertEquals(report.deliveredCommit, undefined);
});

test("confirmed Plan Branch delivery names the landing and guides the onward merge", () => {
    const publication = {
        landingBranch: "plan/example",
        validatedCommit: "a".repeat(40),
        publishedCommit: "b".repeat(40),
        verifiedAt: "2026-10-08T10:00:00Z",
    };
    const input: DeliveryReportInput = {
        planName: "example",
        attrs: { targetBranch: "release", deliveryBranch: "plan/example" },
        publication,
        guidedReview: "auto",
        codeReview: "none",
        workRecordFailed: false,
        semanticRequired: true,
    };
    const report = buildDeliveryReport(input);
    assertEquals(report.heading, "Ready for your merge/PR");
    assertEquals(report.targetBranch, "plan/example");
    assertStringIncludes(report.rows.find((row) => row.label === "Merge")?.detail || "", "open a PR to release");
    assertEquals(buildDeliveryReport({ ...input, publication: undefined }).heading, "Workflow complete");
    assertEquals(
        buildDeliveryReport({
            ...input,
            attrs: { ...input.attrs, parentPlan: "epic" },
        }).heading,
        "Code delivered",
    );
    assertEquals(
        buildDeliveryReport({
            ...input,
            attrs: { ...input.attrs, targetBranch: "plan/example" },
        }).heading,
        "Code delivered",
    );
});

test("semantic skip and absent check evidence never claim an AI run or passing tests", () => {
    const report = buildDeliveryReport({
        planName: "skip",
        attrs: {},
        guidedReview: "auto",
        codeReview: "none",
        workRecordFailed: false,
        semanticRequired: true,
        evidence: {
            entries: [
                {
                    version: 1,
                    kind: "ai-skip",
                    outcome: "Skipped",
                    recordedAt: "2026-10-08T10:00:00Z",
                    detail: "No implementation diff remained to review.",
                },
            ],
            artifacts: [],
        },
    });
    assertEquals(report.rows[0].outcome, "Evidence unavailable");
    assertEquals(report.rows[1].outcome, "Skipped");
    assertStringIncludes(report.rows[1].detail, "No implementation diff");
});

test("failed receipts cannot stand in for missing passing checks", () => {
    const report = buildDeliveryReport({
        planName: "missing-pass",
        attrs: {},
        guidedReview: "auto",
        codeReview: "always",
        workRecordFailed: false,
        semanticRequired: true,
        evidence: {
            entries: [
                { version: 1, kind: "ci", outcome: "Exit 1", recordedAt: "2026-10-08T10:00:00Z", detail: "failed" },
                {
                    version: 1,
                    kind: "ai",
                    outcome: "Changes requested",
                    recordedAt: "2026-10-08T10:00:00Z",
                    detail: "fix required",
                },
            ],
            artifacts: [],
        },
    });
    assertEquals(report.rows[0].outcome, "Evidence unavailable");
    assertEquals(report.rows[1].outcome, "Evidence unavailable");
});

test("saved row labels still find the corresponding artifact links", () => {
    const findings = { title: "Reviewer findings", kind: "report", path: "ai.md" } as const;
    const decisions = { title: "Human decisions", kind: "report", path: "human.md" } as const;
    const report = buildDeliveryReport({
        planName: "legacy",
        attrs: {},
        guidedReview: "auto",
        codeReview: "none",
        workRecordFailed: false,
        semanticRequired: true,
        evidence: { entries: [], artifacts: [findings, decisions] },
    });
    assertEquals(deliveryRowArtifacts(report, "Semantic AI review"), [findings]);
    assertEquals(deliveryRowArtifacts(report, "Human code review"), [decisions]);
});

test("a skipped Work Record shows why and does not link to a record", () => {
    const report = buildDeliveryReport({
        planName: "example",
        attrs: { workRecord: { status: "skipped", detail: "The Plan changed during recording." } },
        guidedReview: "none",
        codeReview: "none",
        workRecordFailed: false,
        semanticRequired: true,
    });
    const row = report.rows.find(({ label }) => label === "Work Record");
    assertEquals(row?.outcome, "Skipped");
    assertEquals(row?.detail, "The Plan changed during recording.");
    assertEquals(deliveryRowArtifacts(report, "Work Record"), []);
});
