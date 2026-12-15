import { sessionExecutionPreparationHost } from "@runwield/session-runtime/execution-setup";
import {
    type PackageExecutionContinuation,
    checkoutWorkflowPreparation,
} from "@runwield/plans/checkout-workflow-preparation";
import { loadPlanActionEvidence } from "@runwield/plans/workflow-observations";
import { checkoutEpicDecomposition } from "@runwield/plans/checkout-epic-decomposition";
import { checkoutPlanDocuments } from "@runwield/plans/checkout-plan-documents";
import { checkoutPlanLocations } from "@runwield/plans/checkout-plan-locations";
import { checkoutPlanAccess, PlanAccessMismatchError } from "@runwield/plans/checkout-access";
import { retainLocalPlanAccess } from "@runwield/plans/checkout-access-host";
import { recordPlanEvent } from "../plans/testing/plan-state-fixture.ts";
import { openCheckoutWorkflow } from "@runwield/workflow/checkout";
import { projects } from "@runwield/projects";
import { plans } from "@runwield/plans";
import { readOwnerWorkflowAttempts } from "@runwield/plans/workflow-observations";
import { openProjectWorkflows } from "@runwield/workflow";
import { openHostProjectWorkflows } from "@runwield/workflow/project-host";
import { getOwnerCoordinationDatabasePath } from "@runwield/resources/owner-database";
import { packageWorkflowRevision, updatePlanPackageMetadata } from "@runwield/plans/package-storage";
import { getWorktreeRegistryPath } from "@runwield/project-runtime/test-fixtures";
import { settleDiscardedRecoveryAttempt } from "../../../apps/cli/cmd/load-plan/plan-recovery-discard.ts";
import { executePlanAction } from "@runwield/workflow/plan-actions";
import { openProjectPlanStore } from "@runwield/plans/store";
import { createGitPort } from "@runwield/project-runtime/git-port";
import { sessionMechanicalValidation } from "@runwield/session-runtime/mechanical-validation";
import { withRuntimeCommandFixture } from "../../../apps/cli/cmd/testing/runtime-command-fixture.ts";
import { setCustomSetting } from "@runwield/pi-ai/settings";
import { HostedSession } from "@runwield/session-runtime/host";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import { executePlan } from "@runwield/session-runtime/host/interactive-workflow";
import { runEpicChildContinuation } from "@runwield/session-runtime/host/epic-continuation";
import { resolveEpicContinuation } from "@runwield/workflow/epic-continuation";
import { runValidationAttempt } from "@runwield/workflow/validation-supervisor";
import { executeWorkflowTestTools } from "./testing/workflow-agent-tools.ts";
import { attachRecorder, makeUi } from "./validation-test-helpers.ts";
import { createWorkRecordMnemotecaFixture } from "../work-records/test-fixtures/mnemoteca-port.ts";
import { createEngineValidationArgs } from "@runwield/session-runtime/host/validation";
import { resolvePhaseContext } from "@runwield/workflow/validation-context";
import { runPublicationPhase } from "@runwield/workflow/validation-publication";
import { test } from "node:test";
import { equal, ok, rejects, deepEqual } from "node:assert/strict";
import fs from "node:fs/promises";
import { join } from "node:path";
import { create, read, packageFixture, startDriver } from "../plans/testing/plan-package-fixture.ts";
import { loadPackageWorkflowPlan } from "@runwield/plans/lifecycle-metadata";
import { withPackageWorkflow } from "@runwield/plans/project-workflow-access";

import { startActiveExecutionWorkflow } from "@runwield/workflow/execution-start";
import { inspectWorktreeRegistry } from "@runwield/project-runtime/test-fixtures";
import { git } from "../../git-test-fixture.ts";
import { openEpicGateMenuFixture } from "./epic-integration-test-fixture.ts";
import { readEpicDeliveryState } from "@runwield/plans/checkout-epic-delivery";
import { reconcileEpicDelivery } from "@runwield/workflow/epic-integration";

interface ExecutionContinuationOutcome {
    kind: string;
    binding: PackageExecutionContinuation["binding"];
}

test("Plan owner batches exact identities and surfaces uncertainty about missing results", async () => {
    const f = await packageFixture();
    try {
        const first = await create(f.identity);
        const second = await create(f.identity, { planId: "plan-two", name: "two" });
        const firstId = plans.identity.parse(first.metadata.planId);
        const secondId = plans.identity.parse(second.metadata.planId);
        const missingId = plans.identity.parse("one");
        ok(firstId && secondId && missingId);

        const known = await readOwnerWorkflowAttempts(f.identity, [secondId, missingId, firstId, secondId]);
        deepEqual(
            known.map(({ planId, attemptId }) => [planId, attemptId]),
            [
                [secondId, undefined],
                [firstId, undefined],
            ],
        );

        const metadata = join(second.path, "plan.wld.json");
        await fs.writeFile(metadata, "{", "utf8");
        deepEqual(await readOwnerWorkflowAttempts(f.identity, [firstId]), [known[1]]);
        await rejects(() => readOwnerWorkflowAttempts(f.identity, [missingId]), /Malformed Plan package JSON/);
        await rejects(() => readOwnerWorkflowAttempts(f.identity, [firstId, missingId]), /Malformed Plan package JSON/);
        equal(await fs.readFile(metadata, "utf8"), "{");
    } finally {
        await f.cleanup();
    }
});

test("package execution prepares an isolated code worktree without materializing the Plan", async () => {
    const f = await packageFixture();
    const foreign = await packageFixture();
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
        const planId = plans.identity.parse(p.metadata.planId);
        ok(planId);
        const dbPath = getOwnerCoordinationDatabasePath();
        await rejects(fs.stat(dbPath), { code: "ENOENT" });
        const homeProgress = await openProjectWorkflows(f.identity.projectId).forPlan(planId).readProgress();
        ok(homeProgress);
        equal(homeProgress.planId, planId);
        equal(homeProgress.status, "ready_for_work");
        equal(homeProgress.attemptId, undefined);
        await rejects(fs.stat(dbPath), { code: "ENOENT" });
        const registry = projects.registrations.open();
        try {
            equal(registry.register({ root: f.root }).projectId, f.identity.projectId);
        } finally {
            registry.close();
        }
        const project = openProjectWorkflows(f.identity.projectId);
        const selected = project.forPlan(planId);
        const registryPath = getWorktreeRegistryPath(f.root);
        const beforeRegistry = await fs.readFile(registryPath, "utf8").catch(() => undefined);
        equal((await selected.reconcilePreparation()).admission, "ready");
        equal((await selected.readProgress())?.attemptId, undefined);
        equal((await project.readActivity([planId])).size, 0);
        equal(await fs.readFile(registryPath, "utf8").catch(() => undefined), beforeRegistry);
        await rejects(selected.startOrResume(), /host's admitted checkout/);
        await rejects(selected.startOrResume({ executionCheckout: foreign.root }), /belonging to this Project/);
        await rejects(
            selected.startOrResume({ executionCheckout: f.root, expectedRevision: packageWorkflowRevision(p) }),
            /Plan revision changed after approval/,
        );
        equal((await read(f.identity)).metadata.workflow?.attempt, undefined);
        const workflow = (await selected.startOrResume({ executionCheckout: f.root })).state;
        ok(workflow.executionCwd && workflow.executionCwd !== f.root);
        equal(workflow.executionMode, "worktree");
        await rejects(fs.access(join(workflow.executionCwd, "docs/plans/one.md")));
        equal((await read(f.identity)).metadata.definition.status, "in_progress");
        const entries = (await inspectWorktreeRegistry(f.root)).entries;
        equal(entries.length, 1);
        equal(entries[0].id, (await read(f.identity)).metadata.workflow?.attempt?.attemptId);
        const registryBefore = await fs.readFile(registryPath, "utf8");
        const store = openProjectPlanStore(f.identity.projectId, { admitted: f.identity });
        ok(plans.identity.isValid(p.metadata.planId));
        const document = await store.read(p.metadata.planId);
        equal(document.attrs.worktreeId, entries[0].id);
        equal(document.attrs.worktreeStatus, undefined);
        equal(document.attrs.worktreeBranch, undefined);
        const activity = (await project.readActivity([planId])).get(planId);
        equal(activity?.attemptId, entries[0].id);
        equal(activity?.status, "active");
        equal(await fs.readFile(registryPath, "utf8"), registryBefore);
        equal(await fs.readFile(join(workflow.executionCwd, "README.md"), "utf8"), "package fixture\n");
        const current = await read(f.identity);
        await withPackageWorkflow(
            f.root,
            { identity: f.identity, planId: p.metadata.planId, expectedRevision: current.metadata.revision },
            async () => {
                await rejects(
                    recordPlanEvent({
                        cwd: f.root,
                        planName: "one",
                        event: "validation_passed",
                        currentStatus: "in_progress",
                    }),
                    /completion requires applicable publication evidence/,
                );
            },
        );
        await git(f.root, ["worktree", "remove", "--force", workflow.executionCwd]);
    } finally {
        await f.cleanup();
        await foreign.cleanup();
    }
});

test("Epic continuation resumes a draft stored only in the personal Plan Store", async () => {
    await withRuntimeCommandFixture("package-epic-continuation-", async ({ setModelResponseFactories }) => {
        const { root, identity, cleanup } = await packageFixture();
        const sessionManager = SessionManager.inMemory(root);
        const hostedSession = new HostedSession({ id: "package-epic-continuation", cwd: root, sessionManager });
        hostedSession.setRootSessionManager(sessionManager);
        try {
            const targetBranch = "epic/family";
            await git(root, ["branch", targetBranch]);
            const parent = await create(identity, {
                planId: "family",
                name: "family",
                definition: { classification: "PROJECT", status: "ready_for_work", targetBranch },
            });
            const completed = await create(identity, {
                planId: "completed-child",
                name: "family/completed",
                parentPlanId: parent.metadata.planId,
                definition: { classification: "PLANNED_CHANGE", status: "verified", order: 1, targetBranch },
            });
            const next = await create(identity, {
                planId: "next-child",
                name: "family/next",
                parentPlanId: parent.metadata.planId,
                definition: { classification: "PLANNED_CHANGE", status: "draft", order: 2, targetBranch },
            });
            const resolution = await checkoutPlanAccess.withWorkflow(root, completed.metadata.name, () =>
                resolveEpicContinuation({ cwd: root, completedPlanName: completed.metadata.name }),
            );
            equal(resolution.kind, "plan");
            equal(resolution.childPlanName, next.metadata.name);
            const targetHead = await git(root, ["rev-parse", targetBranch]);
            equal(await git(root, ["ls-tree", "-r", "--name-only", targetHead, "docs/plans"]), "");

            let prompt = "";
            setModelResponseFactories([
                (context) => {
                    prompt = JSON.stringify(context.messages);
                    return fauxAssistantMessage(fauxText("Draft loaded."));
                },
            ]);
            await runEpicChildContinuation({ hostedSession, resolution, sessionManager });

            ok(prompt.includes(`Resuming Epic Child Plan: ${next.metadata.name}`));
            equal(hostedSession.getRootAgentName(), "planner");
            equal((await inspectWorktreeRegistry(root)).entries.length, 0);
            equal(await git(root, ["rev-parse", targetBranch]), targetHead);
        } finally {
            hostedSession.dispose();
            await cleanup();
        }
    });
});

for (const optsOut of [false, true]) {
    test(`first child execution ${optsOut ? "uses the repository target after an explicit Epic branch opt-out" : "prepares the default Epic branch"}`, async () => {
        const fixture = await packageFixture();
        const { identity, root } = fixture;
        try {
            const parent = await create(identity, {
                planId: "epic-id",
                name: "epic",
                definition: { classification: "PROJECT", status: "ready_for_work" },
            });
            const [authored] = await checkoutEpicDecomposition.materializeDrafts(root, "epic", [
                {
                    title: "Child",
                    summary: "Child",
                    affectedPaths: [],
                    dependencies: [],
                    content: "# Child",
                    order: 1,
                    executionAgent: "engineer",
                    collaborationRecommendation: "autonomous",
                    ...(optsOut ? { targetBranch: null } : {}),
                },
            ]);
            const document = await checkoutPlanDocuments.open(root).load(authored.name);
            ok(document?.attrs.planId);
            const child = await read(identity, document.attrs.planId);
            const expectedBranch = optsOut ? "main" : "epic/epic";
            const workflow = await withPackageWorkflow(
                root,
                { identity, planId: child.metadata.planId, expectedRevision: child.metadata.revision },
                async () => {
                    await recordPlanEvent({
                        cwd: root,
                        planName: child.metadata.name,
                        event: "review_approved",
                        currentStatus: "draft",
                    });
                    await recordPlanEvent({
                        cwd: root,
                        planName: child.metadata.name,
                        event: "readiness_passed",
                        currentStatus: "approved",
                    });
                    equal(await git(root, ["branch", "--list", "epic/epic"]), "");
                    const plan = await loadPackageWorkflowPlan(child.metadata.name);
                    return await startActiveExecutionWorkflow({
                        cwd: root,
                        planName: child.metadata.name,
                        triageMeta: plan.attrs,
                        currentStatus: "ready_for_work",
                    });
                },
            );
            const executionCwd = workflow.executionCwd;
            ok(executionCwd);
            try {
                if (optsOut) equal(await git(root, ["branch", "--list", "epic/epic"]), "");
                else equal(await git(root, ["rev-parse", "epic/epic"]), await git(root, ["rev-parse", "main"]));
                const [attempt] = (await inspectWorktreeRegistry(root)).entries;
                equal(attempt.baseBranch, expectedBranch);
                deepEqual(
                    (await read(identity, parent.metadata.planId)).metadata.definition,
                    parent.metadata.definition,
                );
                equal((await read(identity, child.metadata.planId)).metadata.definition.targetBranch, expectedBranch);
                const active = await checkoutPlanDocuments.open(root).load(authored.name);
                equal(active?.attrs.deliveryBranch || active?.attrs.targetBranch, expectedBranch);
                await rejects(fs.access(join(executionCwd, "docs/plans/epic/child.md")));
            } finally {
                await git(root, ["worktree", "remove", "--force", executionCwd]);
            }
        } finally {
            await fixture.cleanup();
        }
    });
}

for (const [branchChoice, epicBranch, authoredTarget] of [
    ["default", "epic/family", undefined],
    ["qualified alias", "release", "origin/release"],
    ["literal qualified", "origin/release", "origin/release"],
] as const) {
    test(`canonical repair delivery keeps its ${branchChoice} Epic target and records Epic QA`, async () => {
        const fixture = await packageFixture();
        const { identity, root } = fixture;
        const hostedSession = attachRecorder(new HostedSession({ id: `repair-${branchChoice}`, cwd: root }), makeUi());
        try {
            const parent = await create(identity, {
                planId: "canonical-family",
                name: "family",
                definition: {
                    classification: "PROJECT",
                    type: "epic",
                    status: "approved",
                    ...(authoredTarget ? { targetBranch: authoredTarget } : {}),
                },
            });
            await checkoutEpicDecomposition.finalize(root, "family", [
                {
                    title: "First child",
                    summary: "Initial decomposition",
                    affectedPaths: [],
                    dependencies: [],
                    content: "# First child",
                },
            ]);
            const before = await git(root, ["rev-parse", "main"]);
            await git(root, ["branch", epicBranch]);
            if (branchChoice === "literal qualified") {
                await git(root, ["branch", "release"]);
                const [separate] = await checkoutEpicDecomposition.materializeDrafts(root, "family", [
                    {
                        title: "Separate release",
                        summary: "Deliver to the distinct local branch",
                        affectedPaths: [],
                        dependencies: [],
                        content: "# Separate release",
                        targetBranch: "release",
                    },
                ]);
                equal(separate.metadata.inheritEpicTargetBranch, false);
            }
            const repair = await checkoutEpicDecomposition.writeRepairDraft(root, "family", {
                branch: epicBranch,
                commit: before,
                reportPath: "report.md",
                findingCount: 1,
                findingsMarkdown: "Fix the integration failure.",
                observedChildren: [],
            });
            ok(repair.attrs.planId);
            equal(repair.attrs.parentPlan, "family");
            equal(repair.attrs.targetBranch, epicBranch);
            equal(repair.attrs.inheritEpicTargetBranch, undefined);
            equal((await checkoutPlanDocuments.open(root).load(repair.name))?.attrs.status, "draft");
            const packagePlan = await read(identity, repair.attrs.planId);
            equal(packagePlan.metadata.parentPlanId, parent.metadata.planId);
            await withPackageWorkflow(
                root,
                { identity, planId: repair.attrs.planId, expectedRevision: packagePlan.metadata.revision },
                async () => {
                    await recordPlanEvent({
                        cwd: root,
                        planName: repair.name,
                        event: "review_approved",
                        currentStatus: "draft",
                    });
                    await recordPlanEvent({
                        cwd: root,
                        planName: repair.name,
                        event: "readiness_passed",
                        currentStatus: "approved",
                    });
                    const workflow = await startActiveExecutionWorkflow({
                        cwd: root,
                        planName: repair.name,
                        expectedPlanId: repair.attrs.planId,
                        host: sessionExecutionPreparationHost(hostedSession),
                    });
                    const executionCwd = workflow.executionCwd;
                    ok(executionCwd);
                    equal(workflow.worktreeBaseBranch, epicBranch);
                    await fs.writeFile(join(executionCwd, "repair.txt"), "Repair delivered.\n");
                    const attempt = await (
                        await openCheckoutWorkflow({ cwd: root, planName: repair.name })
                    ).resumeAttempt({
                        attemptId: workflow.packageAttemptId || workflow.worktreeId,
                    });
                    await attempt.acceptCompletion({});
                    await recordPlanEvent({
                        cwd: root,
                        planName: repair.name,
                        event: "mechanical_validation_passed",
                        currentStatus: "implemented",
                    });
                    await recordPlanEvent({
                        cwd: root,
                        planName: repair.name,
                        event: "semantic_review_passed",
                        currentStatus: "implemented",
                    });
                    const saved = await loadPackageWorkflowPlan(repair.name);
                    equal(saved.attrs.status, "reviewed");
                    let qaRequests = 0;
                    const args = createEngineValidationArgs({
                        hostedSession,
                        planName: repair.name,
                        planContent: saved.markdown,
                        triageMeta: saved.attrs,
                        git: createGitPort(),
                        localCI: sessionMechanicalValidation,
                        workRecordMnemotecaPort: createWorkRecordMnemotecaFixture(),
                        semanticReviewPort: {
                            runIsolatedAgentSession: async (options) => {
                                qaRequests++;
                                await executeWorkflowTestTools(options, [
                                    {
                                        name: "qa_checklist_generated",
                                        arguments: {
                                            checklistMarkdown: `Manual verification steps for ${repair.name}\n\n- [ ] Verify the integration fix.`,
                                        },
                                    },
                                ]);
                                return [];
                            },
                        },
                    });
                    const phase = await resolvePhaseContext(args);
                    ok(phase.kind === "ok");
                    const outcome = await runPublicationPhase(args, phase.context, {
                        humanReviewMode: "none",
                        humanReviewDecision: "not_required",
                        humanReviewedAt: null,
                    });
                    equal(outcome.result.kind, "verified", JSON.stringify(outcome));
                    equal(qaRequests, 1);
                    const savedParent = await read(identity, parent.metadata.planId);
                    const checklist = await fs.readFile(join(savedParent.path, "manual-qa.md"), "utf8");
                    ok(checklist.includes("Verify the integration fix."));
                    ok(checklist.includes(repair.name));
                    equal((await loadPackageWorkflowPlan(repair.name)).attrs.status, "verified");
                    equal(await git(root, ["show", `${epicBranch}:repair.txt`]), "Repair delivered.");
                    equal(await git(root, ["rev-parse", "main"]), before);
                    if (branchChoice === "literal qualified") {
                        equal(await git(root, ["rev-parse", "refs/heads/release"]), before);
                    }
                },
            );
        } finally {
            hostedSession.dispose();
            await fixture.cleanup();
        }
    });
}

type PackageDeliveryFixture = Awaited<ReturnType<typeof packageFixture>>;

async function publishEpicFixtureChild(
    { root, identity }: PackageDeliveryFixture,
    hostedSession: HostedSession,
    name: string,
    branch: string,
    fileName: string,
): Promise<number> {
    const document = await checkoutPlanDocuments.open(root).load(name);
    ok(document?.attrs.planId);
    const planId = document.attrs.planId;
    const child = await read(identity, planId);
    let qaRequests = 0;
    await withPackageWorkflow(root, { identity, planId, expectedRevision: child.metadata.revision }, async () => {
        await recordPlanEvent({ cwd: root, planName: name, event: "review_approved", currentStatus: "draft" });
        await recordPlanEvent({ cwd: root, planName: name, event: "readiness_passed", currentStatus: "approved" });
        const workflow = await startActiveExecutionWorkflow({
            cwd: root,
            planName: name,
            expectedPlanId: planId,
            host: sessionExecutionPreparationHost(hostedSession),
        });
        ok(workflow.executionCwd);
        equal(workflow.worktreeBaseBranch, branch);
        await fs.writeFile(
            join(workflow.executionCwd, fileName),
            `Delivered ${name}.
`,
        );
        const attempt = await (
            await openCheckoutWorkflow({ cwd: root, planName: name })
        ).resumeAttempt({
            attemptId: workflow.packageAttemptId || workflow.worktreeId,
        });
        await attempt.acceptCompletion({});
        await recordPlanEvent({
            cwd: root,
            planName: name,
            event: "mechanical_validation_passed",
            currentStatus: "implemented",
        });
        await recordPlanEvent({
            cwd: root,
            planName: name,
            event: "semantic_review_passed",
            currentStatus: "implemented",
        });
        const saved = await loadPackageWorkflowPlan(name);
        const args = createEngineValidationArgs({
            hostedSession,
            planName: name,
            planContent: saved.markdown,
            triageMeta: saved.attrs,
            git: createGitPort(),
            localCI: sessionMechanicalValidation,
            workRecordMnemotecaPort: createWorkRecordMnemotecaFixture(),
            semanticReviewPort: {
                runIsolatedAgentSession: async (options) => {
                    qaRequests++;
                    await executeWorkflowTestTools(options, [
                        {
                            name: "qa_checklist_generated",
                            arguments: {
                                checklistMarkdown: `Manual verification for ${name}

- [ ] Check the inherited delivery.`,
                            },
                        },
                    ]);
                    return [];
                },
            },
        });
        const phase = await resolvePhaseContext(args);
        ok(phase.kind === "ok");
        const outcome = await runPublicationPhase(args, phase.context, {
            humanReviewMode: "none",
            humanReviewDecision: "not_required",
            humanReviewedAt: null,
        });
        equal(outcome.result.kind, "verified", JSON.stringify(outcome));
        const delivered = await loadPackageWorkflowPlan(name);
        equal(delivered.attrs.status, "verified");
        equal(delivered.attrs.deliveryEvidence?.mode, "worktree_merge");
        equal(await git(root, ["show", `${branch}:${fileName}`]), `Delivered ${name}.`);
    });
    return qaRequests;
}

async function retrySoleIndependentGateThroughLoadPlan(root: string) {
    // This real setup command pauses the gate before checks or an Agent turn.
    await setCustomSetting("worktree_setup_command", "echo retryable-gate-setup >&2; exit 7", "project", root);
    const menu = await openEpicGateMenuFixture(root);
    try {
        for (let run = 0; run < 2; run++) {
            const view = await menu.open("family", true);
            equal(view.optionsShown.filter(({ value }) => value === "integration_gate").length, 1);
            equal(
                view.messages.some((message) => message.includes("retryable-gate-setup")),
                true,
                view.messages.join("\n"),
            );
        }
        equal((await checkoutPlanDocuments.open(root).load("family"))?.attrs.status, "implemented");
    } finally {
        menu.close();
    }
}

for (const scenario of ["sole explicit", "sole legacy regeneration", "independent then inherited"] as const) {
    test(`canonical Epic reconciliation after ${scenario} publication uses the owning branches`, async () => {
        await withRuntimeCommandFixture("canonical-epic-menu-", async () => {
            const fixture = await packageFixture();
            const { root, identity } = fixture;
            const session = attachRecorder(new HostedSession({ id: scenario, cwd: root }), makeUi());
            try {
                const main = await git(root, ["rev-parse", "main"]);
                await git(root, ["branch", "release"]);
                const parent = await create(identity, {
                    planId: "canonical-independent-family",
                    name: "family",
                    definition: { classification: "PROJECT", type: "epic", status: "approved" },
                });
                const legacy = scenario === "sole legacy regeneration";
                if (legacy) {
                    await create(identity, {
                        planId: "legacy-release-child",
                        name: "family/independent",
                        parentPlanId: parent.metadata.planId,
                        definition: {
                            classification: "PLANNED_CHANGE",
                            status: "draft",
                            targetBranch: "release",
                            order: 1,
                        },
                    });
                }
                const separate = {
                    title: "Independent",
                    summary: "Publish separately",
                    affectedPaths: [],
                    dependencies: [],
                    content: "# Updated independent draft",
                    order: 1,
                    ...(legacy ? {} : { targetBranch: "release" }),
                };
                const mixed = scenario === "independent then inherited";
                const finalized = await checkoutEpicDecomposition.finalize(root, "family", [
                    separate,
                    ...(mixed ? [{ ...separate, title: "Inherited", targetBranch: undefined, order: 2 }] : []),
                ]);
                equal(finalized.status, "ready_for_work");
                const independent = await checkoutPlanDocuments.open(root).load("family/independent");
                equal(independent?.attrs.targetBranch, "release");
                equal(independent?.attrs.inheritEpicTargetBranch, false);
                if (legacy) equal(independent?.attrs.planId, "legacy-release-child");

                equal(
                    await publishEpicFixtureChild(fixture, session, "family/independent", "release", "independent.txt"),
                    0,
                );
                const release = await git(root, ["rev-parse", "release"]);
                ok(release !== main);
                equal(await git(root, ["rev-parse", "main"]), main);
                equal((await readEpicDeliveryState(root, "family"))?.head ?? null, null);
                equal(await git(root, ["branch", "--list", "epic/family"]), "");
                const savedParent = await read(identity, parent.metadata.planId);
                await rejects(fs.access(join(savedParent.path, "manual-qa.md")));
                equal(savedParent.metadata.definition.status, "ready_for_work");

                if (scenario === "sole explicit") {
                    await git(root, ["update-ref", "refs/heads/release", main, release]);
                    const unproven = await reconcileEpicDelivery(root, "family");
                    equal(unproven.gateReady, false);
                    equal(unproven.status, "ready_for_work");
                    equal(unproven.state?.children[0]?.settled, false);
                    await git(root, ["update-ref", "refs/heads/release", release, main]);
                }
                if (mixed) {
                    equal(
                        await publishEpicFixtureChild(
                            fixture,
                            session,
                            "family/inherited",
                            "epic/family",
                            "inherited.txt",
                        ),
                        1,
                    );
                }
                const reconciled = await reconcileEpicDelivery(root, "family");
                equal(reconciled.gateReady, true, JSON.stringify(reconciled));
                equal(reconciled.status, "implemented");
                deepEqual(
                    reconciled.state?.children.map(({ name, settled, independentTarget }) => [
                        name,
                        settled,
                        independentTarget,
                    ]),
                    [
                        ["family/independent", true, "release"],
                        ...(mixed ? [["family/inherited", true, undefined]] : []),
                    ],
                );
                equal(await git(root, ["rev-parse", "release"]), release);
                equal(await git(root, ["rev-parse", "main"]), main);
                equal(await git(root, ["ls-tree", "--name-only", "epic/family", "independent.txt"]), "");
                equal(await git(root, ["ls-tree", "--name-only", "epic/family", "docs/plans"]), "");
                if (!mixed) equal(await git(root, ["rev-parse", "epic/family"]), main);
                if (legacy) await retrySoleIndependentGateThroughLoadPlan(root);
                const branchHead = await git(root, ["rev-parse", "epic/family"]);
                equal((await reconcileEpicDelivery(root, "family")).gateReady, true);
                equal(await git(root, ["rev-parse", "epic/family"]), branchHead);
            } finally {
                session.dispose();
                await fixture.cleanup();
            }
        });
    });
}

test("canonical legacy draft regeneration resolves aliases and preserves literal branch targets", async () => {
    const fixture = await packageFixture();
    const { root, identity } = fixture;
    try {
        await git(root, ["branch", "release"]);
        await create(identity, {
            planId: "aliased-family",
            name: "family",
            definition: { classification: "PROJECT", type: "epic", status: "approved", targetBranch: "release" },
        });
        const draft = { summary: "Legacy branch spelling", affectedPaths: [], dependencies: [], content: "# Draft" };
        for (const title of ["Alias", "Literal"]) {
            if (title === "Literal") await git(root, ["branch", "origin/release"]);
            await create(identity, {
                planId: `draft-${title.toLowerCase()}`,
                name: `family/${title.toLowerCase()}`,
                parentPlanId: "aliased-family",
                definition: { classification: "PLANNED_CHANGE", status: "draft", targetBranch: "origin/release" },
            });
            const [saved] = await checkoutEpicDecomposition.materializeDrafts(root, "family", [{ ...draft, title }]);
            equal(saved.metadata.targetBranch, "origin/release");
            equal(saved.metadata.inheritEpicTargetBranch, title === "Literal" ? false : undefined);
        }
    } finally {
        await fixture.cleanup();
    }
});

test("selected checkout reads stay with their repository while fresh admission follows the requested clone", async () => {
    const f = await packageFixture();
    const remote = `${f.root}-remote.git`;
    const clone = `${f.root}-clone`;
    const worktree = `${f.root}-linked`;
    try {
        await git(f.root, ["clone", "--bare", f.root, remote]);
        await git(f.root, ["remote", "add", "origin", remote]);
        await projects.checkout.admit(f.root);
        await git(f.root, ["clone", remote, clone]);
        const pending = projects.checkout.inspect(clone);
        ok(pending.kind === "pending");
        const linked = await projects.checkout.admit(clone, {
            choice: { kind: "link", candidates: pending.candidates, projectId: f.identity.projectId },
        });
        ok(linked.kind === "existing" && linked.identity.repositoryId !== f.identity.repositoryId);
        await git(f.root, ["worktree", "add", "--detach", worktree]);
        const attached = await projects.checkout.admit(worktree);
        ok(attached.kind === "existing" && attached.identity.repositoryId === f.identity.repositoryId);
        await create(f.identity);
        const cloneAccess = JSON.stringify(await checkoutPlanAccess.select(clone, "one"));
        ok(cloneAccess);

        await checkoutPlanAccess.withWorkflow(f.root, "one", async () => {
            const ownerAccess = JSON.stringify(checkoutPlanAccess.capture());
            ok(ownerAccess && ownerAccess !== cloneAccess);
            await rejects(
                checkoutPlanAccess.withWorkflow(clone, "one", () => {
                    throw new Error("foreign repository entered the admitted workflow");
                }),
                /different Project, repository, or personal owner/,
            );
            equal(JSON.stringify(checkoutPlanAccess.capture()), ownerAccess);

            const savedRead = checkoutPlanAccess.captureReadContext();
            await savedRead(worktree, () => {
                ok(checkoutPlanAccess.capture());
                return Promise.resolve();
            });
            await rejects(
                savedRead(clone, () => Promise.reject(new Error("foreign repository entered the saved scope"))),
                PlanAccessMismatchError,
            );

            const projectRead = checkoutPlanAccess.captureReadContext({ preserveSelection: false });
            await projectRead(clone, async () => {
                equal(checkoutPlanAccess.capture(), undefined);
                equal(JSON.stringify(await checkoutPlanAccess.select(clone, "one")), cloneAccess);
            });
        });
        await checkoutPlanAccess.withWorkflow(clone, "one", () => {
            equal(JSON.stringify(checkoutPlanAccess.capture()), cloneAccess);
            return Promise.resolve();
        });
    } finally {
        await fs.rm(worktree, { recursive: true, force: true });
        await fs.rm(clone, { recursive: true, force: true });
        await fs.rm(remote, { recursive: true, force: true });
        await f.cleanup();
    }
});

test("two linked clones racing execution retain one package attempt and one code worktree", async () => {
    const f = await packageFixture();
    const remote = `${f.root}-remote.git`;
    const clone = `${f.root}-clone`;
    try {
        await git(f.root, ["clone", "--bare", f.root, remote]);
        await git(f.root, ["remote", "add", "origin", remote]);
        await projects.checkout.admit(f.root);
        await git(f.root, ["clone", remote, clone]);
        const pending = projects.checkout.inspect(clone);
        ok(pending.kind === "pending");
        const linked = await projects.checkout.admit(clone, {
            choice: { kind: "link", candidates: pending.candidates, projectId: f.identity.projectId },
        });
        ok(linked.kind === "existing");
        await git(clone, ["config", "user.name", "Fixture"]);
        await git(clone, ["config", "user.email", "fixture@example.com"]);
        await fs.writeFile(join(clone, "README.md"), "latest remote code\n");
        await git(clone, ["add", "README.md"]);
        await git(clone, ["commit", "-m", "advance target"]);
        await git(clone, ["push", "origin", "main"]);
        const latestTarget = await git(clone, ["rev-parse", "HEAD"]);
        const sibling = await create(f.identity, { planId: "sibling", name: "sibling" });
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
        const readiness = (await read(f.identity)).metadata.workflow?.readiness;
        ok(readiness);
        const barrier = join(f.root, "start-barrier");
        const request = { command: "race-execution", barrier } as const;
        const first = startDriver({ ...request, identity: f.identity });
        const second = startDriver({ ...request, identity: linked.identity });
        try {
            await Promise.all([first.ready("reserving-execution"), second.ready("reserving-execution")]);
            await fs.writeFile(barrier, "go");
        } catch (error) {
            first.child.kill();
            second.child.kill();
            await Promise.allSettled([first.done, second.done]);
            throw error;
        }
        const outcomes = await Promise.all([first.done, second.done]);
        equal(outcomes.filter((result) => result.code === 0).length, 1, JSON.stringify(outcomes));
        const denied = outcomes.find((result) => result.code === 2);
        ok(denied, JSON.stringify(outcomes));
        const continuation: ExecutionContinuationOutcome = JSON.parse(denied.output.trimEnd().split("\n").at(-1)!);
        equal(continuation.kind, "PackageExecutionContinuation", JSON.stringify(outcomes));
        const entries = [
            ...(await inspectWorktreeRegistry(f.root)).entries,
            ...(await inspectWorktreeRegistry(clone)).entries,
        ];
        equal(entries.length, 1);
        equal(entries[0].baseCommit, latestTarget);
        await fs.writeFile(join(sibling.path, "context.md"), "# Live sibling edit from another checkout\n");
        await withPackageWorkflow(
            clone,
            { identity: linked.identity, planId: "sibling", expectedRevision: 1 },
            async () => {
                equal((await loadPackageWorkflowPlan("sibling")).body, "# Live sibling edit from another checkout\n");
            },
        );
        const binding = (await read(f.identity)).metadata.workflow?.attempt;
        equal(entries[0].id, binding?.attemptId);
        deepEqual(binding?.input, readiness);
        deepEqual(continuation.binding, binding);
        equal(entries[0].planId, p.metadata.planId);
        const otherIdentity = binding!.repositoryId === f.identity.repositoryId ? linked.identity : f.identity;
        const location = await checkoutPlanLocations.inspect(otherIdentity.checkoutRoot, p.metadata.name);
        equal(location.registryRoot, otherIdentity.checkoutRoot);
        equal(location.plan?.attrs.worktreeId, entries[0].id);
        const executionLocation = await checkoutPlanLocations.resolve(otherIdentity.checkoutRoot, p.metadata.name);
        equal(await checkoutPlanLocations.hasActiveExecutionCheckout(executionLocation), true);
        const project = openHostProjectWorkflows(otherIdentity.projectId, { admitted: otherIdentity });
        ok(plans.identity.isValid(p.metadata.planId));
        const workflow = project.forPlan(p.metadata.planId);
        const registry = getWorktreeRegistryPath(binding!.repositoryRoot);
        const before = await fs.readFile(registry, "utf8");
        const originalEvidence = await loadPlanActionEvidence(binding!.repositoryRoot, p.metadata.planId);
        const linkedEvidence = await loadPlanActionEvidence(otherIdentity.checkoutRoot, p.metadata.planId);
        deepEqual(linkedEvidence, originalEvidence);
        ok(
            linkedEvidence.kind === "success" && linkedEvidence.evidence.worktree.kind === "attempt",
            JSON.stringify(linkedEvidence),
        );
        equal(linkedEvidence.evidence.worktree.id, entries[0].id);
        const reservedAttempt = entries[0];
        const cloneRegistryPath = getWorktreeRegistryPath(otherIdentity.checkoutRoot);
        const cloneRegistryBefore = await fs.readFile(cloneRegistryPath).catch(() => undefined);
        equal((await inspectWorktreeRegistry(otherIdentity.checkoutRoot)).entries.length, 0);
        const metadataPath = join(p.path, "plan.wld.json");
        const metadataBefore = await fs.readFile(metadataPath);
        const ambiguousAttempt = { ...reservedAttempt, id: "second-attempt" };
        const corruptRegistries = [
            { text: "{", ids: [reservedAttempt.id] },
            {
                text: JSON.stringify({ version: 2, entries: [{ ...reservedAttempt, planId: "different-plan" }] }),
                ids: [reservedAttempt.id],
            },
            {
                text: JSON.stringify({ version: 2, entries: [reservedAttempt, ambiguousAttempt] }),
                ids: [reservedAttempt.id, ambiguousAttempt.id],
            },
        ];
        try {
            for (const { text, ids } of corruptRegistries) {
                await fs.writeFile(registry, text);
                const result = await loadPlanActionEvidence(otherIdentity.checkoutRoot, p.metadata.planId);
                ok(result.kind === "recovery_required", JSON.stringify(result));
                deepEqual([...result.entryIds].sort(), [...ids].sort());
                equal(await fs.readFile(registry, "utf8"), text);
                deepEqual(await fs.readFile(cloneRegistryPath).catch(() => undefined), cloneRegistryBefore);
                deepEqual(await fs.readFile(metadataPath), metadataBefore);
            }
        } finally {
            await fs.writeFile(registry, before);
        }
        const mutation = await executePlanAction(otherIdentity.checkoutRoot, {
            action: "put_on_hold",
            planId: p.metadata.planId,
            expectedRevision: linkedEvidence.evidence.revision,
            expectedStatus: linkedEvidence.evidence.status,
            expectedWorktree: linkedEvidence.evidence.worktree,
        });
        equal(mutation.kind, "recovery_required");
        equal(await fs.readFile(registry, "utf8"), before);
        equal((await workflow.reconcilePreparation()).admission, "resume");
        equal((await workflow.readProgress())?.attemptId, entries[0].id);
        equal((await project.readActivity([p.metadata.planId])).get(p.metadata.planId)?.attemptId, entries[0].id);
        equal(await fs.readFile(registry, "utf8"), before);
        const otherAccess = await checkoutPlanAccess.select(otherIdentity.checkoutRoot, "one");
        ok(otherAccess);
        await rejects(
            checkoutPlanAccess.resumeAttempt(otherIdentity.checkoutRoot, otherAccess, entries[0].id, () => {
                throw new Error("non-owning repository entered the recorded attempt");
            }),
            /another repository or personal owner/,
        );
        await checkoutPlanAccess.withWorkflow(otherIdentity.checkoutRoot, "one", async () => {
            await rejects(workflow.resumeAttempt(), /different Project, repository, or personal owner/);
        });
        const resumed = await workflow.resumeAttempt();
        equal(resumed.state.worktreeId, entries[0].id);
        equal(resumed.state.executionCwd, entries[0].path);
        await rejects(
            workflow.resumeAttempt({ attemptId: "some-other-attempt" }),
            /recorded execution attempt changed/i,
        );
        await settleDiscardedRecoveryAttempt(binding!.repositoryRoot, "one", p.metadata.planId, entries[0], true);
        equal(location.plan?.attrs.worktreeId, entries[0].id);
        equal(await checkoutPlanLocations.hasActiveExecutionCheckout(executionLocation), false);
        const current = await read(f.identity);
        const prepared = await checkoutWorkflowPreparation.prepareWorkflow(
            otherIdentity.checkoutRoot,
            "one",
            retainLocalPlanAccess({
                identity: otherIdentity,
                planId: p.metadata.planId,
                expectedRevision: current.metadata.revision,
            }),
        );
        equal(prepared.plan?.attrs.worktreeId, undefined);
        equal((await read(f.identity)).metadata.workflow?.attempt, undefined);
        equal(await fs.readFile(join(entries[0].path, "README.md"), "utf8"), "latest remote code\n");
        await git(binding!.repositoryRoot, ["worktree", "remove", "--force", entries[0].path]);
    } finally {
        await fs.rm(clone, { recursive: true, force: true });
        await fs.rm(remote, { recursive: true, force: true });
        await f.cleanup();
    }
});

test("package dispatch supplies frozen complete context and checkpoints real implementation", async () => {
    await withRuntimeCommandFixture("package-dispatch-", async ({ projectRoot, setModelResponseFactories }) => {
        await git(projectRoot, ["init", "-b", "main"]);
        await git(projectRoot, ["config", "user.name", "Fixture"]);
        await git(projectRoot, ["config", "user.email", "fixture@example.com"]);
        await fs.writeFile(join(projectRoot, "README.md"), "base\n");
        await git(projectRoot, ["add", "README.md"]);
        await git(projectRoot, ["commit", "-m", "fixture"]);
        const admitted = await projects.checkout.admit(projectRoot);
        ok(admitted.kind === "existing");
        const identity = admitted.identity;
        const parent = await create(identity, {
            planId: "parent",
            name: "parent",
            documents: { "context.md": "# Required parent context\n", "validation.md": "Parent verification\n" },
            definition: { classification: "PROJECT", type: "sequence", status: "ready_for_work", targetBranch: "main" },
        });
        const p = await create(identity, {
            parentPlanId: "parent",
            definition: {
                classification: "PLANNED_CHANGE",
                status: "draft",
                order: 1,
                executionAgent: "engineer",
                collaborationRecommendation: "autonomous",
                targetBranch: "main",
            },
        });
        const manager = SessionManager.inMemory(projectRoot);
        const session = new HostedSession({ id: "package-dispatch", cwd: projectRoot });
        session.setRootSessionManager(manager);
        let prompt = "";
        let turns = 0;
        setModelResponseFactories([
            (context) => {
                prompt += JSON.stringify(context.messages);
                turns++;
                return fauxAssistantMessage(
                    fauxToolCall("write", { path: "implemented.txt", content: "package implementation\n" }),
                );
            },
            () => fauxAssistantMessage(fauxToolCall("task_completed", { message: "Implemented and checked." })),
        ]);
        try {
            await withPackageWorkflow(
                projectRoot,
                { identity, planId: p.metadata.planId, expectedRevision: 1 },
                async () => {
                    await recordPlanEvent({
                        cwd: projectRoot,
                        planName: "one",
                        event: "review_approved",
                        currentStatus: "draft",
                    });
                    await recordPlanEvent({
                        cwd: projectRoot,
                        planName: "one",
                        event: "readiness_passed",
                        currentStatus: "approved",
                    });
                    const result = await executePlan({
                        planName: "one",
                        triageMeta: (await loadPackageWorkflowPlan("one")).attrs,
                        hostedSession: session,
                        sessionManager: manager,
                    });
                    equal(result.executionComplete, true, JSON.stringify({ result, turns }));
                    ok(prompt.includes("Required parent context"));
                    ok(prompt.includes("Parent verification"));
                    ok(prompt.includes("Run checks."));
                    const current = await read(identity);
                    equal(current.metadata.definition.status, "implemented");
                    equal(
                        await fs.readFile(join(result.executionContext!.executionCwd!, "implemented.txt"), "utf8"),
                        "package implementation\n",
                    );
                    await rejects(fs.access(join(result.executionContext!.executionCwd!, "docs/plans/one.md")));
                    let bindings = 0;
                    const runtime = {
                        kind: "core" as const,
                        session: { assertLive: () => session.getManagedOperationCapability?.()?.assertLive() },
                        bindPorts: () => {
                            bindings++;
                            return createEngineValidationArgs({
                                planName: "one",
                                hostedSession: session,
                                planContent: "",
                                triageMeta: {},
                                git: createGitPort(),
                                localCI: sessionMechanicalValidation,
                                workRecordMnemotecaPort: createWorkRecordMnemotecaFixture(),
                            });
                        },
                    };
                    const rejectedClaim = await runValidationAttempt({
                        projectRoot,
                        planName: "one",
                        expectedPlanId: parent.metadata.planId,
                        runtime,
                    });
                    equal(rejectedClaim.kind, "paused");
                    equal(rejectedClaim.recovery?.code, "validation_operation_interrupted");
                    equal(bindings, 0);
                    const input = current.metadata.workflow!.attempt!.input;
                    await fs.writeFile(join(p.path, "context.md"), "# Later child edit\n");
                    await fs.writeFile(join(parent.path, "context.md"), "# Later parent edit\n");
                    deepEqual((await read(identity)).metadata.workflow!.attempt!.input, input);
                    const execution = result.executionContext!;
                    await checkoutPlanAccess.resumeAttempt(
                        projectRoot,
                        execution.packageSelection!,
                        execution.packageAttemptId,
                        async () => {
                            const frozen = await checkoutWorkflowPreparation.readFrozenExecutionDocuments(
                                "one",
                                execution.packageInput,
                            );
                            ok(frozen);
                            ok(frozen.planBody.includes("# A Plan"));
                            ok(frozen.planBody.includes("Run checks."));
                            ok(frozen.planBody.includes("# Required parent context"));
                            ok(frozen.planBody.includes("Parent verification"));
                            ok(!frozen.planBody.includes("# Later child edit"));
                            ok(!frozen.planBody.includes("# Later parent edit"));
                        },
                        "one",
                    );
                    await rejects(
                        (
                            await (
                                await openCheckoutWorkflow({ cwd: projectRoot, planName: "one" })
                            ).resumeAttempt({
                                attemptId:
                                    result.executionContext?.packageAttemptId || result.executionContext?.worktreeId,
                            })
                        ).acceptCompletion({}),
                        /changed/,
                    );
                    await rejects(runValidationAttempt({ projectRoot, planName: "one", runtime }), /documents changed/);
                    equal(bindings, 0);
                    equal((await read(identity)).metadata.controller.verifiedAt, null);
                    await git(projectRoot, ["worktree", "remove", "--force", result.executionContext!.executionCwd!]);
                },
            );
        } finally {
            session.dispose();
        }
    });
});

test("attempt authority rejects owner, repository and Plan substitution while a missing checkout keeps documents readable", async () => {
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
                const workflow = await startActiveExecutionWorkflow({
                    cwd: f.root,
                    planName: "one",
                    triageMeta: (await loadPackageWorkflowPlan("one")).attrs,
                    currentStatus: "ready_for_work",
                });
                const original = (await read(f.identity)).metadata.workflow!;
                const selected = await openCheckoutWorkflow({ cwd: f.root, planName: "one" });
                const expectedAttempt = { attemptId: workflow.packageAttemptId };
                for (const override of [{ personalOwner: "foreign" }, { repositoryId: crypto.randomUUID() }]) {
                    const current = await read(f.identity);
                    await updatePlanPackageMetadata(f.identity, p.metadata.planId, current.metadata.revision, {
                        workflow: { ...original, attempt: { ...original.attempt!, ...override } },
                    });
                    equal((await loadPackageWorkflowPlan("one")).path, join(p.path, "context.md"));
                    await rejects(
                        selected.resumeAttempt(expectedAttempt),
                        /another repository or personal owner|owner changed/,
                    );
                }
                const current = await read(f.identity);
                await updatePlanPackageMetadata(f.identity, p.metadata.planId, current.metadata.revision, {
                    workflow: original,
                });
                const registryPath = getWorktreeRegistryPath(f.root);
                const registry = await fs.readFile(registryPath, "utf8");
                await fs.writeFile(
                    registryPath,
                    registry.replace(`"planId": "${p.metadata.planId}"`, `"planId": "substituted"`),
                );
                equal((await loadPackageWorkflowPlan("one")).path, join(p.path, "context.md"));
                await rejects(selected.resumeAttempt(expectedAttempt), /different Plan/);
                await fs.writeFile(registryPath, registry);
                await git(f.root, ["worktree", "remove", "--force", workflow.executionCwd!]);
                equal(
                    (await checkoutWorkflowPreparation.prepareWorkflow(f.root, "one")).plan?.path,
                    join(p.path, "context.md"),
                );
                equal((await read(f.identity)).metadata.definition.status, "in_progress");
                equal((await inspectWorktreeRegistry(f.root)).entries.length, 1);
            },
        );
    } finally {
        await f.cleanup();
    }
});

for (const scenario of ["default-target", "reset-abandoned"] as const) {
    test(`package execution completes after ${scenario}`, async () => {
        const f = await packageFixture();
        const paths: string[] = [];
        try {
            const p = await create(f.identity, {
                definition: {
                    classification: "PLANNED_CHANGE",
                    status: "draft",
                    executionAgent: "engineer",
                    collaborationRecommendation: "autonomous",
                },
            });
            await withPackageWorkflow(
                f.root,
                { identity: f.identity, planId: p.metadata.planId, expectedRevision: 1 },
                async () => {
                    const start = async () => {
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
                        const retained = (await read(f.identity)).metadata.workflow!.readiness!;
                        const workflow = await startActiveExecutionWorkflow({
                            cwd: f.root,
                            planName: "one",
                            triageMeta: (await loadPackageWorkflowPlan("one")).attrs,
                            currentStatus: "ready_for_work",
                        });
                        deepEqual(workflow.packageInput!.inputs, retained.inputs);
                        equal((await read(f.identity)).metadata.definition.targetBranch, "main");
                        paths.push(workflow.executionCwd!);
                        return workflow;
                    };
                    let workflow = await start();
                    if (scenario === "reset-abandoned") {
                        const oldId = workflow.worktreeId;
                        await recordPlanEvent({
                            cwd: f.root,
                            planName: "one",
                            event: "plan_held",
                            currentStatus: "in_progress",
                        });
                        const entry = (await inspectWorktreeRegistry(f.root)).entries.find(
                            (entry) => entry.id === oldId,
                        )!;
                        await settleDiscardedRecoveryAttempt(f.root, "one", p.metadata.planId, entry, true);
                        await recordPlanEvent({
                            cwd: f.root,
                            planName: "one",
                            event: "hold_reset_to_draft",
                            currentStatus: "on_hold",
                        });
                        equal((await read(f.identity)).metadata.workflow?.attempt, undefined);
                        workflow = await start();
                        ok(workflow.worktreeId !== oldId);
                        equal(
                            (await inspectWorktreeRegistry(f.root)).entries.find((entry) => entry.id === oldId)?.status,
                            "abandoned",
                        );
                    }
                    await fs.writeFile(join(workflow.executionCwd!, "result.txt"), "implemented\n");
                    await (
                        await (
                            await openCheckoutWorkflow({ cwd: f.root, planName: "one" })
                        ).resumeAttempt({
                            attemptId: workflow?.packageAttemptId || workflow?.worktreeId,
                        })
                    ).acceptCompletion({});
                    equal((await read(f.identity)).metadata.definition.status, "implemented");
                },
            );
        } finally {
            for (const path of paths) await git(f.root, ["worktree", "remove", "--force", path]);
            await f.cleanup();
        }
    });
}
