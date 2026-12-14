import {
    listPlanReviewInputBundles,
    withLegacySequenceApproval,
    withMissingSequenceOperationRecords,
    withUnavailableSequenceApprovalAuthority,
} from "@runwield/plans/testing/retained-review";
import { checkoutPlanReview } from "@runwield/plans/checkout-plan-review";
import { checkoutPlanUpdates } from "@runwield/plans/checkout-plan-updates";
import { checkoutPlanDocuments } from "@runwield/plans/checkout-plan-documents";
import { ok as assert, deepStrictEqual as equal, rejects } from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { projects } from "@runwield/projects";
import { plans } from "@runwield/plans";
import { dirname, join } from "node:path";
import { getWorktreeRegistryPath } from "@runwield/project-runtime/test-fixtures";
import { getPlanRevisionForText } from "@runwield/plans/format";
import { test } from "node:test";

import { createPlanReviewSubmission } from "@runwield/plans/retained-plan-review";
import { checkoutPlanAccess } from "@runwield/plans/checkout-access";
import type { ReviewDecision } from "@runwield/browser-review/routes/api/review-handlers";
import { readReviewPagePayload } from "../../../../test-support/browser-review/scripted-review-browser.ts";
import { NO_OPEN_BROWSER_PORT } from "@runwield/resources/browser";
import { openCheckoutWorkflow } from "@runwield/workflow/checkout";
import {
    create,
    packageFixture,
    read,
} from "../../../../test-support/integration/plans/testing/plan-package-fixture.ts";
import { git } from "../../../../test-support/git-test-fixture.ts";
import { setExactProjectCustomSetting } from "@runwield/pi-ai/settings";

import { seedPlan, seedPlanController } from "../../../../test-support/integration/plans/testing/plan-state-fixture.ts";
import { withRetainedPlanFixture } from "../../../../test-support/integration/plans/testing/retained-plan-fixture.ts";
import { EVIDENCE, readRecordBytes, runOperation, spawnAttachedCli, withProject } from "./attached-test-fixture.ts";
import { applyAttachedReviewDecision, openAttachedReviewRound } from "@runwield/connect";
import { approveSemantic, prepareIndexRuntime } from "./delivery-test-fixture.ts";
import type {
    AttachedJsonObject,
    AttachedLifecycleOperationName,
    AttachedWorkflowView,
} from "@runwield/workflow/attached-operations";
import {
    loadAttachedWorkflowRecord,
    locateAttachedWorkflows,
    writeAttachedWorkflowRecord,
} from "@runwield/workflow/attached-record-store";
import { ensureReviewHosted, stopHostedAttachedReviews } from "./review-host.ts";

async function nonGitProject() {
    const root = await mkdtemp(join(tmpdir(), "attached-sequence-consent-"));
    const opened = await projects.checkout.admit(root);
    assert(opened.kind === "existing");
    return { root, identity: opened.identity, cleanup: () => rm(root, { recursive: true, force: true }) };
}

async function sequenceFixture(nonGit = false) {
    const fixture = await (nonGit ? nonGitProject() : packageFixture());
    const { root, identity } = fixture;
    await create(identity, {
        planId: "family",
        name: "family",
        definition: { classification: "PROJECT", type: "sequence", status: "draft" },
    });
    for (const [name, order] of [
        ["a-later", 2],
        ["z-first", 1],
    ] as const) {
        await create(identity, {
            planId: name,
            name,
            parentPlanId: "family",
            controller: { humanReviewMode: "none" },
            definition: {
                classification: "PLANNED_CHANGE",
                workKind: "FEATURE",
                status: "draft",
                order,
                targetBranch: "main",
                executionAgent: "engineer",
                collaborationRecommendation: "autonomous",
            },
        });
    }
    const openOperation = (operationId: string, planId = "family") =>
        runOperation("open_sequence_review", root, { operationId, payload: { planId }, evidence: EVIDENCE });
    const open = async (operationId: string) => {
        const result = await openOperation(operationId);
        assert(result.ok, JSON.stringify(result));
        const opened = await openAttachedReviewRound(root, result.workflow.workflowId);
        assert(opened.kind === "opened", JSON.stringify(opened));
        assert(opened.basis.sequenceDocuments);
        return {
            workflow: result.workflow,
            basis: opened.basis,
            documents: opened.basis.sequenceDocuments.map(({ planId, plan }) => ({ planId, plan })),
        };
    };
    const call = (
        operation: AttachedLifecycleOperationName,
        workflow: AttachedWorkflowView,
        payload: AttachedJsonObject = {},
    ) =>
        runOperation(operation, root, {
            workflowId: workflow.workflowId,
            expectedRevision: workflow.revision,
            evidence: EVIDENCE,
            operationId: crypto.randomUUID(),
            payload,
        });
    return { ...fixture, open, openOperation, call };
}

async function approveSequenceInBrowser(fixture: Awaited<ReturnType<typeof sequenceFixture>>) {
    const opened = await fixture.openOperation("browser-approve-and-run");
    assert(opened.ok, JSON.stringify(opened));
    try {
        const review = await ensureReviewHosted(fixture.root, opened.workflow, NO_OPEN_BROWSER_PORT);
        assert(review);
        const url = new URL(review.url);
        const page = await readReviewPagePayload(url);
        assert(page.sequenceDocuments && page.documentRevision && page.reviewRevision !== undefined);
        equal(
            page.sequenceDocuments.map(({ planId }) => planId),
            ["family", "z-first", "a-later"],
        );
        const decision = await fetch(new URL(`/api/review/decision${url.search}`, url), {
            method: "POST",
            body: JSON.stringify({
                documentRevision: page.documentRevision,
                reviewRevision: page.reviewRevision,
                approvalAction: "run",
                documents: page.sequenceDocuments.map(({ planId, plan }) => ({
                    planId,
                    plan: planId === "z-first" ? `${plan}\nReviewed browser edit.\n` : plan,
                })),
            }),
        });
        equal(decision.status, 200, await decision.text());
    } finally {
        await stopHostedAttachedReviews();
    }
    const restored = await runOperation("status", fixture.root, { workflowId: opened.workflow.workflowId });
    assert(restored.ok && restored.workflow.nextAction.kind === "plan_ready", JSON.stringify(restored));
    return restored.workflow;
}

test("open_sequence_review pins one ordered family and retries the same workflow without planning", async () => {
    const fixture = await sequenceFixture();
    try {
        const { workflow, basis, documents } = await fixture.open("open-family");
        equal(
            documents.map(({ planId }) => planId),
            ["family", "z-first", "a-later"],
        );
        equal(workflow.sequence, { parent: { planName: "family", planId: "family" } });
        equal(workflow.nextAction.kind, "review");
        const before = await readRecordBytes(fixture.root, workflow.workflowId);
        const retry = await fixture.openOperation("open-family");
        assert(retry.ok);
        equal(retry.workflow, workflow);
        const conflict = await fixture.openOperation("open-family", "a-later");
        assert(!conflict.ok);
        equal(conflict.rejection.code, "revision_conflict");
        const notSequence = await fixture.openOperation("not-sequence", "a-later");
        assert(!notSequence.ok);
        const status = await runOperation("status", fixture.root, {
            workflowId: workflow.workflowId,
            inspectOnly: true,
        });
        assert(status.ok);
        equal(status.workflow.review?.actionId, basis.review.actionId);
        equal(await readRecordBytes(fixture.root, workflow.workflowId), before);
    } finally {
        await fixture.cleanup();
    }
});

test("grouped chat keeps the same review and final feedback persists child edits and comments", async () => {
    const fixture = await sequenceFixture();
    try {
        const { root } = fixture;
        const { workflow, basis, documents } = await fixture.open("feedback-family");
        equal(
            await applyAttachedReviewDecision(root, workflow.workflowId, basis, {
                conversationTurn: true,
                feedback: "Check the dependencies?",
                documents,
            }),
            { kind: "chat" },
        );
        const waiting = await runOperation("status", root, { workflowId: workflow.workflowId });
        assert(waiting.ok && waiting.workflow.nextAction.kind === "review" && waiting.workflow.nextAction.chat);
        const reply = await fixture.call("review_reply", waiting.workflow, {
            turnId: waiting.workflow.nextAction.chat.turnId,
            text: "The first child will provide a dependency.",
            change: { summary: "Clarify dependency" },
        });
        assert(reply.ok && reply.workflow.nextAction.kind === "review");
        equal(reply.workflow.review?.actionId, basis.review.actionId);
        equal(reply.workflow.review?.chat?.turns[0].reply, "The first child will provide a dependency.");
        const feedback = await applyAttachedReviewDecision(root, workflow.workflowId, basis, {
            approved: false,
            documents: documents.map((doc) =>
                doc.planId === "a-later"
                    ? { ...doc, plan: `${doc.plan}\nClarify the dependency.\n`, feedback: "Describe the input." }
                    : doc,
            ),
        });
        assert(feedback.kind === "feedback" && feedback.feedback?.includes("Describe the input."));
        assert((await checkoutPlanDocuments.open(root).load("a-later"))?.body.includes("Clarify the dependency."));
        const status = await runOperation("status", root, { workflowId: workflow.workflowId });
        assert(status.ok && status.workflow.nextAction.kind === "return_to_host");
        equal(status.workflow.review?.chat, undefined);
    } finally {
        await fixture.cleanup();
    }
});

test("Later saves the whole Sequence, while a child edit invalidates a stale grouped approval", async () => {
    const fixture = await sequenceFixture();
    try {
        const { root } = fixture;
        const { workflow, basis, documents } = await fixture.open("later-family");
        await applyAttachedReviewDecision(root, workflow.workflowId, basis, {
            approved: true,
            approvalAction: "later",
            documents,
        });
        const saved = await runOperation("status", root, { workflowId: workflow.workflowId });
        assert(saved.ok && saved.workflow.nextAction.kind === "plan_saved");
        assert(!(await fixture.call("start_execution", saved.workflow)).ok);
        for (const name of ["family", "z-first", "a-later"]) {
            const plan = await read(fixture.identity, name);
            equal(plan.metadata.definition.status, "ready_for_work");
            equal(plan.metadata.workflow?.attempt, undefined);
        }
        const reopened = await fixture.open("review-again");
        await checkoutPlanAccess.withWorkflow(root, "a-later", () =>
            checkoutPlanUpdates.savePackageDocument(
                "a-later",
                "context.md",
                reopened.basis.sequenceDocuments![2].revision,
                "# A different saved child\n",
            ),
        );
        await rejects(
            applyAttachedReviewDecision(root, reopened.workflow.workflowId, reopened.basis, {
                approved: true,
                approvalAction: "run",
                documents: reopened.documents,
            }),
            /changed|stale/i,
        );
        const status = await runOperation("status", root, { workflowId: reopened.workflow.workflowId });
        assert(status.ok && status.workflow.nextAction.kind === "review");
        equal((await read(fixture.identity, "z-first")).metadata.workflow?.attempt, undefined);
    } finally {
        await fixture.cleanup();
    }
});

test("browser Approve & Run binds execution to the edited first child and leaves the sibling ready", async () => {
    const fixture = await sequenceFixture();
    try {
        const { root, identity } = fixture;
        const siblingBeforeReview = await read(identity, "a-later");
        const ready = await approveSequenceInBrowser(fixture);
        equal(ready.sequence?.parent, { planId: "family", planName: "family" });
        equal(ready.plan, { planId: "z-first", planName: "z-first" });
        equal(ready.execution, null);

        const record = await loadAttachedWorkflowRecord(locateAttachedWorkflows(root), ready.workflowId);
        assert(record.status === "found" && record.record.review?.approvalOperationId);
        const planId = plans.identity.parse(ready.sequence?.parent.planId);
        assert(planId);
        const approval = { planId, operationId: record.record.review.approvalOperationId };
        const originalRound = await readRecordBytes(root, ready.workflowId);
        await withLegacySequenceApproval(identity, approval, "unsigned", async () => {
            const status = await runOperation("status", root, { workflowId: ready.workflowId });
            assert(!status.ok && status.rejection.code === "workflow_busy", JSON.stringify(status));
            const started = await fixture.call("start_execution", ready);
            assert(!started.ok && started.rejection.code === "workflow_busy", JSON.stringify(started));
            equal(await readRecordBytes(root, ready.workflowId), originalRound);
            equal((await read(identity, "z-first")).metadata.workflow?.attempt, undefined);
        });
        const current = await checkoutPlanDocuments.open(root).load("z-first");
        assert(current && current.body.includes("Reviewed browser edit."));
        equal(record.record.review.approvalRevision, current.revision);
        const approvedSibling = await read(identity, "a-later");
        equal(approvedSibling.metadata.definition.status, "ready_for_work");
        equal(approvedSibling.metadata.workflow?.attempt, undefined);
        equal(approvedSibling.documents, siblingBeforeReview.documents);

        for (const planName of ["family", "z-first", "a-later"]) {
            const member = await checkoutPlanDocuments.open(root).load(planName);
            assert(member?.attrs.planId);
            await checkoutPlanUpdates.saveDefinition(
                root,
                planName,
                { summary: "Generated summary" },
                {
                    expectedPlanId: member.attrs.planId,
                    expectedRevision: member.revision,
                },
            );
        }
        const refreshed = await checkoutPlanDocuments.open(root).load("z-first");
        assert(refreshed?.revision !== current.revision);
        const refreshedSibling = await read(identity, "a-later");
        const started = await fixture.call("start_execution", ready);
        assert(
            started.ok && started.workflow.nextAction.kind === "implementation" && started.workflow.execution,
            JSON.stringify(started),
        );
        equal(started.workflow.plan, ready.plan);
        equal(started.workflow.execution.packageAttemptId, record.record.review.approvalOperationId);
        equal(started.workflow.execution.planBodyRevision, await getPlanRevisionForText(current.body));
        equal(await read(identity, "a-later"), refreshedSibling);
    } finally {
        await fixture.cleanup();
    }
});

test("browser Approve & Run rejects execution after the authorized child changes", async () => {
    const fixture = await sequenceFixture();
    try {
        const { root, identity } = fixture;
        const ready = await approveSequenceInBrowser(fixture);
        const current = await checkoutPlanDocuments.open(root).load("z-first");
        assert(current);
        const worktrees = await git(root, ["worktree", "list", "--porcelain"]);
        await checkoutPlanAccess.withWorkflow(root, "z-first", () =>
            checkoutPlanUpdates.savePackageDocument(
                "z-first",
                "context.md",
                current.revision,
                "# Edited after approval\n",
            ),
        );
        const edited = await checkoutPlanDocuments.open(root).load("z-first");
        assert(edited?.body.includes("Edited after approval") && edited.revision !== current.revision);
        const started = await fixture.call("start_execution", ready);
        assert(!started.ok, JSON.stringify(started));
        equal(started.rejection.code, "action_superseded");
        const status = await runOperation("status", root, { workflowId: ready.workflowId });
        assert(status.ok && status.workflow.nextAction.kind === "return_to_host", JSON.stringify(status));
        equal(status.workflow.nextAction.reason, "sequence_review_finished");
        assert(status.workflow.nextAction.message?.includes("The approved child changed."));
        equal(status.workflow.execution, null);
        equal(await git(root, ["worktree", "list", "--porcelain"]), worktrees);
        equal((await read(identity, "z-first")).metadata.workflow?.attempt, undefined);
        equal((await read(identity, "a-later")).metadata.workflow?.attempt, undefined);
    } finally {
        await fixture.cleanup();
    }
});

test("Attached start_execution rechecks a sibling edited after the ready handoff", async () => {
    const fixture = await sequenceFixture();
    try {
        const { root, identity } = fixture;
        const ready = await approveSequenceInBrowser(fixture);
        const sibling = await checkoutPlanDocuments.open(root).load("a-later");
        assert(sibling);
        await checkoutPlanAccess.withWorkflow(root, "a-later", () =>
            checkoutPlanUpdates.savePackageDocument(
                "a-later",
                "context.md",
                sibling.revision,
                "# Later sibling edit\n",
            ),
        );
        const started = await fixture.call("start_execution", ready);
        assert(!started.ok, JSON.stringify(started));
        equal(started.rejection.code, "action_superseded");
        const edited = await checkoutPlanDocuments.open(root).load("a-later");
        equal(edited?.body.trim(), "# Later sibling edit");
        equal((await read(identity, "z-first")).metadata.workflow?.attempt, undefined);
    } finally {
        await fixture.cleanup();
    }
});

test("Attached rechecks the Sequence family when non-Git consent arrives", async () => {
    const fixture = await sequenceFixture(true);
    try {
        const { root, identity } = fixture;
        const ready = await approveSequenceInBrowser(fixture);
        const question = await fixture.call("start_execution", ready);
        assert(question.ok && question.workflow.nextAction.kind === "consent", JSON.stringify(question));
        const sibling = await checkoutPlanDocuments.open(root).load("a-later");
        assert(sibling);
        await checkoutPlanUpdates.saveDefinition(
            root,
            "a-later",
            { collaborationRecommendation: "pair" },
            {
                expectedPlanId: sibling.attrs.planId,
                expectedRevision: sibling.revision,
            },
        );
        const started = await fixture.call("start_execution", question.workflow, {
            actionId: question.workflow.nextAction.actionId,
            consent: "proceed",
        });
        assert(!started.ok, JSON.stringify(started));
        equal(started.rejection.code, "action_superseded");
        equal((await read(identity, "z-first")).metadata.workflow?.attempt, undefined);
    } finally {
        await fixture.cleanup();
    }
});

test("browser Approve & Run cannot adopt a child attempt started separately in Core", async () => {
    const fixture = await sequenceFixture();
    try {
        const { root, identity } = fixture;
        const ready = await approveSequenceInBrowser(fixture);
        const record = await loadAttachedWorkflowRecord(locateAttachedWorkflows(root), ready.workflowId);
        assert(record.status === "found" && record.record.review?.approvalOperationId);

        const core = await openCheckoutWorkflow({ cwd: root, planId: "z-first", planName: "z-first" });
        const { state: foreign } = await core.startOrResume({ executionCheckout: root });
        assert(foreign.packageAttemptId && foreign.packageAttemptId !== record.record.review.approvalOperationId);
        const worktrees = await git(root, ["worktree", "list", "--porcelain"]);

        const started = await fixture.call("start_execution", ready);
        assert(!started.ok, JSON.stringify(started));
        const status = await runOperation("status", root, { workflowId: ready.workflowId });
        assert(status.ok, JSON.stringify(status));
        equal(status.workflow.execution, null);
        equal(await git(root, ["worktree", "list", "--porcelain"]), worktrees);
        equal((await read(identity, "z-first")).metadata.workflow?.attempt?.attemptId, foreign.packageAttemptId);
        equal((await read(identity, "a-later")).metadata.workflow?.attempt, undefined);
    } finally {
        await fixture.cleanup();
    }
});

test("retained Sequence approval recovery distinguishes controller bookkeeping from changed approval evidence", async () => {
    await withProject((root) =>
        withRetainedPlanFixture(root, async () => {
            await seedPlan(root, "family", "# Saved family\n", {
                planId: "family",
                classification: "PROJECT",
                type: "sequence",
                status: "draft",
            });
            await seedPlan(root, "family/first", "# Saved first step\n", {
                planId: "first-step",
                classification: "PLANNED_CHANGE",
                workKind: "FEATURE",
                status: "draft",
                parentPlan: "family",
                order: 1,
                executionAgent: "engineer",
                collaborationRecommendation: "autonomous",
            });
            const identity = { planId: "first-step", planName: "family/first" };
            const location = locateAttachedWorkflows(root);
            for (const changed of [false, true]) {
                const opened = await runOperation("open_sequence_review", root, {
                    operationId: changed ? "controller-authority-changed" : "controller-bookkeeping-changed",
                    evidence: EVIDENCE,
                    payload: { planId: "family" },
                });
                assert(opened.ok, JSON.stringify(opened));
                const workflowId = opened.workflow.workflowId;
                const review = await openAttachedReviewRound(root, workflowId);
                assert(review.kind === "opened" && review.basis.sequenceDocuments);
                const decision: ReviewDecision = {
                    approved: true,
                    approvalAction: "run",
                    documents: review.basis.sequenceDocuments.map(({ planId, plan }) => ({ planId, plan })),
                };
                const submission = createPlanReviewSubmission(review.basis.displayedVersion, decision);
                const record = await loadAttachedWorkflowRecord(location, workflowId);
                assert(submission && record.status === "found" && record.record.review);
                const saved = await writeAttachedWorkflowRecord(
                    location,
                    {
                        ...record.record,
                        review: { ...record.record.review, submission },
                    },
                    record.record.revision,
                );
                equal(saved.status, "written");
                const accepted = await checkoutPlanReview.accept(
                    root,
                    review.basis.displayedVersion,
                    decision,
                    submission,
                );
                assert(
                    accepted.approved && accepted.sequence?.approval && accepted.sequence.planAttrs,
                    JSON.stringify(accepted),
                );
                const before = await checkoutPlanDocuments.open(root).load(identity.planName);
                assert(before);
                const syncAt = "2026-12-02T10:00:00.000Z";
                await seedPlanController(
                    root,
                    identity,
                    changed ? { collaborationRevision: 42 } : { collaborationSyncedAt: syncAt },
                );
                const after = await checkoutPlanDocuments.open(root).load(identity.planName);
                assert(after && after.controllerRevision !== before.controllerRevision);
                equal(after.revision, accepted.sequence.approval.revision);
                equal(after.attrs.status, "ready_for_work");
                if (changed) equal(after.attrs.collaborationRevision, 42);
                else equal(after.attrs.collaborationSyncedAt, syncAt);
                const recovered = await runOperation("status", root, { workflowId });
                assert(recovered.ok, JSON.stringify(recovered));
                equal(recovered.workflow.nextAction.kind, changed ? "plan_saved" : "plan_ready");
                equal(recovered.workflow.plan?.planId, changed ? "family" : identity.planId);
                equal(recovered.workflow.execution, null);
            }
        }),
    );
});

test("a recovered Sequence approval delivers only the authorized child and reports its next eligible sibling", async () => {
    const fixture = await sequenceFixture();
    try {
        const { root } = fixture;
        setExactProjectCustomSetting("verification_command", "true", root);
        await git(root, ["add", ".wld/settings.json"]);
        await git(root, ["commit", "-m", "Set Sequence verification command"]);
        const { workflow, basis, documents } = await fixture.open("run-family");
        const decision: ReviewDecision = { approved: true, approvalAction: "run", documents };
        const submission = createPlanReviewSubmission(basis.displayedVersion, decision);
        assert(submission);
        const location = locateAttachedWorkflows(root);
        const loaded = await loadAttachedWorkflowRecord(location, workflow.workflowId);
        assert(loaded.status === "found" && loaded.record.review);
        // Preserve the checkpoint a browser decision writes before asking Plans to commit.
        equal(
            (
                await writeAttachedWorkflowRecord(
                    location,
                    {
                        ...loaded.record,
                        review: { ...loaded.record.review, submission },
                    },
                    loaded.record.revision,
                )
            ).status,
            "written",
        );
        const accepted = await checkoutPlanAccess.withWorkflow(root, "family", () =>
            checkoutPlanReview.accept(root, basis.displayedVersion, decision, submission),
        );
        assert(accepted.approved, JSON.stringify(accepted));
        const before = await readRecordBytes(root, workflow.workflowId);
        const passive = await runOperation("status", root, { workflowId: workflow.workflowId, inspectOnly: true });
        assert(passive.ok && passive.workflow.nextAction.kind === "review");
        equal(await readRecordBytes(root, workflow.workflowId), before);
        const registryPath = getWorktreeRegistryPath(root);
        const originalRegistry = await readFile(registryPath).catch((error: NodeJS.ErrnoException) => {
            if (error.code === "ENOENT") return undefined;
            throw error;
        });
        await mkdir(dirname(registryPath), { recursive: true });
        await writeFile(registryPath, "interrupted registry read");
        try {
            const blocked = await runOperation("status", root, { workflowId: workflow.workflowId });
            assert(!blocked.ok && blocked.rejection.code === "workflow_busy", JSON.stringify(blocked));
            equal(await readRecordBytes(root, workflow.workflowId), before);
        } finally {
            if (originalRegistry) await writeFile(registryPath, originalRegistry);
            else await rm(registryPath);
        }
        for (const fault of ["directory", "missing"] as const) {
            await withUnavailableSequenceApprovalAuthority(fixture.identity, submission.planId, fault, async () => {
                const blocked = await runOperation("status", root, { workflowId: workflow.workflowId });
                assert(!blocked.ok && blocked.rejection.code === "workflow_busy", JSON.stringify(blocked));
                equal(await readRecordBytes(root, workflow.workflowId), before);
                equal((await read(fixture.identity, "z-first")).metadata.workflow?.attempt, undefined);
            });
        }
        for (const record of ["operations", "sequence-review-results"] as const) {
            await withMissingSequenceOperationRecords(fixture.identity, submission.operationId, [record], async () => {
                const status = await runOperation("status", root, { workflowId: workflow.workflowId });
                assert(!status.ok && status.rejection.code === "workflow_busy", JSON.stringify(status));
                equal(await readRecordBytes(root, workflow.workflowId), before);
                equal((await read(fixture.identity, "z-first")).metadata.workflow?.attempt, undefined);
            });
        }
        const bundles = await listPlanReviewInputBundles(fixture.identity);
        const { result: restored } = await spawnAttachedCli("status", root, { workflowId: workflow.workflowId });
        assert(restored.ok && restored.workflow.nextAction.kind === "plan_ready", JSON.stringify(restored));
        for (let poll = 0; poll < 2; poll++) {
            const status = await runOperation("status", root, { workflowId: workflow.workflowId });
            assert(status.ok && status.workflow.nextAction.kind === "plan_ready", JSON.stringify(status));
            equal(await listPlanReviewInputBundles(fixture.identity), bundles);
        }
        equal(restored.workflow.plan?.planId, "z-first");
        equal((await read(fixture.identity, "z-first")).metadata.workflow?.attempt, undefined);
        const started = await fixture.call("start_execution", restored.workflow);
        assert(started.ok && started.workflow.nextAction.kind === "implementation", JSON.stringify(started));
        equal(started.workflow.plan?.planId, "z-first");
        equal(started.workflow.execution?.packageAttemptId, submission.operationId);
        equal((await read(fixture.identity, "a-later")).metadata.workflow?.attempt, undefined);
        await writeFile(
            join(started.workflow.nextAction.executionCwd, "implementation.ts"),
            "export const answer = 42;\n",
        );
        const implemented = await fixture.call("task_completed", started.workflow, {
            actionId: started.workflow.nextAction.actionId,
            message: "Implemented the reviewed changes and left the repository ready for verification.",
        });
        assert(implemented.ok, JSON.stringify(implemented));
        await prepareIndexRuntime();
        const validation = await fixture.call("start_validation", implemented.workflow);
        assert(validation.ok, JSON.stringify(validation));
        let delivered = await approveSemantic(fixture, validation.workflow);
        if (delivered.workflow.nextAction.kind === "validation") {
            const offer = delivered.workflow.nextAction;
            assert(offer.request.kind === "decision");
            const skipped = await fixture.call("validation_decision", delivered.workflow, {
                actionId: offer.actionId,
                answer: { outcome: "selected", value: "skip" },
            });
            assert(skipped.ok, JSON.stringify(skipped));
            delivered = skipped;
        }
        assert(delivered.ok && delivered.workflow.nextAction.kind === "delivered", JSON.stringify(delivered));
        equal(delivered.workflow.nextAction.completionMode, "publication");
        equal(delivered.workflow.sequence?.nextChild, { planId: "a-later", planName: "a-later" });
        assert(delivered.workflow.nextAction.guidance.includes("a-later"));
        const next = await read(fixture.identity, "a-later");
        equal(next.metadata.definition.status, "ready_for_work");
        equal(next.metadata.workflow?.attempt, undefined);

        const beforeCatalogOutage = await readRecordBytes(root, workflow.workflowId);
        const nextMetadataPath = join(next.path, "plan.wld.json");
        const nextMetadata = await readFile(nextMetadataPath);
        await writeFile(nextMetadataPath, "temporary catalog interruption");
        try {
            for (const inspectOnly of [true, false]) {
                const pending = await runOperation("status", root, { workflowId: workflow.workflowId, inspectOnly });
                assert(
                    pending.ok && pending.workflow.nextAction.kind === "validation_recovery",
                    JSON.stringify(pending),
                );
                equal(pending.workflow.nextAction.retryWith, "status");
                equal(JSON.stringify(pending.workflow.closure), JSON.stringify(delivered.workflow.closure));
                equal(pending.workflow.sequence?.nextChild, undefined);
                equal(await readRecordBytes(root, workflow.workflowId), beforeCatalogOutage);
            }
        } finally {
            await writeFile(nextMetadataPath, nextMetadata);
        }
        const afterCatalogRecovery = await runOperation("status", root, { workflowId: workflow.workflowId });
        assert(afterCatalogRecovery.ok && afterCatalogRecovery.workflow.nextAction.kind === "delivered");
        equal(afterCatalogRecovery.workflow.sequence?.nextChild, delivered.workflow.sequence?.nextChild);
        equal(await readRecordBytes(root, workflow.workflowId), beforeCatalogOutage);
        equal((await read(fixture.identity, "a-later")).metadata.workflow?.attempt, undefined);

        const completed = await loadAttachedWorkflowRecord(location, workflow.workflowId);
        assert(completed.status === "found" && completed.record.closure?.reason === "delivered");
        // Give the read-only projection a completed in-place record to check its publication boundary.
        equal(
            (
                await writeAttachedWorkflowRecord(
                    location,
                    {
                        ...completed.record,
                        closure: { ...completed.record.closure, completionMode: "in_place" },
                    },
                    completed.record.revision,
                )
            ).status,
            "written",
        );
        const inPlace = await runOperation("status", root, { workflowId: workflow.workflowId, inspectOnly: true });
        assert(inPlace.ok && inPlace.workflow.nextAction.kind === "delivered");
        equal(inPlace.workflow.sequence?.nextChild, undefined);
    } finally {
        await fixture.cleanup();
    }
});
