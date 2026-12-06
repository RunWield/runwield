import { checkoutPlanUpdates } from "@runwield/plans/checkout-plan-updates";
import { checkoutPlanDocuments } from "@runwield/plans/checkout-plan-documents";
import {
    validationCheckpointCanResume,
    makeValidationCheckpoint,
    readValidationReviewState,
} from "@runwield/workflow/state";
import {
    inspectPlanFixtureController,
    recordPlanEvent,
    seedPlanState,
    seedPlan,
} from "../../../src/shared/testing/plan-state-fixture.ts";
import { withRetainedPlanFixture } from "../../../src/shared/testing/retained-plan-fixture.ts";
import { makeValidationProjectRoot } from "./validation-test-helpers.ts";
import { mkdtempSync as fsMkdtempSync, rmSync as fsRmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { test } from "node:test";
import {
    mkdir as fsMkdir,
    mkdtemp as fsMkdtemp,
    readFile as fsReadFile,
    rename as fsRename,
    rm as fsRm,
    writeFile as fsWriteFile,
} from "node:fs/promises";
import { ok as assert } from "node:assert/strict";
import { assertEquals, assertExists, assertRejects, assertThrows } from "../../assertions.ts";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai";
import { workflowEvents } from "@runwield/workflow/events";

import { HostedSession } from "@runwield/session-runtime/host";
import {
    acknowledgeTaskCompletion,
    claimPendingTaskCompletion,
    listPendingTaskCompletions,
    recordAcceptedTaskCompletion,
} from "@runwield/workflow/completion-outbox";
import { isValidationCheckpoint } from "@runwield/plans/controller-state";

import { validationAttempt } from "@runwield/workflow/validation-attempt";
import { getLockHostname } from "@runwield/resources/locks";

type HostedSessionManager = NonNullable<ConstructorParameters<typeof HostedSession>[0]["sessionManager"]>;

function hostedSessionManager(sessionManager: SessionManager): HostedSessionManager {
    return sessionManager as HostedSessionManager;
}

test("a checked validation checkpoint preserves Plan text and rejects stale controller evidence", async () => {
    const root = await fsMkdtemp(join(tmpdir(), "runwield-validation-checkpoint-"));
    try {
        await withRetainedPlanFixture(root, async () => {
            const path = join(root, "docs/plans/demo.md");
            await fsMkdir(join(root, "docs/plans"), { recursive: true });
            const historical =
                '---\nplanId: "plan-demo"\nclassification: "PLANNED_CHANGE"\nstatus: "implemented"\nvalidationCiAttempts: 92\n---\n# Demo\n';
            await fsWriteFile(path, historical);
            const identity = { planName: "demo", planId: "plan-demo" };
            const readController = () => inspectPlanFixtureController(root, identity);
            assertEquals(await readController(), null);
            const documents = checkoutPlanDocuments.open(root);
            const plan = await documents.load("demo");
            assertExists(plan);
            const checkpoint = makeValidationCheckpoint({
                attemptId: "wt-demo",
                generation: "generation-one",
                status: "implemented",
                phase: "mechanical",
                state: "awaiting_repair",
                repairKind: "ci",
                repairGeneration: "repair-one",
            });
            const checked = {
                expectedRevision: plan.revision,
                expectedControllerRevision: plan.controllerRevision,
                expectedPlanId: "plan-demo",
            };
            assertEquals(checked.expectedControllerRevision, 0);
            const wrongPlan = { ...checked, expectedPlanId: "another-plan" };
            const review = { round: 1, ledger: { sequence: 0, items: [] }, checkedCommit: "a".repeat(40) };
            for (const operation of [
                () => checkoutPlanUpdates.saveValidationCheckpoint(root, "demo", checkpoint, wrongPlan),
                () => checkoutPlanUpdates.saveEpicIntegrationReview(root, "demo", review, wrongPlan),
            ]) {
                await assertRejects(operation, Error, "Plan ID");
                assertEquals(await fsReadFile(path, "utf8"), historical);
                assertEquals(await readController(), null);
            }

            await checkoutPlanUpdates.saveValidationCheckpoint(root, "demo", checkpoint, checked);
            const controller = await readController();
            assertExists(controller);
            assertEquals(controller.state.validationCiAttempts, 92);
            await assertRejects(
                () => checkoutPlanUpdates.saveValidationCheckpoint(root, "demo", undefined, checked),
                Error,
                "The workflow advanced",
            );
            await checkoutPlanUpdates.saveEpicIntegrationReview(root, "demo", review, {
                ...checked,
                expectedControllerRevision: controller.revision,
            });

            const reopened = await checkoutPlanDocuments.open(root).load("demo");
            assertExists(reopened);
            assertEquals(await fsReadFile(path, "utf8"), historical);
            assertEquals(reopened.markdown, plan.markdown);
            assertEquals(reopened.revision, plan.revision);
            assertEquals(reopened.attrs.epicIntegrationReview, review);
            const value = reopened.attrs.validationCheckpoint;
            assert(value && typeof value === "object" && !Array.isArray(value));
            assert(isValidationCheckpoint(value));
            assertEquals(value.generation, "generation-one");
            assertEquals(value.repairGeneration, "repair-one");
        });
    } finally {
        await fsRm(root, { recursive: true }).catch(() => {});
    }
});

test("an earlier validation checkpoint remains authoritative only for the same attempt", () => {
    const checkpoint = makeValidationCheckpoint({
        attemptId: "wt-demo",
        generation: "generation-one",
        status: "implemented",
        phase: "mechanical",
        state: "paused",
    });

    assertEquals(validationCheckpointCanResume(checkpoint, "wt-demo", "implemented"), true);
    assertEquals(validationCheckpointCanResume(checkpoint, "wt-demo", "validated_ci"), true);
    assertEquals(validationCheckpointCanResume(checkpoint, "wt-demo", "reviewed"), true);
    assertEquals(validationCheckpointCanResume(checkpoint, "another-attempt", "validated_ci"), false);

    const futureCheckpoint = makeValidationCheckpoint({
        attemptId: "wt-demo",
        generation: "generation-two",
        status: "reviewed",
        phase: "delivery",
        state: "paused",
    });
    assertEquals(validationCheckpointCanResume(futureCheckpoint, "wt-demo", "validated_ci"), false);
});

test("semantic feedback commits open Review Issues with the lifecycle transition", async () => {
    const root = await fsMkdtemp(join(tmpdir(), "runwield-validation-review-authority-"));
    try {
        await makeValidationProjectRoot(
            "demo",
            {
                classification: "PLANNED_CHANGE",
                status: "implemented",
                validationPhase: "semantic",
            },
            "# Demo",
            root,
        );
        const plan = await checkoutPlanDocuments.open(root).load("demo");
        assertExists(plan);
        const checkpoint = makeValidationCheckpoint({
            attemptId: "wt-demo",
            generation: "validation-one",
            status: "implemented",
            phase: "mechanical",
            state: "awaiting_repair",
            repairKind: "semantic",
            repairGeneration: "repair-one",
            reviewState: {
                semanticRound: 1,
                reviewLedger: {
                    sequence: 1,
                    items: [
                        {
                            id: "R1-1",
                            openedInRound: 1,
                            resolvedInRound: null,
                            title: "Keep the saved candidate",
                            requirement: "Non-success outcomes preserve work.",
                            evidence: "The cleanup path removed it.",
                        },
                    ],
                },
                repairBaselineTree: "tree-before-repair",
            },
        });
        await recordPlanEvent({
            cwd: root,
            planName: "demo",
            event: "semantic_review_feedback",
            currentStatus: "implemented",
            details: {
                triageMeta: plan.attrs,
                failureReason: "One issue remains.",
                validationCheckpoint: checkpoint,
            },
        });

        const reopened = await checkoutPlanDocuments.open(root).load("demo");
        assertExists(reopened);
        assertEquals(reopened.attrs.status, "implemented");
        assertEquals(reopened.attrs.validationCheckpoint?.state, "awaiting_repair");
        assertEquals(readValidationReviewState(reopened.attrs.validationCheckpoint)?.reviewLedger.items[0].id, "R1-1");
    } finally {
        await fsRm(root, { recursive: true }).catch(() => {});
    }
});

test("semantic repair completion is an idempotent mechanical receipt", async () => {
    const root = await fsMkdtemp(join(tmpdir(), "runwield-validation-repair-receipt-"));
    try {
        await seedPlan(root, "demo", "# Demo\n", {
            planId: "plan-demo",
            classification: "PLANNED_CHANGE",
            status: "implemented",
            worktreeId: "wt-demo",
        });
        const plan = await checkoutPlanDocuments.open(root).load("demo");
        assertExists(plan);
        const checkpoint = makeValidationCheckpoint({
            attemptId: "wt-demo",
            generation: "validation-one",
            status: "implemented",
            phase: "mechanical",
            state: "awaiting_repair",
            repairKind: "semantic",
            repairGeneration: "repair-one",
            reviewState: {
                semanticRound: 1,
                reviewLedger: {
                    sequence: 1,
                    items: [
                        {
                            id: "R1-1",
                            openedInRound: 1,
                            resolvedInRound: null,
                            status: "new",
                            title: "Missing guard",
                            requirement: "Step 1",
                            evidence: "a.ts",
                        },
                    ],
                },
                repairBaselineTree: "tree-before-repair",
            },
        });
        await seedPlanState(root, "demo", { validationCheckpoint: checkpoint }, plan.attrs, {
            expectedRevision: plan.revision,
        });

        await validationAttempt.recordRepairCompletion({
            projectRoot: root,
            planName: "demo",
            repairGeneration: "repair-one",
            report: "Fixed R1-1.",
        });
        await validationAttempt.recordRepairCompletion({
            projectRoot: root,
            planName: "demo",
            repairGeneration: "repair-one",
            report: "This duplicate must not replace the first receipt.",
        });

        const reopened = await checkoutPlanDocuments.open(root).load("demo");
        assertExists(reopened);
        assertEquals(reopened.attrs.validationCheckpoint?.state, "ready");
        assertEquals(reopened.attrs.validationCheckpoint?.repairCompletedOperationId, "repair-one");
        assertEquals(reopened.attrs.validationCheckpoint?.lastSettledOperationId, undefined);
        assertEquals(readValidationReviewState(reopened.attrs.validationCheckpoint)?.lastRepairReport, "Fixed R1-1.");
        assertEquals(
            readValidationReviewState(reopened.attrs.validationCheckpoint)?.reviewLedger.items[0].status,
            "fix_claimed",
        );
        await assertRejects(
            () =>
                validationAttempt.recordRepairCompletion({
                    projectRoot: root,
                    planName: "demo",
                    repairGeneration: "different-repair",
                    report: "Wrong repair.",
                }),
            Error,
            "does not match",
        );
    } finally {
        await fsRm(root, { recursive: true }).catch(() => {});
    }
});

test("a busy validation owner and a failed journal write both leave the exact repair report available for retry", async () => {
    const root = await makeValidationProjectRoot("demo", {
        classification: "PLANNED_CHANGE",
        status: "implemented",
    });
    const plan = await checkoutPlanDocuments.open(root).load("demo");
    assertExists(plan);
    const checkpoint = makeValidationCheckpoint({
        attemptId: "in-place",
        generation: "validation-one",
        status: "implemented",
        phase: "mechanical",
        state: "awaiting_repair",
        repairKind: "semantic",
        repairGeneration: "repair-one",
        ownerPid: process.pid,
        ownerHostname: getLockHostname(),
    });
    await seedPlanState(root, "demo", { validationCheckpoint: checkpoint }, plan.attrs, {
        expectedRevision: plan.revision,
    });
    const sessionDirectory = join(root, "sessions");
    const manager = SessionManager.create(root, sessionDirectory);
    manager.appendMessage({ role: "user", timestamp: Date.now(), content: "Repair the finding." });
    manager.appendMessage(fauxAssistantMessage(fauxText("Ready.")));
    const sessionPath = manager.getSessionFile();
    assertExists(sessionPath);
    const session = new HostedSession({ id: "repair-retry", cwd: root, sessionManager: hostedSessionManager(manager) });
    const agent = { dispose: () => {} };
    session.setRootAgentSession(agent);
    session.setActiveExecutionWorkflow({
        planName: "demo",
        triageMeta: { classification: "PLANNED_CHANGE" },
        executionAgent: "engineer",
        executionStarted: true,
        validationGeneration: "validation-one",
        validationRepairGeneration: "repair-one",
    });
    try {
        const report = { hostedSession: session, agentName: "engineer", report: "Done.", timestampMs: 10 };
        const firstId = recordAcceptedTaskCompletion({ ...report, toolCallId: "first" });
        assertExists(firstId);
        const first = claimPendingTaskCompletion(session, agent);
        assertExists(first);
        const secondId = recordAcceptedTaskCompletion({ ...report, toolCallId: "other" });
        assertExists(secondId);
        const second = claimPendingTaskCompletion(session, agent);
        assertExists(second);
        assertEquals(first.completionId, firstId);
        assertEquals(second.completionId, secondId);

        const args = { projectRoot: root, planName: "demo", repairGeneration: "repair-one" };
        const error = await assertRejects(() => validationAttempt.settleClaimedRepair(args, session, first), Error);
        assertEquals(error.constructor.name, "ValidationAlreadyRunningError");
        const stillOwned = await checkoutPlanDocuments.open(root).load("demo");
        assertExists(stillOwned);
        assertEquals(stillOwned.attrs.validationCheckpoint, checkpoint);
        const retry = claimPendingTaskCompletion(session, agent);
        assertExists(retry);
        assertEquals(retry.completionId, firstId);

        await seedPlanState(
            root,
            "demo",
            { validationCheckpoint: { ...checkpoint, ownerPid: undefined, ownerHostname: undefined } },
            stillOwned.attrs,
            { expectedRevision: stillOwned.revision },
        );
        const savedPath = `${sessionPath}.saved`;
        await fsRename(sessionPath, savedPath);
        await fsMkdir(sessionPath);
        try {
            await assertRejects(() => validationAttempt.settleClaimedRepair(args, session, retry), Error);
            assertEquals(
                (await checkoutPlanDocuments.open(root).load("demo"))?.attrs.validationCheckpoint
                    ?.repairCompletedOperationId,
                "repair-one",
            );
            const failedAcknowledgment = claimPendingTaskCompletion(session, agent);
            assertExists(failedAcknowledgment?.workflowToolEvent);
            assertEquals(failedAcknowledgment.completionId, firstId);
            const event = failedAcknowledgment.workflowToolEvent;
            assertThrows(() => workflowEvents(session).settle(event), Error);
        } finally {
            await fsRm(sessionPath, { recursive: true });
            await fsRename(savedPath, sessionPath);
        }
        const finalClaim = claimPendingTaskCompletion(session, agent);
        assertExists(finalClaim);
        assertEquals(finalClaim.completionId, firstId);
        await validationAttempt.settleClaimedRepair(args, session, finalClaim);
        const reopened = new HostedSession({
            id: "repair-retry-reopened",
            cwd: root,
            sessionManager: hostedSessionManager(SessionManager.open(sessionPath, sessionDirectory, root)),
        });
        try {
            assertEquals(
                listPendingTaskCompletions(reopened).map(({ completionId }) => completionId),
                [secondId],
            );
        } finally {
            reopened.dispose();
        }
        assertEquals(
            listPendingTaskCompletions(session).map(({ completionId }) => completionId),
            [secondId],
        );
    } finally {
        session.dispose();
        await fsRm(root, { recursive: true, force: true });
    }
});

test("repair completion survives process loss and resumes once", () => {
    const root = fsMkdtempSync(join(tmpdir(), "runwield-validation-owner-"));
    try {
        const manager = SessionManager.inMemory(root);
        const first = new HostedSession({ id: "first", cwd: root, sessionManager: hostedSessionManager(manager) });
        const rootAgent = { dispose: () => {} };
        first.setRootAgentSession(rootAgent);
        first.setActiveExecutionWorkflow({
            planName: "demo",
            triageMeta: { classification: "PLANNED_CHANGE" },
            executionAgent: "engineer",
            executionStarted: true,
            executionMode: "non_git_in_place",
            nonGitInPlace: true,
            validationContinuation: true,
            validationGeneration: "generation-one",
        });
        const completionId = recordAcceptedTaskCompletion({
            hostedSession: first,
            toolCallId: "repair-done",
            agentName: "engineer",
            report: "- Fixed the failed check.",
            timestampMs: 10,
        });
        assertExists(completionId);

        // A new HostedSession reads the durable root journal. It claims the same
        // generation once, then writes one consumed event.
        const resumed = new HostedSession({ id: "resumed", cwd: root, sessionManager: hostedSessionManager(manager) });
        resumed.setRootAgentSession(rootAgent);
        resumed.setActiveExecutionWorkflow({
            planName: "demo",
            triageMeta: { classification: "PLANNED_CHANGE" },
            executionAgent: "engineer",
            executionStarted: true,
            executionMode: "non_git_in_place",
            nonGitInPlace: true,
            validationContinuation: true,
            validationGeneration: "generation-one",
        });
        const claim = claimPendingTaskCompletion(resumed, rootAgent);
        assertExists(claim);
        assertEquals(claim.validationGeneration, "generation-one");
        acknowledgeTaskCompletion(resumed, claim);
        assertEquals(listPendingTaskCompletions(resumed), []);
        assertEquals(claimPendingTaskCompletion(resumed, rootAgent), null);
    } finally {
        fsRmSync(root, { recursive: true });
    }
});
