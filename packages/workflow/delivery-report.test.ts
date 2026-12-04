import {
    mkdir as fsMkdir,
    mkdtemp as fsMkdtemp,
    readFile as fsReadFile,
    readdir as fsReaddir,
    rm as fsRm,
    writeFile as fsWriteFile,
} from "node:fs/promises";
import { test } from "node:test";
import { dirname, join, relative } from "node:path";
import { existsSync } from "node:fs";
import { resolveProjectRuntimeLayout } from "@runwield/project-runtime/layout";
import { tmpdir } from "node:os";
import { assertEquals, assertStringIncludes } from "../../test-support/assertions.ts";
import {
    buildDeliveryReport,
    deliveryRowArtifacts,
    type DeliveryReportInput,
} from "@runwield/workflow/delivery-report";
import {
    readDeliveryEvidence,
    recordDeliveryEvidence,
    saveDeliveredPlanEvidence,
    saveDeliveredWorkRecordEvidence,
    savePublicationEvidence,
    writeDeliveryEvidenceArtifacts,
} from "@runwield/workflow/delivery-evidence";
import { createPublicationAttempt } from "@runwield/workflow/publication";

test("delivery evidence separates review, human verification and merge proof", () => {
    const report = buildDeliveryReport({
        planName: "example",
        attrs: { status: "verified", humanReviewDecision: "approved", humanReviewedAt: "2026-10-08T10:00:00Z" },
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

test("delivery receipts persist recorded counts, isolate attempts and preserve different commits", async () => {
    const root = await fsMkdtemp(join(tmpdir(), "delivery-evidence-"));
    try {
        await recordDeliveryEvidence(root, "example", "attempt-a", "ci", "Exit 1", "Missing export");
        await recordDeliveryEvidence(root, "example", "attempt-a", "ci-repair", "Started");
        await recordDeliveryEvidence(root, "example", "attempt-a", "ci", "Exit 0", "Tests passed");
        await recordDeliveryEvidence(root, "example", "attempt-b", "ci", "Exit 1", "Other attempt");
        const evidence = await writeDeliveryEvidenceArtifacts(root, "example", "attempt-a");
        assertEquals(evidence.entries.length, 3);
        assertEquals(evidence.artifacts.length, 1);
        const results = await fsReadFile(`${root}/${evidence.artifacts[0].path}`, "utf8");
        assertStringIncludes(results, "Missing export");
        assertEquals(results.includes("Other attempt"), false);
        const publication = {
            ...createPublicationAttempt({
                attemptId: "attempt-a",
                planId: "plan-a",
                planName: "example",
                targetBranch: "main",
                executionBranch: "feature",
                executionCwd: root,
                publicationRoot: root,
                validatedCommit: "a".repeat(40),
                targetHeadAtSeal: "c".repeat(40),
            }),
            publishedCommit: "b".repeat(40),
            verifiedAt: "2026-10-08T10:00:00Z",
        };
        const receipt = await savePublicationEvidence(root, publication);
        assertEquals(receipt?.title, "Merge confirmation");
        const report = buildDeliveryReport({
            planName: "example",
            attrs: { humanReviewMode: "none", humanReviewDecision: "not_required" },
            publication,
            evidence,
            guidedReview: "auto",
            codeReview: "none",
            workRecordFailed: true,
            semanticRequired: true,
        });
        assertEquals(report.checkedCommit, "a".repeat(40));
        assertEquals(report.deliveredCommit, "b".repeat(40));
        assertStringIncludes(report.rows[0].detail, "2 / 1 recorded");
        assertStringIncludes(report.rows[2].detail, "Never (stored: none)");
        assertEquals(report.rows[3].outcome, "Not recorded");
        assertEquals(report.rows[5].outcome, "Failed");
        assertStringIncludes(report.rows[5].detail, "wld wr backfill");
    } finally {
        await fsRm(root, { recursive: true });
    }
});

test("reading receipts is passive and writing artifacts retains the legacy report path", async () => {
    const root = await fsMkdtemp(join(tmpdir(), "delivery-evidence-"));
    try {
        await recordDeliveryEvidence(root, "plan", "attempt", "ci", "Exit 0");
        const path = join(resolveProjectRuntimeLayout(root).primary.deliveryEvidenceRoot, "plan", "attempt", "ci.md");
        const first = await readDeliveryEvidence(root, "plan", "attempt");
        assertEquals(
            first.map((entry) => entry.outcome),
            ["Exit 0"],
        );
        assertEquals(existsSync(path), false);

        const summary = await writeDeliveryEvidenceArtifacts(root, "plan", "attempt");
        assertEquals(summary.entries, first);
        assertEquals(summary.artifacts, [
            { title: "Test results", kind: "report", path: relative(root, path).replaceAll("\\", "/") },
        ]);
        const report = await fsReadFile(path, "utf8");
        await recordDeliveryEvidence(root, "plan", "attempt", "ci", "Exit 1");
        assertEquals((await readDeliveryEvidence(root, "plan", "attempt")).length, 2);
        assertEquals(await fsReadFile(path, "utf8"), report);
    } finally {
        await fsRm(root, { recursive: true });
    }
});

for (const [legacyPlan, legacyAttempt, newPlan, newAttempt] of [
    ["Release", "attempt", "release", "attempt"],
    ["release", "Attempt", "release", "attempt"],
]) {
    test(`evidence preserves an exact legacy scope when ${legacyPlan}/${legacyAttempt} has another spelling`, async () => {
        const root = await fsMkdtemp(join(tmpdir(), "delivery-evidence-"));
        try {
            await recordDeliveryEvidence(root, legacyPlan, legacyAttempt, "ci", "Exit 1", "Legacy CI");
            const evidenceRoot = resolveProjectRuntimeLayout(root).primary.deliveryEvidenceRoot;
            const oldDir = join(evidenceRoot, legacyPlan, legacyAttempt);
            const ordinaryPath = join(evidenceRoot, newPlan, newAttempt);
            const caseInsensitive = existsSync(ordinaryPath);

            assertEquals(await readDeliveryEvidence(root, newPlan, newAttempt), []);
            assertEquals(await writeDeliveryEvidenceArtifacts(root, newPlan, newAttempt), {
                entries: [],
                artifacts: [],
            });
            const old = await writeDeliveryEvidenceArtifacts(root, legacyPlan, legacyAttempt);
            assertEquals(
                old.entries.map((entry) => entry.detail),
                ["Legacy CI"],
            );
            assertEquals(
                old.artifacts.map((artifact) => join(root, artifact.path)),
                [join(oldDir, "ci.md")],
            );
            const oldReport = await fsReadFile(join(oldDir, "ci.md"), "utf8");
            const oldFiles = (await fsReaddir(oldDir)).sort();

            await recordDeliveryEvidence(root, newPlan, newAttempt, "ci", "Exit 0", "Other CI");
            const publication = {
                ...createPublicationAttempt({
                    attemptId: newAttempt,
                    planId: "plan-id",
                    planName: newPlan,
                    targetBranch: "main",
                    executionBranch: "feature",
                    executionCwd: root,
                    publicationRoot: root,
                    validatedCommit: "a".repeat(40),
                    targetHeadAtSeal: "c".repeat(40),
                }),
                publishedCommit: "b".repeat(40),
                verifiedAt: "2026-10-08T10:00:00Z",
            };
            const other = await writeDeliveryEvidenceArtifacts(root, newPlan, newAttempt);
            assertEquals(
                other.entries.map((entry) => entry.detail),
                ["Other CI"],
            );
            const otherDir = dirname(join(root, other.artifacts[0].path));
            assertEquals(otherDir === ordinaryPath, !caseInsensitive);
            const artifacts = [
                await savePublicationEvidence(root, publication),
                await saveDeliveredPlanEvidence(root, publication, "# Approved Plan"),
                await saveDeliveredWorkRecordEvidence(root, publication, "# Work Record"),
            ];
            assertEquals(
                artifacts.map((artifact) => artifact && join(root, artifact.path)),
                [join(otherDir, "publication.md"), join(otherDir, "plan.md"), join(otherDir, "work-record.md")],
            );
            assertEquals(await fsReadFile(join(oldDir, "ci.md"), "utf8"), oldReport);
            assertEquals((await fsReaddir(oldDir)).sort(), oldFiles);
        } finally {
            await fsRm(root, { recursive: true });
        }
    });
}

test("concurrent first writes keep case-only Plan names and attempts independent", async () => {
    const root = await fsMkdtemp(join(tmpdir(), "delivery-evidence-"));
    try {
        await recordDeliveryEvidence(root, "seed", "attempt", "ci", "Exit 0");
        const scopes = [
            ["Race", "attempt"],
            ["race", "attempt"],
            ["common", "Attempt"],
            ["common", "attempt"],
        ] as const;
        await Promise.all(
            scopes.flatMap(([plan, attempt]) =>
                [1, 2].map((n) =>
                    recordDeliveryEvidence(root, plan, attempt, "ci", "Exit 0", `${plan}/${attempt} #${n}`),
                ),
            ),
        );
        for (const [plan, attempt] of scopes) {
            const receipts = await readDeliveryEvidence(root, plan, attempt);
            assertEquals(receipts.map((entry) => entry.detail).sort(), [
                `${plan}/${attempt} #1`,
                `${plan}/${attempt} #2`,
            ]);
        }
    } finally {
        await fsRm(root, { recursive: true });
    }
});

test("an unrecognized historical receipt remains readable without changing the check rollups", async () => {
    const root = await fsMkdtemp(join(tmpdir(), "delivery-evidence-"));
    try {
        const plan = "epic/child.v2";
        const attempt = "worktree/attempt.v1";
        await recordDeliveryEvidence(root, plan, attempt, "ci", "Exit 0", "Tests passed");
        await recordDeliveryEvidence(root, plan, "other-attempt", "ci", "Exit 1", "Other attempt");
        const dir = join(
            resolveProjectRuntimeLayout(root).primary.deliveryEvidenceRoot,
            "epic%2Fchild.v2",
            "worktree%2Fattempt.v1",
        );
        const historical = {
            version: 1,
            kind: "legacy-preflight",
            outcome: "Historical outcome",
            recordedAt: "2000-01-02T00:00:00.000Z",
            detail: "Historical detail",
            revisionHint: "legacy-only",
        };
        await fsWriteFile(join(dir, "historical.json"), JSON.stringify(historical));
        const evidence = await writeDeliveryEvidenceArtifacts(root, plan, attempt);
        assertEquals(evidence.entries.length, 2);
        assertEquals(evidence.entries[0], historical);
        assertEquals(evidence.artifacts, [
            { title: "Test results", kind: "report", path: relative(root, join(dir, "ci.md")).replaceAll("\\", "/") },
        ]);
        const details = await fsReadFile(join(root, evidence.artifacts[0].path), "utf8");
        assertStringIncludes(details, "Tests passed");
        assertEquals(details.includes(historical.detail), false);
        assertEquals(details.includes("Other attempt"), false);
        const report = buildDeliveryReport({
            planName: plan,
            attrs: {},
            evidence,
            guidedReview: "auto",
            codeReview: "ask",
            workRecordFailed: false,
            semanticRequired: true,
        });
        assertEquals(report.rows[0], {
            label: "Mechanical tests / CI",
            outcome: "Passed",
            detail: "1 / 0 recorded runs / repair cycles started. Test results attached.",
            tone: "success",
        });
        assertEquals(report.rows[1].outcome, "Evidence unavailable");
        assertEquals(report.artifacts, evidence.artifacts);
    } finally {
        await fsRm(root, { recursive: true });
    }
});

test("empty and dot-only IDs cannot read or write receipts in a shared parent directory", async () => {
    const root = await fsMkdtemp(join(tmpdir(), "delivery-evidence-"));
    try {
        const evidenceRoot = resolveProjectRuntimeLayout(root).primary.deliveryEvidenceRoot;
        const publication = {
            ...createPublicationAttempt({
                attemptId: "attempt",
                planId: "plan-id",
                planName: "example",
                targetBranch: "main",
                executionBranch: "feature",
                executionCwd: root,
                publicationRoot: root,
                validatedCommit: "a".repeat(40),
                targetHeadAtSeal: "c".repeat(40),
            }),
            publishedCommit: "b".repeat(40),
            verifiedAt: "2026-10-08T10:00:00Z",
        };
        const sentinel = JSON.stringify({
            version: 1,
            kind: "ci",
            outcome: "Exit 0",
            recordedAt: "2000-01-02T00:00:00.000Z",
            detail: "Evidence outside the attempt",
        });
        for (const invalid of ["", ".", ".."]) {
            for (const [planName, attemptId] of [
                [invalid, "attempt"],
                ["example", invalid],
            ]) {
                const ambiguous = join(evidenceRoot, planName, attemptId);
                await fsMkdir(ambiguous, { recursive: true });
                const sentinelPath = join(ambiguous, "preexisting.json");
                await fsWriteFile(sentinelPath, sentinel);
                const before = (await fsReaddir(ambiguous)).sort();
                const unbound = { ...publication, planName, attemptId };

                assertEquals(await readDeliveryEvidence(root, planName, attemptId), []);
                assertEquals(await writeDeliveryEvidenceArtifacts(root, planName, attemptId), {
                    entries: [],
                    artifacts: [],
                });
                await recordDeliveryEvidence(root, planName, attemptId, "ci", "Exit 1");
                assertEquals(await savePublicationEvidence(root, unbound), null);
                assertEquals(await saveDeliveredPlanEvidence(root, unbound, "# Approved Plan"), null);
                assertEquals(await saveDeliveredWorkRecordEvidence(root, unbound, "# Work Record"), null);
                assertEquals((await fsReaddir(ambiguous)).sort(), before);
                assertEquals(await fsReadFile(sentinelPath, "utf8"), sentinel);
            }
        }
    } finally {
        await fsRm(root, { recursive: true });
    }
});

test("confirmed Plan Branch delivery names the landing and guides the onward merge", () => {
    const publication = {
        ...createPublicationAttempt({
            attemptId: "plan-landing",
            planId: "plan-a",
            planName: "example",
            targetBranch: "plan/example",
            executionBranch: "worktree/example",
            executionCwd: "/fixture",
            publicationRoot: "/fixture",
            validatedCommit: "a".repeat(40),
            targetHeadAtSeal: "c".repeat(40),
        }),
        publishedCommit: "b".repeat(40),
        verifiedAt: "2026-10-08T10:00:00Z",
    };
    const input: DeliveryReportInput = {
        planName: "example",
        attrs: { classification: "PLANNED_CHANGE", targetBranch: "release", deliveryBranch: "plan/example" },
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

test("resettable retry counters cannot masquerade as run totals", () => {
    const report = buildDeliveryReport({
        planName: "legacy",
        attrs: { validationCiAttempts: 3, validationSemanticRounds: 2 },
        guidedReview: "auto",
        codeReview: "none",
        workRecordFailed: false,
        semanticRequired: true,
    });
    assertStringIncludes(report.rows[0].detail, "unavailable");
    assertEquals(report.rows[0].detail.includes("3"), false);
    assertEquals(report.rows[1].detail.includes("2"), false);
});

test("untrusted Plan receipt metadata cannot confirm publication", async () => {
    const { parsePlanFrontMatter } = await import("@runwield/plans/format");
    const { attrs } = parsePlanFrontMatter(
        "---\nstatus: verified\npublicationReceipt:\n  validatedCommit: forged\n  publishedCommit: forged\n  targetBranch: main\n---\n# Plan",
    );
    const report = buildDeliveryReport({
        planName: "forged",
        attrs,
        guidedReview: "auto",
        codeReview: "none",
        workRecordFailed: false,
        semanticRequired: true,
    });
    assertEquals(report.rows.find((row) => row.label === "Merge")?.outcome, "Evidence unavailable");
    assertEquals(report.deliveredCommit, undefined);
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
