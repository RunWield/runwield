import { workflowExecutionPreferences } from "@runwield/workflow/execution-preferences";
import { checkoutPlanDocuments } from "@runwield/plans/checkout-plan-documents";
import type { PendingHostDecision } from "@runwield/plans/controller-state";
import { withRetainedPlanFixture } from "../../../../test-support/integration/plans/testing/retained-plan-fixture.ts";
import { seedPlanState } from "../../../../test-support/integration/plans/testing/plan-state-fixture.ts";
import { transitionRecovery } from "@runwield/plans/transition-recovery";
import { withPackageExecutionJournal } from "@runwield/plans/project-workflow-scope";
import {
    planFixtureJournalDirectory,
    planFixtureJournalPath,
} from "../../../../test-support/integration/plans/testing/plan-state-fixture.ts";
import { checkoutPlanAccess } from "@runwield/plans/checkout-access";
import { compactStatus } from "./presentation.ts";
import { test } from "node:test";
import {
    realpath as fsRealpath,
    rm as fsRm,
    writeFile as fsWriteFile,
    mkdir as fsMkdir,
    mkdtemp,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { ok as assert } from "node:assert/strict";
import { assertEquals, assertStringIncludes } from "../../../../test-support/assertions.ts";
import { join } from "node:path";

import { EVIDENCE, readRecordBytes, runOperation, spawnAttachedCli, withProject } from "./attached-test-fixture.ts";
import { completionInput, executionInput, readyPlan } from "./execution-test-fixture.ts";
import {
    type AttachedWorkflowRecord,
    loadAttachedWorkflowRecord,
    locateAttachedWorkflows,
} from "@runwield/workflow/attached-record-store";

for (const consent of ["proceed", "decline"] as const) {
    test(`non-Git consent persists across processes and ${consent} uses the Core decision`, async () => {
        const root = await mkdtemp(join(tmpdir(), "runwield-consent-"));
        try {
            const ready = await readyPlan(root);
            const question = await runOperation("start_execution", root, executionInput(ready, "ask"));
            assert(question.ok && question.workflow.nextAction.kind === "consent", JSON.stringify(question));
            assertEquals(question.workflow.state, "awaiting_consent");
            assertEquals(question.workflow.execution, null);
            assertStringIncludes(question.workflow.nextAction.disclosure, "edits current files directly");
            const fresh = await spawnAttachedCli("status", root, { workflowId: ready.workflowId, evidence: EVIDENCE });
            assert(fresh.result.ok);
            assertEquals(fresh.result, compactStatus(question, null));
            const wrong = await runOperation(
                "start_execution",
                root,
                executionInput(question.workflow, "wrong", { actionId: "old", consent }),
            );
            assert(!wrong.ok && wrong.rejection.code === "action_superseded");
            const answer = await spawnAttachedCli(
                "start_execution",
                root,
                executionInput(question.workflow, "answer", {
                    actionId: question.workflow.nextAction.actionId,
                    consent,
                }),
            );
            assert(answer.result.ok, JSON.stringify(answer.result));
            assertEquals(workflowExecutionPreferences.hasNonGitConsent(root, "featurePlan"), consent === "proceed");
            const current = await runOperation("status", root, { workflowId: ready.workflowId });
            assert(current.ok);
            assertEquals(current.workflow.pendingConsent, null);
            if (consent === "decline") {
                assertEquals(answer.result.workflow.state, "plan_ready");
                assertEquals(current.workflow.execution, null);
                assertEquals(
                    (await checkoutPlanDocuments.open(root).load("dark-mode-toggle"))?.attrs.status,
                    "ready_for_work",
                );
            } else {
                assertEquals(answer.result.workflow.state, "implementing");
                assertEquals(current.workflow.execution?.executionMode, "non_git_in_place");
                assertEquals(current.workflow.execution?.executionCwd, await fsRealpath(root));
                const location = locateAttachedWorkflows(root);
                const recordPath = join(location.workflowsDir, `${ready.workflowId}.json`);
                const original = await readRecordBytes(root, ready.workflowId);
                const record: AttachedWorkflowRecord = JSON.parse(original);
                assert(record.execution?.packageSelection);
                await fsWriteFile(
                    recordPath,
                    JSON.stringify({
                        ...record,
                        execution: { ...record.execution, packageAttemptId: undefined, worktreeId: undefined },
                    }),
                );
                const oldRecord = await readRecordBytes(root, ready.workflowId);
                const before = (await checkoutPlanDocuments.open(root).load("dark-mode-toggle"))?.revision;
                const unverifiable = await runOperation(
                    "task_completed",
                    root,
                    completionInput(answer.result.workflow),
                );
                assert(!unverifiable.ok && unverifiable.rejection.code === "invalid_outcome");
                assertStringIncludes(unverifiable.rejection.message, "original execution");
                assertEquals(await readRecordBytes(root, ready.workflowId), oldRecord);
                assertEquals((await checkoutPlanDocuments.open(root).load("dark-mode-toggle"))?.revision, before);

                await fsWriteFile(recordPath, original);
                const completed = await runOperation("task_completed", root, completionInput(answer.result.workflow));
                assert(completed.ok, JSON.stringify(completed));
                assertEquals(
                    (await checkoutPlanDocuments.open(root).load("dark-mode-toggle"))?.attrs.status,
                    "implemented",
                );
            }
        } finally {
            await fsRm(root, { recursive: true });
        }
    });
}

test("old retained Attached in-place state keeps its exact pending Code Review", async () => {
    const root = await mkdtemp(join(tmpdir(), "runwield-old-attached-review-"));
    try {
        await withRetainedPlanFixture(root, async () => {
            const ready = await readyPlan(root);
            const question = await runOperation("start_execution", root, executionInput(ready, "ask"));
            assert(question.ok && question.workflow.nextAction.kind === "consent", JSON.stringify(question));
            const answer = await runOperation(
                "start_execution",
                root,
                executionInput(question.workflow, "answer", {
                    actionId: question.workflow.nextAction.actionId,
                    consent: "proceed",
                }),
            );
            assert(answer.ok && answer.workflow.state === "implementing", JSON.stringify(answer));
            const completed = await runOperation("task_completed", root, completionInput(answer.workflow));
            assert(completed.ok, JSON.stringify(completed));

            const plan = await checkoutPlanDocuments.open(root).load("dark-mode-toggle");
            assert(plan);
            const location = locateAttachedWorkflows(root);
            const recordPath = join(location.workflowsDir, `${ready.workflowId}.json`);
            const record: AttachedWorkflowRecord = JSON.parse(await readRecordBytes(root, ready.workflowId));
            assert(record.review && record.execution);
            const reviewOperationId = record.review.approvalOperationId ?? crypto.randomUUID();
            const issuedAttemptId = plan.attrs.inPlaceAttemptId ?? crypto.randomUUID();
            const request: PendingHostDecision = {
                kind: "decision",
                identity: { kind: "decision", key: "code-review", attemptId: "in-place", generation: "original-wait" },
                interaction: { type: "code_review", prompt: "Review the original work." },
            };
            await seedPlanState(
                root,
                "dark-mode-toggle",
                {
                    retainedReviewExecution: {
                        reviewOperationId,
                        attemptId: issuedAttemptId,
                        revision: plan.revision,
                        controllerRevision: plan.controllerRevision + 1,
                    },
                    status: "reviewed",
                    validationPhase: "semantic",
                    validationCheckpoint: {
                        version: 1,
                        attemptId: request.identity.attemptId,
                        generation: request.identity.generation,
                        expectedStatus: "reviewed",
                        nextPhase: "delivery",
                        state: "ready",
                        updatedAt: "2026-01-01",
                        pendingHostDecision: request,
                    },
                },
                plan.attrs,
                { expectedRevision: plan.revision },
            );

            const old: AttachedWorkflowRecord = {
                ...record,
                state: "validating",
                review: { ...record.review, approvalOperationId: reviewOperationId },
                execution: {
                    ...record.execution,
                    inPlaceAttemptId: undefined,
                    packageAttemptId: undefined,
                    worktreeId: undefined,
                },
                validation: { actionId: "original-action", request, coverage: [] },
            };
            await fsWriteFile(recordPath, JSON.stringify(old));
            const current = await runOperation("status", root, { workflowId: ready.workflowId });
            assert(current.ok && current.workflow.nextAction.kind === "code_review", JSON.stringify(current));
            assertEquals(current.workflow.nextAction.actionId, "original-action");
            assertEquals(current.workflow.nextAction.request.identity, request.identity);

            await fsWriteFile(
                recordPath,
                JSON.stringify({
                    ...old,
                    review: { ...old.review, approvalOperationId: crypto.randomUUID() },
                }),
            );
            const replaced = await runOperation("status", root, { workflowId: ready.workflowId });
            assert(replaced.ok);
            assertEquals(replaced.workflow.nextAction.kind, "validation_recovery");
        });
    } finally {
        await fsRm(root, { recursive: true });
    }
});

test("old Attached records without execution fields normalize to null on read", async () => {
    await withProject(async (root) => {
        const ready = await readyPlan(root);
        const location = locateAttachedWorkflows(root);
        const record: AttachedWorkflowRecord = JSON.parse(await readRecordBytes(root, ready.workflowId));
        const { execution: _execution, pendingConsent: _pendingConsent, ...old } = record;
        await fsWriteFile(join(location.workflowsDir, `${ready.workflowId}.json`), JSON.stringify(old));
        const loaded = await loadAttachedWorkflowRecord(location, ready.workflowId);
        assert(loaded.status === "found");
        assertEquals(loaded.record.execution, null);
        assertEquals(loaded.record.pendingConsent, null);
        const status = await runOperation("status", root, { workflowId: ready.workflowId });
        assert(status.ok);
        assertEquals(status.workflow.execution, null);
        assertEquals(status.workflow.pendingConsent, null);
    });
});

test("non-Git preparation retries after a lost Attached write without repeating execution_started", async () => {
    const root = await mkdtemp(join(tmpdir(), "runwield-consent-recovery-"));
    try {
        const ready = await readyPlan(root);
        const question = await runOperation("start_execution", root, executionInput(ready, "ask"));
        assert(question.ok && question.workflow.nextAction.kind === "consent");
        const before = await readRecordBytes(root, ready.workflowId);
        const input = executionInput(question.workflow, "answer", {
            actionId: question.workflow.nextAction.actionId,
            consent: "proceed",
        });
        const started = await runOperation("start_execution", root, input);
        assert(started.ok && started.workflow.state === "implementing");
        await checkoutPlanAccess.withWorkflow(root, "dark-mode-toggle", () =>
            withPackageExecutionJournal(async () => {
                const transitionId = crypto.randomUUID();
                await fsMkdir(planFixtureJournalDirectory(root), { recursive: true });
                await fsWriteFile(
                    planFixtureJournalPath(root, transitionId),
                    JSON.stringify({
                        version: 1,
                        transitionId,
                        operation: "execution_preparation",
                        planName: "dark-mode-toggle",
                        resources: [{ kind: "plan", id: "dark-mode-toggle" }],
                        state: "applying",
                        intendedPostconditions: { status: "in_progress" },
                        completedEffects: [{ effect: "execution_prepared", completedAt: new Date().toISOString() }],
                        updatedAt: new Date().toISOString(),
                    }),
                );
                assertEquals((await transitionRecovery.list(root)).length, 1);
            }),
        );
        await fsWriteFile(join(locateAttachedWorkflows(root).workflowsDir, `${ready.workflowId}.json`), before);
        const retry = await spawnAttachedCli("start_execution", root, input);
        assert(retry.result.ok, JSON.stringify(retry.result));
        assertEquals(retry.result.workflow.state, "implementing");
        const current = await runOperation("status", root, { workflowId: ready.workflowId });
        assert(current.ok);
        assertEquals(current.workflow.execution?.executionMode, "non_git_in_place");
        assertEquals((await transitionRecovery.list(root)).length, 0);
        assertEquals((await checkoutPlanDocuments.open(root).load("dark-mode-toggle"))?.attrs.status, "in_progress");
    } finally {
        await fsRm(root, { recursive: true });
    }
});
