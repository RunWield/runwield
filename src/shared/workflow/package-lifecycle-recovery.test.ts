import { workflowExecutionPreferences } from "@runwield/workflow/execution-preferences";
import { checkoutPlanDocuments } from "@runwield/plans/checkout-plan-documents";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai";
import {
    appendExecutionWorkflowSnapshot,
    readRetainedExecutionAssociation,
    recordPendingSegmentContinuation,
    recordSegmentLineageEvidence,
} from "@runwield/session-runtime/transcript";
import { projects } from "@runwield/projects";
import { SavedExecutionOriginError, WorkflowAttemptChangedError } from "@runwield/workflow";
import { workflowSegmentHandoffs } from "@runwield/workflow/segment-handoff";
import { loadPlanActionEvidence } from "@runwield/plans/workflow-observations";
import { openCheckoutWorkflow } from "@runwield/workflow/checkout";
import { tmpdir } from "node:os";
import { retainLocalPlanAccess } from "@runwield/plans/checkout-access-host";
import { currentPackageSelection } from "@runwield/plans/project-workflow-scope";
import { plans } from "@runwield/plans";
import {
    recordPlanEvent,
    seedPlan,
    seedPlanState,
    seedPlanController,
    inspectPlanFixtureController,
} from "../testing/plan-state-fixture.ts";

import { listFixturePlanHistory, readFixtureMilestone } from "../testing/plan-query-fixture.ts";
import { resolveProjectRuntimeLayout } from "@runwield/project-runtime/layout";
import {
    archivePlanPackage,
    packageWorkflowRevision,
    planPackageJournalDirectory,
    renamePlanPackage,
} from "@runwield/plans/package-storage";
import {
    operationHash,
    planReviewAnswerDigest,
    sequenceReviewDocumentRevision,
} from "@runwield/plans/operation-receipts";
import {
    getPlanReviewOperationReference,
    prepareSequenceReviewPresentation,
    prepareSequenceReviewVersion,
} from "@runwield/plans/retained-plan-review";
import { recoverPlanReviewResult } from "../../plan-store/lifecycle-review.ts";
import { restorePlanReviewVersion, serializePlanReviewVersion } from "@runwield/plans/retained-plan-review";
import { applySequencePlanReviewForWorkflow } from "../../plan-store/project-lifecycle.ts";
import { importPlanPackages } from "../../plan-store/import-packages.ts";
import { addEntry } from "@runwield/project-runtime/test-fixtures";

import { PreparedProjectStore, preparePlanWorkflow } from "../../plan-store/index.ts";
import { openProjectPlanStore } from "@runwield/plans/store";
import { hasRetainedCheckoutSource, withRetainedCheckoutSource } from "@runwield/plans/retained-checkout";
import type { ValidationCheckpoint } from "@runwield/plans/controller-state";
import { withPackageWorkflow } from "@runwield/plans/project-workflow-access";

import { inspectWorktreeRegistry } from "@runwield/project-runtime/test-fixtures";
import { git } from "../git-test-fixture.ts";
import { test } from "node:test";
import { equal, deepEqual, ok, rejects } from "node:assert/strict";
import fs from "node:fs/promises";
import { join } from "node:path";
import { create, read, driver, documents, packageFixture, startDriver, tree } from "../testing/plan-package-fixture.ts";

test("retained in-place handoffs persist and reopen the exact attempt or acceptance receipt", async () => {
    const root = await fs.mkdtemp(join(tmpdir(), "runwield-retained-in-place-"));
    try {
        const admitted = await projects.checkout.admit(root);
        ok(admitted.kind === "existing");
        await withRetainedCheckoutSource(admitted.identity, async () => {
            workflowExecutionPreferences.rememberNonGitConsent(root, "featurePlan");
            const prepare = async (planName: string) => {
                const planId = crypto.randomUUID();
                await seedPlan(root, planName, "# Plan", {
                    planId,
                    classification: "PLANNED_CHANGE",
                    status: "ready_for_work",
                });
                const ready = await checkoutPlanDocuments.open(root).load(planName);
                ok(ready);
                return {
                    open: () => openCheckoutWorkflow({ cwd: root, planName, planId }),
                    ready,
                };
            };
            const ordinary = await prepare("ordinary");
            const started = await (await ordinary.open()).startOrResume({ executionCheckout: root });
            ok(started.state.inPlaceAttemptId);
            equal(
                (await checkoutPlanDocuments.open(root).load("ordinary"))?.attrs.inPlaceAttemptId,
                started.state.inPlaceAttemptId,
            );
            const reopened = await (await ordinary.open()).startOrResume({ executionCheckout: root });
            equal(reopened.state.inPlaceAttemptId, started.state.inPlaceAttemptId);
            const serializedOrdinary = JSON.parse(JSON.stringify(started.state));
            await (
                await (await ordinary.open()).resumeSavedAttempt({ workflow: serializedOrdinary })
            ).acceptCompletion({
                executionReport: "Exact in-place completion.",
            });
            equal(
                (await checkoutPlanDocuments.open(root).load("ordinary"))?.attrs.executionReport,
                "Exact in-place completion.",
            );

            const current = await checkoutPlanDocuments.open(root).load("ordinary");
            ok(current);
            await seedPlanState(
                root,
                "ordinary",
                {
                    status: "ready_for_work",
                    inPlaceAttemptId: null,
                },
                {},
                { expectedRevision: current.revision },
            );
            const next = await (await ordinary.open()).startOrResume({ executionCheckout: root });
            ok(next.state.inPlaceAttemptId);
            ok(next.state.inPlaceAttemptId !== started.state.inPlaceAttemptId);
            await next.acceptCompletion({ executionReport: "Completed a fresh in-place execution." });
            const nextPlan = await checkoutPlanDocuments.open(root).load("ordinary");
            ok(nextPlan);
            await seedPlanState(
                root,
                "ordinary",
                {
                    status: "verified",
                    deliveryEvidence: { version: 1, mode: "non_git_in_place" },
                },
                {},
                { expectedRevision: nextPlan.revision },
            );
            const stale = await started.advanceHostValidation();
            equal(stale.kind, "failed");
            if (stale.kind === "failed") ok(/in-place attempt changed/i.test(stale.reason));

            const historical = await prepare("approved");
            const reviewOperationId = crypto.randomUUID();
            const approved = await (
                await historical.open()
            ).startOrResume({
                executionCheckout: root,
                reviewOperationId,
                expectedRevision: historical.ready.revision,
            });
            const savedReceipt = (await checkoutPlanDocuments.open(root).load("approved"))?.attrs
                .retainedReviewExecution;
            ok(savedReceipt);
            equal(savedReceipt.reviewOperationId, reviewOperationId);
            const oldSnapshot = JSON.parse(JSON.stringify({ ...approved.state, inPlaceAttemptId: undefined }));
            const sessionDir = join(root, "sessions");
            const manager = SessionManager.create(root, sessionDir);
            manager.appendMessage({ role: "user", timestamp: Date.now(), content: "Start approved work." });
            manager.appendMessage(fauxAssistantMessage(fauxText("Ready.")));
            const association = {
                planId: approved.state.triageMeta.planId,
                planName: "approved",
                purpose: "execution",
                segmentId: "original-execution",
                segmentKind: "execution",
                recordedAt: new Date().toISOString(),
                reviewOperationId,
                reviewAttemptId: savedReceipt.attemptId,
            };
            manager.appendCustomEntry("runwield.plan_association", association);
            appendExecutionWorkflowSnapshot(manager, oldSnapshot);
            const otherId = crypto.randomUUID();
            manager.appendCustomEntry("runwield.plan_association", {
                ...association,
                segmentId: "later-execution",
                reviewOperationId: otherId,
                reviewAttemptId: otherId,
            });
            const sessionPath = manager.getSessionFile();
            ok(sessionPath);
            const restored = readRetainedExecutionAssociation(
                SessionManager.open(sessionPath, sessionDir, root),
                oldSnapshot,
            );
            equal(restored?.reviewAttemptId, savedReceipt.attemptId);
            equal(restored?.reviewOperationId, reviewOperationId);
            const planId = approved.state.triageMeta.planId;
            ok(planId);
            const prepared = await loadPlanActionEvidence(root, planId);
            ok(prepared.kind === "success");
            const runwieldSessionId = crypto.randomUUID();
            const successor = SessionManager.create(root, sessionDir);
            recordSegmentLineageEvidence(successor, {
                runwieldSessionId,
                segmentId: "successor-execution",
                parentSegmentId: "original-execution",
                parentPiSessionId: manager.getSessionId(),
                lineageGroupKey: "original-execution",
                kind: "execution",
            });
            recordPendingSegmentContinuation(
                successor,
                workflowSegmentHandoffs.prepareExecution({
                    runwieldSessionId,
                    planId,
                    planName: "approved",
                    approvedRevision: historical.ready.revision,
                    approvedStatus: historical.ready.attrs.status ?? "ready_for_work",
                    approvedMarkdown: historical.ready.markdown,
                    reviewOperationId,
                    preparedEvidence: prepared.evidence,
                    activeWorkflow: oldSnapshot,
                    executionOwner: "plan-engineer",
                    collaborationStyle: "autonomous",
                    collaborationRecommendation: "autonomous",
                }),
            );
            appendExecutionWorkflowSnapshot(successor, oldSnapshot);
            successor.appendMessage({ role: "user", timestamp: Date.now(), content: "Dispatch the handoff." });
            successor.appendMessage(fauxAssistantMessage(fauxText("Implemented.")));
            const successorPath = successor.getSessionFile();
            ok(successorPath);
            const afterCrash = SessionManager.open(successorPath, sessionDir, root);
            const recovered = readRetainedExecutionAssociation(afterCrash, oldSnapshot, runwieldSessionId);
            equal(recovered?.reviewOperationId, reviewOperationId);
            equal(readRetainedExecutionAssociation(afterCrash, oldSnapshot, crypto.randomUUID()), undefined);
            equal(
                readRetainedExecutionAssociation(
                    afterCrash,
                    {
                        ...oldSnapshot,
                        executionAttemptStartedAtMs: oldSnapshot.executionAttemptStartedAtMs + 1,
                    },
                    runwieldSessionId,
                ),
                undefined,
            );
            const before = await checkoutPlanDocuments.open(root).load("approved");
            await rejects(
                (await historical.open()).resumeSavedAttempt({
                    workflow: oldSnapshot,
                    reviewOperationId: crypto.randomUUID(),
                }),
                SavedExecutionOriginError,
            );
            deepEqual(await checkoutPlanDocuments.open(root).load("approved"), before);
            await rejects(
                (await historical.open()).resumeSavedAttempt({
                    workflow: oldSnapshot,
                    reviewOperationId,
                    reviewAttemptId: crypto.randomUUID(),
                }),
                SavedExecutionOriginError,
            );
            deepEqual(await checkoutPlanDocuments.open(root).load("approved"), before);
            await (
                await (
                    await historical.open()
                ).resumeSavedAttempt({
                    workflow: oldSnapshot,
                    reviewOperationId: recovered?.reviewOperationId,
                    reviewAttemptId: recovered?.reviewAttemptId,
                })
            ).acceptCompletion({ executionReport: "Accepted retained report." });
            equal((await checkoutPlanDocuments.open(root).load("approved"))?.attrs.status, "implemented");
            const plan = await checkoutPlanDocuments.open(root).load("approved");
            ok(plan);
            await seedPlanState(
                root,
                "approved",
                {
                    validationPhase: "semantic",
                    validationCheckpoint: {
                        version: 1,
                        attemptId: "in-place",
                        generation: "original-review-wait",
                        expectedStatus: "implemented",
                        nextPhase: "semantic",
                        state: "ready",
                        updatedAt: "2026-01-01",
                        hostReview: { semanticRound: 1, correctionCount: 0 },
                    },
                },
                plan.attrs,
                { expectedRevision: plan.revision },
            );
            const readProgress = await historical.open();
            const progress = await readProgress.readProgress({ retainedReviewOperationId: reviewOperationId });
            equal(progress?.attemptId, savedReceipt.attemptId);
            equal(progress?.pendingAction?.kind, "reviewer");
            equal(progress?.pendingAction?.identity.generation, "original-review-wait");
            await rejects(
                readProgress.readProgress({ retainedReviewOperationId: otherId }),
                WorkflowAttemptChangedError,
            );
        });
    } finally {
        await fs.rm(root, { recursive: true, force: true });
    }
});

for (const boundary of ["lifecycle-intent", "staged-package", "metadata"]) {
    test(`fresh-process recovery settles ${boundary} without replacing an editor's bytes`, async () => {
        const f = await packageFixture();
        try {
            const p = await create(f.identity);
            const stopped = await driver({ identity: f.identity, command: "lifecycle", boundary });
            equal(stopped.code, 86, stopped.output + stopped.errors);
            const edited = "# New editor work\n";
            await fs.writeFile(join(p.path, "context.md"), edited);
            const restarted = await driver({ identity: f.identity, command: "recover-lifecycle" });
            equal(restarted.code, 0, restarted.output + restarted.errors);
            equal((await read(f.identity)).metadata.definition.status, boundary === "metadata" ? "approved" : "draft");
            const history = await listFixturePlanHistory(f.root, p.metadata.planId);
            equal(history.milestones.length, boundary === "metadata" ? 1 : 0);
            if (history.milestones.length)
                equal(
                    (await readFixtureMilestone(f.root, p.metadata.planId, history.milestones[0].version))[
                        "context.md"
                    ],
                    "# A Plan\n\nProse — 世界\n",
                );
            equal(await fs.readFile(join(p.path, "context.md"), "utf8"), edited);
            if (boundary === "staged-package") {
                await recordPlanEvent({
                    cwd: f.root,
                    planName: "one",
                    event: "review_approved",
                    currentStatus: "draft",
                });
                const retried = await listFixturePlanHistory(f.root, p.metadata.planId);
                equal(retried.milestones.length, 1);
                equal(
                    (await readFixtureMilestone(f.root, p.metadata.planId, retried.milestones[0].version))[
                        "context.md"
                    ],
                    edited,
                );
            }
            const journals = join(
                f.identity.executionAccountHome,
                ".wld/projects",
                f.identity.projectId,
                "internal/plan-packages/transitions",
            );
            equal((await fs.readdir(journals)).length, 0);
        } finally {
            await f.cleanup();
        }
    });
}

for (const boundary of [
    "attempt-reserved",
    "registry-reserved",
    "git-created",
    "attempt-started",
    "default-target-started",
]) {
    test(`execution restart after ${boundary} preserves one exact attempt`, async () => {
        const f = await packageFixture();
        try {
            const p = await create(f.identity, {
                definition: {
                    classification: "PLANNED_CHANGE",
                    status: "draft",
                    executionAgent: "engineer",
                    collaborationRecommendation: "autonomous",
                    ...(boundary === "default-target-started" ? {} : { targetBranch: "main" }),
                },
            });
            await withPackageWorkflow(
                f.root,
                { identity: f.identity, planId: p.metadata.planId, expectedRevision: 1 },
                async () => {
                    await recordPlanEvent({
                        cwd: f.root,
                        planName: "one",
                        event: "review_approved",
                        currentStatus: "draft",
                    });
                    await recordPlanEvent({
                        cwd: f.root,
                        planName: "one",
                        event: "readiness_passed",
                        currentStatus: "approved",
                    });
                },
            );
            const stopped = await driver({
                identity: f.identity,
                command: "execution",
                boundary: boundary === "default-target-started" ? "attempt-started" : boundary,
            });
            equal(stopped.code, 86, stopped.output + stopped.errors);
            const reserved = (await read(f.identity)).metadata.workflow?.attempt;
            const restarted = await driver({ identity: f.identity, command: "execution" });
            equal(restarted.code, 0, restarted.output + restarted.errors);
            const current = await read(f.identity);
            equal(current.metadata.workflow?.attempt?.attemptId, reserved?.attemptId);
            equal(current.metadata.definition.status, "in_progress");
            const entries = (await inspectWorktreeRegistry(f.root)).entries;
            equal(entries.length, 1);
            equal(entries[0].id, reserved?.attemptId);
            await git(f.root, ["worktree", "remove", "--force", entries[0].path]);
        } finally {
            await f.cleanup();
        }
    });
}

test("a held native package lock makes lifecycle wait until its live owner releases it", async () => {
    const f = await packageFixture();
    let holder: ReturnType<typeof startDriver> | undefined;
    try {
        await create(f.identity);
        await create(f.identity, { planId: "other", name: "other" });
        holder = startDriver({ identity: f.identity, command: "hold" });
        await holder.ready();
        const contender = startDriver({ identity: f.identity, command: "lifecycle" });
        await contender.ready();
        let finished = false;
        contender.done.then(() => {
            finished = true;
        });
        await new Promise((resolve) => setTimeout(resolve, 300));
        equal(finished, false);
        equal((await read(f.identity)).metadata.definition.status, "draft");
        equal((await read(f.identity, "other")).metadata.name, "other");
        holder.child.kill("SIGTERM");
        await holder.done;
        const result = await contender.done;
        equal(result.code, 0, result.output + result.errors);
        equal((await read(f.identity)).metadata.definition.status, "approved");
    } finally {
        holder?.child.kill("SIGTERM");
        await f.cleanup();
    }
});

test("an imported dirty unfinished attempt keeps its legacy controller, checkout and checkpoint", async () => {
    const f = await packageFixture();
    try {
        const source = join(f.root, "docs/plans/legacy.md");
        const markdown =
            "---\nplanId: legacy-id\nclassification: PLANNED_CHANGE\nstatus: implemented\n---\n# Legacy requirements\n";
        await fs.mkdir(join(f.root, "docs/plans"), { recursive: true });
        await fs.writeFile(source, markdown);
        await git(f.root, ["add", "docs"]);
        await git(f.root, ["commit", "-m", "legacy fixture"]);
        const commit = await git(f.root, ["rev-parse", "HEAD"]);
        const path = join(f.root, "legacy-worktree");
        await git(f.root, ["worktree", "add", "-b", "legacy", path]);
        await fs.writeFile(join(path, "dirty-code.txt"), "unfinished work\n");
        await addEntry(f.root, {
            id: "legacy-attempt",
            planName: "legacy",
            planId: "legacy-id",
            baseBranch: "main",
            baseRef: "main",
            baseCommit: commit,
            branch: "legacy",
            path,
            status: "validation_failed",
            createdAt: "2026-01-01",
            updatedAt: "2026-01-01",
        });
        const checkpoint: ValidationCheckpoint = {
            version: 1,
            attemptId: "legacy-attempt",
            generation: "generation-one",
            expectedStatus: "implemented",
            nextPhase: "mechanical",
            state: "awaiting_repair",
            updatedAt: "2026-01-01",
            repairGeneration: "repair-one",
            repairCompletedOperationId: "repair-receipt",
            hostReview: { semanticRound: 2, correctionCount: 1 },
        };
        await seedPlanController(
            f.root,
            { planId: "legacy-id", planName: "legacy" },
            { validationCheckpoint: checkpoint },
        );
        equal((await importPlanPackages(f.identity, source)).kind, "committed");
        const p = await read(f.identity, "legacy-id");
        const selection = { identity: f.identity, planId: "legacy-id", expectedRevision: p.metadata.revision };
        const prepared = await preparePlanWorkflow(f.root, "legacy", retainLocalPlanAccess(selection));
        equal(prepared.registryRoot, f.root);
        equal(prepared.plan?.attrs.worktreeId, "legacy-attempt");
        equal(prepared.plan?.path, join(path, "docs/plans/legacy.md"));
        deepEqual(
            (await inspectPlanFixtureController(f.root, { planId: "legacy-id", planName: "legacy" }))?.state
                .validationCheckpoint,
            checkpoint,
        );
        await withPackageWorkflow(f.root, selection, () => {
            equal(currentPackageSelection(), undefined);
            equal(hasRetainedCheckoutSource(f.root), true);
            return Promise.resolve();
        });
        equal((await inspectWorktreeRegistry(f.root)).entries.length, 1);
        equal(await fs.readFile(join(path, "dirty-code.txt"), "utf8"), "unfinished work\n");
        equal((await read(f.identity, "legacy-id")).metadata.workflow?.attempt, undefined);
        await fs.writeFile(join(path, "docs/plans/legacy.md"), markdown + "Changed retained authority\n");
        const continued = await preparePlanWorkflow(f.root, "legacy", retainLocalPlanAccess(selection));
        equal(continued.plan?.path, join(path, "docs/plans/legacy.md"));
        ok(continued.plan?.markdown.includes("Changed retained authority"));
        const beforePassiveRead = await fs.readFile(
            join((await read(f.identity, "legacy-id")).path, "plan.wld.json"),
            "utf8",
        );
        await withRetainedCheckoutSource(f.identity, async () => {
            const live = await checkoutPlanDocuments.open(path).load("legacy");
            ok(live);
            await seedPlanState(path, "legacy", { status: "reviewed" }, live.attrs, {
                expectedRevision: live.revision,
            });
        });
        equal((await checkoutPlanDocuments.open(f.root).load("legacy"))?.attrs.status, "reviewed");
        ok((await checkoutPlanDocuments.open(f.root).load("legacy"))?.body.includes("Changed retained authority"));
        equal(
            await fs.readFile(join((await read(f.identity, "legacy-id")).path, "plan.wld.json"), "utf8"),
            beforePassiveRead,
        );
        equal((await read(f.identity, "legacy-id")).metadata.workflow?.legacySettlement, undefined);
        equal((await inspectWorktreeRegistry(f.root)).entries.length, 1);
    } finally {
        await f.cleanup();
    }
});

test("complex package checkpoint retains repair receipts and review state through fresh-process reads", async () => {
    const f = await packageFixture();
    try {
        const p = await create(f.identity);
        const checkpoint: ValidationCheckpoint = {
            version: 1,
            attemptId: "attempt",
            generation: "generation",
            expectedStatus: "implemented",
            nextPhase: "semantic",
            state: "awaiting_repair",
            updatedAt: "2026-01-01",
            repairGeneration: "repair",
            repairCompletedOperationId: "operation",
            reviewState: {
                semanticRound: 2,
                reviewLedger: {
                    items: [
                        {
                            id: "R1-1",
                            openedInRound: 1,
                            resolvedInRound: null,
                            title: "Open issue",
                            requirement: "Preserve work",
                            evidence: "Unfinished repair",
                            status: "fix_claimed",
                        },
                    ],
                    sequence: 1,
                },
                repairBaselineTree: "baseline",
            },
            hostReview: { semanticRound: 2, correctionCount: 1 },
        };
        await withPackageWorkflow(
            f.root,
            { identity: f.identity, planId: p.metadata.planId, expectedRevision: 1 },
            async () => {
                await seedPlanController(
                    f.root,
                    { planId: p.metadata.planId, planName: "one" },
                    { validationCheckpoint: checkpoint },
                );
            },
        );
        const restarted = await driver({ identity: f.identity, command: "recover-lifecycle" });
        equal(restarted.code, 0, restarted.errors);
        const json = JSON.parse(restarted.output.trim().split("\n").at(-1)!);
        deepEqual(json.result.attrs.validationCheckpoint, checkpoint);
    } finally {
        await f.cleanup();
    }
});

test("interrupted Sequence metadata compensates without restoring old editor documents", async () => {
    const f = await packageFixture();
    try {
        const p = await create(f.identity, {
            planId: "sequence",
            name: "sequence",
            definition: { classification: "PROJECT", type: "sequence", status: "draft" },
        });
        await create(f.identity, {
            planId: "child",
            name: "child",
            parentPlanId: "sequence",
            definition: {
                classification: "PLANNED_CHANGE",
                status: "draft",
                order: 1,
                executionAgent: "engineer",
                collaborationRecommendation: "autonomous",
            },
        });
        const stopped = await driver({
            identity: f.identity,
            command: "sequence",
            planId: "sequence",
            boundary: "metadata",
        });
        equal(stopped.code, 86, stopped.output + stopped.errors);
        await fs.writeFile(join(p.path, "context.md"), "# New Sequence editor work\n");
        equal((await listFixturePlanHistory(f.root, "sequence")).milestones.length, 0);
        const restarted = await driver({ identity: f.identity, command: "recover-lifecycle", planId: "sequence" });
        equal(restarted.code, 0, restarted.output + restarted.errors);
        equal((await read(f.identity, "sequence")).metadata.definition.status, "draft");
        equal((await read(f.identity, "child")).metadata.definition.status, "draft");
        equal(await fs.readFile(join(p.path, "context.md"), "utf8"), "# New Sequence editor work\n");
        equal((await driver({ identity: f.identity, command: "recover-lifecycle", planId: "sequence" })).code, 0);
    } finally {
        await f.cleanup();
    }
});

test("a newer metadata revision supersedes an interrupted metadata-only intent without replay", async () => {
    const f = await packageFixture();
    try {
        const p = await create(f.identity);
        const stopped = await driver({ identity: f.identity, command: "lifecycle", boundary: "metadata" });
        equal(stopped.code, 86, stopped.output + stopped.errors);
        const current = await read(f.identity);
        await withPackageWorkflow(
            f.root,
            { identity: f.identity, planId: p.metadata.planId, expectedRevision: current.metadata.revision },
            async () => {
                await seedPlanController(
                    f.root,
                    { planId: p.metadata.planId, planName: "one" },
                    { updatedAt: "2030-01-01T00:00:00Z" },
                );
            },
        );
        const revised = await read(f.identity);
        const restarted = await driver({ identity: f.identity, command: "recover-lifecycle" });
        equal(restarted.code, 0, restarted.output + restarted.errors);
        deepEqual((await read(f.identity)).metadata, revised.metadata);
    } finally {
        await f.cleanup();
    }
});

test("restarting a half-written browser approval preserves newer parent input and the browser edit", async () => {
    const f = await packageFixture();
    try {
        const parent = await create(f.identity, {
            planId: "parent",
            name: "parent",
            definition: { classification: "PROJECT", status: "draft" },
        });
        const plan = await create(f.identity, { parentPlanId: "parent" });
        const first = await driver({ identity: f.identity, command: "review" });
        equal(first.code, 0, first.output + first.errors);
        equal((await read(f.identity)).metadata.definition.status, "approved");
        const stopped = await driver({ identity: f.identity, command: "review-race", boundary: "reviewed-context" });
        equal(stopped.code, 86, stopped.output + stopped.errors);
        await fs.writeFile(join(parent.path, "context.md"), "Changed parent requirements\n");
        const restarted = await driver({ identity: f.identity, command: "recover" });
        equal(restarted.code, 0, restarted.output + restarted.errors);
        equal((await read(f.identity)).metadata.definition.status, "draft");
        equal((await read(f.identity)).metadata.history?.length, 1);
        equal((await read(f.identity)).metadata.workflow?.review, undefined);
        ok((await fs.readFile(join(plan.path, "context.md"), "utf8")).includes("Reviewed edit"));
        equal(await fs.readFile(join(parent.path, "context.md"), "utf8"), "Changed parent requirements\n");
        const retry = await driver({ identity: f.identity, command: "review" });
        equal(retry.code, 0, retry.output + retry.errors);
        equal(JSON.parse(retry.output.trim().split("\n").at(-1)!).result.approved, true, retry.output);
    } finally {
        await f.cleanup();
    }
});

for (const changed of ["validation.md", "manual-qa.md", "parent"] as const) {
    test(`review rejects an editor race in ${changed} after its initial input check`, async () => {
        const f = await packageFixture();
        try {
            const parent = await create(f.identity, {
                planId: "parent",
                name: "parent",
                definition: { classification: "PROJECT", status: "draft" },
            });
            const p = await create(f.identity, { parentPlanId: "parent" });
            const result = await driver({
                identity: f.identity,
                command: "review-race",
                mutateEvidenceDestination:
                    changed === "parent" ? join(parent.path, "context.md") : join(p.path, changed),
            });
            equal(result.code, 0, result.output + result.errors);
            const outcome = JSON.parse(result.output.trim().split("\n").at(-1)!).result;
            equal(
                await fs.readFile(
                    changed === "parent" ? join(parent.path, "context.md") : join(p.path, changed),
                    "utf8",
                ),
                "Unreviewed requirements\n",
            );
            ok((await fs.readFile(join(p.path, "context.md"), "utf8")).includes("Reviewed edit"));
            equal(outcome.cancellationReason, "stale_plan_review", result.output);
            equal((await read(f.identity)).metadata.definition.status, "draft");
            equal((await read(f.identity)).metadata.workflow?.review, undefined);
            const retry = await driver({ identity: f.identity, command: "review" });
            equal(retry.code, 0, retry.output + retry.errors);
            equal(JSON.parse(retry.output.trim().split("\n").at(-1)!).result.approved, true, retry.output);
            equal((await read(f.identity)).metadata.definition.status, "approved");
            ok((await fs.readFile(join(p.path, "context.md"), "utf8")).includes("Reviewed edit"));
            equal((await fs.readdir(planPackageJournalDirectory(f.identity))).length, 0);
            equal(
                await fs.readFile(
                    changed === "parent" ? join(parent.path, "context.md") : join(p.path, changed),
                    "utf8",
                ),
                "Unreviewed requirements\n",
            );
        } finally {
            await f.cleanup();
        }
    });
}

test("implementation interrupted after its Git commit retains the journal in its execution repository", async () => {
    const f = await packageFixture();
    try {
        const p = await create(f.identity, {
            definition: {
                classification: "PLANNED_CHANGE",
                status: "draft",
                executionAgent: "engineer",
                collaborationRecommendation: "autonomous",
                targetBranch: "main",
            },
        });
        await withPackageWorkflow(
            f.root,
            { identity: f.identity, planId: p.metadata.planId, expectedRevision: 1 },
            async () => {
                await recordPlanEvent({
                    cwd: f.root,
                    planName: "one",
                    event: "review_approved",
                    currentStatus: "draft",
                });
                await recordPlanEvent({
                    cwd: f.root,
                    planName: "one",
                    event: "readiness_passed",
                    currentStatus: "approved",
                });
            },
        );
        const stopped = await driver({
            identity: f.identity,
            command: "finalize",
            executionContextPath: join(f.root, "execution-context.json"),
            boundary: "implementation-committed",
        });
        equal(stopped.code, 86, stopped.output + stopped.errors);
        const journals = await fs.readdir(resolveProjectRuntimeLayout(f.root).selected.transitionJournalsDir);
        const records = await Promise.all(
            journals.map((path) =>
                fs
                    .readFile(join(resolveProjectRuntimeLayout(f.root).selected.transitionJournalsDir, path), "utf8")
                    .then((text) => JSON.parse(text)),
            ),
        );
        ok(records.some((record) => record.operation === "implementation_checkpoint"));
        const personal = await fs.readdir(planPackageJournalDirectory(f.identity));
        equal(personal.length, 0);
        const entries = (await inspectWorktreeRegistry(f.root)).entries;
        equal(await git(entries[0].path, ["show", "HEAD:implemented.txt"]), "implementation");
        const head = await git(entries[0].path, ["rev-parse", "HEAD"]);
        const restarted = await driver({
            identity: f.identity,
            command: "resume-finalize",
            executionContextPath: join(f.root, "execution-context.json"),
        });
        equal(restarted.code, 0, restarted.output + restarted.errors);
        equal(await git(entries[0].path, ["rev-parse", "HEAD"]), head);
        equal((await inspectWorktreeRegistry(f.root)).entries[0].status, "completed");
        equal((await fs.readdir(resolveProjectRuntimeLayout(f.root).selected.transitionJournalsDir)).length, 0);
        await git(f.root, ["worktree", "remove", "--force", entries[0].path]);
    } finally {
        await f.cleanup();
    }
});

for (const boundary of ["review-documents", "review-metadata"])
    for (const changed of ["validation.md", "manual-qa.md", "parent"] as const) {
        test(`Sequence refuses an editor race in ${changed} at ${boundary} and fresh review succeeds`, async () => {
            const f = await packageFixture();
            try {
                const parent = await create(f.identity, {
                    planId: "sequence",
                    name: "sequence",
                    definition: { classification: "PROJECT", type: "sequence", status: "draft" },
                });
                const child = await create(f.identity, {
                    planId: "child",
                    name: "child",
                    parentPlanId: "sequence",
                    definition: {
                        classification: "PLANNED_CHANGE",
                        status: "draft",
                        order: 1,
                        executionAgent: "engineer",
                        collaborationRecommendation: "autonomous",
                    },
                });
                const editedPath = changed === "parent" ? join(parent.path, "context.md") : join(child.path, changed);
                const refused = await driver({
                    identity: f.identity,
                    command: "sequence-race",
                    boundary,
                    planId: "sequence",
                    mutateEvidenceDestination: editedPath,
                });
                equal(refused.code, 0, refused.output + refused.errors);
                equal(JSON.parse(refused.output.trim().split("\n").at(-1)!).result.approved, false, refused.output);
                equal(await fs.readFile(editedPath, "utf8"), "Unreviewed requirements\n");
                const retry = await driver({ identity: f.identity, command: "sequence", planId: "sequence" });
                equal(retry.code, 0, retry.output + retry.errors);
                equal(JSON.parse(retry.output.trim().split("\n").at(-1)!).result.approved, true, retry.output);
                equal((await read(f.identity, "child")).metadata.definition.status, "ready_for_work");
                ok((await fs.readFile(join(child.path, "context.md"), "utf8")).includes("Reviewed edit"));
                equal((await fs.readdir(planPackageJournalDirectory(f.identity))).length, 0);
                equal(await fs.readFile(editedPath, "utf8"), "Unreviewed requirements\n");
            } finally {
                await f.cleanup();
            }
        });
    }

for (const [boundary, conversationTurn] of [
    ["sequence-cleanup-failure", false],
    ["sequence-receipt-failure", false],
    ["sequence-receipt-failure", true],
    ["sequence-accepted", false],
    ["sequence-accepted", true],
    ["sequence-verifying", false],
] as const) {
    const acceptanceCrash = boundary === "sequence-accepted" || boundary === "sequence-verifying";
    test(`an accepted Sequence ${conversationTurn ? "reply" : "approval"} survives ${boundary}`, async () => {
        const f = await packageFixture();
        try {
            const parent = await create(f.identity, {
                planId: "sequence",
                name: "sequence",
                definition: { classification: "PROJECT", type: "sequence", status: "draft" },
            });
            const child = await create(f.identity, {
                planId: "first",
                name: "sequence/first",
                parentPlanId: parent.metadata.planId,
                definition: {
                    classification: "PLANNED_CHANGE",
                    status: "draft",
                    order: 1,
                    executionAgent: "engineer",
                    collaborationRecommendation: "autonomous",
                },
            });
            const planId = parent.metadata.planId;
            const operationId = crypto.randomUUID();
            const service = new PreparedProjectStore(f.root);
            const { result: snapshot } = await service.execute({ kind: "sequence-snapshot", planId });
            ok("sequenceDocuments" in snapshot);
            const tabs = snapshot.sequenceDocuments;
            const decision = {
                kind: "sequence-decision" as const,
                planId,
                operationId,
                expectedRevision: tabs[0].revision,
                documents: tabs,
                decision: {
                    ...(conversationTurn
                        ? { conversationTurn: true, feedback: "Clarify the rollout." }
                        : { approved: true, approvalAction: "run" as const }),
                    documents: tabs.map(({ planId, plan }) => ({ planId, plan })),
                },
            };
            const interrupted = await driver({
                identity: f.identity,
                command: "sequence",
                planId,
                boundary,
                sequenceDecision: decision,
            });
            equal(
                interrupted.code,
                acceptanceCrash ? 86 : boundary === "sequence-cleanup-failure" ? 0 : 2,
                interrupted.output + interrupted.errors,
            );
            if (boundary === "sequence-receipt-failure")
                ok(interrupted.output.includes("Sequence receipt replace failed"));
            const journal = planPackageJournalDirectory(f.identity);
            const [active] = await fs.readdir(journal);
            ok(active);
            const record = JSON.parse(await fs.readFile(join(journal, active), "utf8"));
            equal(
                record.state,
                boundary === "sequence-verifying" ? "verifying" : acceptanceCrash ? "applying" : "committed",
            );
            equal(record.packageWrites?.length ?? 0, conversationTurn ? 0 : 2);
            const saved = await read(f.identity, child.metadata.planId);
            equal(saved.metadata.definition.status, conversationTurn ? "draft" : "ready_for_work");
            const exactApproval = { planId: child.metadata.planId, revision: packageWorkflowRevision(saved) };

            const receipt = { planId, operationId };
            const { result: before } = await service.execute({ kind: "reconcile", ...receipt });
            equal(
                "status" in before && before.status,
                boundary === "sequence-cleanup-failure" ? "completed" : "pending",
            );
            const resultPath = join(journal, "..", "sequence-review-results", `${operationId}.json`);
            if (boundary === "sequence-receipt-failure" && !conversationTurn) {
                // An older sidecar kept Plan attributes that modern readers project out.
                const legacyResult = JSON.parse(await fs.readFile(resultPath, "utf8"));
                legacyResult.result.planAttrs = parent.metadata.definition;
                await fs.writeFile(resultPath, JSON.stringify(legacyResult));
            }
            const retainedBytes = await fs.readFile(resultPath, "utf8");
            // Retry the exact original request even though the approved child's editor has moved on.
            const edited = join(child.path, "context.md");
            await fs.writeFile(edited, "# Follow-up edits after review\n");
            if (boundary === "sequence-cleanup-failure") {
                const { history } = openProjectPlanStore(f.identity.projectId, { admitted: f.identity });
                await history.list(plans.identity.parse(planId)!);
            }
            if (acceptanceCrash) {
                await renamePlanPackage(f.identity, child.metadata.planId, saved.metadata.revision, "sequence/renamed");
                const currentParent = await read(f.identity, planId);
                if (conversationTurn)
                    await renamePlanPackage(f.identity, planId, currentParent.metadata.revision, "renamed-sequence");
                else
                    await archivePlanPackage(
                        f.identity,
                        planId,
                        currentParent.metadata.revision,
                        "Archived after review",
                    );
            }
            const updatedChild = await read(f.identity, child.metadata.planId);
            const first = await service.execute(decision);
            const second = await service.execute(decision);
            deepEqual(second.result, first.result);
            equal(await fs.readFile(resultPath, "utf8"), retainedBytes);
            equal((await fs.readdir(journal)).length, 0);
            const settled = await read(f.identity, child.metadata.planId);
            equal(settled.metadata.revision, updatedChild.metadata.revision);
            deepEqual(settled.metadata.history, updatedChild.metadata.history);
            equal(settled.metadata.name, acceptanceCrash ? "sequence/renamed" : saved.metadata.name);
            const { result } = await service.execute({ kind: "read-sequence-result", ...receipt });
            ok("sequenceResult" in result);
            equal(result.sequenceResult.approved, !conversationTurn);
            if (conversationTurn) {
                equal(result.sequenceResult.conversationTurn, true);
                equal(result.sequenceResult.feedback, "Clarify the rollout.");
            } else {
                deepEqual(result.sequenceResult.workflowOutcome?.approval, exactApproval);
            }
            equal(await fs.readFile(join(settled.path, "context.md"), "utf8"), "# Follow-up edits after review\n");
        } finally {
            await f.cleanup();
        }
    });
}

async function createReplaySequence(identity: Awaited<ReturnType<typeof packageFixture>>["identity"]) {
    const parent = await create(identity, {
        planId: "sequence",
        name: "sequence",
        definition: { classification: "PROJECT", type: "sequence", status: "draft" },
    });
    const child = await create(identity, {
        planId: "first",
        name: "sequence/first",
        parentPlanId: parent.metadata.planId,
        definition: {
            classification: "PLANNED_CHANGE",
            status: "draft",
            order: 1,
            executionAgent: "engineer",
            collaborationRecommendation: "autonomous",
        },
    });
    return { parent, child };
}

for (const live of [false, true]) {
    test(`local accepted Sequence replays through ${live ? "live receipt lookup" : "the lifecycle decision"}`, async () => {
        const f = await packageFixture();
        try {
            const { parent, child } = await createReplaySequence(f.identity);
            const sessionId = "accepted-sequence-replay";
            const documents = await prepareSequenceReviewPresentation(f.root, parent.metadata.name);
            const displayed = await prepareSequenceReviewVersion(f.root, parent.metadata.name, documents, sessionId);
            const version = serializePlanReviewVersion(displayed);
            ok(version);
            const decision = {
                approved: true,
                approvalAction: "run" as const,
                documents: documents.map(({ plan, planId }) => ({ plan, planId })),
            };
            const interrupted = await driver({
                identity: f.identity,
                command: "sequence",
                planId: parent.metadata.planId,
                boundary: "sequence-accepted",
                localSequenceReview: { version, decision, sessionId },
            });
            equal(interrupted.code, 86, interrupted.output + interrupted.errors);
            const accepted = await read(f.identity, child.metadata.planId);
            const expectedApproval = { planId: child.metadata.planId, revision: packageWorkflowRevision(accepted) };
            await renamePlanPackage(f.identity, child.metadata.planId, accepted.metadata.revision, "sequence/renamed");
            const currentParent = await read(f.identity, parent.metadata.planId);
            await archivePlanPackage(
                f.identity,
                parent.metadata.planId,
                currentParent.metadata.revision,
                "Archived after review",
            );

            const restored = restorePlanReviewVersion(version, sessionId);
            ok(restored);
            const reference = getPlanReviewOperationReference(restored);
            ok(reference);
            if (live) {
                const recovered = await recoverPlanReviewResult(f.root, reference, decision, { original: restored });
                equal(recovered?.approved, true);
                ok(recovered?.revision);
                const receiptOnly = await recoverPlanReviewResult(f.root, reference, decision);
                equal(receiptOnly?.revision, recovered.revision);
            }
            const recovered = await applySequencePlanReviewForWorkflow(f.root, restored, decision);
            equal(recovered.approved, true);
            deepEqual(recovered.sequence?.approval, expectedApproval);
            equal((await read(f.identity, child.metadata.planId)).metadata.name, "sequence/renamed");
            equal((await fs.readdir(planPackageJournalDirectory(f.identity))).length, 0);
        } finally {
            await f.cleanup();
        }
    });
}

for (const boundary of ["sequence-before-acceptance", "sequence-accepted"] as const) {
    test(`the Plan owner recovers a managed Sequence decision only after acceptance at ${boundary}`, async () => {
        const fixture = await packageFixture();
        try {
            const { parent, child } = await createReplaySequence(fixture.identity);
            const planId = parent.metadata.planId;
            const operationId = crypto.randomUUID();
            const owner = new PreparedProjectStore(fixture.root);
            const { result } = await owner.execute({ kind: "sequence-snapshot", planId });
            ok("sequenceDocuments" in result);
            const documents = result.sequenceDocuments;
            const decision = {
                approved: true,
                approvalAction: "run" as const,
                documents: documents.map(({ planId, plan }) => ({ planId, plan })),
            };
            const interrupted = await driver({
                identity: fixture.identity,
                command: "sequence",
                planId,
                boundary,
                retainSequenceReviewAnswer: true,
                sequenceDecision: {
                    kind: "sequence-decision",
                    planId,
                    operationId,
                    expectedRevision: documents[0].revision,
                    documents,
                    decision,
                },
            });
            equal(interrupted.code, 86, interrupted.output + interrupted.errors);
            const service = new PreparedProjectStore(fixture.root);
            const request = {
                kind: "resume-review-decision" as const,
                planId,
                reviewOperationId: operationId,
                documentRevision: sequenceReviewDocumentRevision(documents),
                decisionDigest: planReviewAnswerDigest(decision),
            };
            deepEqual((await service.execute({ ...request, kind: "lookup-review-decision" })).result, {
                reviewCommitted: false,
            });
            deepEqual((await service.execute({ ...request, decisionDigest: "f".repeat(64) })).result, {
                reviewCommitted: false,
            });
            const resumed = (await service.execute(request)).result;
            if (boundary === "sequence-before-acceptance") {
                deepEqual(resumed, { reviewCommitted: false });
                return;
            }
            ok("reviewCommitted" in resumed && resumed.answer?.kind === "sequence");
            equal(resumed.answer.result.approvalAction, "run");
            equal(resumed.answer.result.workflowOutcome?.approval?.planId, child.metadata.planId);
            deepEqual((await new PreparedProjectStore(fixture.root).execute(request)).result, resumed);
            equal((await fs.readdir(planPackageJournalDirectory(fixture.identity))).length, 0);
        } finally {
            await fixture.cleanup();
        }
    });
}

for (const [childProof, historyFirst, replaceFails] of [
    [true, false, false],
    [false, false, false],
    [true, true, false],
    [true, false, true],
    [true, true, true],
] as const) {
    const ordering = historyFirst ? "history-first" : "direct";
    const expected = childProof ? "uses the journaled child proof" : "leaves handoff absent without child proof";
    const replacement = replaceFails ? " after receipt replacement fails" : "";
    test(`${ordering} managed replay of a legacy accepted Sequence ${expected}${replacement}`, async () => {
        const f = await packageFixture();
        try {
            const { parent, child } = await createReplaySequence(f.identity);
            const planId = parent.metadata.planId;
            const operationId = crypto.randomUUID();
            const service = new PreparedProjectStore(f.root);
            const { result: snapshot } = await service.execute({ kind: "sequence-snapshot", planId });
            ok("sequenceDocuments" in snapshot);
            const tabs = snapshot.sequenceDocuments;
            const command = {
                kind: "sequence-decision" as const,
                planId,
                operationId,
                expectedRevision: tabs[0].revision,
                documents: tabs,
                decision: {
                    approved: true,
                    approvalAction: "run" as const,
                    documents: tabs.map(({ planId, plan }) => ({ planId, plan })),
                },
            };
            const interrupted = await driver({
                identity: f.identity,
                command: "sequence",
                planId,
                boundary: "sequence-accepted",
                sequenceDecision: command,
                retainSequenceReviewAnswer: true,
            });
            equal(interrupted.code, 86, interrupted.output + interrupted.errors);
            const journal = planPackageJournalDirectory(f.identity);
            const resultPath = join(journal, "..", "sequence-review-results", `${operationId}.json`);
            const receiptPath = join(journal, "..", "operations", `${operationId}.json`);
            const retained = JSON.parse(await fs.readFile(resultPath, "utf8"));
            delete retained.result.workflowOutcome.approval;
            const text = `${JSON.stringify(retained, null, 2)}\n`;
            const receipt = JSON.parse(await fs.readFile(receiptPath, "utf8"));
            ok(receipt.reviewResultDigest);
            receipt.reviewResultDigest = operationHash(text);
            await fs.writeFile(resultPath, text);
            await fs.writeFile(receiptPath, JSON.stringify(receipt));
            if (!childProof) {
                const [file] = await fs.readdir(journal);
                const path = join(journal, file);
                const record = JSON.parse(await fs.readFile(path, "utf8"));
                record.completedEffects.at(-2).proof.plans[1].afterRevision = "unavailable";
                await fs.writeFile(path, JSON.stringify(record));
            }
            const accepted = await read(f.identity, child.metadata.planId);
            await renamePlanPackage(f.identity, child.metadata.planId, accepted.metadata.revision, "sequence/renamed");
            await rejects(
                service.execute({ ...command, decision: { ...command.decision, feedback: "Different request." } }),
                /different request/,
            );
            if (replaceFails) {
                const interruptedReceipt = await driver({
                    identity: f.identity,
                    command: historyFirst ? "history" : "sequence",
                    planId,
                    operationId,
                    boundary: "sequence-receipt-failure",
                    ...(historyFirst ? {} : { sequenceDecision: command, retainSequenceReviewAnswer: true }),
                });
                equal(interruptedReceipt.code, 2, interruptedReceipt.output + interruptedReceipt.errors);
                ok(interruptedReceipt.output.includes("Sequence receipt replace failed"));
                const pending = JSON.parse(await fs.readFile(receiptPath, "utf8"));
                const enriched = await fs.readFile(resultPath, "utf8");
                equal(pending.outcome.status, "pending");
                equal(pending.reviewResultDigest, operationHash(text));
                ok(pending.reviewResultDigest !== operationHash(enriched));
                deepEqual(JSON.parse(enriched).result.workflowOutcome.approval, {
                    planId: child.metadata.planId,
                    revision: packageWorkflowRevision(accepted),
                });
            }
            if (historyFirst) {
                const { history } = openProjectPlanStore(f.identity.projectId, { admitted: f.identity });
                await history.list(plans.identity.parse(planId)!);
                const answer = await service.execute({
                    kind: "lookup-review-decision",
                    planId,
                    reviewOperationId: operationId,
                    documentRevision: sequenceReviewDocumentRevision(tabs),
                    decisionDigest: planReviewAnswerDigest(command.decision),
                });
                deepEqual(answer.result, { reviewCommitted: true });
            }
            const settled = await service.execute(command, { retainReviewAnswer: true });
            ok("status" in settled.result && settled.result.status === "completed");
            const { result } = await service.execute({ kind: "read-sequence-result", planId, operationId });
            ok("sequenceResult" in result);
            equal(result.sequenceResult.approved, true);
            deepEqual(
                result.sequenceResult.workflowOutcome?.approval,
                childProof ? { planId: child.metadata.planId, revision: packageWorkflowRevision(accepted) } : undefined,
            );
            const finalReceipt = JSON.parse(await fs.readFile(receiptPath, "utf8"));
            equal(finalReceipt.reviewResultDigest, operationHash(await fs.readFile(resultPath, "utf8")));
            equal((await fs.readdir(journal)).length, 0);
        } finally {
            await f.cleanup();
        }
    });
}

for (const [boundary, candidates] of [
    ["sequence-prepared", 0],
    ["sequence-applying", 0],
    ["sequence-first-milestone", 1],
    ["sequence-before-acceptance", 3],
    ["sequence-accepted", 3],
    ["sequence-committed", 3],
] as const) {
    test(`project history settles Sequence approval interrupted at ${boundary}`, async () => {
        const f = await packageFixture();
        try {
            const parent = await create(f.identity, {
                planId: "sequence",
                name: "sequence",
                definition: { classification: "PROJECT", type: "sequence", status: "draft" },
            });
            const children = await Promise.all(
                ["first", "second"].map((planId, index) =>
                    create(f.identity, {
                        planId,
                        name: `sequence/${planId}`,
                        parentPlanId: parent.metadata.planId,
                        definition: {
                            classification: "PLANNED_CHANGE",
                            status: "draft",
                            order: index + 1,
                            executionAgent: "engineer",
                            collaborationRecommendation: "autonomous",
                        },
                    }),
                ),
            );
            const members = [parent, ...children];
            const unrelated = await create(f.identity, { planId: "unrelated", name: "unrelated" });
            const legacyRun = boundary === "sequence-committed";
            const accepted = boundary === "sequence-accepted" || legacyRun;
            const operationId = accepted ? crypto.randomUUID() : undefined;
            const interrupted = await driver({
                identity: f.identity,
                command: "sequence",
                planId: parent.metadata.planId,
                boundary,
                operationId,
            });
            equal(interrupted.code, 86, interrupted.output + interrupted.errors);
            const journal = planPackageJournalDirectory(f.identity);
            const activeJournals = async () => (await fs.readdir(journal)).filter((entry) => entry.endsWith(".json"));
            const active = await activeJournals();
            equal(active.length, 1);
            const record = JSON.parse(await fs.readFile(join(journal, active[0]), "utf8"));
            equal(record.packageWrites?.length ?? 0, candidates);
            const partial = await Promise.all(members.map((plan) => read(f.identity, plan.metadata.planId)));
            const provisional = partial.filter((plan) => plan.metadata.history?.length);
            equal(provisional.length, candidates);
            const { history } = openProjectPlanStore(f.identity.projectId, { admitted: f.identity });
            const unrelatedId = plans.identity.parse(unrelated.metadata.planId)!;
            const beforeUnrelatedRead = await tree(join(journal, ".."));
            deepEqual((await history.list(unrelatedId)).milestones, []);
            deepEqual(await tree(join(journal, "..")), beforeUnrelatedRead);
            if (operationId) {
                const service = new PreparedProjectStore(f.root);
                const receipt = { kind: "reconcile" as const, planId: parent.metadata.planId, operationId };
                const before = (await service.execute(receipt)).result;
                equal("status" in before && before.status, "pending");
                const firstReady = {
                    planId: children[0].metadata.planId,
                    revision: packageWorkflowRevision(partial[1]),
                };
                const childContext = join(children[0].path, "context.md");
                const newerBody = "# New first-child draft after the committed review\n";
                if (legacyRun) {
                    equal(record.state, "committed");
                    const resultPath = join(journal, "..", "sequence-review-results", `${operationId}.json`);
                    const legacy = JSON.parse(await fs.readFile(resultPath, "utf8"));
                    deepEqual(legacy.result.workflowOutcome.approval, firstReady);
                    delete legacy.result.workflowOutcome.approval;
                    await fs.writeFile(resultPath, JSON.stringify(legacy));
                    await fs.writeFile(childContext, newerBody);
                    ok(packageWorkflowRevision(await read(f.identity, firstReady.planId)) !== firstReady.revision);
                }
                const [approved] = provisional;
                const approvedId = plans.identity.parse(approved.metadata.planId)!;
                deepEqual(await history.read(approvedId, approved.metadata.history![0].version), documents);
                const after = (await service.execute(receipt)).result;
                equal("status" in after && after.status, "completed");
                const retained = (await service.execute({ ...receipt, kind: "read-sequence-result" })).result;
                equal("sequenceResult" in retained && retained.sequenceResult.approved, true);
                if (legacyRun) {
                    ok("sequenceResult" in retained);
                    deepEqual(retained.sequenceResult.workflowOutcome?.approval, firstReady);
                    equal(await fs.readFile(childContext, "utf8"), newerBody);
                }
            } else {
                const edited = join(parent.path, "context.md");
                await fs.writeFile(edited, "# An editor kept working\n");
                const firstChildId = plans.identity.parse(children[0].metadata.planId)!;
                deepEqual((await history.list(firstChildId)).milestones, []);
                equal((await activeJournals()).length, 0);
                for (const plan of provisional) {
                    const planId = plans.identity.parse(plan.metadata.planId)!;
                    await rejects(history.read(planId, plan.metadata.history![0].version), /version is unavailable/);
                }
                equal(await fs.readFile(edited, "utf8"), "# An editor kept working\n");
            }
            equal((await activeJournals()).length, 0);

            const packageState = await tree(join(journal, ".."));
            const listed = await Promise.all(
                members.map((plan) => history.list(plans.identity.parse(plan.metadata.planId)!)),
            );
            for (const [index, plan] of members.entries()) {
                const planId = plans.identity.parse(plan.metadata.planId)!;
                const current = await read(f.identity, planId);
                equal(current.metadata.definition.status, accepted ? "ready_for_work" : "draft");
                if (!candidates) equal(current.metadata.revision, plan.metadata.revision);
                deepEqual(listed[index].milestones, accepted ? partial[index].metadata.history : []);
                deepEqual(await history.list(planId), listed[index]);
                if (accepted) {
                    const milestone = listed[index].milestones[0];
                    equal(milestone.milestone, "approved");
                    ok((await history.read(planId, milestone.version))["context.md"]);
                }
            }
            deepEqual(await tree(join(journal, "..")), packageState);
            deepEqual(await read(f.identity, unrelatedId), unrelated);
        } finally {
            await f.cleanup();
        }
    });
}
