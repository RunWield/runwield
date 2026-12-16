import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import { approvalHash, openPlanStore } from "@runwield/plan-store";
import { projects } from "@runwield/projects";
import { setExactProjectCustomSetting } from "@runwield/pi-ai/settings";
import { openCheckoutWorkflow } from "@runwield/workflow/checkout";
import { workflowExecutionPreferences } from "@runwield/workflow/execution-preferences";
import { planTriage } from "@runwield/workflow/state";
import { readValidationCheckpoint } from "@runwield/workflow/validation-attempt";
import { withRuntimeCommandFixture } from "../../../apps/cli/cmd/testing/runtime-command-fixture.ts";
import { configureFixtureIdentity, git } from "../../git-test-fixture.ts";
import { makeManagedSessionFixture } from "../session-runtime/testing/managed-session-fixture.ts";

test("an interrupted semantic repair resumes its saved Plan and worktree in one successor", async () => {
    await withRuntimeCommandFixture(
        "deferred-validation-repair-",
        async ({ homeDir, projectRoot, setModelResponseFactories }) => {
            await git(projectRoot, ["init", "-b", "main"]);
            await configureFixtureIdentity(projectRoot);
            await writeFile(join(projectRoot, ".gitignore"), ".wld/\n");
            await writeFile(join(projectRoot, "implementation.txt"), "before\n");
            await git(projectRoot, ["add", "."]);
            await git(projectRoot, ["commit", "-m", "Project baseline"]);

            const project = await projects.open(projectRoot);
            const { plans } = openPlanStore(project);
            const draft = await plans.write({
                name: "deferred-repair",
                body: "# Deferred repair\n\nThe file must contain the reviewed setting.",
                initialSettings: { targetBranch: "main", humanReviewMode: "none" },
            });
            await plans.approve(draft.id, approvalHash(draft.body));
            setExactProjectCustomSetting("verification_command", "printf 'mechanical check passed'", projectRoot);
            await workflowExecutionPreferences.update(projectRoot, "project", {
                key: "autoGenerateWorkRecords",
                enabled: false,
            });
            const workflow = await openCheckoutWorkflow({ cwd: projectRoot, planId: draft.id, planName: draft.name });
            const attempt = await workflow.startOrResume();
            const execution = { ...attempt.state, writer: undefined };
            const { executionCwd } = execution;
            assert(executionCwd);
            await writeFile(join(executionCwd, "implementation.txt"), "incomplete\n");
            await attempt.acceptCompletion({ executionReport: "Saved implementation for review." });
            await attempt.release();

            const fixture = await makeManagedSessionFixture({ home: homeDir, projectRoot });
            let handle = fixture.openRuntime("test", "validation-before-restart");
            try {
                const repairPrompts: string[] = [];
                setModelResponseFactories([
                    () =>
                        fauxAssistantMessage(
                            fauxToolCall("review_diff", { command: "show", path: "implementation.txt" }),
                        ),
                    () =>
                        fauxAssistantMessage(
                            fauxToolCall("review_complete", {
                                approved: false,
                                feedback: "The reviewed setting is missing.",
                                findings: [
                                    {
                                        title: "Missing reviewed setting",
                                        requirement: "The file must contain the reviewed setting.",
                                        evidence: "implementation.txt contains incomplete.",
                                    },
                                ],
                            }),
                        ),
                    (context) => {
                        repairPrompts.push(JSON.stringify(context.messages));
                        return fauxAssistantMessage(fauxText("The repair is still in progress."));
                    },
                ]);
                const validation = {
                    planName: draft.name,
                    triageMeta: planTriage(await plans.get(draft.id)),
                    executionContext: execution,
                    trigger: "load_plan" as const,
                };
                const paused = await handle.runtime.runValidation(handle.adoptedSessionId, validation);
                assert.equal(paused?.kind, "paused", paused?.reason ?? "Expected validation to pause");
                const saved = readValidationCheckpoint(await plans.get(draft.id));
                assert.equal(saved?.step, "repair");
                assert(saved.repair?.generation);
                assert.equal(repairPrompts.length, 1);
                assert.match(repairPrompts[0], /reviewed setting/);
                const before = handle.store.listSessionTranscriptSegments(fixture.session.runwieldSessionId);
                assert.deepEqual(
                    before.map(({ kind }) => kind),
                    ["planning", "semantic_repair"],
                );

                handle = await fixture.restartRuntime(handle, "validation-after-restart");
                let repairRead = "";
                setModelResponseFactories([
                    (context) => {
                        repairPrompts.push(JSON.stringify(context.messages));
                        return fauxAssistantMessage(fauxToolCall("read", { path: "implementation.txt" }));
                    },
                    (context) => {
                        repairRead = JSON.stringify(context.messages);
                        return fauxAssistantMessage(
                            fauxText("I still need to fix the reviewed setting before reporting."),
                        );
                    },
                ]);
                const reopened = await handle.runtime.promptUserTurn(handle.adoptedSessionId, {
                    initialRequest: "continue",
                });
                assert.equal(reopened.ok, true);
                assert.equal(repairPrompts.length, 2);
                assert.match(repairPrompts[1], /reviewed setting/);
                assert.equal(
                    readValidationCheckpoint(await plans.get(draft.id))?.repair?.generation,
                    saved.repair.generation,
                );
                const after = handle.store.listSessionTranscriptSegments(fixture.session.runwieldSessionId);
                assert.deepEqual(
                    after.map(({ segmentId }) => segmentId),
                    before.map(({ segmentId }) => segmentId),
                );
                assert.match(repairRead, /"toolName":"read"[^\n]*incomplete/);
                assert.equal(await readFile(join(executionCwd, "implementation.txt"), "utf8"), "incomplete\n");
            } finally {
                await handle.close();
                await fixture.cleanup();
            }
        },
    );
});
