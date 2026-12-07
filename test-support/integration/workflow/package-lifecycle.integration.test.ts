import { checkoutPlanApproval, checkoutPlanReview } from "@runwield/plans/checkout-plan-review";
import { checkoutWorkflowPreparation } from "@runwield/plans/checkout-workflow-preparation";
import { plans } from "@runwield/plans";
import { checkoutPlanDocuments } from "@runwield/plans/checkout-plan-documents";
import {
    recordPlanEvent,
    seedPlanController,
    inspectPlanFixtureController,
} from "../../../src/shared/testing/plan-state-fixture.ts";
import { retainLocalPlanAccess } from "@runwield/plans/checkout-access-host";
import { checkoutPlanAccess } from "@runwield/plans/checkout-access";
import { resolvePlanWithPrimaryRecovery } from "@runwield/plans/checkout-plan-resolution";
import { loadPlanActionEvidence, readPlanActionCandidate } from "@runwield/plans/workflow-observations";

import { savePlanBodyById } from "@runwield/plans/checkout-plan-editing";
import { listFixturePlanHistory, readFixtureMilestone } from "../../../src/shared/testing/plan-query-fixture.ts";
import {
    updatePlanPackageMetadata,
    readPlanPackageInput,
    readPlanPackage,
    renamePlanPackage,
} from "@runwield/plans/package-storage";

import { workflowEpicArtifacts } from "@runwield/plans/workflow-epic-artifacts";
import { openProjectPlanLifecycle } from "@runwield/plans/project-lifecycle";
import {
    planReviewDocumentRevision,
    preparePlanReviewVersion,
    prepareSequenceReviewPresentation,
    prepareSequenceReviewVersion,
    refreshPlanReviewVersion,
} from "@runwield/plans/retained-plan-review";
import { PLAN_APPROVAL_ACTIONS } from "@runwield/plans/plan-approval";
import { test } from "node:test";
import { equal, deepEqual, ok, rejects } from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import { dirname, join } from "node:path";
import { create, read, packageFixture, tree } from "../../../src/shared/testing/plan-package-fixture.ts";
import { resolveProjectRuntimeLayout } from "@runwield/project-runtime/layout";

import { loadPackageWorkflowPlan } from "@runwield/plans/lifecycle-metadata";
import { capturePlanFixtureInput } from "../../../src/shared/testing/plan-state-fixture.ts";
import { withPackageWorkflow } from "@runwield/plans/project-workflow-access";

import { startActiveExecutionWorkflow } from "@runwield/workflow/execution-start";
import { git } from "../../../src/shared/git-test-fixture.ts";

test("readPlanActionCandidate reports absent canonical Plans without recovering blocked packages", async () => {
    const f = await packageFixture();
    try {
        const plan = await create(f.identity);
        const plans = dirname(plan.path);
        const internal = join(dirname(plans), "internal", "plan-packages");
        const runtime = resolveProjectRuntimeLayout(f.root).primary.internalRoot;
        const missingId = "plan-missing";
        const before = [await tree(plans), await tree(internal), await tree(runtime)];
        deepEqual(await readPlanActionCandidate(f.root, missingId), {
            kind: "invalid_action",
            message: "Plan not found.",
        });
        deepEqual([await tree(plans), await tree(internal), await tree(runtime)], before);

        const metadata = join(plan.path, "plan.wld.json");
        const original = await fs.readFile(metadata);
        await fs.writeFile(metadata, "{invalid");
        await rejects(readPlanActionCandidate(f.root, missingId), { kind: "malformed_metadata" });
        equal(await fs.readFile(metadata, "utf8"), "{invalid");
        await fs.writeFile(metadata, original);

        const intent = join(internal, "intent.json");
        await fs.writeFile(intent, "{invalid");
        await rejects(readPlanActionCandidate(f.root, missingId), { kind: "pending_recovery" });
        equal(await fs.readFile(intent, "utf8"), "{invalid");
    } finally {
        await f.cleanup();
    }
});

test("explicit package admission reads home bytes despite a poisoned repository Plan", async () => {
    const f = await packageFixture();
    try {
        const p = await create(f.identity);
        await fs.mkdir(join(f.root, "docs/plans"), { recursive: true });
        await fs.writeFile(
            join(f.root, "docs/plans/one.md"),
            "---\nplanId: counterfeit\nstatus: verified\n---\nWrong source\n",
        );
        const selection = { identity: f.identity, planId: p.metadata.planId, expectedRevision: p.metadata.revision };
        const result = await checkoutWorkflowPreparation.prepareWorkflow(
            f.root,
            "one",
            retainLocalPlanAccess(selection),
        );
        equal(result.plan?.path, join(p.path, "context.md"));
        equal(result.plan?.attrs.planId, p.metadata.planId);
        equal(result.plan?.attrs.status, "draft");
        equal(result.plan?.markdown, await fs.readFile(join(p.path, "context.md"), "utf8"));
    } finally {
        await f.cleanup();
    }
});

test("existing lifecycle events persist package metadata without rewriting Markdown", async () => {
    const f = await packageFixture();
    try {
        const p = await create(f.identity);
        const before = await fs.readFile(join(p.path, "context.md"), "utf8");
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
                equal((await loadPackageWorkflowPlan("one")).attrs.status, "approved");
            },
        );
        equal((await read(f.identity)).metadata.definition.status, "approved");
        equal(await fs.readFile(join(p.path, "context.md"), "utf8"), before);
        await rejects(fs.access(join(f.root, "docs/plans/one.md")));
    } finally {
        await f.cleanup();
    }
});

test("controller scalar and complex evidence survive a fresh package scope", async () => {
    const f = await packageFixture();
    try {
        const p = await create(f.identity);
        await withPackageWorkflow(
            f.root,
            { identity: f.identity, planId: p.metadata.planId, expectedRevision: 1 },
            async () => {
                await seedPlanController(
                    f.root,
                    { planName: "one", planId: p.metadata.planId },
                    {
                        implementedAt: "2026-11-05T00:00:00Z",
                        validationCheckpoint: null,
                    },
                );
            },
        );
        const current = await read(f.identity);
        ok(current.metadata.workflow?.controller);
        await withPackageWorkflow(
            f.root,
            { identity: f.identity, planId: p.metadata.planId, expectedRevision: current.metadata.revision },
            async () => {
                const state = await inspectPlanFixtureController(f.root, {
                    planName: "one",
                    planId: p.metadata.planId,
                });
                equal(state?.state.implementedAt, "2026-11-05T00:00:00Z");
                equal(state?.state.validationCheckpoint, null);
            },
        );
        deepEqual(
            current.documents.map((doc) => doc.hash),
            p.documents.map((doc) => doc.hash),
        );
    } finally {
        await f.cleanup();
    }
});

test("a stale explicit package selection cannot fall back to checkout authority", async () => {
    const f = await packageFixture();
    try {
        await create(f.identity);
        await rejects(
            checkoutWorkflowPreparation.prepareWorkflow(
                f.root,
                "one",
                retainLocalPlanAccess({ identity: f.identity, planId: "plan-one", expectedRevision: 9 }),
            ),
            /changed/,
        );
        await rejects(
            checkoutWorkflowPreparation.prepareWorkflow(
                f.root,
                "one",
                retainLocalPlanAccess({ identity: f.identity, planId: "missing", expectedRevision: 1 }),
            ),
            /missing/,
        );
    } finally {
        await f.cleanup();
    }
});

for (const changed of ["validation.md", "manual-qa.md", "parent", "controller"] as const) {
    const evidence = changed === "controller" ? "controller evidence" : `required ${changed} input`;
    test(`review rejects changed ${evidence} without advancing status`, async () => {
        const f = await packageFixture();
        try {
            const parent = await create(f.identity, {
                name: "parent",
                planId: "parent",
                definition: { classification: "PROJECT", status: "draft", type: "epic" },
            });
            const p = await create(f.identity, { parentPlanId: "parent" });
            await withPackageWorkflow(
                f.root,
                { identity: f.identity, planId: p.metadata.planId, expectedRevision: 1 },
                async () => {
                    const view = await loadPackageWorkflowPlan("one");
                    const { displayedVersion } = await preparePlanReviewVersion(f.root, "one", view.path, {
                        expectedRevision: view.revision,
                    });
                    if (changed === "controller")
                        await seedPlanController(f.root, { planName: "one" }, { failureReason: "New Core evidence." });
                    else
                        await fs.writeFile(
                            changed === "parent" ? join(parent.path, "context.md") : join(p.path, changed),
                            "Changed requirements\n",
                        );
                    const lifecycle = openProjectPlanLifecycle(f.identity.projectId, { admitted: f.identity });
                    const result = await lifecycle.applyEvent(displayedVersion.planId, {
                        event: "review_approved",
                        displayedVersion,
                        approvalAction: PLAN_APPROVAL_ACTIONS.LATER,
                    });
                    equal(result.cancellationReason, "stale_plan_review");
                    equal((await loadPackageWorkflowPlan("one")).attrs.status, "draft");
                },
            );
        } finally {
            await f.cleanup();
        }
    });
}

test("shared review and readiness retain complete input and ignore controller-only timestamp changes", async () => {
    const f = await packageFixture();
    try {
        const p = await create(f.identity);
        await withPackageWorkflow(
            f.root,
            { identity: f.identity, planId: p.metadata.planId, expectedRevision: 1 },
            async () => {
                const view = await loadPackageWorkflowPlan("one");
                const { displayedVersion } = await preparePlanReviewVersion(f.root, "one", view.path, {
                    expectedRevision: view.revision,
                });
                await seedPlanController(f.root, { planName: "one" }, { updatedAt: "2026-11-05T12:00:00Z" });
                const lifecycle = openProjectPlanLifecycle(f.identity.projectId, { admitted: f.identity });
                const result = await lifecycle.applyEvent(displayedVersion.planId, {
                    event: "review_approved",
                    displayedVersion,
                    approvalAction: PLAN_APPROVAL_ACTIONS.RUN,
                    executionAgent: "engineer",
                    collaborationRecommendation: "autonomous",
                });
                equal(result.approved, true, result.feedback || "Package review must approve current input");
                const approved = await loadPackageWorkflowPlan("one");
                const committed = await lifecycle.applyEvent(displayedVersion.planId, {
                    event: "readiness_passed",
                    expectedRevision: approved.revision,
                });
                const evidence = await checkoutPlanApproval.readExecutionEvidence(f.root, "one", committed);
                equal(evidence?.status, "ready_for_work");
                equal(evidence?.planId, committed.planId);
                equal(evidence?.revision, committed.revision);
                deepEqual(evidence?.worktree, { kind: "none" });
                equal(await checkoutPlanApproval.readExecutionEvidence(f.root, "different", committed), undefined);
                const missingId = plans.identity.parse("missing");
                ok(missingId);
                equal(
                    await checkoutPlanApproval.readExecutionEvidence(f.root, "one", {
                        ...committed,
                        planId: missingId,
                    }),
                    undefined,
                );
                equal(
                    await checkoutPlanApproval.readExecutionEvidence(f.root, "one", {
                        ...committed,
                        revision: approved.revision,
                    }),
                    undefined,
                );
                equal(
                    await checkoutPlanApproval.readExecutionEvidence(f.root, "one", {
                        ...committed,
                        controllerEvidence: "stale",
                    }),
                    undefined,
                );
            },
        );
        const current = await read(f.identity);
        ok(current.metadata.workflow?.review);
        ok(current.metadata.workflow?.readiness);
        deepEqual(
            current.documents.map((doc) => doc.hash),
            p.documents.map((doc) => doc.hash),
        );
    } finally {
        await f.cleanup();
    }
});

test("Sequence review follows package IDs and approves the complete ordered family", async () => {
    const f = await packageFixture();
    try {
        const parent = await create(f.identity, {
            planId: "sequence",
            name: "sequence",
            definition: { classification: "PROJECT", type: "sequence", status: "draft" },
        });
        await create(f.identity, {
            planId: "child-a",
            name: "unrelated-directory/first",
            parentPlanId: "sequence",
            definition: {
                classification: "PLANNED_CHANGE",
                status: "draft",
                order: 1,
                executionAgent: "engineer",
                collaborationRecommendation: "autonomous",
            },
        });
        await create(f.identity, {
            planId: "child-b",
            name: "another-name",
            parentPlanId: "sequence",
            definition: {
                classification: "PLANNED_CHANGE",
                status: "draft",
                order: 2,
                executionAgent: "engineer",
                collaborationRecommendation: "autonomous",
            },
        });
        await withPackageWorkflow(
            f.root,
            { identity: f.identity, planId: parent.metadata.planId, expectedRevision: 1 },
            async () => {
                const documents = await prepareSequenceReviewPresentation(f.root, "sequence");
                const displayedVersion = await prepareSequenceReviewVersion(f.root, "sequence", documents);
                deepEqual(
                    documents.map((doc) => doc.planId),
                    ["sequence", "child-a", "child-b"],
                );
                const lifecycle = openProjectPlanLifecycle(f.identity.projectId, { admitted: f.identity });
                const result = await lifecycle.applyEvent(displayedVersion.planId, {
                    event: "review_approved",
                    displayedVersion,
                    approvalAction: "later",
                    documents: documents.map((doc) => ({ planId: doc.planId, plan: doc.plan })),
                });
                equal(result.approved, true, result.feedback || "Sequence approval");
                for (const document of documents) {
                    const history = await listFixturePlanHistory(f.root, document.planId);
                    deepEqual(
                        history.milestones.map((entry) => entry.milestone),
                        ["approved"],
                    );
                    equal(
                        (await readFixtureMilestone(f.root, document.planId, history.milestones[0].version))[
                            "context.md"
                        ],
                        document.plan,
                    );
                }
                equal((await loadPackageWorkflowPlan("another-name")).attrs.status, "ready_for_work");
            },
        );
    } finally {
        await f.cleanup();
    }
});

for (const change of ["remove", "policy"] as const) {
    test(`readiness rejects ${change} after review without advancing status`, async () => {
        const f = await packageFixture();
        try {
            const p = await create(f.identity);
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
                    const current = await read(f.identity);
                    if (change === "remove") await fs.rm(join(p.path, "validation.md"));
                    else
                        await updatePlanPackageMetadata(f.identity, p.metadata.planId, current.metadata.revision, {
                            definition: { ...current.metadata.definition, executionAgent: "frontend-engineer" },
                        });
                    await rejects(
                        recordPlanEvent({
                            cwd: f.root,
                            planName: "one",
                            event: "readiness_passed",
                            currentStatus: "approved",
                        }),
                    );
                    equal(
                        JSON.parse(await fs.readFile(join(p.path, "plan.wld.json"), "utf8")).definition.status,
                        "approved",
                    );
                },
            );
        } finally {
            await f.cleanup();
        }
    });
}

test("formatting-only review captures new exact bytes while reply-only review preserves status", async () => {
    const f = await packageFixture();
    try {
        const p = await create(f.identity, {
            documents: {
                "context.md": "# Plan\n\nA sentence with words.\n",
                "validation.md": "# Verify\n\nRun checks.\n",
            },
        });
        await withPackageWorkflow(
            f.root,
            { identity: f.identity, planId: p.metadata.planId, expectedRevision: 1 },
            async () => {
                const view = await loadPackageWorkflowPlan("one");
                const { displayedVersion: replyVersion } = await preparePlanReviewVersion(f.root, "one", view.path, {
                    expectedRevision: view.revision,
                });
                const reply = await checkoutPlanReview.converse(f.root, replyVersion, {
                    feedback: "Explain the approach",
                });
                equal(reply.conversationTurn, true);
                equal((await read(f.identity)).metadata.definition.status, "draft");
                const { displayedVersion } = await preparePlanReviewVersion(f.root, "one", view.path, {
                    expectedRevision: reply.revision,
                });
                const formatted = "# Plan\n\nA sentence\nwith words.\n";
                await fs.writeFile(join(p.path, "context.md"), formatted);
                const lifecycle = openProjectPlanLifecycle(f.identity.projectId, { admitted: f.identity });
                const result = await lifecycle.applyEvent(displayedVersion.planId, {
                    event: "review_approved",
                    displayedVersion,
                    approvalAction: PLAN_APPROVAL_ACTIONS.LATER,
                });
                equal(result.approved, true, result.feedback || "Expected review approval");
                const current = await read(f.identity);
                const retained = await readPlanPackageInput(f.identity, current.metadata.workflow!.review!.inputs[0]);
                equal(
                    new TextDecoder().decode(retained.documents.find((doc) => doc.name === "context.md")!.bytes),
                    formatted,
                );
            },
        );
    } finally {
        await f.cleanup();
    }
});

test("live ID relationships survive rename and unrelated sibling edits without staling the child", async () => {
    const f = await packageFixture();
    let executionCwd: string | undefined;
    try {
        const parent = await create(f.identity, {
            planId: "parent",
            name: "arbitrary/parent",
            definition: { classification: "PROJECT", type: "epic", status: "draft" },
        });
        const p = await create(f.identity, {
            parentPlanId: "parent",
            definition: { classification: "PLANNED_CHANGE", status: "draft", order: 1 },
        });
        const sibling = await create(f.identity, {
            planId: "sibling",
            name: "sibling",
            parentPlanId: "parent",
            definition: { classification: "PLANNED_CHANGE", status: "draft", order: 2 },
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
                await fs.writeFile(join(sibling.path, "context.md"), "# Immediate sibling edit\n");
                await renamePlanPackage(f.identity, parent.metadata.planId, 1, "renamed-parent");
                equal((await loadPackageWorkflowPlan("one")).attrs.parentPlan, "renamed-parent");
                deepEqual(
                    (await checkoutPlanDocuments.open(f.root).children("renamed-parent")).map((p) => p.attrs.planId),
                    ["plan-one", "sibling"],
                );
                equal((await loadPackageWorkflowPlan("sibling")).body, "# Immediate sibling edit\n");
                await recordPlanEvent({
                    cwd: f.root,
                    planName: "one",
                    event: "readiness_passed",
                    currentStatus: "approved",
                });
                equal((await loadPackageWorkflowPlan("one")).attrs.status, "ready_for_work");
                const ready = await loadPackageWorkflowPlan("one");
                const execution = await startActiveExecutionWorkflow({
                    cwd: f.root,
                    planName: "one",
                    triageMeta: ready.attrs,
                    currentStatus: "ready_for_work",
                });
                executionCwd = execution.executionCwd;
                equal((await loadPackageWorkflowPlan("one")).attrs.targetBranch, "epic/renamed-parent");
                const artifacts = await workflowEpicArtifacts(f.root, "renamed-parent");
                await artifacts.appendManualQaSection("one", {
                    childHeading: "Check",
                    checklistMarkdown: "Manual verification steps for one\n- [ ] Check behavior",
                });
                ok(
                    (await fs.readFile(join((await read(f.identity, "parent")).path, "manual-qa.md"), "utf8")).includes(
                        'child="plan-one"',
                    ),
                );
                await rejects(fs.access(join(f.root, "docs/plans")));
            },
        );
    } finally {
        if (executionCwd && executionCwd !== f.root) await git(f.root, ["worktree", "remove", "--force", executionCwd]);
        await f.cleanup();
    }
});

test("internal load/actions and ordinary body save keep selected package authority and raw prose", async () => {
    const f = await packageFixture();
    try {
        const p = await create(f.identity);
        await create(f.identity, { planId: "second", name: "second" });
        const selection = { identity: f.identity, planId: p.metadata.planId, expectedRevision: 1 };
        await rejects(
            checkoutWorkflowPreparation.prepareWorkflow(f.root, "second", retainLocalPlanAccess(selection)),
            /does not match/,
        );
        equal(
            (await resolvePlanWithPrimaryRecovery(f.root, "one", await checkoutPlanAccess.select(f.root, "one"))).plan
                .path,
            join(p.path, "context.md"),
        );
        await withPackageWorkflow(f.root, selection, async () => {
            equal((await loadPlanActionEvidence(f.root, p.metadata.planId)).kind, "success");
            const body = await checkoutPlanDocuments.open(f.root).bodyById(p.metadata.planId);
            const prose = "---\nstatus: verified\nplanId: forged\n---\n# Plain user text\n";
            await savePlanBodyById(f.root, p.metadata.planId, prose, body.bodyHash, {
                expectedRevision: body.revision,
            });
            equal((await checkoutPlanDocuments.open(f.root).bodyById(p.metadata.planId)).body, prose);
            equal((await loadPackageWorkflowPlan("one")).attrs.status, "draft");
            equal((await read(f.identity)).metadata.revision, 1);
        });
        const evidence = await loadPlanActionEvidence(f.root, p.metadata.planId);
        ok(evidence.kind === "success");
        const lifecycle = openProjectPlanLifecycle(f.identity.projectId, { admitted: f.identity });
        const planId = plans.identity.parse(p.metadata.planId);
        ok(planId);
        await lifecycle.archive(planId, { expectedRevision: evidence.evidence.revision, force: true });
        const archived = await loadPlanActionEvidence(f.root, p.metadata.planId);
        equal(archived.kind, "invalid_action");
        equal(archived.message, "This Plan is archived.");
        equal((await loadPlanActionEvidence(f.root, "missing")).kind, "invalid_action");
    } finally {
        await f.cleanup();
    }
});

test("strict package workflow references reject unsupported fields and another Plan's input", async () => {
    const f = await packageFixture();
    try {
        const p = await create(f.identity);
        const path = join(p.path, "plan.wld.json");
        for (const workflow of [
            { controller: { revisionId: crypto.randomUUID(), planId: "foreign" } },
            {
                review: {
                    inputs: [{ projectId: f.identity.projectId, planId: "foreign", inputId: crypto.randomUUID() }],
                    definitionHash: "a".repeat(64),
                },
            },
            { unsupported: true },
            {
                attempt: {
                    personalOwner: "x",
                    repositoryId: "x",
                    repositoryRoot: "relative",
                    attemptId: "x",
                    input: {},
                },
            },
        ]) {
            await fs.writeFile(path, JSON.stringify({ ...p.metadata, workflow }));
            const inspected = await readPlanPackage(f.identity, { planId: p.metadata.planId });
            ok(inspected.kind !== "loaded");
        }
        await fs.writeFile(path, JSON.stringify(p.metadata));
        equal((await read(f.identity)).metadata.revision, 1);
    } finally {
        await f.cleanup();
    }
});

test("two controller writers using the same package revision cannot both commit", async () => {
    const f = await packageFixture();
    try {
        const p = await create(f.identity);
        await withPackageWorkflow(
            f.root,
            { identity: f.identity, planId: p.metadata.planId, expectedRevision: 1 },
            async () => {
                const identity = { planName: "one", planId: p.metadata.planId };
                const results = await Promise.allSettled([
                    seedPlanController(f.root, identity, { failureReason: "first" }, { expectedRevision: 1 }),
                    seedPlanController(f.root, identity, { failureReason: "second" }, { expectedRevision: 1 }),
                ]);
                equal(results.filter((result) => result.status === "fulfilled").length, 1);
                const winner = results.find((result) => result.status === "fulfilled")!;
                ok(winner.status === "fulfilled");
                equal(
                    (await inspectPlanFixtureController(f.root, identity))?.state.failureReason,
                    winner.value.state.failureReason,
                );
                equal((await read(f.identity)).metadata.revision, 2);
            },
        );
    } finally {
        await f.cleanup();
    }
});

for (const resource of ["context.md", "validation.md"] as const) {
    test(`Sequence preserves formatting-only ${resource} bytes in its approved input`, async () => {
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
                documents: {
                    "context.md": "# Plan\n\nA sentence with words.\n",
                    "validation.md": "# Plan\n\nA sentence with words.\n",
                },
                definition: {
                    classification: "PLANNED_CHANGE",
                    status: "draft",
                    order: 1,
                    executionAgent: "engineer",
                    collaborationRecommendation: "autonomous",
                },
            });
            await withPackageWorkflow(
                f.root,
                { identity: f.identity, planId: parent.metadata.planId, expectedRevision: 1 },
                async () => {
                    const documents = await prepareSequenceReviewPresentation(f.root, "sequence");
                    const displayedVersion = await prepareSequenceReviewVersion(f.root, "sequence", documents);
                    const formatted = "# Plan\n\nA sentence\nwith words.\n";
                    await fs.writeFile(join(child.path, resource), formatted);
                    if (resource === "validation.md") {
                        const legacyDisplay = documents.map(({ reviewRevision: _reviewRevision, ...doc }) => doc);
                        await rejects(
                            prepareSequenceReviewVersion(f.root, "sequence", legacyDisplay),
                            /changed before the Sequence review opened/,
                        );
                    }
                    const refreshed = await refreshPlanReviewVersion(f.root, displayedVersion);
                    ok(refreshed.documentRevision !== planReviewDocumentRevision(displayedVersion));
                    const lifecycle = openProjectPlanLifecycle(f.identity.projectId, { admitted: f.identity });
                    const result = await lifecycle.applyEvent(displayedVersion.planId, {
                        event: "review_approved",
                        displayedVersion,
                        approvalAction: "later",
                        documents: documents.map((doc) => ({ planId: doc.planId, plan: doc.plan })),
                    });
                    equal(result.approved, true, result.feedback || "Expected Sequence approval");
                    const current = await read(f.identity, "child");
                    const input = current.metadata.workflow!.readiness!;
                    const retained = await readPlanPackageInput(
                        f.identity,
                        input.inputs.find((ref) => ref.planId === "child")!,
                    );
                    equal(
                        new TextDecoder().decode(retained.documents.find((doc) => doc.name === resource)!.bytes),
                        formatted,
                    );
                    equal(await fs.readFile(join(child.path, resource), "utf8"), formatted);
                },
            );
        } finally {
            await f.cleanup();
        }
    });
}

test("replacing a parent review receipt invalidates every displayed Sequence member", async () => {
    const f = await packageFixture();
    try {
        const parent = await create(f.identity, {
            planId: "sequence",
            name: "sequence",
            definition: { classification: "PROJECT", type: "sequence", status: "draft" },
        });
        await create(f.identity, {
            planId: "child",
            name: "child",
            parentPlanId: parent.metadata.planId,
            definition: { classification: "PLANNED_CHANGE", status: "draft", order: 1 },
        });
        await withPackageWorkflow(
            f.root,
            { identity: f.identity, planId: parent.metadata.planId, expectedRevision: parent.metadata.revision },
            async () => {
                const retainedReview = await capturePlanFixtureInput("sequence");
                const current = await read(f.identity, "sequence");
                const { status: _status, ...definition } = current.metadata.definition;
                const oldReviewDigest = createHash("sha256")
                    .update(
                        JSON.stringify([
                            {
                                planId: current.metadata.planId,
                                definition,
                                parentPlanId: current.metadata.parentPlanId,
                                dependencyPlanIds: current.metadata.dependencyPlanIds,
                            },
                        ]),
                    )
                    .digest("hex");
                ok(oldReviewDigest !== retainedReview.definitionHash);
                await updatePlanPackageMetadata(f.identity, "sequence", current.metadata.revision, {
                    workflow: {
                        ...current.metadata.workflow,
                        review: { ...retainedReview, definitionHash: oldReviewDigest },
                    },
                });
                const documents = await prepareSequenceReviewPresentation(f.root, "sequence");
                const displayedVersion = await prepareSequenceReviewVersion(f.root, "sequence", documents);
                const revision = planReviewDocumentRevision(displayedVersion);

                const equivalentReview = await capturePlanFixtureInput("sequence");
                const bookkeeping = await read(f.identity, "sequence");
                await updatePlanPackageMetadata(f.identity, "sequence", bookkeeping.metadata.revision, {
                    workflow: { ...bookkeeping.metadata.workflow, review: equivalentReview },
                });
                equal((await refreshPlanReviewVersion(f.root, displayedVersion)).documentRevision, revision);

                const revisedDefinition = await read(f.identity, "sequence");
                await updatePlanPackageMetadata(f.identity, "sequence", revisedDefinition.metadata.revision, {
                    definition: { ...current.metadata.definition, title: "A different reviewed definition" },
                });
                const changedReview = await capturePlanFixtureInput("sequence");
                const before = await read(f.identity, "sequence");
                await updatePlanPackageMetadata(f.identity, "sequence", before.metadata.revision, {
                    definition: current.metadata.definition,
                    workflow: { ...before.metadata.workflow, review: changedReview },
                });

                const lifecycle = openProjectPlanLifecycle(f.identity.projectId, { admitted: f.identity });
                const decision = {
                    event: "review_approved" as const,
                    approvalAction: "later" as const,
                    documents: documents.map(({ planId, plan }) => ({ planId, plan })),
                };
                const rejected = await lifecycle.applyEvent(displayedVersion.planId, { ...decision, displayedVersion });
                equal(rejected.cancellationReason, "stale_plan_review");
                const refreshed = await refreshPlanReviewVersion(f.root, displayedVersion);
                ok(refreshed.documentRevision !== revision);
                const revisedMembers = refreshed.sequenceDocuments;
                ok(revisedMembers);
                for (const [index, member] of revisedMembers.entries()) {
                    equal(member.plan, documents[index].plan);
                    ok(member.reviewRevision !== documents[index].reviewRevision);
                }
                const saved = await lifecycle.applyEvent(displayedVersion.planId, {
                    ...decision,
                    displayedVersion: refreshed.displayedVersion,
                });
                ok(saved.approved, saved.feedback ?? "Refreshed Sequence approval was rejected");
            },
        );
    } finally {
        await f.cleanup();
    }
});
