import { sessionExecutionPreparationHost } from "@runwield/session-runtime/execution-setup";
import {
    checkoutPlanApproval,
    checkoutPlanReview,
    type PlanReviewOperationReference,
} from "@runwield/plans/checkout-plan-review";
import type { ReviewAnswerReference } from "@runwield/plans/lifecycle";
import { inspectOperationReceipt, planOperationReceiptDirectory } from "@runwield/plans/operation-receipts";
import { checkoutPlanAccess } from "@runwield/plans/checkout-access";
import { checkoutPlanStore } from "@runwield/plans/checkout-plan-store";
import { checkoutPlanUpdates } from "@runwield/plans/checkout-plan-updates";
import { checkoutPlanDocuments } from "@runwield/plans/checkout-plan-documents";
import {
    createPlanReviewSubmission,
    planReviewDocumentRevision,
    prepareSequenceReviewPresentation,
    getPlanReviewOperationReference,
} from "@runwield/plans/retained-plan-review";
import { test } from "node:test";
import { readFile as fsReadFile, rm as fsRm, writeFile as fsWriteFile } from "node:fs/promises";
import fs from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { assertEquals, assertExists, assertRejects, assertStringIncludes } from "../../../src/testing/assertions.ts";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { HostedSession } from "@runwield/session-runtime/host";
import { projects } from "@runwield/projects";
import {
    listPlanReviewInputBundles,
    withUnavailableSequenceApprovalAuthority,
} from "@runwield/plans/testing/retained-review";
import {
    WORKFLOW_TOOL_EVENT_CUSTOM_TYPE,
    workflowEvents,
    type PlanWrittenEventPayload,
} from "@runwield/workflow/events";
import { plans } from "@runwield/plans";
import { executePlan } from "@runwield/session-runtime/host/interactive-workflow";
import { openCheckoutWorkflow } from "@runwield/workflow/checkout";
import { runPlanningAgent } from "@runwield/session-runtime/host/interactive-workflow";
import {
    setupSequenceReview,
    runSequencePlanWritten,
    withDamagedSequenceRecord,
    type SequenceHostedManager,
    type SequenceToolOutcome,
} from "../../../src/shared/testing/sequence-review-fixture.ts";

test("Sequence live consumer sees committed approval before receiving the child handoff", async () => {
    const { cwd, hostedSession } = await setupSequenceReview();
    let operation: PlanReviewOperationReference | undefined;
    hostedSession.setInteractionAdapter({
        requestInteraction: (request) => {
            const displayedVersion = request._meta?.displayedVersion;
            const documents = request._meta?.sequenceDocuments;
            assertExists(displayedVersion);
            assertExists(documents);
            operation = getPlanReviewOperationReference(displayedVersion);
            return {
                outcome: "accepted",
                _meta: {
                    approved: true,
                    sequenceDecision: {
                        approved: true,
                        approvalAction: "run",
                        documents: documents.map(({ planId, plan }) => ({ planId, plan })),
                    },
                },
            };
        },
    });
    const abort = new AbortController();
    const waiting = workflowEvents(hostedSession)
        .wait({ kinds: ["plan_written"], owningSession: null, signal: abort.signal })
        .then((event) => {
            const owner = projects.checkout.inspect(cwd);
            if (owner.kind !== "existing") throw new Error("The Sequence owner is unavailable.");
            assertExists(operation);
            const receipt = inspectOperationReceipt(
                planOperationReceiptDirectory(owner.identity),
                operation.operationId,
                operation.planId,
            );
            return { event, receipt };
        })
        .catch((error) => {
            if (!abort.signal.aborted) throw error;
            return null;
        });
    try {
        const result = await runSequencePlanWritten(hostedSession, "committed-approval");
        assertEquals((result.details as SequenceToolOutcome).outcome, "approved_execute");
        abort.abort();
        const dispatched = await waiting;
        assertExists(dispatched, "The plan_written producer must wake the execution consumer.");
        assertEquals(dispatched.receipt.status, "completed");
        const parent = await checkoutPlanDocuments.open(cwd).load("sequence");
        assertExists(parent);
        assertEquals(dispatched.receipt.revision, parent.revision);
        assertEquals("planName" in dispatched.event.payload && dispatched.event.payload.planName, "sequence/index");
    } finally {
        abort.abort();
        await waiting;
        await fsRm(cwd, { recursive: true });
    }
});

for (const laterEdit of [false, true]) {
    test(`terminal retries an edited Sequence in a fresh Session with ${laterEdit ? "a newer sibling decision" : "only bookkeeping changes"}`, async () => {
        const { cwd, hostedSession } = await setupSequenceReview();
        let displayed = 0;
        hostedSession.setInteractionAdapter({
            requestInteraction: (request) => {
                displayed++;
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
                            documents: documents.map(({ planId, plan }, index) =>
                                index === 1
                                    ? {
                                          planId,
                                          plan: plan.replace("Implement index.", "Implement the approved index."),
                                          collaborationRecommendation: "pair",
                                      }
                                    : { planId, plan },
                            ),
                        },
                    },
                };
            },
        });
        try {
            const approved = await runSequencePlanWritten(hostedSession, "terminal-approve", true);
            assertEquals((approved.details as SequenceToolOutcome).outcome, "approved_execute");
            const pending = workflowEvents(hostedSession).claim({ kinds: ["plan_written"], owningSession: null });
            assertExists(pending);
            workflowEvents(hostedSession).settle(pending);
            const accepted = await prepareSequenceReviewPresentation(cwd, "sequence");
            assertEquals(accepted[1].collaborationRecommendation, "pair");
            assertStringIncludes(accepted[1].body, "Implement the approved index.");
            for (const member of accepted) {
                await checkoutPlanUpdates.saveDefinition(
                    cwd,
                    member.planName,
                    { summary: "Regenerated summary" },
                    {
                        expectedPlanId: member.planId,
                        expectedRevision: member.revision,
                    },
                );
            }
            const refreshed = await prepareSequenceReviewPresentation(cwd, "sequence");
            assertEquals(
                refreshed.every((member, index) => member.revision !== accepted[index].revision),
                true,
            );
            if (laterEdit) {
                const sibling = refreshed[2];
                await checkoutPlanUpdates.saveDefinition(
                    cwd,
                    sibling.planName,
                    { collaborationRecommendation: "pair" },
                    {
                        expectedPlanId: sibling.planId,
                        expectedRevision: sibling.revision,
                    },
                );
            }
            const fresh = new HostedSession({
                id: crypto.randomUUID(),
                cwd,
                sessionManager: SessionManager.inMemory(cwd) as SequenceHostedManager,
            });
            fresh.setRootAgentSession({ dispose() {} });
            fresh.beginTurn("retry");
            fresh.setInteractionAdapter({
                requestInteraction: (request) => {
                    displayed++;
                    if (laterEdit) {
                        const docs = request._meta?.sequenceDocuments;
                        const version = request._meta?.displayedVersion;
                        assertExists(docs);
                        assertExists(version);
                        assertEquals(docs[1].collaborationRecommendation, "pair");
                        assertEquals(docs[2].collaborationRecommendation, "pair");
                        assertStringIncludes(docs[1].body, "Implement the approved index.");
                        return {
                            outcome: "accepted",
                            _meta: {
                                documentRevision: planReviewDocumentRevision(version),
                                sequenceDecision: {
                                    approved: true,
                                    approvalAction: "later",
                                    documents: docs.map(({ planId, plan }) => ({ planId, plan })),
                                },
                            },
                        };
                    }
                    return { outcome: "canceled", _meta: { exit: true } };
                },
            });
            const retried = await runSequencePlanWritten(fresh, "terminal-retry", true);
            if (laterEdit) {
                assertEquals((retried.details as SequenceToolOutcome).reason, "approved_plan_unavailable");
                assertEquals(displayed, 1);
                assertEquals(workflowEvents(hostedSession).pending(), []);
                assertEquals(workflowEvents(fresh).pending(), []);
                const current = await prepareSequenceReviewPresentation(cwd, "sequence");
                assertEquals(current[1].revision, refreshed[1].revision);
                assertEquals(current[1].collaborationRecommendation, "pair");
                assertEquals(current[2].collaborationRecommendation, "pair");
                fresh.beginTurn("current-family");
                const reviewed = await runSequencePlanWritten(fresh, "present-current-family");
                assertEquals((reviewed.details as SequenceToolOutcome).outcome, "saved");
                assertEquals(displayed, 2);
                return;
            }
            const [message] = retried.content;
            assertEquals(
                (retried.details as SequenceToolOutcome).outcome,
                "approved_execute",
                message?.type === "text" ? message.text : undefined,
            );
            assertEquals(displayed, 1);
            assertEquals(workflowEvents(hostedSession).pending(), []);
            const events = workflowEvents(fresh).pending();
            assertEquals(events.length, 1);
            const approval = (events[0].payload as PlanWrittenEventPayload).approval;
            assertExists(approval?.sequenceReview);
            assertEquals(approval.revision, accepted[1].revision);
            assertEquals(
                (await checkoutPlanApproval.readExecutionEvidence(cwd, "sequence/index", approval))?.revision,
                refreshed[1].revision,
            );
            const current = await prepareSequenceReviewPresentation(cwd, "sequence");
            assertEquals(
                current.map((member) => member.revision),
                refreshed.map((member) => member.revision),
            );
        } finally {
            await fsRm(cwd, { recursive: true });
        }
    });
}

for (const source of ["resumed", "fresh", "named", "workspace"] as const) {
    test(`a ${source} Sequence reaches execution after the first Session loses its handoff`, async () => {
        const cwd = await fs.mkdtemp(join(tmpdir(), "sequence-owner-outbox-"));
        try {
            await setupSequenceReview(cwd);
            const sessionDir = join(cwd, "sessions");
            const manager = SessionManager.create(cwd, sessionDir);
            manager.appendMessage({ role: "user", content: "Run the Sequence.", timestamp: 1 });
            const original = new HostedSession({
                id: "sequence-original",
                cwd,
                sessionManager: manager,
            });
            original.setRootAgentSession({ dispose() {} });
            original.beginTurn("initial-turn");
            let displayed = 0;
            original.setInteractionAdapter({
                requestInteraction: async (request) => {
                    displayed++;
                    const documents = request._meta?.sequenceDocuments;
                    const version = request._meta?.displayedVersion;
                    assertExists(documents);
                    assertExists(version);
                    const decision = {
                        approved: true,
                        approvalAction: "run" as const,
                        documents: documents.map(({ planId, plan }) => ({ planId, plan })),
                    };
                    if (source === "workspace") {
                        const submission = createPlanReviewSubmission(version, decision);
                        assertExists(submission);
                        const accepted = await checkoutPlanReview.accept(cwd, version, decision, submission);
                        assertEquals(accepted.approved, true);
                        return { outcome: "accepted", _meta: { committedPlanReview: submission } };
                    }
                    return {
                        outcome: "accepted",
                        _meta: { documentRevision: planReviewDocumentRevision(version), sequenceDecision: decision },
                    };
                },
            });
            const first = await runSequencePlanWritten(original, "initial-call");
            assertEquals((first.details as SequenceToolOutcome).outcome, "approved_execute");
            const old = workflowEvents(original).claim({ kinds: ["plan_written"], owningSession: null });
            assertExists(old);
            assertEquals(original.getWorkflowEventJournalReader()?.read(WORKFLOW_TOOL_EVENT_CUSTOM_TYPE), []);
            if (source === "resumed") {
                // V5 persisted acceptance before dispatch. Its original journal stays intact.
                manager.appendCustomEntry(WORKFLOW_TOOL_EVENT_CUSTOM_TYPE, {
                    version: 1,
                    state: "accepted",
                    eventId: "plan_written:old-turn:old-tool",
                    toolCallId: "old-tool",
                    kind: "plan_written",
                    owner: "root",
                    turnId: "old-turn",
                    acceptedAtMs: 1,
                    payload: old.payload,
                    workflow: null,
                    workflowAttemptKey: "",
                });
            }
            const transcript = manager.getSessionFile();
            assertExists(transcript);
            const retryManager =
                source === "resumed" ? SessionManager.open(transcript, sessionDir, cwd) : SessionManager.inMemory(cwd);
            const retry = new HostedSession({ id: "sequence-retry", cwd, sessionManager: retryManager });
            retry.setRootAgentSession({ dispose() {} });
            retry.beginTurn("retry-turn");
            let reviewOffers = 0;
            retry.setInteractionAdapter({
                requestInteraction: (request) => {
                    if (request.type === "plan_review") reviewOffers++;
                    assertEquals(request.type, "select");
                    return { outcome: "selected", value: "proceed" };
                },
            });
            const resume = () =>
                runPlanningAgent({
                    agentName: "architect",
                    initialRequest: "Continue.",
                    intent: "resume",
                    hostedSession: retry,
                    planName: source === "named" ? "sequence/index" : "sequence",
                });
            const submit = () => runSequencePlanWritten(retry, "retry-call");
            const originalApproval = (old.payload as PlanWrittenEventPayload).approval;
            assertExists(originalApproval?.sequenceReview);
            const originalReference = originalApproval.sequenceReview;
            const project = projects.checkout.inspect(cwd);
            if (project.kind !== "existing") throw new Error("Missing the Sequence owner.");
            const inputs = await listPlanReviewInputBundles(project.identity);
            if (source === "fresh" || source === "named") {
                await withUnavailableSequenceApprovalAuthority(
                    project.identity,
                    originalReference.planId,
                    "missing",
                    async () => {
                        const requireOriginalAuthority = () =>
                            assertRejects(
                                async () => {
                                    if (source === "named") await resume();
                                    else await submit();
                                },
                                Error,
                                "approval authority is temporarily unavailable",
                            );
                        await requireOriginalAuthority();
                        const directory = planOperationReceiptDirectory(project.identity);
                        const resultPath = join(
                            directory,
                            "sequence-review-results",
                            `${originalReference.operationId}.json`,
                        );
                        const registrationPath = join(
                            directory,
                            "operation-identities",
                            `${originalReference.operationId}.json`,
                        );
                        const savedResult = await fsReadFile(resultPath, "utf8");
                        const savedRegistration = await fsReadFile(registrationPath, "utf8");
                        const registration: { digest: string } = JSON.parse(savedRegistration);
                        const crossedResult = JSON.stringify({
                            ...JSON.parse(savedResult),
                            planId: "another-sequence",
                        });
                        await fsWriteFile(resultPath, crossedResult);
                        try {
                            await requireOriginalAuthority();
                            assertEquals(await fsReadFile(registrationPath, "utf8"), savedRegistration);
                            // Earlier registrations have only a digest. The original registered Run receipt still binds this Plan.
                            const legacyRegistration = JSON.stringify({ digest: registration.digest });
                            await fsWriteFile(registrationPath, legacyRegistration);
                            await requireOriginalAuthority();
                            assertEquals(await fsReadFile(registrationPath, "utf8"), legacyRegistration);
                            assertEquals(await fsReadFile(resultPath, "utf8"), crossedResult);
                            assertEquals(reviewOffers, 0);
                        } finally {
                            await fsWriteFile(registrationPath, savedRegistration);
                            await fsWriteFile(resultPath, savedResult);
                        }
                        if (source === "fresh") {
                            for (const record of ["operations", "sequence-review-results"] as const) {
                                for (const fault of ["directory", "malformed"] as const) {
                                    await withDamagedSequenceRecord(
                                        planOperationReceiptDirectory(project.identity),
                                        originalReference.operationId,
                                        record,
                                        fault,
                                        async () => {
                                            await assertRejects(submit, Error);
                                            assertEquals(workflowEvents(retry).pending(), []);
                                            assertEquals(await listPlanReviewInputBundles(project.identity), inputs);
                                        },
                                    );
                                }
                            }
                        }
                        assertEquals(workflowEvents(retry).pending(), []);
                        assertEquals(await listPlanReviewInputBundles(project.identity), inputs);
                        assertEquals(
                            (await checkoutPlanDocuments.open(cwd).load("sequence/index"))?.attrs.status,
                            "ready_for_work",
                        );
                        assertEquals(
                            await checkoutPlanAccess.readExecutionAttemptId(cwd, originalApproval.planId),
                            undefined,
                        );
                    },
                );
                assertEquals(await listPlanReviewInputBundles(project.identity), inputs);
            }
            const outcome =
                source === "resumed" || source === "named"
                    ? await resume()
                    : await submit().then((second) => {
                          assertEquals((second.details as SequenceToolOutcome).outcome, "approved_execute");
                          const event = workflowEvents(retry).claim({ kinds: ["plan_written"], owningSession: null });
                          assertExists(event);
                          workflowEvents(retry).settle(event);
                          return event.payload as PlanWrittenEventPayload;
                      });
            assertEquals(outcome.outcome, "approved_execute");
            assertEquals(outcome, old.payload);
            assertEquals(reviewOffers, 0);
            assertEquals(await listPlanReviewInputBundles(project.identity), inputs);
            assertEquals(displayed, 1);
            const approval = outcome.approval;
            assertExists(approval?.sequenceReview);
            const evidence = await checkoutPlanApproval.readExecutionEvidence(cwd, "sequence/index", approval);
            assertExists(evidence);
            const workflow = await openCheckoutWorkflow({ cwd, planName: "sequence/index", planId: evidence.planId });
            const executed = await workflow.startOrResume({
                executionCheckout: cwd,
                hostedSession: retry,
                executionHost: sessionExecutionPreparationHost(retry),
                expectedRevision: evidence.revision,
                reviewOperationId: evidence.reviewOperationId,
                sequenceReview: evidence.sequenceReview,
                expectedControllerEvidence: evidence.controllerEvidence,
            });
            assertEquals(executed.state.executionStarted, true);
            assertEquals(
                await checkoutPlanAccess.readExecutionAttemptId(cwd, evidence.planId),
                approval.sequenceReview.operationId,
            );
            assertEquals((await checkoutPlanDocuments.open(cwd).load("sequence/index"))?.attrs.status, "in_progress");
            assertEquals(await checkoutPlanApproval.readExecutionEvidence(cwd, "sequence/index", approval), undefined);
            assertEquals(
                await checkoutPlanReview.recoverNativeSequenceHandoff(cwd, approval.sequenceReview.planId, "sequence"),
                undefined,
            );
            const obsolete = await executePlan({
                planName: "sequence/index",
                hostedSession: original,
                triageMeta: outcome.triageMeta,
                approvalEvidence: evidence,
                prepareSegmentHandoff: true,
            });
            assertExists(obsolete.error);
            assertEquals(
                original.getWorkflowEventJournalReader()?.read(WORKFLOW_TOOL_EVENT_CUSTOM_TYPE).length,
                source === "resumed" ? 1 : 0,
            );
        } finally {
            await fsRm(cwd, { recursive: true });
        }
    });
}

for (const laterEdit of ["none", "child prose", "sibling policy"] as const) {
    test(`Sequence retries an edited approval after Session handoff is unconsumed with ${laterEdit}`, async () => {
        const { cwd, hostedSession } = await setupSequenceReview();
        let submitted: ReviewAnswerReference | undefined;
        hostedSession.setInteractionAdapter({
            requestInteraction: async (request) => {
                if (submitted)
                    return { outcome: "accepted", _meta: { approved: true, committedPlanReview: submitted } };
                const displayedVersion = request._meta?.displayedVersion;
                const documents = request._meta?.sequenceDocuments;
                assertExists(displayedVersion);
                assertExists(documents);
                assertEquals(documents[1].frontmatter.executionAgent, undefined);
                assertEquals(documents[1].executionAgent, "engineer");
                assertEquals(documents[1].collaborationRecommendation, "autonomous");
                const decision = {
                    approved: true,
                    approvalAction: "run" as const,
                    documents: documents.map(({ planId, plan }, index) =>
                        index === 1
                            ? {
                                  planId,
                                  plan: plan.replace("Implement index.", "Implement the approved index."),
                                  collaborationRecommendation: "pair" as const,
                              }
                            : { planId, plan },
                    ),
                };
                submitted = createPlanReviewSubmission(displayedVersion, decision);
                assertExists(submitted);
                const accepted = await checkoutPlanReview.accept(cwd, displayedVersion, decision, submitted);
                assertEquals(accepted.approved, true, accepted.feedback);
                return { outcome: "accepted", _meta: { approved: true, committedPlanReview: submitted } };
            },
        });
        try {
            const first = await runSequencePlanWritten(hostedSession, "publish-retry");
            assertEquals((first.details as SequenceToolOutcome).outcome, "approved_execute");
            const pending = workflowEvents(hostedSession).claim({ kinds: ["plan_written"], owningSession: null });
            assertExists(pending);
            workflowEvents(hostedSession).settle(pending);

            assertExists(submitted);
            const store = checkoutPlanStore.open(cwd);
            assertExists(store);
            const accepted = await checkoutPlanReview.recoverAccepted(cwd, submitted, "sequence");
            assertExists(accepted?.sequence?.approval);
            const documents = await prepareSequenceReviewPresentation(cwd, "sequence");
            assertEquals(
                documents.map((doc) => doc.frontmatter.status),
                ["ready_for_work", "ready_for_work", "ready_for_work"],
            );
            assertEquals(documents[1].frontmatter.executionAgent, "engineer");
            assertEquals(documents[1].frontmatter.collaborationRecommendation, "pair");
            assertStringIncludes(documents[1].body, "Implement the approved index.");
            const histories = await Promise.all(
                documents.map(({ planId }) => store.history.list(plans.identity.parse(planId)!)),
            );

            if (laterEdit === "child prose") {
                await store.editBody(plans.identity.parse(documents[1].planId)!, {
                    body: documents[1].body.replace("Implement the approved index.", "Keep the subsequent edit."),
                    expectedRevision: documents[1].revision,
                });
            } else if (laterEdit === "sibling policy") {
                await checkoutPlanUpdates.saveDefinition(
                    cwd,
                    documents[2].planName,
                    { collaborationRecommendation: "pair" },
                    {
                        expectedPlanId: documents[2].planId,
                        expectedRevision: documents[2].revision,
                    },
                );
            }
            const afterEdit = await prepareSequenceReviewPresentation(cwd, "sequence");
            const retried = await runSequencePlanWritten(hostedSession, "publish-retry");
            const [retryMessage] = retried.content;
            if (laterEdit !== "none") {
                assertEquals((retried.details as SequenceToolOutcome).reason, "approved_plan_unavailable");
                assertEquals(workflowEvents(hostedSession).pending(), []);
                assertEquals(await checkoutPlanReview.recoverAccepted(cwd, submitted, "sequence"), accepted);
                const current = await prepareSequenceReviewPresentation(cwd, "sequence");
                assertEquals(
                    current.map(({ planId, revision }) => ({ planId, revision })),
                    afterEdit.map(({ planId, revision }) => ({ planId, revision })),
                );
                if (laterEdit === "child prose") assertStringIncludes(current[1].body, "Keep the subsequent edit.");
                else assertEquals(current[2].collaborationRecommendation, "pair");
                return;
            }
            assertEquals(
                (retried.details as SequenceToolOutcome).outcome,
                "approved_execute",
                retryMessage?.type === "text" ? retryMessage.text : JSON.stringify(retried.details),
            );
            const events = workflowEvents(hostedSession).pending();
            assertEquals(events.length, 1);
            assertEquals((events[0].payload as PlanWrittenEventPayload).approval, {
                ...accepted.sequence.approval,
                reviewOperationId: submitted.operationId,
                sequenceReview: { planId: submitted.planId, operationId: submitted.operationId },
            });
            assertEquals(await checkoutPlanReview.recoverAccepted(cwd, submitted, "sequence"), accepted);
            const current = await prepareSequenceReviewPresentation(cwd, "sequence");
            assertEquals(
                current.map(({ planId, revision }) => ({ planId, revision })),
                documents.map(({ planId, revision }) => ({ planId, revision })),
            );
            assertEquals(
                await Promise.all(current.map(({ planId }) => store.history.list(plans.identity.parse(planId)!))),
                histories,
            );
        } finally {
            await fsRm(cwd, { recursive: true });
        }
    });
}
