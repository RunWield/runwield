import { sessionExecutionPreparationHost } from "@runwield/session-runtime/execution-setup";
import {
    checkoutPlanApproval,
    checkoutPlanReview,
    type PlanReviewOperationReference,
} from "@runwield/plans/checkout-plan-review";
import type { ReviewAnswerReference } from "@runwield/plans/lifecycle";
import { operationHash } from "@runwield/plans/operation-receipts";
import { checkoutPlanAccess } from "@runwield/plans/checkout-access";
import { checkoutPlanDocuments } from "@runwield/plans/checkout-plan-documents";
import { resolveProjectRuntimeLayout } from "@runwield/project-runtime/layout";
import { planFixtureJournalPath, seedPlanController } from "../../../src/shared/testing/plan-state-fixture.ts";
import { withRetainedPlanFixture } from "../../../src/shared/testing/retained-plan-fixture.ts";
import { planDoctor } from "@runwield/plans/maintenance";
import {
    createPlanReviewSubmission,
    planReviewDocumentRevision,
    prepareSequenceReviewPresentation,
    prepareSequenceReviewVersion,
    getPlanReviewOperationReference,
    serializePlanReviewVersion,
} from "@runwield/plans/retained-plan-review";
import { test } from "node:test";
import { readFile as fsReadFile, rm as fsRm, writeFile as fsWriteFile } from "node:fs/promises";
import fs from "node:fs/promises";
import { dirname, join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import type {
    RetainedSequenceFaultObservation,
    RetainedSequenceFaultRequest,
} from "../../../src/shared/testing/retained-sequence-process-driver.ts";
import { withProcessGlobalTestLock } from "../../../src/testing/process-global-lock.ts";
import { assertEquals, assertExists, assertRejects, assertStringIncludes } from "../../../src/testing/assertions.ts";
import { HostedSession } from "@runwield/session-runtime/host";
import { projects } from "@runwield/projects";
import { getHomeDir } from "../../../src/constants.ts";
import { prepareSequenceReview } from "@runwield/plans/testing/retained-review";
import { workflowEvents, type PlanWrittenEventPayload } from "@runwield/workflow/events";
import { openCheckoutWorkflow } from "@runwield/workflow/checkout";
import {
    sequenceReviewFixture,
    setupSequenceReview,
    runSequencePlanWritten,
    type SequenceToolOutcome,
} from "../../../src/shared/testing/sequence-review-fixture.ts";

interface SequenceJournalState {
    state: string;
    completedEffects: Array<{ effect: string }>;
}

for (const [failurePoint, retained] of [
    ["acceptance", false],
    ["commit", false],
    ["acceptance", true],
] as const) {
    test(`Sequence ${retained ? "retained checkout " : ""}${failurePoint} persistence failure cannot dispatch a child and permits retry`, async () => {
        await withProcessGlobalTestLock(async () => {
            const root = await sequenceReviewFixture.checkout();
            const run = async () => {
                const { cwd, hostedSession } = await setupSequenceReview(root);
                const originalRename = fs.rename;
                const abort = new AbortController();
                const waiting = workflowEvents(hostedSession)
                    .wait({
                        kinds: ["plan_written"],
                        owningSession: null,
                        signal: abort.signal,
                    })
                    .catch((error) => {
                        if (!abort.signal.aborted) throw error;
                        return null;
                    });
                try {
                    let displayed: Awaited<ReturnType<typeof prepareSequenceReviewPresentation>> | undefined;
                    let displayedOperation: PlanReviewOperationReference | undefined;
                    let reviews = 0;
                    hostedSession.setInteractionAdapter({
                        requestInteraction(request) {
                            const documents = request._meta?.sequenceDocuments;
                            const version = request._meta?.displayedVersion;
                            assertExists(documents);
                            assertExists(version);
                            displayed = documents;
                            displayedOperation = getPlanReviewOperationReference(version);
                            assertExists(displayedOperation);
                            reviews++;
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
                    const journalDir = dirname(planFixtureJournalPath(cwd, "unused"));
                    let failed = false;
                    // Fail the filesystem replacement, keeping real Plan writes, locks and journals.
                    fs.rename = async (from, to) => {
                        if (!failed && dirname(String(to)) === journalDir) {
                            const record: SequenceJournalState = JSON.parse(await fs.readFile(from, "utf8"));
                            const atFailure =
                                failurePoint === "commit"
                                    ? record.state === "committed"
                                    : record.state === "applying" &&
                                      record.completedEffects.some(
                                          (effect) => effect.effect === "sequence_review_accepted",
                                      );
                            if (atFailure) {
                                failed = true;
                                throw Object.assign(new Error(`injected ${failurePoint} persistence failure`), {
                                    code: "EACCES",
                                });
                            }
                        }
                        return await originalRename(from, to);
                    };
                    if (failurePoint === "commit") {
                        await assertRejects(
                            () => runSequencePlanWritten(hostedSession, "failed-approval"),
                            Error,
                            `injected ${failurePoint}`,
                        );
                    } else {
                        const failure = await runSequencePlanWritten(hostedSession, "failed-approval");
                        assertEquals((failure.details as SequenceToolOutcome).outcome, "repair_required");
                        const [message] = failure.content;
                        if (message.type !== "text") throw new Error("Expected the recovery message.");
                        assertStringIncludes(message.text, `injected ${failurePoint}`);
                    }
                    assertEquals(failed, true);
                    assertEquals(reviews, 1);
                    assertExists(displayed);
                    const failedOperation = displayedOperation;
                    assertExists(failedOperation);
                    abort.abort();
                    assertEquals(await waiting, null, "a failed decision must not wake the execution consumer");
                    assertEquals(workflowEvents(hostedSession).pending(), []);
                    const reopened = new HostedSession({
                        id: "reopened",
                        cwd,
                        sessionManager: hostedSession.getRootSessionManager(),
                    });
                    assertEquals(
                        workflowEvents(reopened).pending(),
                        [],
                        "no failed approval may replay from the Session",
                    );
                    for (const doc of displayed) {
                        const restored = await checkoutPlanDocuments.open(cwd).load(doc.planName);
                        assertEquals(restored?.markdown, doc.plan);
                        if (failurePoint === "acceptance") {
                            assertEquals(restored?.attrs, doc.frontmatter);
                        } else {
                            assertEquals(restored?.attrs.status, "ready_for_work");
                        }
                        assertExists(restored?.attrs.planId);
                        assertEquals(
                            await checkoutPlanAccess.readExecutionAttemptId(cwd, restored.attrs.planId),
                            undefined,
                        );
                    }
                    fs.rename = originalRename;
                    const retry = await runSequencePlanWritten(hostedSession, "retry-approval");
                    const [retryMessage] = retry.content;
                    assertEquals(
                        (retry.details as SequenceToolOutcome).outcome,
                        "approved_execute",
                        retryMessage.type === "text" ? retryMessage.text : undefined,
                    );
                    assertEquals(reviews, failurePoint === "commit" ? 1 : 2);
                    for (const doc of displayed) {
                        assertEquals(
                            (await checkoutPlanDocuments.open(cwd).load(doc.planName))?.attrs.status,
                            "ready_for_work",
                            doc.planName,
                        );
                    }
                    assertEquals(workflowEvents(hostedSession).pending().length, 1);
                    const event = workflowEvents(hostedSession).claim({ kinds: ["plan_written"], owningSession: null });
                    assertExists(event);
                    const { approval, planName } = event.payload as PlanWrittenEventPayload;
                    assertEquals(planName, "sequence/index");
                    assertExists(planName);
                    assertExists(approval?.sequenceReview);
                    if (failurePoint === "commit") {
                        assertEquals(approval.sequenceReview, failedOperation);
                    } else {
                        assertEquals(approval.sequenceReview.operationId === failedOperation.operationId, false);
                    }
                    const evidence = await checkoutPlanApproval.readExecutionEvidence(cwd, planName, approval);
                    assertExists(evidence);
                    const workflow = await openCheckoutWorkflow({ cwd, planName, planId: evidence.planId });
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
                    assertExists(started.state.executionCwd);
                    assertEquals(
                        (await checkoutPlanDocuments.open(started.state.executionCwd).load("sequence/index"))?.attrs
                            .status,
                        "in_progress",
                    );
                    assertEquals(
                        (await checkoutPlanDocuments.open(cwd).load("sequence/search"))?.attrs.status,
                        "ready_for_work",
                    );
                    workflowEvents(hostedSession).settle(event);
                } finally {
                    fs.rename = originalRename;
                    abort.abort();
                    await waiting;
                }
            };
            try {
                if (retained) await withRetainedPlanFixture(root, run);
                else await run();
            } finally {
                await fsRm(root, { recursive: true });
            }
        });
    });
}

function driveRetainedSequenceFault(request: RetainedSequenceFaultRequest) {
    const driver = new URL("../../../src/shared/testing/retained-sequence-process-driver.ts", import.meta.url);
    return spawnSync(process.execPath, [fileURLToPath(driver), JSON.stringify(request)], {
        encoding: "utf8",
        timeout: 30_000,
    });
}

for (const boundary of ["first-write", "accepted"] as const) {
    test(`Retained Sequence restart settles the complete ${boundary} checkpoint`, async () => {
        const cwd = await sequenceReviewFixture.checkout();
        try {
            await withRetainedPlanFixture(cwd, async () => {
                await setupSequenceReview(cwd);
                const documents = await prepareSequenceReview(cwd, "sequence");
                const before = await Promise.all(documents.map(({ planPath }) => fsReadFile(planPath, "utf8")));
                const child = driveRetainedSequenceFault({ cwd, boundary });
                assertEquals(child.status, 86, child.stderr);
                const partial = await Promise.all(documents.map(({ planPath }) => fsReadFile(planPath, "utf8")));
                assertEquals(partial[0] === before[0], false);
                if (boundary === "first-write") {
                    assertEquals(partial.slice(1), before.slice(1));
                } else {
                    await fsWriteFile(documents[1].planPath, before[1]);
                    partial[1] = before[1];
                }
                const diagnostic = (await planDoctor.check(cwd)).issues.find(
                    (issue) => issue.kind === "unresolved_transition" && issue.planName === "sequence",
                );
                assertEquals(diagnostic?.repairable, true, diagnostic?.message);
                assertEquals(await Promise.all(documents.map(({ planPath }) => fsReadFile(planPath, "utf8"))), partial);
                const { transitionRecovery } = await import("@runwield/plans/transition-recovery");
                const unrelated = await transitionRecovery.reconcile(cwd, { planName: "unrelated" });
                assertEquals(unrelated, { closed: [], remaining: [] });
                assertEquals(await Promise.all(documents.map(({ planPath }) => fsReadFile(planPath, "utf8"))), partial);
                const recovered = await transitionRecovery.reconcile(cwd, { planName: documents[1].planName });
                assertEquals(recovered.closed.length, 1, JSON.stringify(recovered));
                assertEquals(recovered.remaining, []);
                for (const [index, doc] of documents.entries()) {
                    if (boundary === "first-write") {
                        assertEquals(await fsReadFile(doc.planPath, "utf8"), before[index]);
                    } else {
                        assertEquals(await fsReadFile(doc.planPath, "utf8"), partial[index]);
                    }
                }
            });
        } finally {
            await fsRm(cwd, { recursive: true });
        }
    });
}

for (const { boundary, priorApproval } of [
    { boundary: "before-native-approval-authority", priorApproval: false },
    { boundary: "before-native-approval-authority", priorApproval: true },
    { boundary: "native-approval-authority", priorApproval: false },
] as const) {
    test(`the native tool recovers a retained Run interrupted ${boundary === "before-native-approval-authority" ? "before" : "after"} the approval authority rename${priorApproval ? " with an earlier approval" : ""}`, async () => {
        const cwd = await sequenceReviewFixture.checkout();
        try {
            await projects.launch.withContext(
                {
                    executionAccountHome: getHomeDir(),
                    personalOwner: { kind: "managed-remote", identity: "retained-restart-owner" },
                },
                () =>
                    withRetainedPlanFixture(cwd, async () => {
                        const { hostedSession } = await setupSequenceReview(cwd);
                        let earlier: ReviewAnswerReference | undefined;
                        if (priorApproval) {
                            const members = await prepareSequenceReviewPresentation(cwd, "sequence");
                            const display = await prepareSequenceReviewVersion(cwd, "sequence", members);
                            const decision = {
                                approved: true,
                                approvalAction: "later" as const,
                                documents: members.map(({ planId, plan }) => ({ planId, plan })),
                            };
                            earlier = createPlanReviewSubmission(display, decision);
                            assertExists(earlier);
                            const saved = await checkoutPlanReview.accept(cwd, display, decision, earlier);
                            assertEquals(saved.approvalAction, "later");
                        }
                        const documents = await prepareSequenceReviewPresentation(cwd, "sequence");
                        const version = await prepareSequenceReviewVersion(
                            cwd,
                            "sequence",
                            documents,
                            "retained-restart-test",
                        );
                        const reference = getPlanReviewOperationReference(version);
                        const serialized = serializePlanReviewVersion(version);
                        assertExists(reference);
                        assertExists(serialized);
                        const child = driveRetainedSequenceFault({
                            cwd,
                            boundary,
                            serialized,
                        });
                        assertEquals(child.status, 86, child.stderr);
                        let prompted = 0;
                        hostedSession.setInteractionAdapter({
                            requestInteraction: () => {
                                prompted++;
                                return { outcome: "canceled", _meta: { exit: true } };
                            },
                        });
                        const result = await runSequencePlanWritten(hostedSession, "resume-interrupted-authority");
                        assertEquals((result.details as SequenceToolOutcome).outcome, "approved_execute");
                        const event = workflowEvents(hostedSession).claim({
                            kinds: ["plan_written"],
                            owningSession: null,
                        });
                        assertExists(event);
                        assertEquals((event.payload as PlanWrittenEventPayload).approval?.sequenceReview, reference);
                        assertEquals(prompted, 0);
                        if (earlier) {
                            const historical = await checkoutPlanReview.recoverAccepted(cwd, earlier, "sequence");
                            assertEquals(historical?.approvalAction, "later");
                        }
                    }),
            );
        } finally {
            await fsRm(cwd, { recursive: true });
        }
    });
}

for (const boundary of ["receipted-accepted", "receipted-committed"] as const) {
    test(`Retained Sequence retries the original ${boundary} decision without touching a later editor revert`, async () => {
        const cwd = await sequenceReviewFixture.checkout();
        try {
            await projects.launch.withContext(
                {
                    executionAccountHome: getHomeDir(),
                    personalOwner: { kind: "managed-remote", identity: "retained-restart-owner" },
                },
                () =>
                    withRetainedPlanFixture(cwd, async () => {
                        await setupSequenceReview(cwd);
                        const documents = await prepareSequenceReview(cwd, "sequence");
                        const [parent, first] = documents;
                        const displayedVersion = await prepareSequenceReviewVersion(
                            cwd,
                            "sequence",
                            documents,
                            "retained-restart-test",
                        );
                        const reference = getPlanReviewOperationReference(displayedVersion);
                        const serialized = serializePlanReviewVersion(displayedVersion);
                        assertExists(reference);
                        assertExists(serialized);
                        const before = await fsReadFile(first.planPath, "utf8");
                        const child = driveRetainedSequenceFault({ cwd, boundary, serialized });
                        assertEquals(child.status, 86, child.stderr);
                        const committedParent = await checkoutPlanDocuments.open(cwd).load(parent.planName);
                        const committedChild = await checkoutPlanDocuments.open(cwd).load(first.planName);
                        assertExists(committedParent);
                        assertExists(committedChild);
                        assertEquals(committedChild.attrs.status, "ready_for_work");
                        await fsWriteFile(first.planPath, before);
                        const edits = documents.map(({ planId, plan }) => ({
                            planId,
                            plan,
                            ...(planId === first.planId && { feedback: "Retained child feedback." }),
                        }));
                        const answer = { approvalAction: "run" as const, documents: edits, approved: true };
                        const read = () =>
                            checkoutPlanReview.recoverResult(cwd, reference, answer, { original: displayedVersion });
                        const directory = join(
                            resolveProjectRuntimeLayout(cwd).selected.transitionJournalsDir,
                            "plan-review-operations",
                        );
                        const receiptPath = join(directory, "operations", `${reference.operationId}.json`);
                        const resultPath = join(directory, "sequence-review-results", `${reference.operationId}.json`);
                        const receipt = JSON.parse(await fsReadFile(receiptPath, "utf8"));
                        const originalResult = await fsReadFile(resultPath, "utf8");
                        const { reviewResultDigest: savedResultDigest, ...unsigned } = receipt;
                        assertEquals(savedResultDigest, operationHash(originalResult));
                        await fsWriteFile(receiptPath, JSON.stringify(unsigned));
                        const evidence = JSON.parse(originalResult);
                        const edited = JSON.stringify({
                            ...evidence,
                            result: { ...evidence.result, feedback: "Unverified replacement feedback." },
                        });
                        await fsWriteFile(resultPath, edited);
                        assertEquals(await read(), undefined);
                        assertEquals(await fsReadFile(resultPath, "utf8"), edited);
                        assertEquals(await fsReadFile(receiptPath, "utf8"), JSON.stringify(unsigned));
                        await fsWriteFile(resultPath, originalResult);
                        const recovered = await read();
                        assertEquals(
                            JSON.parse(await fsReadFile(receiptPath, "utf8")).reviewResultDigest,
                            savedResultDigest,
                        );
                        assertEquals(recovered?.revision, committedParent.revision);
                        assertEquals(recovered?.approved, true);
                        assertStringIncludes(recovered?.feedback || "", "Retained child feedback.");
                        const replay = await checkoutPlanReview.applySequence(cwd, displayedVersion, answer);
                        assertEquals(replay.revision, committedParent.revision);
                        assertEquals(replay.sequence?.approval, {
                            planId: first.planId,
                            revision: committedChild.revision,
                        });
                        assertEquals(await fsReadFile(first.planPath, "utf8"), before);
                    }),
            );
        } finally {
            await fsRm(cwd, { recursive: true });
        }
    });
}

test("Retained Sequence preserves a concurrent edit and leaves the entire group for evidence-based recovery", async () => {
    await withProcessGlobalTestLock(async () => {
        const cwd = await sequenceReviewFixture.checkout();
        try {
            await withRetainedPlanFixture(cwd, async () => {
                await setupSequenceReview(cwd);
                const documents = await prepareSequenceReview(cwd, "sequence");
                const child = driveRetainedSequenceFault({ cwd, boundary: "editor-race" });
                assertEquals(child.status, 0, child.stderr);
                const observed: RetainedSequenceFaultObservation = JSON.parse(child.stdout.trim());
                assertEquals(observed.approved, false);
                assertEquals(observed.recoveryRequired, true);
                assertEquals(observed.pending, 0);
                const paths = documents.map(({ planPath }) => planPath);
                const raced = await Promise.all(paths.map((path) => fsReadFile(path, "utf8")));
                assertStringIncludes(raced[0], "Concurrent editor text.");
                for (const member of documents.slice(1)) {
                    assertEquals(
                        (await checkoutPlanDocuments.open(cwd).load(member.planName))?.attrs.status,
                        "ready_for_work",
                        member.planName,
                    );
                }
                const { transitionRecovery } = await import("@runwield/plans/transition-recovery");
                const recovered = await transitionRecovery.reconcile(cwd, { planName: documents[1].planName });
                assertEquals(recovered.closed, []);
                assertEquals(recovered.remaining.length, 1);
                assertEquals(await Promise.all(paths.map((path) => fsReadFile(path, "utf8"))), raced);
            });
        } finally {
            await fsRm(cwd, { recursive: true });
        }
    });
});

for (const controllerMember of ["parent", "first-child"] as const) {
    test(`Retained Sequence rejects a concurrent workflow change to its ${controllerMember} before acceptance`, async () => {
        const cwd = await sequenceReviewFixture.checkout();
        try {
            await withRetainedPlanFixture(cwd, async () => {
                await setupSequenceReview(cwd);
                const documents = await prepareSequenceReview(cwd, "sequence");
                const changed = documents[controllerMember === "parent" ? 0 : 1];
                await seedPlanController(
                    cwd,
                    { planId: changed.planId, planName: changed.planName },
                    { validationPhase: "mechanical" },
                );
                const child = driveRetainedSequenceFault({ cwd, boundary: "controller-race", controllerMember });
                assertEquals(child.status, 0, child.stderr);
                const observed: RetainedSequenceFaultObservation = JSON.parse(child.stdout.trim());
                assertEquals(observed.approved, false);
                assertEquals(observed.pending, 0);
                assertEquals((await checkoutPlanDocuments.open(cwd).load(changed.planName))?.attrs.status, "draft");
                assertEquals(
                    (await checkoutPlanDocuments.open(cwd).load(changed.planName))?.attrs.validationPhase,
                    "delivery",
                );
            });
        } finally {
            await fsRm(cwd, { recursive: true });
        }
    });
}
