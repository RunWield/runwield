import { checkoutPlanStore } from "@runwield/plans/checkout-plan-store";
import { checkoutPlanDocuments } from "@runwield/plans/checkout-plan-documents";
import { planFixtureJournalPath, seedPlanState } from "../../../src/shared/testing/plan-state-fixture.ts";
import { withRetainedPlanFixture } from "../../../src/shared/testing/retained-plan-fixture.ts";
import { planDoctor } from "@runwield/plans/maintenance";
import { checkoutPlanLifecycle } from "@runwield/plans/project-lifecycle";
import { renamePlan } from "@runwield/plans/checkout-plan-rename";
import { prepareSequenceReviewPresentation, prepareSequenceReviewVersion } from "@runwield/plans/retained-plan-review";
import { test } from "node:test";
import { mkdir as fsMkdir, readFile as fsReadFile, rm as fsRm, writeFile as fsWriteFile } from "node:fs/promises";
import { dirname } from "node:path";
import { assertEquals, assertExists, assertRejects, assertStringIncludes } from "../../../src/testing/assertions.ts";
import { applySequenceReviewDecision } from "../../../src/shared/testing/plan-query-fixture.ts";
import { prepareSequenceReview } from "@runwield/plans/testing/retained-review";
import { workflowEvents, type PlanWrittenEventPayload } from "@runwield/workflow/events";
import { normalizePlanApprovalAction, primaryPlanApprovalActionForClassification } from "@runwield/plans/plan-approval";
import { isEpicPlan, isProjectPlan, isSequencePlan, projectPlanType } from "@runwield/plans/format";
import { plans } from "@runwield/plans";
import {
    sequenceReviewFixture,
    setupSequenceReview,
    runSequencePlanWritten,
    type SequenceToolOutcome,
} from "../../../src/shared/testing/sequence-review-fixture.ts";

test("PROJECT type persists and selects actions without making containers executable", async () => {
    const { cwd } = await setupSequenceReview();
    try {
        const plan = await checkoutPlanDocuments.open(cwd).load("sequence");
        assertExists(plan);
        assertEquals(plan.attrs.type, "sequence");
        assertEquals(isProjectPlan(plan.attrs), true);
        assertEquals(isSequencePlan(plan.attrs), true);
        assertEquals(isEpicPlan(plan.attrs), false);
        assertEquals(projectPlanType({ classification: "PROJECT" }), "epic");
        assertEquals(primaryPlanApprovalActionForClassification("PROJECT", "sequence"), "run");
        assertEquals(primaryPlanApprovalActionForClassification("PROJECT"), "decompose");
        assertEquals(normalizePlanApprovalAction({ classification: "PROJECT", type: "epic", action: "run" }), "later");
        assertEquals(isEpicPlan({ classification: "PLANNED_CHANGE", type: "epic" }), false);
    } finally {
        await fsRm(cwd, { recursive: true });
    }
});

for (const approvalAction of ["run", "later"] as const) {
    test(`Sequence ${approvalAction} settles every child and publishes one correct handoff`, async () => {
        const { cwd, hostedSession } = await setupSequenceReview();
        try {
            hostedSession.setWorkflowPlanName("sequence");
            const documents = await prepareSequenceReview(cwd, "sequence");
            const result = await applySequenceReviewDecision({
                cwd,
                documents,
                hostedSession,
                toolCallId: "approve",
                decision: {
                    approved: true,
                    approvalAction,
                    documents: documents.map((doc) => ({ planId: doc.planId, plan: doc.plan })),
                },
            });
            assertEquals(result.approved, true, result.feedback);
            for (const doc of documents) {
                assertEquals(
                    (await checkoutPlanDocuments.open(cwd).load(doc.planName))?.attrs.status,
                    "ready_for_work",
                );
            }
            const events = workflowEvents(hostedSession).pending();
            assertEquals(events.length, 1);
            const expectedPlanName = approvalAction === "run" ? "sequence/index" : "sequence";
            assertEquals(result.workflowOutcome?.planName, expectedPlanName);
            assertEquals(result.workflowOutcome?.outcome, approvalAction === "run" ? "approved_execute" : "saved");
            const event = workflowEvents(hostedSession).claim({ kinds: ["plan_written"], owningSession: null });
            assertEquals(event?.kind, "plan_written");
            const payload = event?.payload as PlanWrittenEventPayload | undefined;
            assertEquals(payload?.planName, expectedPlanName);
        } finally {
            await fsRm(cwd, { recursive: true });
        }
    });
}

test("Sequence approval settles each document's answers and recommendations", async () => {
    const { cwd } = await setupSequenceReview();
    try {
        const documents = await prepareSequenceReview(cwd, "sequence");
        const question =
            '\n\n```wld-question\n{"id":"keep","type":"yes_no","prompt":"Keep existing links?","default":true}\n```\n';
        const result = await applySequenceReviewDecision({
            cwd,
            documents,
            decision: {
                approved: true,
                approvalAction: "later",
                documents: documents.map((doc, index) => ({
                    planId: doc.planId,
                    plan: doc.plan + question,
                    ...(index === 1 ? { questionAnswers: [{ id: "keep", value: false }] } : {}),
                })),
            },
        });
        assertEquals(result.approved, true, result.feedback);
        for (const [index, doc] of documents.entries()) {
            const saved = await checkoutPlanDocuments.open(cwd).load(doc.planName);
            assertEquals(saved?.body.includes("```wld-question"), false);
            assertStringIncludes(
                saved?.body || "",
                index === 1 ? "No (answered in review)" : "Yes (recommended; not answered in review)",
            );
        }
    } finally {
        await fsRm(cwd, { recursive: true });
    }
});

test("Sequence rejects stale child content before approving any member", async () => {
    const { cwd, hostedSession } = await setupSequenceReview();
    try {
        const documents = await prepareSequenceReview(cwd, "sequence");
        const last = documents[2];
        await fsWriteFile(last.planPath, `${last.plan}\nA changed requirement.\n`);
        const result = await applySequenceReviewDecision({
            cwd,
            documents,
            hostedSession,
            toolCallId: "stale",
            decision: {
                approved: true,
                approvalAction: "run",
                documents: documents.map((doc) => ({ planId: doc.planId, plan: doc.plan })),
            },
        });
        assertEquals(result.approved, false);
        assertStringIncludes(result.feedback || "", "changed");
        assertEquals((await checkoutPlanDocuments.open(cwd).load("sequence/index"))?.attrs.status, "draft");
        assertEquals(workflowEvents(hostedSession).pending().length, 0);
    } finally {
        await fsRm(cwd, { recursive: true });
    }
});

test("Sequence feedback keeps each direct edit on its Plan and does not authorize execution", async () => {
    const { cwd, hostedSession } = await setupSequenceReview();
    try {
        const documents = await prepareSequenceReview(cwd, "sequence");
        const result = await applySequenceReviewDecision({
            cwd,
            documents,
            hostedSession,
            toolCallId: "feedback",
            decision: {
                approved: false,
                documents: documents.map((doc, index) => ({
                    planId: doc.planId,
                    plan: `${doc.plan}\nEdit ${index}.\n`,
                    feedback: `Comment ${index}`,
                })),
            },
        });
        assertEquals(result.workflowOutcome?.outcome, "feedback");
        for (const [index, doc] of documents.entries()) {
            const plan = await checkoutPlanDocuments.open(cwd).load(doc.planName);
            assertEquals(plan?.attrs.status, "draft");
            assertStringIncludes(plan?.body || "", `Edit ${index}.`);
            assertStringIncludes(result.feedback || "", `${doc.planName} (${doc.planId})`);
        }
    } finally {
        await fsRm(cwd, { recursive: true });
    }
});

test("Sequence preflight rejects omitted children and forward dependencies", async () => {
    const { cwd } = await setupSequenceReview();
    try {
        await assertRejects(
            () => prepareSequenceReview(cwd, "sequence", [{ planName: "sequence/index" }]),
            Error,
            "every child",
        );
        await seedPlanState(
            cwd,
            "sequence/index",
            { dependencies: ["search"] },
            {},
            {
                expectedRevision: (await checkoutPlanDocuments.open(cwd).load("sequence/index"))!.revision,
            },
        );
        await assertRejects(() => prepareSequenceReview(cwd, "sequence"), Error, "forward dependency");
    } finally {
        await fsRm(cwd, { recursive: true });
    }
});

test("Sibling Plan ID dependency survives a child rename", async () => {
    const { cwd } = await setupSequenceReview();
    try {
        const documents = await prepareSequenceReview(cwd, "sequence");
        const first = documents[1];
        await seedPlanState(
            cwd,
            "sequence/search",
            { dependencies: [first.planId] },
            {},
            {
                expectedRevision: documents[2].revision,
            },
        );
        await renamePlan(cwd, first.planId, "sequence/renamed", first.revision);
        const dependencies = await checkoutPlanDocuments.open(cwd).siblingDependencies("sequence", [first.planId]);
        assertEquals(dependencies[0].planName, "sequence/renamed");
        assertEquals(dependencies[0].planId, first.planId);
    } finally {
        await fsRm(cwd, { recursive: true });
    }
});

for (const reapprove of [false, true]) {
    test(`plan_written ${reapprove ? "skips a later child approval" : "dispatches a Sequence child by committed revision"}`, async () => {
        const { cwd, hostedSession } = await setupSequenceReview();
        try {
            hostedSession.setInteractionAdapter({
                requestInteraction: async (request) => {
                    const documents = request._meta?.sequenceDocuments;
                    const displayedVersion = request._meta?.displayedVersion;
                    assertExists(documents);
                    assertExists(displayedVersion);
                    assertEquals(documents.length, 3);
                    const sequenceDecision = {
                        approved: true,
                        approvalAction: "run" as const,
                        documents: documents.map((doc) => ({ planId: doc.planId, plan: doc.plan })),
                    };
                    if (reapprove) {
                        const lifecycle = checkoutPlanLifecycle.open(cwd)!;
                        const store = checkoutPlanStore.open(cwd)!;
                        const childId = plans.identity.parse(documents[1].planId)!;
                        const original = await lifecycle.applyEvent(displayedVersion.planId, {
                            ...sequenceDecision,
                            event: "review_approved",
                            displayedVersion,
                        });
                        assertEquals(original.approved, true);
                        const ready = await store.read(childId);
                        await store.editBody(childId, {
                            body: "# Revised first child\n",
                            expectedRevision: ready.revision,
                        });
                        const revised = await prepareSequenceReviewPresentation(cwd, "sequence");
                        const version = await prepareSequenceReviewVersion(cwd, "sequence", revised);
                        const latest = await lifecycle.applyEvent(version.planId, {
                            ...sequenceDecision,
                            event: "review_approved",
                            displayedVersion: version,
                            documents: revised.map((doc) => ({ planId: doc.planId, plan: doc.plan })),
                        });
                        assertEquals(latest.approved, true);
                        const reapproved = await store.read(childId);
                        assertEquals(reapproved.revision === ready.revision, false);
                        assertEquals(reapproved.attrs.status, "ready_for_work");
                    }
                    return { outcome: "accepted", _meta: { approved: true, sequenceDecision } };
                },
            });
            const result = await runSequencePlanWritten(hostedSession, "tool-review");
            const events = workflowEvents(hostedSession).pending();
            if (reapprove) {
                assertEquals((result.details as SequenceToolOutcome).outcome, "repair_required");
                const [text] = result.content;
                if (text.type !== "text") throw new Error("Missing approval acknowledgement.");
                assertStringIncludes(text.text, "Plan approval was saved.");
                assertEquals(events.length, 0);
                return;
            }
            assertEquals((result.details as SequenceToolOutcome).outcome, "approved_execute");
            assertEquals((result.details as SequenceToolOutcome).planName, "sequence/index");
            assertEquals(events.length, 1);
            const child = await checkoutPlanDocuments.open(cwd).load("sequence/index");
            assertExists(child);
            const payload = events[0].payload as PlanWrittenEventPayload;
            assertEquals(payload.approval?.planId, child.attrs.planId);
            assertEquals(payload.approval?.revision, child.revision);
            assertExists(payload.approval?.sequenceReview);
        } finally {
            await fsRm(cwd, { recursive: true });
        }
    });
}

test("Sequence browser transport preserves the full decision for the workflow owner", async () => {
    const { cwd } = await setupSequenceReview();
    try {
        const documents = await prepareSequenceReviewPresentation(cwd, "sequence");
        const displayedVersion = await prepareSequenceReviewVersion(cwd, "sequence", documents);
        const { createScriptedReviewBrowser } = await import("../../browser-review/scripted-review-browser.ts");
        const { submitPlanForReview } = await import("@runwield/browser-review/plan-review");
        const scripted = createScriptedReviewBrowser("decision", {
            approved: true,
            approvalAction: "run",
            documents: documents.map((doc, index) => ({
                planId: doc.planId,
                plan: `${doc.plan}\nReviewed tab ${index}.\n`,
                ...(index ? { executionAgent: "engineer" as const, collaborationRecommendation: "pair" as const } : {}),
            })),
        });
        const response = await submitPlanForReview({
            cwd,
            planName: "sequence",
            planPath: documents[0].planPath,
            sequenceDocuments: documents,
            displayedVersion,
            browser: scripted.browser,
        });
        assertExists(response.sequenceDecision);
        assertEquals(response.sequenceDecision.documents?.length, 3);
        assertEquals((await checkoutPlanDocuments.open(cwd).load("sequence"))?.attrs.status, "draft");
        const accepted = await checkoutPlanLifecycle.open(cwd)!.applyEvent(displayedVersion.planId, {
            ...response.sequenceDecision,
            event: "review_approved",
            displayedVersion,
        });
        assertEquals(accepted.approved, true, accepted.feedback);
        assertEquals(
            (await checkoutPlanDocuments.open(cwd).load("sequence/search"))?.attrs.collaborationRecommendation,
            "pair",
        );
        assertStringIncludes((await checkoutPlanDocuments.open(cwd).load("sequence/index"))!.body, "Reviewed tab 1.");
    } finally {
        await fsRm(cwd, { recursive: true });
    }
});

test("An interrupted Sequence write blocks child actions until the complete group is restored", async () => {
    const root = await sequenceReviewFixture.checkout();
    await withRetainedPlanFixture(root, async () => {
        const { cwd } = await setupSequenceReview(root);
        try {
            const documents = await prepareSequenceReview(cwd, "sequence");
            const { planFixtureJournalPath } = await import("../../../src/shared/testing/plan-state-fixture.ts");
            const { getPlanRevisionForText } = await import("@runwield/plans/format");
            const { transitionRecovery } = await import("@runwield/plans/transition-recovery");
            const { executePlanAction } = await import("@runwield/workflow/plan-actions");
            const plans = await Promise.all(
                documents.map(async (doc) => {
                    const after = doc.plan.replace('status: "draft"', 'status: "ready_for_work"');
                    return {
                        planName: doc.planName,
                        before: doc.plan,
                        beforeRevision: doc.revision,
                        after,
                        afterRevision: await getPlanRevisionForText(after),
                    };
                }),
            );
            assertEquals(plans[1].before === plans[1].after, false);
            const path = planFixtureJournalPath(cwd, "interrupted-sequence");
            await fsMkdir(path.slice(0, path.lastIndexOf("/")), { recursive: true });
            await fsWriteFile(
                path,
                JSON.stringify({
                    transitionId: "interrupted-sequence",
                    planName: "sequence",
                    operation: "sequence_review_approved",
                    state: "applying",
                    resources: [{ kind: "catalog" }, ...plans.map((plan) => ({ kind: "plan", id: plan.planName }))],
                    completedEffects: [{ effect: "sequence_review_prepared", proof: { plans } }],
                }),
            );
            await fsWriteFile(documents[1].planPath, plans[1].after);
            assertEquals((await transitionRecovery.reconcile(cwd)).remaining.length, 1);
            const child = await checkoutPlanDocuments.open(cwd).load("sequence/index");
            assertExists(child);
            const action = await executePlanAction(cwd, {
                planId: documents[1].planId,
                expectedRevision: child.revision,
                expectedStatus: child.attrs.status,
                expectedWorktree: { kind: "none" },
                action: "put_on_hold",
            });
            assertEquals(action.kind, "invalid_action");
            assertEquals(
                (await checkoutPlanDocuments.open(cwd).load("sequence/index"))?.attrs.status,
                "ready_for_work",
            );
            await fsWriteFile(documents[1].planPath, `${plans[1].after}\nNew external edit.\n`);
            assertEquals((await transitionRecovery.reconcile(cwd)).remaining.length, 1);
            assertStringIncludes(await fsReadFile(documents[1].planPath, "utf8"), "New external edit.");
            await fsWriteFile(documents[1].planPath, plans[1].before);
            assertEquals((await transitionRecovery.reconcile(cwd)).closed.length, 1);
        } finally {
            await fsRm(cwd, { recursive: true });
        }
    });
});

test("doctor reports a malformed Sequence proof alongside a committed journal", async () => {
    const cwd = await sequenceReviewFixture.checkout();
    try {
        await withRetainedPlanFixture(cwd, async () => {
            await setupSequenceReview(cwd);
            const journal = planFixtureJournalPath(cwd, "damaged-proof");
            await fsMkdir(dirname(journal), { recursive: true });
            await fsWriteFile(
                journal,
                JSON.stringify({
                    transitionId: "damaged-proof",
                    planName: "sequence",
                    operation: "sequence_review_approved",
                    state: "applying",
                    completedEffects: [{ effect: "sequence_review_prepared", proof: "damaged" }],
                }),
            );
            await fsWriteFile(
                planFixtureJournalPath(cwd, "already-committed"),
                JSON.stringify({
                    transitionId: "already-committed",
                    planName: "sequence/index",
                    operation: "plan_event_recorded",
                    state: "committed",
                }),
            );
            const findings = (await planDoctor.check(cwd)).issues.filter(
                (issue) => issue.kind === "unresolved_transition",
            );
            assertEquals(findings.find((issue) => issue.planName === "sequence")?.repairable, false);
            assertEquals(findings.find((issue) => issue.planName === "sequence/index")?.repairable, true);
        });
    } finally {
        await fsRm(cwd, { recursive: true });
    }
});

test("Sequence continuation uses sibling IDs and stops at a held child", async () => {
    const { cwd, hostedSession } = await setupSequenceReview();
    try {
        const docs = await prepareSequenceReview(cwd, "sequence");
        await seedPlanState(
            cwd,
            "sequence/search",
            { dependencies: [docs[1].planId] },
            {},
            {
                expectedRevision: docs[2].revision,
            },
        );
        const documents = await prepareSequenceReview(cwd, "sequence");
        await applySequenceReviewDecision({
            cwd,
            documents,
            hostedSession,
            toolCallId: "save",
            decision: {
                approved: true,
                approvalAction: "later",
                documents: documents.map((doc) => ({ planId: doc.planId, plan: doc.plan })),
            },
        });
        const { resolveEpicContinuation } = await import("@runwield/workflow/epic-continuation");
        const first = await checkoutPlanDocuments.open(cwd).load("sequence/index");
        await seedPlanState(
            cwd,
            "sequence/index",
            { status: "verified" },
            {},
            {
                expectedRevision: first!.revision,
            },
        );
        const next = await resolveEpicContinuation({ cwd, completedPlanName: "sequence/index" });
        assertEquals(next.kind, "execute");
        assertEquals(next.childPlanName, "sequence/search");
        const second = await checkoutPlanDocuments.open(cwd).load("sequence/search");
        await seedPlanState(
            cwd,
            "sequence/search",
            { status: "on_hold", heldFromStatus: "ready_for_work" },
            {},
            { expectedRevision: second!.revision },
        );
        assertEquals(
            (await resolveEpicContinuation({ cwd, completedPlanName: "sequence/index" })).reason,
            "child_on_hold",
        );
    } finally {
        await fsRm(cwd, { recursive: true });
    }
});
