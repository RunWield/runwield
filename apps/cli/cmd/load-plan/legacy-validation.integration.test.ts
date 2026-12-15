import { checkoutPlanDocuments } from "@runwield/plans/checkout-plan-documents";
import { importPlans } from "@runwield/plans/plan-import";
import { openCheckoutWorkflow } from "@runwield/workflow/checkout";
import { inspectPlanFixtureController } from "../../../../test-support/integration/plans/testing/plan-state-fixture.ts";
import process from "node:process";
import {
    mkdir as fsMkdir,
    mkdtemp as fsMkdtemp,
    readFile as fsReadFile,
    realpath as fsRealpath,
    rm as fsRm,
    writeFile as fsWriteFile,
} from "node:fs/promises";
import { test } from "node:test";
import { tmpdir } from "node:os";
import {
    assertEquals,
    assertExists,
    assertRejects,
    assertStringIncludes,
} from "../../../../test-support/assertions.ts";
import { join } from "node:path";
import { getHomeDir } from "@runwield/resources/home";

import { defineCommittedGitFixture, git } from "../../../../test-support/git-test-fixture.ts";
import { createGitPort } from "@runwield/project-runtime/git-port";
import { enterProjectRuntime, resolveProjectRuntimeLayout } from "@runwield/project-runtime/layout";
import { HostedSession } from "@runwield/session-runtime/host";
import { createInteractiveSessionRuntime as createSessionRuntime } from "@runwield/session-runtime/services";
import { findById } from "@runwield/project-runtime/test-fixtures";
import type { ControllerRecord } from "@runwield/plans/controller-state";
import { makeValidationCheckpoint } from "@runwield/workflow/state";
import { sessionMechanicalValidation } from "@runwield/session-runtime/mechanical-validation";
import { runWorkflowValidationToStableBoundary } from "@runwield/session-runtime/host/validation";
import { executeWorkflowTestTools } from "../../../../test-support/integration/workflow/testing/workflow-agent-tools.ts";
import { withRuntimeCommandFixture } from "../testing/runtime-command-fixture.ts";
import { runLoadPlanCommand } from "./index.ts";

const planPath = "docs/plans/demo.md";
const seed = defineCommittedGitFixture({
    ".gitignore": ".wld/\n",
    "implementation.txt": "before\n",
    [planPath]:
        "---\nplanId: migration-demo\nclassification: PLANNED_CHANGE\nstatus: ready_for_work\ntargetBranch: main\n---\n# Demo\n",
});

const stages = [
    { name: "uncommitted implementation", status: "in_progress", ci: 1, review: 1, reappeared: false },
    { name: "implementation complete", status: "implemented", ci: 1, review: 1, reappeared: false },
    { name: "interrupted CI", status: "implemented", checkpoint: "running", ci: 1, review: 1, reappeared: true },
    { name: "interrupted CI repair", status: "implemented", checkpoint: "paused", ci: 2, review: 1, reappeared: false },
    { name: "awaiting Reviewer", status: "validated_ci", ci: 0, review: 1, reappeared: false },
    { name: "awaiting human review", status: "reviewed", ci: 0, review: 0, reappeared: false },
] as const;

for (const stage of stages) {
    test(`legacy migration continues ${stage.name}${stage.reappeared ? " after old writes return" : ""} using the saved execution tree`, async () => {
        await withRuntimeCommandFixture("migration-validation-", async () => {
            const sandboxHome = process.env["WLD_TEST_SANDBOX_HOME"];
            delete process.env["WLD_TEST_SANDBOX_HOME"];
            const root = await fsRealpath(await seed.checkout());
            const directory = await fsRealpath(await fsMkdtemp(join(tmpdir(), "migration-validation-tree-")));
            const tree = join(directory, "execution");
            const runtime = createSessionRuntime();
            const hostedSession = new HostedSession({ id: crypto.randomUUID(), cwd: root });
            try {
                // Arrange the on-disk state produced by an older binary before explicit import.
                const baseCommit = await git(root, ["rev-parse", "HEAD"]);
                const baseTree = await git(root, ["rev-parse", "HEAD^{tree}"]);
                await git(root, ["worktree", "add", "-b", "worktree/demo", tree]);
                // The old runner recorded the approved Plan in a tree distinct from the branch point.
                await fsWriteFile(
                    join(tree, planPath),
                    (await fsReadFile(join(tree, planPath), "utf8")) + "\nApproved input.\n",
                );
                await git(tree, ["add", planPath]);
                await git(tree, ["commit", "-m", "Capture approved execution input"]);
                const executionBaselineTree = await git(tree, ["rev-parse", "HEAD^{tree}"]);
                const planText = `---\nplanId: migration-demo\nclassification: PLANNED_CHANGE\nstatus: ${stage.status}\ntargetBranch: main\n---\n# Demo\n`;
                await fsWriteFile(join(tree, planPath), planText);
                await fsWriteFile(join(tree, "implementation.txt"), "implemented\n");
                if (stage.status !== "in_progress") {
                    await git(tree, ["add", "."]);
                    await git(tree, ["commit", "-m", "Implementation before upgrade"]);
                }
                await fsMkdir(join(tree, ".wld"), { recursive: true });
                await fsWriteFile(
                    join(tree, ".wld", "settings.json"),
                    JSON.stringify({ verification_command: "git diff --check && test ! -f broken.txt" }),
                );
                const repair = stage.name === "interrupted CI repair";
                if (repair) await fsWriteFile(join(tree, "broken.txt"), "unfinished repair\n");
                const controller: ControllerRecord = {
                    version: 1,
                    revision: 7,
                    planId: "migration-demo",
                    planName: "demo",
                    state: {
                        documentWorktreeId: "attempt-demo",
                        executionMode: "worktree",
                        executionReport: "Implementation from the previous binary",
                        humanReviewMode: "always",
                        humanReviewDecision: null,
                        validationCiAttempts: repair ? 1 : 0,
                        validationSemanticRounds: 0,
                        ...("checkpoint" in stage
                            ? {
                                  validationCheckpoint: makeValidationCheckpoint({
                                      attemptId: "attempt-demo",
                                      generation: "before-upgrade",
                                      status: stage.status,
                                      phase: "mechanical",
                                      state: stage.checkpoint,
                                      ownerHostname: "previous-host",
                                      ownerPid: 1,
                                  }),
                              }
                            : {}),
                    },
                };
                const legacy = join(root, ".wld");
                await fsMkdir(join(legacy, "controller", "plans"), { recursive: true });
                await fsWriteFile(
                    join(legacy, "controller", "plans", "migration-demo.json"),
                    JSON.stringify(controller),
                );
                await fsWriteFile(
                    join(legacy, "worktrees.json"),
                    JSON.stringify({
                        version: 2,
                        entries: [
                            {
                                id: "attempt-demo",
                                planId: "migration-demo",
                                planName: "demo",
                                baseBranch: "main",
                                baseRef: "refs/heads/main",
                                baseCommit,
                                baseTree,
                                executionBaselineTree,
                                branch: "worktree/demo",
                                path: tree,
                                status: stage.status === "in_progress" ? "active" : "completed",
                                createdAt: "2026-09-01T00:00:00Z",
                                updatedAt: "2026-09-01T00:00:00Z",
                            },
                        ],
                    }),
                );
                await fsWriteFile(join(root, "implementation.txt"), "unrelated primary edits\n");
                const executionHead = await git(tree, ["rev-parse", "HEAD"]);
                const messages: string[] = [];
                const imported = await importPlans(root, join(tree, planPath));
                assertEquals(imported.kind, "committed");
                const saved = await checkoutPlanDocuments.open(root).load("demo");
                assertExists(saved);
                assertEquals(saved.attrs.planId, "migration-demo");
                assertEquals(saved.attrs.worktreeId, "attempt-demo");
                assertEquals(saved.attrs.validationCheckpoint, controller.state.validationCheckpoint);
                const { sessionId } = await runtime.createSession({ cwd: root, agentName: "router" });

                if (stage.reappeared) {
                    // The old binary flushes its saved controller after import.
                    const oldDirectory = join(root, ".wld", "controller", "plans");
                    await fsMkdir(oldDirectory, { recursive: true });
                    await fsWriteFile(join(oldDirectory, "migration-demo.json"), JSON.stringify(controller));
                    await fsWriteFile(join(root, ".wld", "worktrees.json"), '{"version":2,"entries":[]}');
                    await fsMkdir(join(tree, ".wld", "plan-locks"), { recursive: true });
                }
                // Open the imported Plan twice without continuing its workflow.
                for (let i = 0; i < 2; i++) {
                    await runLoadPlanCommand(["demo"], {
                        sessionRuntime: runtime,
                        sessionId,
                        uiAPI: {
                            abortActivePrompt: () => {},
                            appendSystemMessage: (message) => messages.push(message),
                            appendAgentMessageStart: () => ({ appendText: () => {} }),
                            requestRender: () => {},
                            promptSelect: () => Promise.resolve("cancel"),
                            promptText: () => Promise.resolve(null),
                            showModelSelector: () => {},
                        },
                        editor: {
                            disableSubmit: true,
                            setText: () => {},
                            setAutocompleteProvider: () => {},
                            handleInput: () => {},
                        },
                    });
                }
                assertStringIncludes(messages.join("\n"), `Status: ${stage.status}`);
                assertEquals(
                    await inspectPlanFixtureController(root, { planId: "migration-demo", planName: "demo" }),
                    controller,
                );
                const reloaded = await checkoutPlanDocuments.open(root).load("demo");
                assertEquals(reloaded?.revision, saved.revision);
                assertEquals(reloaded?.attrs.validationCheckpoint, controller.state.validationCheckpoint);
                assertEquals(await fsReadFile(join(tree, planPath), "utf8"), planText);
                assertEquals(await git(tree, ["rev-parse", "HEAD"]), executionHead);
                assertEquals(await fsReadFile(join(tree, "implementation.txt"), "utf8"), "implemented\n");
                if (repair) assertEquals(await fsReadFile(join(tree, "broken.txt"), "utf8"), "unfinished repair\n");

                // A fresh session has no cached workflow. Production resolves the
                // migrated execution identity and then drives the next real phases.
                if (stage.status === "in_progress") {
                    const entry = await findById(root, "attempt-demo");
                    assertExists(entry);
                    await (
                        await (
                            await openCheckoutWorkflow({ cwd: root, planName: "demo" })
                        ).resumeAttempt({ attemptId: entry.id })
                    ).acceptCompletion({});
                    assertEquals((await findById(root, "attempt-demo"))?.status, "completed");
                    assertEquals(await git(tree, ["status", "--porcelain"]), "");
                }
                let ciRuns = 0;
                let reviews = 0;
                let repairs = 0;
                let humanReviews = 0;
                hostedSession.setInteractionAdapter({
                    requestInteraction: (request) => {
                        assertEquals(request.type, "code_review");
                        humanReviews++;
                        return Promise.resolve({ outcome: "canceled" });
                    },
                });
                const result = await runWorkflowValidationToStableBoundary({
                    trigger: "session_resume",
                    hostedSession,
                    planName: "demo",
                    planContent: "# stale primary Plan",
                    triageMeta: { classification: "PLANNED_CHANGE", status: "ready_for_work" },
                    git: createGitPort(),
                    localCI: {
                        run: (options) => {
                            assertEquals(options.cwd, tree);
                            ciRuns++;
                            return sessionMechanicalValidation.run(options);
                        },
                    },
                    semanticReviewPort: {
                        runIsolatedAgentSession: async (options) => {
                            assertEquals(options.cwd, tree);
                            if (options.customTools?.some((tool) => tool.name === "review_diff")) {
                                reviews++;
                                await executeWorkflowTestTools(options, [
                                    { name: "review_diff", arguments: { command: "list" } },
                                    ...["implementation.txt", planPath, ".gitignore"].map((path) => ({
                                        name: "review_diff",
                                        arguments: { command: "show", path },
                                    })),
                                    { name: "review_complete", arguments: { approved: true, findings: [] } },
                                ]);
                            } else {
                                assertEquals(repair, true);
                                repairs++;
                                // The scripted external Engineer edits code, then calls
                                // the real completion tool. It never writes workflow state.
                                await fsRm(join(tree, "broken.txt"));
                                await executeWorkflowTestTools(options, [
                                    {
                                        name: "task_completed",
                                        arguments: { message: "Removed unfinished repair marker." },
                                    },
                                ]);
                            }
                            return [];
                        },
                    },
                    workRecordMnemotecaPort: {
                        run: () => Promise.reject(new Error("Must stop for human review before publication")),
                    },
                });
                const diagnostics =
                    JSON.stringify(result) +
                    "\n" +
                    (await fsReadFile(join(getHomeDir(), ".wld", "debug", "validation-errors.jsonl"), "utf8").catch(
                        () => "",
                    ));
                assertEquals(result.kind, "paused", diagnostics);
                assertEquals(humanReviews, 1, diagnostics);
                assertEquals(ciRuns, stage.ci);
                assertEquals(reviews, stage.review);
                assertEquals(repairs, repair ? 1 : 0);
                assertEquals((await checkoutPlanDocuments.open(root).load("demo"))?.attrs.status, "reviewed");
                assertEquals(await git(root, ["rev-parse", "HEAD"]), baseCommit);
                assertEquals(await fsReadFile(join(root, "implementation.txt"), "utf8"), "unrelated primary edits\n");
                assertEquals((await findById(root, "attempt-demo"))?.path, tree);
            } finally {
                runtime.closeAllSessions();
                hostedSession.dispose();
                if (sandboxHome === undefined) delete process.env["WLD_TEST_SANDBOX_HOME"];
                else process.env["WLD_TEST_SANDBOX_HOME"] = sandboxHome;
                await git(root, ["worktree", "remove", "--force", tree]).catch(() => {});
                await fsRm(root, { recursive: true });
                await fsRm(directory, { recursive: true });
            }
        });
    });
}

test("legacy writer returning after migration does not block current controller reads", async () => {
    await withRuntimeCommandFixture("migration-old-writer-", async () => {
        const sandboxHome = process.env["WLD_TEST_SANDBOX_HOME"];
        delete process.env["WLD_TEST_SANDBOX_HOME"];
        const root = await seed.checkout();
        try {
            const directory = join(root, ".wld", "controller", "plans");
            const path = join(directory, "migration-demo.json");
            const identity = { planId: "migration-demo", planName: "demo" };
            const record: ControllerRecord = {
                version: 1,
                revision: 1,
                ...identity,
                state: { executionMode: "non_git_in_place", executionReport: "Unsaved completion receipt" },
            };
            const bytes = JSON.stringify(record);
            await fsMkdir(directory, { recursive: true });
            await fsWriteFile(path, bytes);
            await assertRejects(() => inspectPlanFixtureController(root, identity), Error, "Workflow details pending");
            await enterProjectRuntime(root);
            assertEquals(await inspectPlanFixtureController(root, identity), record);

            // Simulate an old binary flushing its still-current record after the
            // new binary has moved the original directory. No conflicting edit.
            await fsMkdir(directory, { recursive: true });
            await fsWriteFile(path, bytes);
            assertEquals(await inspectPlanFixtureController(root, identity), record);
            assertEquals(await inspectPlanFixtureController(root, identity), record);
            assertEquals(
                await fsReadFile(
                    join(resolveProjectRuntimeLayout(root).primary.controllerPlansDir, "migration-demo.json"),
                    "utf8",
                ),
                bytes,
            );
        } finally {
            if (sandboxHome === undefined) delete process.env["WLD_TEST_SANDBOX_HOME"];
            else process.env["WLD_TEST_SANDBOX_HOME"] = sandboxHome;
            await fsRm(root, { recursive: true });
        }
    });
});
