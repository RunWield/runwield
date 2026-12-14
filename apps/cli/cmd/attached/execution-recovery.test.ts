import { checkoutPlanDocuments } from "@runwield/plans/checkout-plan-documents";
import { transitionRecovery } from "@runwield/plans/transition-recovery";
import { openCheckoutWorkflow } from "@runwield/workflow/checkout";
import {
    recordPlanEvent,
    seedPlanState,
} from "../../../../test-support/integration/plans/testing/plan-state-fixture.ts";
import { resolveProjectRuntimeLayout } from "@runwield/project-runtime/layout";
import { readAttachedAction } from "@runwield/connect";
import { test } from "node:test";
import { mkdir as fsMkdir, readFile as fsReadFile, writeFile as fsWriteFile } from "node:fs/promises";
import { captureForegroundProcess } from "@runwield/resources/process";
import { ok as assert } from "node:assert/strict";
import { assertEquals, assertStringIncludes } from "../../../../test-support/assertions.ts";
import { join } from "node:path";

import { archivePlan } from "@runwield/plans/testing/checkout-archive";

import {
    createWorktreeGitArtifacts,
    settleWorktreeAttempt,
} from "../../../../test-support/integration/project-runtime/testing/legacy-worktree.ts";
import { findById, listEntries, updateEntry } from "@runwield/project-runtime/test-fixtures";
import {
    EVIDENCE,
    reachPlanning,
    readRecordBytes,
    runOperation,
    spawnAttachedCli,
    submitReview,
    withProject,
} from "./attached-test-fixture.ts";
import { completionInput, executionInput, implementing, readyPlan } from "./execution-test-fixture.ts";
import { locateAttachedWorkflows } from "@runwield/workflow/attached-record-store";

test("start rejects preapproval and stale revisions; completion requires the issued action and report envelope", async () => {
    await withProject(async (root) => {
        const planning = await reachPlanning(root);
        assert(planning.result.ok);
        const early = await runOperation("start_execution", root, executionInput(planning.result.workflow, "early"));
        assert(!early.ok && early.rejection.code === "action_superseded");
        const ready = await readyPlan(root);
        const stale = await runOperation("start_execution", root, {
            ...executionInput(ready, "stale"),
            expectedRevision: 1,
        });
        assert(!stale.ok && stale.rejection.code === "revision_conflict");
        const started = await runOperation("start_execution", root, executionInput(ready, "start"));
        assert(started.ok && started.workflow.nextAction.kind === "implementation");
        const wrong = await runOperation(
            "task_completed",
            root,
            executionInput(started.workflow, "wrong", { actionId: "superseded", message: "- Done" }),
        );
        assert(!wrong.ok && wrong.rejection.code === "action_superseded");
        const missing = await runOperation(
            "task_completed",
            root,
            executionInput(started.workflow, "no-action", { message: "done" }),
        );
        assert(!missing.ok && missing.rejection.code === "invalid_input");
        const empty = await runOperation(
            "task_completed",
            root,
            executionInput(started.workflow, "empty", { actionId: started.workflow.nextAction.actionId, message: "" }),
        );
        assert(!empty.ok && empty.rejection.code === "invalid_input");
        const staleComplete = await runOperation("task_completed", root, {
            ...completionInput(started.workflow),
            expectedRevision: 1,
        });
        assert(!staleComplete.ok && staleComplete.rejection.code === "revision_conflict");
        assertEquals((await listEntries(root)).length, 1);
        assertEquals((await listEntries(root))[0].status, "active");
    });
});

test("fresh start heals an unsettled preparation journal and adopts the same authority after a lost Attached write", async () => {
    await withProject(async (root) => {
        const ready = await readyPlan(root);
        const oldRecord = await readRecordBytes(root, ready.workflowId);
        const started = await runOperation("start_execution", root, executionInput(ready, "lost-start"));
        assert(started.ok);
        const execution = started.workflow.execution;
        assert(execution?.executionCwd && execution.worktreeId);
        const transitionId = crypto.randomUUID();
        await fsMkdir(resolveProjectRuntimeLayout(root).selected.transitionJournalsDir, {
            recursive: true,
        });
        await fsWriteFile(
            join(resolveProjectRuntimeLayout(root).selected.transitionJournalsDir, `${transitionId}.json`),
            JSON.stringify({
                version: 1,
                transitionId,
                operation: "execution_preparation",
                planName: "dark-mode-toggle",
                resources: [
                    { kind: "plan", id: "dark-mode-toggle" },
                    { kind: "attempt", id: execution.worktreeId },
                ],
                state: "applying",
                intendedPostconditions: { status: "in_progress" },
                completedEffects: [
                    {
                        effect: "git_worktree_reused",
                        proof: { path: execution.executionCwd, worktreeId: execution.worktreeId },
                        completedAt: new Date().toISOString(),
                    },
                    {
                        effect: "execution_prepared",
                        proof: { worktreeId: execution.worktreeId },
                        completedAt: new Date().toISOString(),
                    },
                ],
                updatedAt: new Date().toISOString(),
            }),
        );
        assertEquals((await transitionRecovery.list(root)).length, 1);
        await fsWriteFile(join(locateAttachedWorkflows(root).workflowsDir, `${ready.workflowId}.json`), oldRecord);
        const projected = await runOperation("status", root, { workflowId: ready.workflowId });
        assert(projected.ok);
        assertEquals(projected.workflow.execution, null, "Projection must not fabricate execution authority.");
        const retry = await spawnAttachedCli("start_execution", root, executionInput(ready, "retry-start"));
        assert(retry.result.ok, JSON.stringify(retry.result));
        assertEquals(retry.result.workflow.state, "implementing");
        const current = await runOperation("status", root, { workflowId: ready.workflowId });
        assert(current.ok);
        assertEquals(current.workflow.execution?.worktreeId, execution.worktreeId);
        assertEquals(current.workflow.execution?.baselineTree, execution.baselineTree);
        assertEquals((await transitionRecovery.list(root)).length, 0);
        assertEquals((await listEntries(root)).length, 1);
    });
});

test("completion retry settles the Attached result after Core committed before the record write", async () => {
    await withProject(async (root) => {
        const started = await implementing(root);
        const execution = started.workflow.execution;
        assert(execution?.executionCwd && execution.worktreeId && started.workflow.plan);
        const attempt = await (
            await openCheckoutWorkflow({
                cwd: root,
                planName: "dark-mode-toggle",
                planId: started.workflow.plan.planId,
            })
        ).resumeAttempt({ attemptId: execution.packageAttemptId || execution.worktreeId });
        await fsWriteFile(join(execution.executionCwd, "implementation.txt"), "accepted implementation\n");
        const receipt = await attempt.acceptCompletion({ executionReport: "- Completed before transport loss" });
        assert(receipt.implementationCommit);
        await fsWriteFile(join(execution.executionCwd, "after-acceptance.txt"), "later work\n");
        const fresh = await spawnAttachedCli("task_completed", root, completionInput(started.workflow));
        assert(fresh.result.ok, JSON.stringify(fresh.result));
        assertEquals(fresh.result.workflow.state, "implemented");
        assertEquals((await findById(root, execution.worktreeId))?.status, "completed");
        const head = await captureForegroundProcess("git", {
            args: ["rev-parse", "HEAD"],
            cwd: execution.executionCwd,
        });
        assert(head.success);
        assertEquals(new TextDecoder().decode(head.stdout).trim(), receipt.implementationCommit);
        assertEquals(await fsReadFile(join(execution.executionCwd, "after-acceptance.txt"), "utf8"), "later work\n");
        assertEquals(
            (await checkoutPlanDocuments.open(execution.executionCwd).load("dark-mode-toggle"))?.attrs.executionReport,
            "- Completed before transport loss",
        );
        assertEquals(await attempt.acceptCompletion({ executionReport: "- A different report" }), receipt);
        const status = await runOperation("status", root, { workflowId: started.workflow.workflowId });
        assert(status.ok);
        assertEquals(status.workflow.state, "implemented");
        assertEquals(status.workflow.nextAction.kind, "implemented");
    });
});

test("status retains the pending implementation action and resolves frontend role layers on each result", async () => {
    await withProject(async (root) => {
        const ready = await readyPlan(root, "frontend-engineer");
        const started = await runOperation("start_execution", root, executionInput(ready, "constructor"));
        assert(started.ok && started.workflow.nextAction.kind === "implementation");
        assertEquals(started.workflow.nextAction.role, "frontend-engineer");
        await fsMkdir(join(root, ".wld/agents"), { recursive: true });
        await fsWriteFile(
            join(root, ".wld/agents/frontend-engineer.md"),
            "---\npromptOverride: true\n---\nProject frontend override after handoff\n",
        );
        const status = await runOperation("status", root, { workflowId: ready.workflowId });
        assert(status.ok && status.workflow.nextAction.kind === "implementation");
        assertEquals(status.instructions, undefined);
        const content = await readAttachedAction({
            evidence: EVIDENCE,
            projectRoot: root,
            workflowId: ready.workflowId,
            actionId: status.workflow.nextAction.actionId,
            content: "instructions",
        });
        assert(content.ok && "instructions" in content);
        assertEquals(status.workflow.state, "implementing");
        assertEquals(status.workflow.nextAction, started.workflow.nextAction);
        assertStringIncludes(content.instructions.text, "Project frontend override after handoff");
        const replay = await runOperation("start_execution", root, executionInput(ready, "constructor"));
        assert(replay.ok && replay.instructions);
        assertEquals(JSON.stringify(replay.workflow), JSON.stringify(started.workflow));
        assertStringIncludes(replay.instructions.text, "Project frontend override after handoff");
        assertStringIncludes(content.instructions.text, "Do not call any RunWield lifecycle tool");
        assertEquals((await readRecordBytes(root, ready.workflowId)).includes('"instructions"'), false);
    });
});

test("execution evidence projects Core feedback and later AI review from the worker Plan, not the invoking Plan", async () => {
    await withProject(async (root) => {
        const started = await implementing(root);
        const execution = started.workflow.execution;
        assert(execution?.executionCwd);
        const plan = await checkoutPlanDocuments.open(execution.executionCwd).load("dark-mode-toggle");
        assert(plan);
        await seedPlanState(
            execution.executionCwd,
            "dark-mode-toggle",
            { status: "draft" },
            {},
            {
                expectedRevision: plan.revision,
            },
        );
        const feedback = await runOperation("status", root, { workflowId: started.workflow.workflowId });
        assert(feedback.ok && feedback.workflow.nextAction.kind === "plan");
        assertEquals(feedback.workflow.state, "awaiting_planning");
        const current = await checkoutPlanDocuments.open(execution.executionCwd).load("dark-mode-toggle");
        assert(current);
        // Core now keeps mechanical validation at implemented; AI review advances to reviewed.
        await seedPlanState(
            execution.executionCwd,
            "dark-mode-toggle",
            { status: "reviewed" },
            {},
            {
                expectedRevision: current.revision,
            },
        );
        const advanced = await runOperation("status", root, { workflowId: started.workflow.workflowId });
        assert(advanced.ok && advanced.workflow.nextAction.kind === "return_to_host");
        assertEquals(advanced.workflow.state, "closed");
        assertEquals(advanced.workflow.nextAction.reason, "plan_advanced_in_core");
    });
});

test("partial Core completion retains the handoff and retry finishes checkpoint and registry settlement", async () => {
    await withProject(async (root) => {
        const started = await implementing(root);
        const execution = started.workflow.execution;
        assert(execution?.executionCwd && execution.worktreeId && started.workflow.plan);
        const before = await checkoutPlanDocuments.open(execution.executionCwd).load("dark-mode-toggle");
        assert(before);
        await fsWriteFile(join(execution.executionCwd, "toggle.ts"), "export const enabled = true;\n");
        await recordPlanEvent({
            cwd: execution.executionCwd,
            planName: "dark-mode-toggle",
            event: "implementation_finished",
            currentStatus: "in_progress",
            details: { executionReport: "- Finished before the process stopped" },
        });
        const transitionId = crypto.randomUUID();
        await fsMkdir(resolveProjectRuntimeLayout(root).selected.transitionJournalsDir, {
            recursive: true,
        });
        await fsWriteFile(
            join(resolveProjectRuntimeLayout(root).selected.transitionJournalsDir, `${transitionId}.json`),
            JSON.stringify({
                version: 1,
                transitionId,
                operation: "implementation_checkpoint",
                planName: "dark-mode-toggle",
                resources: [
                    { kind: "plan", id: "dark-mode-toggle" },
                    { kind: "attempt", id: execution.worktreeId },
                ],
                state: "applying",
                beforeFacts: { plan: { path: before.path, revision: before.revision, status: before.attrs.status } },
                intendedPostconditions: {},
                updatedAt: new Date().toISOString(),
                completedEffects: [],
            }),
        );
        assertEquals((await findById(root, execution.worktreeId))?.status, "active");
        const pending = await runOperation("status", root, { workflowId: started.workflow.workflowId });
        assert(pending.ok && pending.workflow.nextAction.kind === "implementation", JSON.stringify(pending));
        assertEquals(pending.workflow.nextAction.actionId, execution.actionId);
        const finished = await spawnAttachedCli("task_completed", root, completionInput(pending.workflow));
        assert(finished.result.ok, JSON.stringify(finished.result));
        assertEquals(finished.result.workflow.state, "implemented");
        assertEquals((await findById(root, execution.worktreeId))?.status, "completed");
        assertEquals((await transitionRecovery.list(root)).length, 0);
        const diff = await captureForegroundProcess("git", {
            args: ["status", "--porcelain"],
            cwd: execution.executionCwd,
        });
        assertEquals(new TextDecoder().decode(diff.stdout).trim(), "");
        const committed = await captureForegroundProcess("git", {
            args: ["show", "HEAD:toggle.ts"],
            cwd: execution.executionCwd,
        });
        assert(committed.success, "Core must commit the worker changes, not only change registry status.");
    });
});

test("first preparation retry heals its source journal before selecting an unmaterialized worktree", async () => {
    await withProject(async (root) => {
        const ready = await readyPlan(root);
        const source = await checkoutPlanDocuments.open(root).load("dark-mode-toggle");
        assert(source && ready.plan);
        const artifacts = await createWorktreeGitArtifacts({
            projectRoot: root,
            planName: "dark-mode-toggle",
            planId: ready.plan.planId,
            attemptId: "interrupted-first",
            baseRef: "HEAD",
            baseBranch: "main",
        });
        const entry = await settleWorktreeAttempt(root, artifacts);
        assertEquals(
            (await checkoutPlanDocuments.open(entry.path).load("dark-mode-toggle"))?.attrs.planId,
            ready.plan.planId,
        );
        const transitionId = crypto.randomUUID();
        await fsMkdir(resolveProjectRuntimeLayout(root).selected.transitionJournalsDir, { recursive: true });
        await fsWriteFile(
            join(resolveProjectRuntimeLayout(root).selected.transitionJournalsDir, `${transitionId}.json`),
            JSON.stringify({
                version: 1,
                transitionId,
                operation: "execution_preparation",
                planName: "dark-mode-toggle",
                resources: [
                    { kind: "plan", id: "dark-mode-toggle" },
                    { kind: "attempt", id: entry.id },
                ],
                state: "applying",
                beforeFacts: { plan: { path: source.path, revision: source.revision, status: "ready_for_work" } },
                intendedPostconditions: {},
                updatedAt: new Date().toISOString(),
                completedEffects: [
                    {
                        effect: "git_worktree_created",
                        proof: { worktreeId: entry.id, path: entry.path, branch: entry.branch },
                    },
                    {
                        effect: "worktree_registry_settled",
                        proof: { worktreeId: entry.id, path: entry.path, status: "active" },
                    },
                ],
            }),
        );
        const retry = await spawnAttachedCli("start_execution", root, executionInput(ready, "retry-first"));
        assert(retry.result.ok, JSON.stringify(retry.result));
        assertEquals(retry.result.workflow.state, "implementing");
        const current = await runOperation("status", root, { workflowId: ready.workflowId });
        assert(current.ok);
        assertEquals(current.workflow.execution?.worktreeId, entry.id);
        assertEquals(
            (await checkoutPlanDocuments.open(entry.path).load("dark-mode-toggle"))?.attrs.status,
            "in_progress",
        );
        assertEquals((await transitionRecovery.list(root)).length, 0);
        assertEquals((await listEntries(root)).length, 1);
    });
});

test("status closes an execution workflow when Core archives its authoritative Plan", async () => {
    await withProject(async (root) => {
        const started = await implementing(root);
        const execution = started.workflow.execution;
        assert(execution?.executionCwd && execution.worktreeId);
        const plan = await checkoutPlanDocuments.open(execution.executionCwd).load("dark-mode-toggle");
        assert(plan);
        await updateEntry(root, execution.worktreeId, { status: "validated" });
        await seedPlanState(
            execution.executionCwd,
            "dark-mode-toggle",
            {
                status: "verified",
                worktreeStatus: "merged",
            },
            {},
            { expectedRevision: plan.revision },
        );
        await archivePlan(root, "dark-mode-toggle");
        assertEquals(await checkoutPlanDocuments.open(execution.executionCwd).load("dark-mode-toggle"), null);
        const status = await spawnAttachedCli("status", root, { workflowId: started.workflow.workflowId });
        assert(status.result.ok && status.result.workflow.nextAction.kind === "return_to_host", JSON.stringify(status));
        assertEquals(status.result.workflow.state, "closed");
        assertEquals(status.result.workflow.nextAction.reason, "plan_advanced_in_core");
    });
});

for (const checkpoint of ["retained", "missing"] as const) {
    test(`fresh preparation reconciles its source journal only when the checkpoint is ${checkpoint}`, async () => {
        await withProject(async (root) => {
            const ready = await readyPlan(root);
            const oldRecord = await readRecordBytes(root, ready.workflowId);
            const started = await runOperation("start_execution", root, executionInput(ready, "lost-start"));
            assert(started.ok);
            const execution = started.workflow.execution;
            assert(execution?.executionCwd && execution.worktreeId && execution.worktreeBranch);
            const git = await captureForegroundProcess("git", {
                args: ["rev-parse", "HEAD"],
                cwd: execution.executionCwd,
            });
            assert(git.success);
            const preparationCommit =
                checkpoint === "retained"
                    ? new TextDecoder().decode(git.stdout).trim()
                    : "0000000000000000000000000000000000000000";
            const transitionId = crypto.randomUUID();
            await fsMkdir(resolveProjectRuntimeLayout(root).selected.transitionJournalsDir, { recursive: true });
            await fsWriteFile(
                join(resolveProjectRuntimeLayout(root).selected.transitionJournalsDir, `${transitionId}.json`),
                JSON.stringify({
                    version: 1,
                    transitionId,
                    operation: "execution_preparation",
                    planName: "dark-mode-toggle",
                    resources: [
                        { kind: "plan", id: "dark-mode-toggle" },
                        {
                            kind: "attempt",
                            id: execution.worktreeId,
                        },
                    ],
                    state: "applying",
                    intendedPostconditions: { status: "in_progress" },
                    completedEffects: [
                        {
                            effect: "execution_preparation_checkpoint_settled",
                            proof: {
                                preparationCommit,
                                worktreeId: execution.worktreeId,
                                worktreeBranch: execution.worktreeBranch,
                            },
                            completedAt: new Date().toISOString(),
                        },
                    ],
                    updatedAt: new Date().toISOString(),
                }),
            );
            await fsWriteFile(join(locateAttachedWorkflows(root).workflowsDir, `${ready.workflowId}.json`), oldRecord);
            const retry = await spawnAttachedCli("start_execution", root, executionInput(ready, "retry-start"));
            assertEquals(retry.result.ok, checkpoint === "retained", JSON.stringify(retry.result));
            assertEquals((await transitionRecovery.list(root)).length, checkpoint === "retained" ? 0 : 1);
            assertEquals((await listEntries(root)).length, 1);
            if (retry.result.ok) {
                const current = await runOperation("status", root, { workflowId: ready.workflowId });
                assert(current.ok);
                assertEquals(current.workflow.execution?.worktreeId, execution.worktreeId);
            }
        });
    });
}

test("execution recovers approval committed before readiness without a status write", async () => {
    await withProject(async (root) => {
        const submitted = await submitReview(root);
        await recordPlanEvent({
            cwd: root,
            planName: "dark-mode-toggle",
            event: "review_approved",
            currentStatus: "draft",
        });
        const approved = await checkoutPlanDocuments.open(root).load("dark-mode-toggle");
        assert(approved);
        const status = await runOperation("status", root, { workflowId: submitted.workflowId });
        assert(status.ok);
        assertEquals(status.workflow.state, "plan_ready");
        assertEquals(
            await checkoutPlanDocuments.open(root).load("dark-mode-toggle"),
            approved,
            "Reconciliation must be read-only.",
        );
        const started = await runOperation(
            "start_execution",
            root,
            executionInput(status.workflow, "recover-readiness"),
        );
        assert(started.ok && started.workflow.nextAction.kind === "implementation", JSON.stringify(started));
        assertEquals(
            (await checkoutPlanDocuments.open(started.workflow.nextAction.executionCwd).load("dark-mode-toggle"))?.attrs
                .status,
            "in_progress",
        );
    });
});
