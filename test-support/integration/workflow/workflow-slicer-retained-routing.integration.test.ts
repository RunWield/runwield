import { sessionExecutionPreparationHost } from "@runwield/session-runtime/execution-setup";
import { checkoutEpicDecomposition } from "@runwield/plans/checkout-epic-decomposition";
import type { LoadedPlan } from "@runwield/plans/project-plan-catalog";
import { checkoutPlanning } from "@runwield/plans/checkout-planning";
import { checkoutPlanLocations } from "@runwield/plans/checkout-plan-locations";
import { checkoutPlanDocuments } from "@runwield/plans/checkout-plan-documents";
import { seedPlan } from "../../../src/shared/testing/plan-state-fixture.ts";
import { join } from "node:path";
import { mkdir, readFile, rm as fsRm, writeFile as fsWriteFile } from "node:fs/promises";
import { test } from "node:test";
import { ok as assert, rejects } from "node:assert/strict";
import { assertEquals, assertStringIncludes } from "../../assertions.ts";
import { withRuntimeCommandFixture } from "../../../apps/cli/cmd/testing/runtime-command-fixture.ts";
import { git } from "../../../src/shared/git-test-fixture.ts";
import { projects } from "@runwield/projects";
import { listEntries } from "@runwield/project-runtime/test-fixtures";
import { withRetainedPlanFixture } from "../../../src/shared/testing/retained-plan-fixture.ts";
import { HostedSession } from "@runwield/session-runtime/host";
import { setCustomSetting } from "@runwield/pi-ai/settings";
import { getHomeDir } from "../../../src/constants.ts";
import { resolvePlanWithPrimaryRecovery } from "@runwield/plans/checkout-plan-resolution";
import { injectFrontMatter, parsePlanFrontMatter } from "@runwield/plans/format";
import { createGitPort } from "@runwield/project-runtime/git-port";
import { createValidationProgress } from "@runwield/workflow/state";
import { sessionValidationFeedback } from "@runwield/session-runtime/validation-feedback";
import { createWorkRecordMnemotecaFixture } from "../../../src/shared/work-records/test-fixtures/mnemoteca-port.ts";
import { openEpicGateMenuFixture } from "./epic-integration-test-fixture.ts";
import { readEpicDeliveryState } from "@runwield/plans/checkout-epic-delivery";
import { workflowExecutionSetup } from "@runwield/workflow/execution-setup";
import { startActiveExecutionWorkflow } from "@runwield/workflow/execution-start";
import { makeUi, attachRecorder, NO_ISOLATED_AGENT_PORT, runValidationLoop } from "./validation-test-helpers.ts";
import { checkoutPlanUpdates } from "@runwield/plans/checkout-plan-updates";
import { createSlicerFinalizeTool } from "@runwield/session-runtime/slicer";
import { checkoutFixture, saveEpic, childDescriptor, executeFinalizeTool } from "./workflow-slicer-test-fixture.ts";

for (const targetChoice of [
    "explicit",
    "changed-after-opt-out",
    "repository default",
    "linked checkout",
    "legacy saved",
    "retained delayed Epic",
] as const) {
    const deliver = async () => {
        const delayedEpic = targetChoice === "retained delayed Epic";
        const primary = await checkoutFixture.checkout();
        await withRetainedPlanFixture(primary, async () => {
            const linked = targetChoice === "linked checkout";
            const root = linked ? join(primary, "linked-authoring") : primary;
            const usesDefault = targetChoice === "repository default";
            const targetBranch = usesDefault ? "main" : "child-target";
            if (usesDefault) await git(primary, ["branch", "-M", targetBranch]);
            else await git(primary, ["switch", "-c", targetBranch]);
            await fsWriteFile(join(primary, "unrelated.txt"), "Keep the target contents.\n");
            await git(primary, ["add", "unrelated.txt"]);
            await git(primary, ["commit", "-m", "Independent target with existing work"]);
            const childTarget = await git(primary, ["rev-parse", "HEAD"]);
            await git(primary, usesDefault ? ["switch", "-c", "authoring"] : ["switch", "-"]);
            if (linked) {
                await git(primary, ["worktree", "add", "-b", "linked-authoring", root]);
                assert((await projects.checkout.admit(root)).kind === "existing");
            }
            if (delayedEpic) {
                await seedPlan(root, "epic-a", "# Retained Epic with only an independent child", {
                    classification: "PROJECT",
                    planId: "retained-delayed-epic",
                    status: "ready_for_work",
                });
            } else await saveEpic(root, "ready_for_decomposition");
            const name = "epic-a/independent";
            const descriptor = childDescriptor("Independent");
            if (targetChoice === "legacy saved") {
                await seedPlan(root, name, "# Independent legacy draft", {
                    classification: "PLANNED_CHANGE",
                    parentPlan: "epic-a",
                    order: 1,
                    status: "draft",
                    planId: "legacy-independent-child",
                    targetBranch,
                });
            }

            if (targetChoice === "changed-after-opt-out") {
                await checkoutEpicDecomposition.materializeDrafts(root, "epic-a", [
                    { ...descriptor, targetBranch: null },
                ]);
            }
            let epicTarget: string | undefined;
            if (delayedEpic) {
                await checkoutEpicDecomposition.materializeDrafts(root, "epic-a", [{ ...descriptor, targetBranch }]);
                assertEquals(await readEpicDeliveryState(root, "epic-a"), null);
                assertEquals(await git(root, ["branch", "--list", "epic/epic-a"]), "");
            } else {
                const tool = createSlicerFinalizeTool({ cwd: root, planName: "epic-a" });
                const finalized = await executeFinalizeTool(tool, {
                    confirmation: "Finalize independent child",
                    children: [
                        targetChoice === "legacy saved"
                            ? descriptor
                            : { ...descriptor, targetBranch: usesDefault ? null : targetBranch },
                        { ...childDescriptor("Inherited sibling"), order: 2 },
                    ],
                });
                assertEquals(finalized.details.status, "ready_for_work");
                epicTarget = await git(root, ["rev-parse", "feature-base"]);
            }
            if (targetChoice === "changed-after-opt-out") {
                await checkoutEpicDecomposition.materializeDrafts(root, "epic-a", [descriptor]);
            }
            const opened = await resolvePlanWithPrimaryRecovery(root, name);
            assert(opened.plan);
            assertEquals(opened.plan.attrs.targetBranch, usesDefault ? undefined : targetBranch);
            assertEquals(opened.plan.attrs.inheritEpicTargetBranch, false);
            let readyRoot = root;
            let approvedDocument: Pick<LoadedPlan, "body" | "attrs" | "revision"> = opened.plan;
            if (linked || targetChoice === "legacy saved") {
                const prepared = await checkoutPlanning.prepareSession({
                    projectRoot: root,
                    planName: name,
                    expectedRevision: opened.plan.revision,
                });
                assert(prepared.plan);
                assertEquals(prepared.plan.attrs.planId, opened.plan.attrs.planId);
                assertEquals(prepared.plan.attrs.inheritEpicTargetBranch, false);
                assertEquals(prepared.plan.attrs.targetBranch, targetBranch);
                assertEquals(prepared.documentRoot === root, false);
                readyRoot = prepared.documentRoot;
                approvedDocument = prepared.plan;
            }
            await seedPlan(
                readyRoot,
                name,
                approvedDocument.body,
                {
                    ...approvedDocument.attrs,
                    status: "ready_for_work",
                },
                { expectedRevision: approvedDocument.revision },
            );
            const hostedSession = attachRecorder(
                new HostedSession({ id: `independent-${targetChoice}`, cwd: root }),
                makeUi(),
            );
            const reviewed: Array<{ name: string; branch: string; diff: string }> = [];
            hostedSession.setInteractionAdapter({
                requestInteraction: (request) => {
                    if (request.type === "select" && request._meta?.presentation === "code_review_offer") {
                        return { outcome: "selected", value: "open" };
                    }
                    if (request.type === "code_review") {
                        reviewed.push({
                            name: String(request._meta?.planName),
                            branch: String(request._meta?.targetBranch),
                            diff: String(request._meta?.diffText),
                        });
                        return { outcome: "accepted", _meta: { approved: true } };
                    }
                    throw new Error(`Unexpected interaction for independent child: ${request.type}`);
                },
            });
            const workflow = await startActiveExecutionWorkflow({
                cwd: root,
                planName: name,
                expectedPlanId: opened.plan.attrs.planId,
                host: sessionExecutionPreparationHost(hostedSession),
            });
            assert(workflow.executionCwd);
            assertEquals((await listEntries(root))[0]?.baseCommit, childTarget);
            assertEquals((await listEntries(root))[0]?.baseBranch, targetBranch);
            assertEquals(
                await readFile(join(workflow.executionCwd, "unrelated.txt"), "utf8"),
                "Keep the target contents.\n",
            );
            assertEquals(
                await git(workflow.executionCwd, ["ls-tree", "-r", "--name-only", "HEAD", "docs/plans"]),
                `docs/plans/${name}.md`,
            );
            const executionPlan = await checkoutPlanDocuments.open(workflow.executionCwd).load(name);
            assert(executionPlan);
            assertEquals(executionPlan.attrs.planId, opened.plan.attrs.planId);
            assertEquals(executionPlan.attrs.inheritEpicTargetBranch, false);
            await seedPlan(
                workflow.executionCwd,
                name,
                executionPlan.body,
                {
                    ...executionPlan.attrs,
                    status: "reviewed",
                },
                { expectedRevision: executionPlan.revision },
            );
            await fsWriteFile(join(workflow.executionCwd, "delivered.txt"), "Independent delivery.\n");
            await git(workflow.executionCwd, ["add", "delivered.txt"]);
            await git(workflow.executionCwd, ["commit", "-m", "Implement the independent child"]);
            sessionValidationFeedback.setProgress(
                hostedSession,
                createValidationProgress({
                    kind: "workflow",
                    stage: "cycle",
                    outcome: "running",
                    cycle: 1,
                    maxCycles: 3,
                    checks: { ci: "passed", semanticReview: "passed", humanReview: "pending", merge: "pending" },
                }),
            );
            const result = await runValidationLoop({
                hostedSession,
                planName: name,
                planContent: executionPlan.body,
                triageMeta: executionPlan.attrs,
                git: createGitPort(),
                workRecordMnemotecaPort: createWorkRecordMnemotecaFixture(),
                semanticReviewPort: NO_ISOLATED_AGENT_PORT,
            });
            const validationErrors =
                result.kind === "verified"
                    ? ""
                    : await readFile(join(getHomeDir(), ".wld", "debug", "validation-errors.jsonl"), "utf8").catch(
                          () => "",
                      );
            assertEquals(result.kind, "verified", [JSON.stringify(result), validationErrors].join("\n"));
            assertEquals(reviewed.length, 1);
            assertEquals(reviewed[0].name, name);
            assertEquals(reviewed[0].branch, targetBranch);
            assertStringIncludes(reviewed[0].diff, "delivered.txt");
            assertEquals(await git(root, ["show", `${targetBranch}:delivered.txt`]), "Independent delivery.");
            assertEquals(await git(root, ["show", `${targetBranch}:unrelated.txt`]), "Keep the target contents.");
            assertEquals(
                await git(root, ["ls-tree", "-r", "--name-only", targetBranch, "docs/plans"]),
                `docs/plans/${name}.md`,
            );
            if (delayedEpic) {
                const docs = checkoutPlanDocuments.open(root);
                const parent = await docs.load("epic-a");
                assert(parent);
                const targetHead = await git(root, ["rev-parse", targetBranch]);
                const branch = "epic/epic-a";
                await setCustomSetting(
                    "worktree_setup_command",
                    "echo retained-gate-paused >&2; exit 7",
                    "project",
                    root,
                );
                const menu = await openEpicGateMenuFixture(root);
                try {
                    await seedPlan(root, "historical", "# Closed branchless Epic", {
                        classification: "PROJECT",
                        planId: "historical-branchless-epic",
                        status: "verified",
                        epicCompletionMode: "done_enough",
                    });
                    await seedPlan(root, "historical/attested", "# Independently attested legacy child", {
                        classification: "PLANNED_CHANGE",
                        parentPlan: "historical",
                        planId: "historical-attested-child",
                        status: "user_verified",
                        inheritEpicTargetBranch: false,
                        targetBranch,
                    });
                    assertEquals(await readEpicDeliveryState(root, "historical"), null);
                    const historical = await menu.open("historical");
                    assertEquals(
                        historical.optionsShown.some(({ value }) => value === "integration_gate"),
                        false,
                    );
                    assertEquals(await git(root, ["branch", "--list", "epic/historical"]), "");

                    const sibling = await seedPlan(root, "epic-a/pending", "# Ordinary pending child", {
                        classification: "PLANNED_CHANGE",
                        parentPlan: "epic-a",
                        planId: "retained-pending-sibling",
                        status: "draft",
                        order: 2,
                    });
                    const blocked = await menu.open("epic-a");
                    assertEquals(
                        blocked.optionsShown.some(({ value }) => value === "integration_gate"),
                        false,
                    );
                    assertEquals(await readEpicDeliveryState(root, "epic-a"), null);
                    await fsRm(sibling);

                    const observed = await readEpicDeliveryState(root, "epic-a");
                    assertEquals(observed?.head, null);
                    assertEquals(observed?.branch, branch);
                    assertEquals(
                        observed?.children.map(({ name, settled }) => [name, settled]),
                        [[name, true]],
                    );
                    const browsed = await menu.open("epic-a");
                    assertEquals(
                        browsed.optionsShown.some(({ value }) => value === "integration_gate"),
                        true,
                    );
                    assertEquals(await git(root, ["branch", "--list", branch]), "");
                    assertEquals((await docs.load("epic-a"))?.revision, parent.revision);
                    assertEquals(await git(root, ["rev-parse", targetBranch]), targetHead);

                    const first = await menu.open("epic-a", true);
                    assertStringIncludes(first.messages.join("\n"), "retained-gate-paused");
                    assertEquals((await docs.load("epic-a"))?.attrs.status, "implemented");
                    const head = await git(root, ["rev-parse", branch]);
                    const retry = await menu.open("epic-a", true);
                    assertEquals(
                        retry.optionsShown.some(({ value }) => value === "integration_gate"),
                        true,
                    );
                    assertStringIncludes(retry.messages.join("\n"), "retained-gate-paused");
                    assertEquals(await git(root, ["rev-parse", branch]), head);
                    assertEquals(await git(root, ["rev-parse", targetBranch]), targetHead);
                    assertEquals(await git(root, ["ls-tree", "--name-only", branch, "delivered.txt"]), "");
                } finally {
                    menu.close();
                }
                return;
            }
            assertEquals(await git(root, ["rev-parse", "feature-base"]), epicTarget);
            const mixed = await readEpicDeliveryState(root, "epic-a");
            assertEquals(
                mixed?.children.map(({ name, settled }) => [name, settled]),
                [
                    ["epic-a/independent", true],
                    ["epic-a/inherited-sibling", false],
                ],
            );
            assertEquals(mixed?.allSettled, false);
            if (linked) {
                assertEquals(result.epicContinuation?.projectRoot, root);
                assertEquals(result.epicContinuation?.resolution?.childPlanName, "epic-a/inherited-sibling");
                assertEquals(await checkoutPlanDocuments.open(primary).load("epic-a"), null);
                assertEquals(await checkoutPlanDocuments.open(primary).load(name), null);
            }
        });
    };
    test(`an independent retained child executes and delivers from its local Plan with ${targetChoice} target`, () =>
        targetChoice === "retained delayed Epic"
            ? withRuntimeCommandFixture("retained-delayed-epic-menu-", deliver)
            : deliver());
}

for (const targetChoice of ["named", "default"] as const) {
    test(`an independent retained child refuses a conflicting Plan on its ${targetChoice} target`, async () => {
        const root = await checkoutFixture.checkout();
        await withRetainedPlanFixture(root, async () => {
            const name = "epic-a/independent";
            const targetBranch = targetChoice === "default" ? "main" : "child-target";
            if (targetChoice === "default") await git(root, ["branch", "-M", "main"]);
            else await git(root, ["switch", "-c", targetBranch]);
            await seedPlan(root, name, "# Another Plan", {
                classification: "PLANNED_CHANGE",
                planId: "different-child",
                status: "draft",
                parentPlan: "epic-a",
            });
            await git(root, ["add", "docs/plans"]);
            await git(root, ["commit", "-m", "Publish a conflicting Plan on the independent target"]);
            const before = await git(root, ["rev-parse", "HEAD"]);
            await git(root, targetChoice === "default" ? ["switch", "-c", "authoring", "HEAD~1"] : ["switch", "-"]);
            await saveEpic(root, "ready_for_decomposition");
            const [created] = await checkoutEpicDecomposition.materializeDrafts(root, "epic-a", [
                { ...childDescriptor("Independent"), targetBranch: targetChoice === "default" ? null : targetBranch },
            ]);
            const document = await checkoutPlanDocuments.open(root).load(name);
            assert(document);
            await seedPlan(
                root,
                name,
                document.body,
                { ...document.attrs, status: "ready_for_work" },
                {
                    expectedRevision: document.revision,
                },
            );
            await rejects(
                startActiveExecutionWorkflow({
                    cwd: root,
                    planName: name,
                    expectedPlanId: created.metadata.planId,
                }),
                /different or unverified Plan ID/,
            );
            assertEquals(await git(root, ["rev-parse", targetBranch]), before);
            assertStringIncludes(await git(root, ["show", `${targetBranch}:docs/plans/${name}.md`]), "different-child");
            assertEquals(await listEntries(root), []);
            assertEquals((await checkoutPlanDocuments.open(root).load(name))?.attrs.planId, created.metadata.planId);
        });
    });
}

test("an interrupted independent setup reuses its frozen default without accepting a later retarget", async () => {
    const root = await checkoutFixture.checkout();
    await withRetainedPlanFixture(root, async () => {
        await git(root, ["branch", "-M", "main"]);
        await mkdir(join(root, ".wld"), { recursive: true });
        await fsWriteFile(
            join(root, ".wld/settings.json"),
            JSON.stringify({
                worktree_setup_command: "echo expected-setup-failure >&2; exit 7",
            }),
        );
        await git(root, ["add", "-f", ".wld/settings.json"]);
        await git(root, ["commit", "-m", "Configure an unsuccessful first setup"]);
        const base = await git(root, ["rev-parse", "main"]);
        await git(root, ["branch", "alternate"]);
        await git(root, ["switch", "-c", "authoring"]);
        await saveEpic(root, "ready_for_decomposition");
        const [created] = await checkoutEpicDecomposition.materializeDrafts(root, "epic-a", [
            { ...childDescriptor("Independent"), targetBranch: null },
        ]);
        const name = created.name;
        const local = await checkoutPlanDocuments.open(root).load(name);
        assert(local);
        await seedPlan(
            root,
            name,
            local.body,
            { ...local.attrs, status: "ready_for_work" },
            {
                expectedRevision: local.revision,
            },
        );
        const hostedSession = attachRecorder(new HostedSession({ id: "independent-retry", cwd: root }), makeUi());
        const start = () =>
            startActiveExecutionWorkflow({
                cwd: root,
                planName: name,
                expectedPlanId: local.attrs.planId,
                host: sessionExecutionPreparationHost(hostedSession),
            });
        await rejects(start, /expected-setup-failure/);
        const [attempt] = await listEntries(root);
        assert(attempt);
        assertEquals(attempt.baseBranch, "main");
        assertEquals(attempt.baseCommit, base);
        assertEquals(await workflowExecutionSetup.readStatus(attempt.path), "pending");
        await git(root, ["config", "init.defaultBranch", "alternate"]);
        const plans = checkoutPlanDocuments.open(attempt.path);
        const pending = await plans.load(name);
        assert(pending);
        assertEquals(pending.attrs.targetBranch, undefined);
        assertEquals(pending.attrs.worktreeBaseBranch, "main");
        assertEquals(parsePlanFrontMatter(pending.markdown).attrs.worktreeBaseBranch, undefined);
        const targetPath = pending.path;
        await fsWriteFile(
            targetPath,
            injectFrontMatter("# Divergent attempt Plan", {
                classification: "PLANNED_CHANGE",
                status: "ready_for_work",
                parentPlan: "epic-a",
                inheritEpicTargetBranch: false,
                planId: "divergent-attempt-plan",
            }),
        );
        await rejects(start, /different Plan/);
        assertStringIncludes(await readFile(targetPath, "utf8"), "divergent-attempt-plan");
        await fsWriteFile(targetPath, pending.markdown);
        await checkoutPlanUpdates.saveDefinition(
            attempt.path,
            name,
            { targetBranch: "alternate" },
            {
                expectedRevision: pending.revision,
                expectedPlanId: pending.attrs.planId,
            },
        );
        hostedSession.setInteractionAdapter({
            requestInteraction: (request) => {
                assertEquals(request.type, "text");
                assertStringIncludes(request.prompt, "Worktree setup did not complete");
                return { outcome: "text", value: "" };
            },
        });
        await rejects(start, /targets main, but plan targets alternate/);
        const retargeted = await plans.load(name);
        assert(retargeted);
        assertEquals(retargeted.attrs.targetBranch, "alternate");
        await fsWriteFile(targetPath, pending.markdown);
        const resumed = await start();
        assertEquals(resumed.worktreeId, attempt.id);
        assertEquals(resumed.executionCwd, attempt.path);
        assertEquals(resumed.worktreeBaseBranch, "main");
        assertEquals((await listEntries(root)).length, 1);
        assertEquals(await workflowExecutionSetup.readStatus(attempt.path), "prepared");
        assertEquals((await plans.load(name))?.attrs.status, "in_progress");
        assertEquals(await git(root, ["branch", "--show-current"]), "authoring");
    });
});

test("Legacy retained branch aliases inherit while a published child supersedes an older local target", async () => {
    const root = await checkoutFixture.checkout();
    await withRetainedPlanFixture(root, async () => {
        await git(root, ["update-ref", "refs/remotes/origin/feature-base", "HEAD"]);
        await git(root, ["branch", "release"]);
        await saveEpic(root, "ready_for_decomposition");
        const documents = checkoutPlanDocuments.open(root);
        const epic = await documents.load("epic-a");
        assert(epic);
        const child = {
            classification: "PLANNED_CHANGE",
            parentPlan: "epic-a",
            status: "draft",
        } as const;
        const target = join(root, "published-target");
        await git(root, ["worktree", "add", "-b", "feature-base", target]);
        assert((await projects.checkout.admit(target)).kind === "existing");
        await seedPlan(target, "epic-a", epic.body, epic.attrs);
        await seedPlan(target, "epic-a/published", "# Committed inherited child", {
            ...child,
            planId: "published-inherited",
            targetBranch: "feature-base",
        });
        await git(target, ["add", "docs/plans"]);
        await git(target, ["commit", "-m", "Publish the inherited child"]);
        await git(root, ["update-ref", "refs/remotes/origin/feature-base", "feature-base"]);
        await git(root, ["worktree", "remove", target]);
        const stale = await seedPlan(root, "epic-a/published", "# Older draft with a different target", {
            ...child,
            planId: "published-inherited",
            targetBranch: "release",
        });
        const staleText = await readFile(stale, "utf8");
        await seedPlan(root, "epic-a/alias", "# Legacy alias", {
            ...child,
            planId: "legacy-alias",
            targetBranch: "origin/feature-base",
        });
        const alias = await checkoutPlanLocations.inspect(root, "epic-a/alias");
        assertEquals(alias.plan?.attrs.inheritEpicTargetBranch, undefined);
        await git(root, ["branch", "origin/feature-base"]);
        const literal = await checkoutPlanLocations.inspect(root, "epic-a/alias");
        assertEquals(literal.plan?.attrs.inheritEpicTargetBranch, false);

        const published = await checkoutPlanLocations.inspect(root, "epic-a/published");
        assertEquals(published.plan?.attrs.targetBranch, "feature-base");
        assertEquals(published.plan?.attrs.inheritEpicTargetBranch, undefined);
        assertStringIncludes(published.plan?.body ?? "", "Committed inherited child");
        assertEquals(await readFile(stale, "utf8"), staleText);
    });
});
