import { sessionExecutionPreparationHost } from "@runwield/session-runtime/execution-setup";
import { SAVED_APPROVAL_CHANGED, checkoutPlanApproval, checkoutPlanReview } from "@runwield/plans/checkout-plan-review";
import { planOperationReceiptDirectory } from "@runwield/plans/operation-receipts";
import { checkoutPlanAccess } from "@runwield/plans/checkout-access";
import { loadPlanActionEvidence } from "@runwield/plans/workflow-observations";
import { checkoutPlanStore } from "@runwield/plans/checkout-plan-store";
import { checkoutPlanUpdates } from "@runwield/plans/checkout-plan-updates";
import { checkoutPlanDocuments } from "@runwield/plans/checkout-plan-documents";
import { readCheckoutWorktrees } from "@runwield/project-runtime/retained-worktrees";
import { driver as runPackageDriver, readReservedContext } from "../../../src/shared/testing/plan-package-fixture.ts";
import { recordPlanEvent, seedPlanState, seedPlan } from "../../../src/shared/testing/plan-state-fixture.ts";
import { withRetainedPlanFixture } from "../../../src/shared/testing/retained-plan-fixture.ts";
import {
    createPlanReviewSubmission,
    planReviewDocumentRevision,
    prepareSequenceReviewPresentation,
    prepareSequenceReviewVersion,
} from "@runwield/plans/retained-plan-review";
import { test } from "node:test";
import { readFile as fsReadFile, rm as fsRm } from "node:fs/promises";
import fs from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { assertEquals, assertExists, assertRejects, assertStringIncludes } from "../../../src/testing/assertions.ts";
import { projects } from "@runwield/projects";
import { applySequenceReviewDecision } from "../../../src/shared/testing/plan-query-fixture.ts";
import {
    prepareSequenceReview,
    withLegacySequenceApproval,
    withUnavailableSequenceApprovalAuthority,
} from "@runwield/plans/testing/retained-review";
import { workflowEvents, type PlanWrittenEventPayload } from "@runwield/workflow/events";
import { plans } from "@runwield/plans";
import { executePlan } from "@runwield/session-runtime/host/interactive-workflow";
import { openCheckoutWorkflow } from "@runwield/workflow/checkout";
import {
    sequenceReviewFixture,
    setupSequenceReview,
    runSequencePlanWritten,
    approveFamilyForExecution,
    type SequenceToolOutcome,
} from "../../../src/shared/testing/sequence-review-fixture.ts";

for (const member of [true, false]) {
    test(`a separate ${member ? "sibling" : "non-member"} Git reservation before registry creation ${member ? "blocks" : "allows"} Sequence start`, async () => {
        const { cwd } = await setupSequenceReview();
        try {
            const independent = member ? "sequence/search" : "unrelated";
            if (!member) {
                await seedPlan(cwd, independent, "# Independent Plan", {
                    classification: "PLANNED_CHANGE",
                    status: "draft",
                    targetBranch: "main",
                    executionAgent: "engineer",
                    collaborationRecommendation: "autonomous",
                });
                await recordPlanEvent({ cwd, planName: independent, event: "review_approved", currentStatus: "draft" });
                await recordPlanEvent({
                    cwd,
                    planName: independent,
                    event: "readiness_passed",
                    currentStatus: "approved",
                });
            } else {
                const sibling = await checkoutPlanDocuments.open(cwd).load(independent);
                assertExists(sibling);
                await checkoutPlanUpdates.saveDefinition(
                    cwd,
                    independent,
                    { dependencies: [], targetBranch: "main" },
                    { expectedPlanId: sibling.attrs.planId, expectedRevision: sibling.revision },
                );
            }
            const { initial, reference, submission, identity } = await approveFamilyForExecution(cwd);
            const ready = await checkoutPlanDocuments.open(cwd).load(independent);
            assertExists(ready?.attrs.planId);
            const id = ready.attrs.planId;
            const stopped = await runPackageDriver({
                identity,
                command: "execution",
                boundary: "attempt-reserved",
                planId: id,
            });
            assertEquals(stopped.code, 86, stopped.errors + stopped.output);
            const independentAttempt = await checkoutPlanAccess.readExecutionAttemptId(cwd, id);
            assertExists(independentAttempt);
            assertEquals((await loadPlanActionEvidence(cwd, id)).kind, "recovery_required");
            const selectedId = initial.handoff.evidence.planId;
            const attempted = await runPackageDriver({
                identity,
                command: "execution",
                boundary: "attempt-reserved",
                planId: selectedId,
                sequenceStart: reference,
            });
            if (member) {
                assertStringIncludes(attempted.errors + attempted.output, SAVED_APPROVAL_CHANGED);
                assertEquals(await checkoutPlanAccess.readExecutionAttemptId(cwd, selectedId), undefined);
                assertEquals(
                    (await checkoutPlanReview.prepareNativeSequenceHandoff(cwd, submission)).kind,
                    "superseded",
                );
            } else {
                assertEquals(attempted.code, 86, attempted.errors + attempted.output);
                assertEquals(await checkoutPlanAccess.readExecutionAttemptId(cwd, selectedId), reference.operationId);
            }
            assertEquals(await checkoutPlanAccess.readExecutionAttemptId(cwd, id), independentAttempt);
        } finally {
            await fsRm(cwd, { recursive: true });
        }
    });
}

test("by-reference execution requires verified retained Sequence authority and keeps both families intact", async () => {
    const cwd = await sequenceReviewFixture.checkout();
    try {
        await withRetainedPlanFixture(cwd, async () => {
            const { hostedSession } = await setupSequenceReview(cwd);
            await seedPlan(cwd, "other", "# An independent Sequence", {
                classification: "PROJECT",
                type: "sequence",
                status: "draft",
            });
            await seedPlan(cwd, "other/index", "# An independent child", {
                classification: "PLANNED_CHANGE",
                parentPlan: "other",
                order: 1,
                status: "draft",
            });
            const first = await approveFamilyForExecution(cwd);
            const other = await approveFamilyForExecution(cwd, "other");
            const expectedChild = first.initial.handoff.evidence;
            const foreignChild = other.initial.handoff.evidence;
            const originalDecision = {
                approved: true,
                approvalAction: "run" as const,
                documents: first.documents.map(({ planId, plan }) => ({ planId, plan })),
            };
            await withLegacySequenceApproval(first.identity, first.reference, "verified", async () => {
                const approval = await checkoutPlanApproval.readSequenceApprovalByReference(cwd, first.reference);
                assertEquals(approval?.evidence.planId, expectedChild.planId);
                assertEquals(
                    await checkoutPlanApproval.withSequenceExecutionApproval(cwd, first.reference, (evidence) =>
                        Promise.resolve(evidence.planId),
                    ),
                    expectedChild.planId,
                );
            });
            await withLegacySequenceApproval(first.identity, first.reference, "unsigned", async () => {
                assertEquals(
                    (await checkoutPlanReview.recoverResult(cwd, first.reference, originalDecision))?.approvalAction,
                    "run",
                );
                await assertRejects(
                    () => checkoutPlanApproval.readSequenceApprovalByReference(cwd, first.reference),
                    Error,
                    "approval authority is temporarily unavailable",
                );
            });
            await withLegacySequenceApproval(first.identity, first.reference, { family: other.reference }, async () => {
                await assertRejects(
                    () => checkoutPlanApproval.readSequenceApprovalByReference(cwd, first.reference),
                    Error,
                    "approval authority is temporarily unavailable",
                );
                const foreign = await openCheckoutWorkflow({
                    cwd,
                    planName: foreignChild.planName,
                    planId: foreignChild.planId,
                });
                await assertRejects(
                    () =>
                        foreign.startOrResume({
                            hostedSession,
                            executionHost: sessionExecutionPreparationHost(hostedSession),
                            executionCheckout: cwd,
                            expectedRevision: foreignChild.revision,
                            expectedControllerEvidence: foreignChild.controllerEvidence,
                            reviewOperationId: first.reference.operationId,
                            sequenceReview: first.reference,
                        }),
                    Error,
                    "approval authority is temporarily unavailable",
                );
                assertEquals(await checkoutPlanAccess.readExecutionAttemptId(cwd, foreignChild.planId), undefined);
                assertEquals(
                    (await checkoutPlanApproval.readSequenceApprovalByReference(cwd, other.reference))?.evidence.planId,
                    foreignChild.planId,
                );
            });
            await withLegacySequenceApproval(
                first.identity,
                first.reference,
                { family: other.reference, verified: true },
                async () => {
                    await assertRejects(
                        () => checkoutPlanApproval.readSequenceApprovalByReference(cwd, first.reference),
                        Error,
                        "approval authority is temporarily unavailable",
                    );
                },
            );
            const restored = await checkoutPlanApproval.readSequenceApprovalByReference(cwd, first.reference);
            assertEquals(restored?.evidence.planId, expectedChild.planId);
            assertEquals((await checkoutPlanReview.prepareNativeSequenceHandoff(cwd, first.submission)).kind, "ready");
            assertEquals(await checkoutPlanAccess.readExecutionAttemptId(cwd, expectedChild.planId), undefined);
        });
    } finally {
        await fsRm(cwd, { recursive: true });
    }
});

test("wrapping prose throughout a canonical Sequence preserves Run and freezes the latest selected bytes", async () => {
    const { cwd, hostedSession } = await setupSequenceReview();
    try {
        const { initial, submission, reference, identity } = await approveFamilyForExecution(cwd);
        const inputDirectory = join(planOperationReceiptDirectory(identity), "inputs");
        const originalInputs = (await fs.readdir(inputDirectory)).sort();
        for (let observation = 0; observation < 2; observation++) {
            assertExists(await checkoutPlanApproval.readSequenceApprovalByReference(cwd, reference));
            assertEquals((await fs.readdir(inputDirectory)).sort(), originalInputs);
        }
        const store = checkoutPlanStore.open(cwd);
        assertExists(store);
        for (const [planName, original] of [
            ["sequence", "Index then search."],
            ["sequence/index", "Implement index."],
            ["sequence/search", "Implement search."],
        ]) {
            const current = await checkoutPlanDocuments.open(cwd).load(planName);
            const planId = plans.identity.parse(current?.attrs.planId);
            assertExists(current);
            assertExists(planId);
            assertStringIncludes(current.body, original);
            await store.editBody(planId, {
                body: current.body.replace(original, original.replace(" ", "\n")),
                expectedRevision: current.revision,
            });
            assertEquals((await checkoutPlanDocuments.open(cwd).load(planName))?.attrs.status, "ready_for_work");
        }
        const latest = await checkoutPlanReview.prepareNativeSequenceHandoff(cwd, submission);
        if (latest.kind !== "ready") throw new Error(`The approved meaning was superseded: ${latest.kind}`);
        const { evidence } = latest.handoff;
        assertEquals(evidence.revision === initial.handoff.evidence.revision, false);
        const workflow = await openCheckoutWorkflow({ cwd, planName: evidence.planName, planId: evidence.planId });
        const result = await workflow.startOrResume({
            hostedSession,
            executionHost: sessionExecutionPreparationHost(hostedSession),
            executionCheckout: cwd,
            expectedRevision: evidence.revision,
            expectedControllerEvidence: evidence.controllerEvidence,
            reviewOperationId: evidence.reviewOperationId,
            sequenceReview: evidence.sequenceReview,
        });
        assertEquals(result.state.executionStarted, true);
        const frozen = await readReservedContext(identity, evidence.planId);
        assertStringIncludes(frozen.context, "Implement\nindex.");
        assertEquals(await checkoutPlanAccess.readExecutionAttemptId(cwd, evidence.planId), reference.operationId);
    } finally {
        await fsRm(cwd, { recursive: true });
    }
});

for (const change of ["hard break", "fenced code", "invalid policy"] as const) {
    test(`a canonical sibling's changed ${change} retires the earlier Sequence Run`, async () => {
        const { cwd } = await setupSequenceReview();
        try {
            const store = checkoutPlanStore.open(cwd);
            assertExists(store);
            const sibling = await checkoutPlanDocuments.open(cwd).load("sequence/search");
            assertExists(sibling);
            const id = plans.identity.parse(sibling.attrs.planId);
            assertExists(id);
            const code = "\n\n```js\n    search();\n```";
            if (change === "fenced code")
                await store.editBody(id, { body: sibling.body + code, expectedRevision: sibling.revision });
            const { submission, initial } = await approveFamilyForExecution(cwd);
            const saved = await checkoutPlanDocuments.open(cwd).load("sequence/search");
            assertExists(saved);
            if (change === "invalid policy") {
                await checkoutPlanUpdates.saveDefinition(
                    cwd,
                    "sequence/search",
                    { executionAgent: "outdated-agent" as "engineer" },
                    { expectedPlanId: id, expectedRevision: saved.revision },
                );
                assertEquals(
                    (await checkoutPlanDocuments.open(cwd).load("sequence/search"))?.attrs.executionAgent,
                    "outdated-agent",
                );
            } else {
                const body =
                    change === "hard break"
                        ? saved.body.replace("Implement search.", "Implement  \nsearch.")
                        : saved.body.replace("    search();", "  search();");
                assertEquals(body === saved.body, false);
                await store.editBody(id, { body, expectedRevision: saved.revision });
            }
            assertEquals((await checkoutPlanReview.prepareNativeSequenceHandoff(cwd, submission)).kind, "superseded");
            assertEquals(
                await checkoutPlanReview.recoverNativeSequenceHandoff(cwd, submission.planId, "sequence"),
                undefined,
            );
            assertEquals(
                await checkoutPlanAccess.readExecutionAttemptId(cwd, initial.handoff.evidence.planId),
                undefined,
            );
            assertEquals((await checkoutPlanReview.recoverAccepted(cwd, submission, "sequence"))?.approved, true);
        } finally {
            await fsRm(cwd, { recursive: true });
        }
    });
}

test("a fresh native Session finishes the same canonical Git reservation before its registry entry exists", async () => {
    const { cwd, hostedSession } = await setupSequenceReview();
    try {
        const documents = await prepareSequenceReviewPresentation(cwd, "sequence");
        const version = await prepareSequenceReviewVersion(cwd, "sequence", documents);
        const decision = {
            approved: true,
            approvalAction: "run" as const,
            documents: documents.map(({ planId, plan }) => ({ planId, plan })),
        };
        const submission = createPlanReviewSubmission(version, decision);
        assertExists(submission);
        const accepted = await checkoutPlanReview.accept(cwd, version, decision, submission);
        const reference = accepted.sequence?.approvalReference;
        assertExists(reference);
        const initial = await checkoutPlanReview.prepareNativeSequenceHandoff(cwd, submission);
        assertEquals(initial.kind, "ready");
        if (initial.kind !== "ready") throw new Error("The initial approval could not be dispatched.");

        const owner = projects.checkout.inspect(cwd);
        if (owner.kind !== "existing") throw new Error("The Sequence owner is unavailable.");
        const childId = initial.handoff.evidence.planId;
        const stopped = await runPackageDriver({
            identity: owner.identity,
            command: "execution",
            boundary: "attempt-reserved",
            planId: childId,
            sequenceStart: reference,
        });
        assertEquals(stopped.code, 86, stopped.output + stopped.errors);
        const id = await checkoutPlanAccess.readExecutionAttemptId(cwd, childId);
        assertEquals(id, reference.operationId);
        assertEquals(
            (await readCheckoutWorktrees(cwd)).filter((entry) => entry.planId === childId),
            [],
        );
        assertEquals((await loadPlanActionEvidence(cwd, childId)).kind, "recovery_required");

        hostedSession.setInteractionAdapter({
            requestInteraction() {
                throw new Error("An exact reservation must not ask for another approval.");
            },
        });
        const retry = await runSequencePlanWritten(hostedSession, "recover-git-reservation");
        assertEquals((retry.details as SequenceToolOutcome).outcome, "approved_execute");
        const event = workflowEvents(hostedSession).claim({ kinds: ["plan_written"], owningSession: null });
        assertExists(event);
        const { approval } = event.payload as PlanWrittenEventPayload;
        assertExists(approval?.sequenceReview);
        assertEquals(approval.sequenceReview, reference);
        const evidence = await checkoutPlanApproval.readExecutionEvidence(cwd, "sequence/index", approval);
        assertExists(evidence);
        const workflow = await openCheckoutWorkflow({ cwd, planName: "sequence/index", planId: evidence.planId });
        const started = await workflow.startOrResume({
            hostedSession,
            executionHost: sessionExecutionPreparationHost(hostedSession),
            executionCheckout: cwd,
            expectedRevision: evidence.revision,
            reviewOperationId: evidence.reviewOperationId,
            sequenceReview: evidence.sequenceReview,
            expectedControllerEvidence: evidence.controllerEvidence,
        });
        assertEquals(started.state.executionStarted, true);
        assertEquals(started.state.worktreeId, id);
        assertEquals(await checkoutPlanAccess.readExecutionAttemptId(cwd, childId), id);
        assertEquals((await checkoutPlanReview.prepareNativeSequenceHandoff(cwd, submission)).kind, "started");
        const observed = await loadPlanActionEvidence(cwd, childId);
        assertEquals(observed.kind, "success");
        if (observed.kind !== "success") throw new Error(observed.message);
        assertEquals(observed.evidence.status, "in_progress");
        assertEquals(observed.evidence.worktree.kind, "attempt");
        assertEquals(
            (await readCheckoutWorktrees(cwd)).filter((entry) => entry.planId === childId).map((entry) => entry.id),
            [id],
        );

        assertEquals(
            await checkoutPlanReview.recoverNativeSequenceHandoff(cwd, reference.planId, "sequence"),
            undefined,
        );
    } finally {
        await fsRm(cwd, { recursive: true });
    }
});

test("a retained Later decision supersedes an identical Run approval without deleting its receipt", async () => {
    const cwd = await sequenceReviewFixture.checkout();
    try {
        await withRetainedPlanFixture(cwd, async () => {
            await setupSequenceReview(cwd);
            const review = async (approvalAction: "run" | "later") => {
                const members = await prepareSequenceReviewPresentation(cwd, "sequence");
                const version = await prepareSequenceReviewVersion(cwd, "sequence", members);
                const decision = {
                    approved: true,
                    approvalAction,
                    documents: members.map(({ planId, plan }) => ({ planId, plan })),
                };
                const submission = createPlanReviewSubmission(version, decision);
                assertExists(submission);
                const accepted = await checkoutPlanReview.accept(cwd, version, decision, submission);
                assertEquals(accepted.approved, true, accepted.feedback);
                return { accepted, submission };
            };
            const run = await review("run");
            assertExists(run.accepted.sequence?.approvalReference);
            assertExists(
                await checkoutPlanApproval.readSequenceApprovalByReference(
                    cwd,
                    run.accepted.sequence.approvalReference,
                ),
            );
            await review("later");
            const owner = projects.checkout.inspect(cwd);
            if (owner.kind !== "existing") throw new Error("Missing the retained Plan owner.");
            const reference = run.accepted.sequence.approvalReference;
            await withLegacySequenceApproval(owner.identity, reference, "verified", async () => {
                await assertRejects(
                    () => checkoutPlanApproval.readSequenceApprovalByReference(cwd, reference),
                    Error,
                    "approval authority is temporarily unavailable",
                );
            });
            await withUnavailableSequenceApprovalAuthority(
                owner.identity,
                run.submission.planId,
                "missing",
                async () => {
                    await assertRejects(
                        () => checkoutPlanApproval.readSequenceApprovalByReference(cwd, reference),
                        Error,
                        "approval authority is temporarily unavailable",
                    );
                    await assertRejects(
                        () => checkoutPlanReview.prepareNativeSequenceHandoff(cwd, run.submission),
                        Error,
                        "approval authority is temporarily unavailable",
                    );
                    await assertRejects(
                        () => checkoutPlanReview.recoverNativeSequenceHandoff(cwd, run.submission.planId, "sequence"),
                        Error,
                        "approval authority is temporarily unavailable",
                    );
                    assertEquals(
                        await checkoutPlanReview.recoverAccepted(cwd, run.submission, "sequence"),
                        run.accepted,
                    );
                },
            );
            assertEquals(
                (await checkoutPlanReview.prepareNativeSequenceHandoff(cwd, run.submission)).kind,
                "superseded",
            );
            assertEquals(
                await checkoutPlanReview.recoverNativeSequenceHandoff(cwd, run.submission.planId, "sequence"),
                undefined,
            );
            assertEquals(
                await checkoutPlanApproval.readSequenceApprovalByReference(
                    cwd,
                    run.accepted.sequence.approvalReference,
                ),
                undefined,
            );
            assertEquals(await checkoutPlanReview.recoverAccepted(cwd, run.submission, "sequence"), run.accepted);
        });
    } finally {
        await fsRm(cwd, { recursive: true });
    }
});

for (const retained of [true, false]) {
    test(`Sequence rechecks the ${retained ? "retained" : "canonical"} family after non-Git consent`, async () => {
        const cwd = await fs.mkdtemp(join(tmpdir(), "sequence-consent-"));
        const exercise = async () => {
            const { hostedSession } = await setupSequenceReview(cwd);
            hostedSession.setInteractionAdapter({
                requestInteraction: (request) => {
                    const documents = request._meta?.sequenceDocuments;
                    const version = request._meta?.displayedVersion;
                    assertExists(documents);
                    assertExists(version);
                    return {
                        outcome: "accepted",
                        _meta: {
                            documentRevision: planReviewDocumentRevision(version),
                            sequenceDecision: {
                                approved: true,
                                approvalAction: "run",
                                documents: documents.map(({ planId, plan }) => ({ planId, plan })),
                            },
                        },
                    };
                },
            });
            const written = await runSequencePlanWritten(hostedSession, "approve-before-consent");
            assertEquals((written.details as SequenceToolOutcome).outcome, "approved_execute");
            const event = workflowEvents(hostedSession).claim({ kinds: ["plan_written"], owningSession: null });
            assertExists(event);
            workflowEvents(hostedSession).settle(event);
            const { approval, triageMeta } = event.payload as PlanWrittenEventPayload;
            assertExists(approval?.sequenceReview);
            const evidence = await checkoutPlanApproval.readExecutionEvidence(cwd, "sequence/index", approval);
            assertExists(evidence);
            const requested = Promise.withResolvers<void>();
            const answer = Promise.withResolvers<void>();
            hostedSession.setInteractionAdapter({
                requestInteraction: async () => {
                    requested.resolve();
                    await answer.promise;
                    return { outcome: "selected", value: "proceed" };
                },
            });
            const starting = executePlan({
                hostedSession,
                planName: "sequence/index",
                approvalEvidence: evidence,
                triageMeta,
                prepareSegmentHandoff: true,
            });
            const first = await Promise.race([requested.promise.then(() => "consent"), starting]);
            assertEquals(first, "consent");
            try {
                const sibling = await checkoutPlanDocuments.open(cwd).load("sequence/search");
                assertExists(sibling);
                await checkoutPlanUpdates.saveDefinition(
                    cwd,
                    "sequence/search",
                    { collaborationRecommendation: "pair" },
                    { expectedPlanId: sibling.attrs.planId, expectedRevision: sibling.revision },
                );
            } finally {
                answer.resolve();
            }
            const result = await starting;
            assertEquals(result.error, SAVED_APPROVAL_CHANGED);
            assertEquals(
                (await checkoutPlanDocuments.open(cwd).load("sequence/index"))?.attrs.status,
                "ready_for_work",
            );
            assertEquals(
                (await checkoutPlanDocuments.open(cwd).load("sequence/search"))?.attrs.collaborationRecommendation,
                "pair",
            );
        };
        try {
            if (retained) await withRetainedPlanFixture(cwd, exercise);
            else await exercise();
        } finally {
            await fsRm(cwd, { recursive: true });
        }
    });
}

for (const editKind of ["none", "formatting", "meaningful"] as const) {
    test(`Sequence conversation ${editKind} edit preserves group approval except revised meaning`, async () => {
        const { cwd } = await setupSequenceReview();
        try {
            const initial = await prepareSequenceReview(cwd, "sequence", [
                { planName: "sequence/index", executionAgent: "engineer", collaborationRecommendation: "autonomous" },
                { planName: "sequence/search", executionAgent: "engineer", collaborationRecommendation: "autonomous" },
            ]);
            for (const doc of initial) {
                const current = await checkoutPlanDocuments.open(cwd).load(doc.planName);
                assertExists(current);
                await seedPlanState(
                    cwd,
                    doc.planName,
                    {
                        status: doc === initial[0] ? "approved" : "ready_for_work",
                    },
                    {},
                    { expectedRevision: current.revision },
                );
            }
            const documents = await prepareSequenceReview(cwd, "sequence");
            const before = await Promise.all(documents.map((doc) => fsReadFile(doc.planPath, "utf8")));
            const result = await applySequenceReviewDecision({
                cwd,
                documents,
                decision: {
                    conversationTurn: true,
                    feedback: "Explain the group boundary.",
                    documents: documents.map((doc, index) => ({
                        planId: doc.planId,
                        plan:
                            index === 1 && editKind !== "none"
                                ? doc.plan.replace(
                                      "Implement index.",
                                      editKind === "meaningful" ? "Implement another index." : "Implement\nindex.",
                                  )
                                : doc.plan,
                    })),
                },
            });
            assertEquals(result.workflowOutcome?.outcome, "conversation");
            assertEquals(
                result.revision,
                (await checkoutPlanDocuments.open(cwd).load(documents[0].planName))?.revision,
            );
            for (const [index, doc] of documents.entries()) {
                const saved = await checkoutPlanDocuments.open(cwd).load(doc.planName);
                assertEquals(
                    saved?.attrs.status,
                    index === 1 && editKind === "meaningful" ? "draft" : doc.frontmatter.status,
                );
                if (index !== 1 || editKind === "none")
                    assertEquals(await fsReadFile(doc.planPath, "utf8"), before[index]);
            }
        } finally {
            await fsRm(cwd, { recursive: true });
        }
    });
}
