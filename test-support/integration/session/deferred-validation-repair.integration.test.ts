import { test } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fauxAssistantMessage, fauxText, fauxToolCall, getSystemMessageText } from "@earendil-works/pi-ai";
import { approvalHash, openPlanStore } from "@runwield/plan-store";
import { projects } from "@runwield/projects";
import { setExactProjectCustomSetting } from "@runwield/pi-ai/settings";
import { openCheckoutWorkflow } from "@runwield/workflow/checkout";
import { workflowExecutionPreferences } from "@runwield/workflow/execution-preferences";
import { planTriage } from "@runwield/workflow/state";
import { readValidationCheckpoint } from "@runwield/workflow/validation-attempt";
import type { ValidationHostResume } from "@runwield/workflow/host-contract";
import { runValidationAttempt } from "@runwield/workflow/validation-supervisor";
import { withRuntimeCommandFixture } from "../../../apps/cli/cmd/testing/runtime-command-fixture.ts";
import { configureFixtureIdentity, git } from "../../git-test-fixture.ts";
import { makeManagedSessionFixture } from "../session-runtime/testing/managed-session-fixture.ts";
import { makePublicationOutcomeFixture } from "../workflow/testing/publication-outcome-fixture.ts";

test("CORE-VAL-23: rejected implementation checkpoint routes to Core repair and validates after fix", async () => {
    await withRuntimeCommandFixture(
        "checkpoint-repair-",
        async ({ homeDir, projectRoot, setModelResponseFactories }) => {
            await git(projectRoot, ["init", "-b", "main"]);
            await configureFixtureIdentity(projectRoot);
            await writeFile(join(projectRoot, ".gitignore"), ".wld/\n");
            await writeFile(join(projectRoot, "implementation.txt"), "before\n");
            await git(projectRoot, ["add", "."]);
            await git(projectRoot, ["commit", "-m", "Project baseline"]);
            const hooks = join(projectRoot, ".git", "hooks");
            await git(projectRoot, ["config", "core.hooksPath", hooks]);
            await writeFile(
                join(hooks, "pre-commit"),
                `#!/bin/sh
            grep -qx fixed implementation.txt || { echo 'checkpoint stdout'; echo 'checkpoint stderr' >&2; exit 1; }
            printf 'formatted\\n' > implementation.txt
        `,
                { mode: 0o755 },
            );
            const { plans } = openPlanStore(await projects.open(projectRoot));
            const draft = await plans.write({
                name: "checkpoint",
                body: "# Plan\n\nSet implementation.txt to the accepted value.",
            });
            const approved = await plans.approve(draft.id, approvalHash(draft.body));
            setExactProjectCustomSetting("verification_command", "grep -qx formatted implementation.txt", projectRoot);
            setExactProjectCustomSetting("codereview", "none", projectRoot);
            setExactProjectCustomSetting("worktree_setup_command", "true", projectRoot);
            for (const key of ["autoGenerateWorkRecords", "autoMergePlansIntoTargetBranch"] as const)
                await workflowExecutionPreferences.update(projectRoot, "project", {
                    key,
                    enabled: key === "autoMergePlansIntoTargetBranch",
                });
            const fixture = await makeManagedSessionFixture({ home: homeDir, projectRoot });
            const handle = fixture.openRuntime("test", "implementation-checkpoint-repair");
            const sessionId = handle.adoptedSessionId;
            const messages: string[] = [];
            handle.runtime.subscribeSessionEvents(sessionId, (event) => {
                if (event.type === "system_status") messages.push(event.message);
            });
            try {
                setModelResponseFactories([
                    () =>
                        fauxAssistantMessage(
                            fauxToolCall("write", { path: "implementation.txt", content: "rejected\n" }),
                        ),
                    () =>
                        fauxAssistantMessage(
                            fauxToolCall("task_completed", { message: "Updated implementation.txt." }),
                        ),
                    () => fauxAssistantMessage(fauxToolCall("read", { path: "implementation.txt" })),
                    (context) => {
                        const input = JSON.stringify(context.messages);
                        assert.match(input, /checkpoint stdout/);
                        assert.match(input, /checkpoint stderr/);
                        assert.match(input, /"toolName":"read"[^\n]*rejected/);
                        assert.doesNotMatch(input, /merge conflict/i);
                        return fauxAssistantMessage(fauxText("I need approval to fix the rejected value."));
                    },
                ]);
                const paused = await handle.runtime.executeApprovedPlan(sessionId, {
                    planName: approved.name,
                    triageMeta: planTriage(approved),
                });
                assert.equal(paused.kind, "paused", JSON.stringify(paused));
                const pending = await plans.get(draft.id);
                assert.equal(pending.state.status, "in_progress");
                assert.equal(readValidationCheckpoint(pending)?.step, "repair");
                assert.equal(pending.validationCounts?.ciRuns, 0);
                assert.equal(handle.runtime.getSessionSnapshot(sessionId)?.activeAgent, "reviewer-feedback-engineer");
                setModelResponseFactories([
                    () =>
                        fauxAssistantMessage(fauxToolCall("write", { path: "implementation.txt", content: "fixed\n" })),
                    () =>
                        fauxAssistantMessage(fauxToolCall("task_completed", { message: "Fixed the hook rejection." })),
                    async () => {
                        assert.equal((await plans.get(draft.id)).state.status, "implemented");
                        return fauxAssistantMessage(
                            fauxToolCall("review_diff", { command: "show", path: "implementation.txt" }),
                        );
                    },
                    () => fauxAssistantMessage(fauxToolCall("review_complete", { approved: true })),
                ]);
                const resumed = await handle.runtime.promptUserTurn(sessionId, {
                    initialRequest: "Fix the rejected value.",
                });
                assert.equal(resumed.ok, true);
                const saved = await plans.get(draft.id);
                assert.equal(saved.state.executionId, pending.state.executionId);
                assert.equal(saved.state.status, "verified", JSON.stringify(messages));
                assert.equal(saved.validationCounts?.ciRuns, 1);
                assert.equal(saved.validationCounts?.fullReviews, 1);
                assert.equal(await git(projectRoot, ["show", "main:implementation.txt"]), "formatted");
                assert.ok(saved.state.publication.status === "published");
                assert.deepEqual(
                    saved.state.publication.hookAdjustments?.map(({ site }) => site),
                    ["implementation_checkpoint"],
                );
                assert.ok(messages.includes("Git hook adjusted: implementation.txt."));
                assert.doesNotMatch(messages.join("\n"), /halted before validation/i);
            } finally {
                await handle.close();
                await fixture.cleanup();
            }
        },
    );
});

test("CORE-PUB-27: failed execution setup repairs in Core before plans.start", async () => {
    await withRuntimeCommandFixture(
        "startup-setup-repair-",
        async ({ homeDir, projectRoot, setModelResponseFactories }) => {
            await git(projectRoot, ["init", "-b", "main"]);
            await configureFixtureIdentity(projectRoot);
            await writeFile(join(projectRoot, ".gitignore"), ".wld/\n");
            await writeFile(join(projectRoot, "setup.sh"), "echo startup-out; echo startup-err >&2; exit 7\n");
            await writeFile(join(projectRoot, "implementation.txt"), "before\n");
            await git(projectRoot, ["add", "."]);
            await git(projectRoot, ["commit", "-m", "Project baseline"]);
            const { plans } = openPlanStore(await projects.open(projectRoot));
            const draft = await plans.write({ name: "startup setup", body: "# Plan\n\nUpdate implementation.txt." });
            const approved = await plans.approve(draft.id, approvalHash(draft.body));
            setExactProjectCustomSetting("worktree_setup_command", "sh setup.sh", projectRoot);
            setExactProjectCustomSetting(
                "verification_command",
                "grep -qx implemented implementation.txt",
                projectRoot,
            );
            setExactProjectCustomSetting("codereview", "none", projectRoot);
            for (const key of ["autoGenerateWorkRecords", "autoMergePlansIntoTargetBranch"] as const)
                await workflowExecutionPreferences.update(projectRoot, "project", {
                    key,
                    enabled: key === "autoMergePlansIntoTargetBranch",
                });
            const fixture = await makeManagedSessionFixture({ home: homeDir, projectRoot });
            const handle = fixture.openRuntime("test", "startup-setup-repair");
            const messages: string[] = [];
            handle.runtime.subscribeSessionEvents(handle.adoptedSessionId, (event) => {
                if (event.type === "system_status") messages.push(event.message);
            });
            try {
                setModelResponseFactories([
                    async (context) => {
                        const input = JSON.stringify(context.messages);
                        for (const text of ["sh setup.sh", "startup-out", "startup-err"])
                            assert.ok(input.includes(text));
                        const pending = (await plans.get(draft.id)).state;
                        assert.equal(pending.status, "ready_for_work");
                        assert.equal(pending.executionId, undefined);
                        return fauxAssistantMessage(
                            fauxToolCall("write", {
                                path: "setup.sh",
                                content: "printf 'installed\\n' > installed.txt\n",
                            }),
                        );
                    },
                    () => fauxAssistantMessage(fauxToolCall("task_completed", { message: "Fixed startup setup." })),
                    () =>
                        fauxAssistantMessage(
                            fauxToolCall("write", { path: "implementation.txt", content: "implemented\n" }),
                        ),
                    () => fauxAssistantMessage(fauxToolCall("task_completed", { message: "Updated implementation." })),
                    () =>
                        fauxAssistantMessage(
                            fauxToolCall("review_diff", { command: "show", path: "implementation.txt" }),
                        ),
                    () => fauxAssistantMessage(fauxToolCall("review_diff", { command: "show", path: "setup.sh" })),
                    () => fauxAssistantMessage(fauxToolCall("review_diff", { command: "show", path: "installed.txt" })),
                    () => fauxAssistantMessage(fauxToolCall("review_complete", { approved: true })),
                ]);
                const result = await handle.runtime.executeApprovedPlan(handle.adoptedSessionId, {
                    planName: approved.name,
                    triageMeta: planTriage(approved),
                });
                const saved = await plans.get(draft.id);
                assert.equal(saved.state.status, "verified", JSON.stringify({ result, messages }));
                assert.equal(await git(projectRoot, ["show", "main:installed.txt"]), "installed");
                assert.ok(messages.includes("Worktree setup adjusted: installed.txt."));
                assert.ok(saved.state.publication.status === "published");
                assert.deepEqual(
                    saved.state.publication.hookAdjustments?.map(({ site, files }) => ({ site, files })),
                    [{ site: "setup", files: ["installed.txt"] }],
                );
                assert.equal(saved.validationCounts?.ciRuns, 1);
                assert.equal(saved.validationCounts?.fullReviews, 1);
            } finally {
                await handle.close();
                await fixture.cleanup();
            }
        },
    );
});

test("CORE-PUB-27: startup setup that moves HEAD pauses Core without starting the Plan", async () => {
    await withRuntimeCommandFixture("startup-history-move-", async ({ homeDir, projectRoot }) => {
        await git(projectRoot, ["init", "-b", "main"]);
        await configureFixtureIdentity(projectRoot);
        await git(projectRoot, ["commit", "--allow-empty", "-m", "Project baseline"]);
        const { plans } = openPlanStore(await projects.open(projectRoot));
        const draft = await plans.write({ name: "startup history move", body: "# Plan\n\nUpdate the project." });
        const approved = await plans.approve(draft.id, approvalHash(draft.body));
        setExactProjectCustomSetting(
            "worktree_setup_command",
            "git switch --detach HEAD && printf keep > history-proof.txt",
            projectRoot,
        );
        const fixture = await makeManagedSessionFixture({ home: homeDir, projectRoot });
        const handle = fixture.openRuntime("test", "startup-history-move");
        const sessionId = handle.adoptedSessionId;
        let prompted = false;
        try {
            handle.runtime.setInteractionAdapter(sessionId, {
                async requestInteraction(request) {
                    if (request.type !== "select" || !request.prompt?.includes("Worktree setup moved Git HEAD."))
                        return { outcome: "canceled" };
                    assert.deepEqual(
                        request.options?.map(({ value }) => value),
                        ["edit_command", "stop"],
                    );
                    const saved = await plans.get(draft.id);
                    assert.equal(saved.state.status, "ready_for_work");
                    assert.equal(saved.state.executionId, undefined);
                    prompted = true;
                    return { outcome: "selected", value: "stop" };
                },
            });
            const result = await handle.runtime.executeApprovedPlan(sessionId, {
                planName: approved.name,
                triageMeta: planTriage(approved),
            });
            assert.ok("paused" in result && result.paused, JSON.stringify(result));
            assert.ok(prompted);
            assert.equal((await plans.get(draft.id)).state.executionId, undefined);
        } finally {
            await handle.close();
            await fixture.cleanup();
        }
    });
});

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
                settings: { targetBranch: "main", humanReviewMode: "none" },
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
                    async (context) => {
                        repairPrompts.push(JSON.stringify(context.messages));
                        await writeFile(join(executionCwd, "implementation.txt"), "incomplete repair edit\n");
                        return fauxAssistantMessage(fauxText("The repair is still in progress."));
                    },
                ]);
                const validation = {
                    planName: draft.name,
                    triageMeta: planTriage(await plans.get(draft.id)),
                    executionContext: execution,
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
                const resumed = await handle.runtime.runValidation(handle.adoptedSessionId, validation);
                assert.equal(resumed?.kind, "paused", JSON.stringify(resumed));
                assert.equal(
                    readValidationCheckpoint(await plans.get(draft.id))?.repair?.generation,
                    saved.repair.generation,
                );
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
                assert.equal(
                    await readFile(join(executionCwd, "implementation.txt"), "utf8"),
                    "incomplete repair edit\n",
                );
            } finally {
                await handle.close();
                await fixture.cleanup();
            }
        },
    );
});

test("Core rechecks an edit made just before the saved repair prompt", async () => {
    await withRuntimeCommandFixture(
        "repair-dispatch-drift-",
        async ({ homeDir, projectRoot, setModelResponseFactories }) => {
            const { plans, planId, executionCwd, state, dispose } = await makePublicationOutcomeFixture(projectRoot);
            setExactProjectCustomSetting(
                "verification_command",
                `grep -qx 'updated feature' feature.txt || { echo 'Check failed on the old feature'; exit 1; }`,
                projectRoot,
            );
            setExactProjectCustomSetting("codereview", "none", projectRoot);
            await workflowExecutionPreferences.update(projectRoot, "project", {
                key: "autoGenerateWorkRecords",
                enabled: false,
            });
            const fixture = await makeManagedSessionFixture({ home: homeDir, projectRoot });
            const handle = fixture.openRuntime("test", "repair-dispatch-drift");
            let edited = false;
            const unsubscribe = handle.runtime.subscribeSessionEvents(handle.adoptedSessionId, (event) => {
                if (event.type !== "agent_changed" || event.agentName !== "reviewer-feedback-engineer" || edited)
                    return;
                writeFileSync(join(executionCwd, "feature.txt"), "updated feature\n");
                edited = true;
            });
            try {
                const prompts: string[] = [];
                setModelResponseFactories([
                    (context) => {
                        prompts.push(JSON.stringify(context.messages));
                        return fauxAssistantMessage(
                            fauxToolCall("review_diff", { command: "show", path: "feature.txt" }),
                        );
                    },
                    () => fauxAssistantMessage(fauxToolCall("review_complete", { approved: true })),
                ]);
                const result = await handle.runtime.runValidation(handle.adoptedSessionId, {
                    planName: (await plans.get(planId)).name,
                    executionContext: state,
                });
                assert(edited, "Expected a checkout edit when the repair Agent activated.");
                assert.equal(prompts.length, 1);
                assert.doesNotMatch(prompts[0], /Check failed on the old feature/);
                const saved = await plans.get(planId);
                assert.equal(result?.kind, "verified", JSON.stringify(result));
                assert.equal(saved.validationCounts?.ciRuns, 2);
                assert.equal(saved.validationCounts?.ciRepairs ?? 0, 0);
                assert.equal(await git(projectRoot, ["show", "main:feature.txt"]), "updated feature");
            } finally {
                unsubscribe();
                await handle.close();
                await fixture.cleanup();
                await dispose();
            }
        },
    );
});

test("CORE-REV-8: the native Reviewer gets full review instructions for an externally changed patch", async () => {
    await withRuntimeCommandFixture(
        "native-full-review-",
        async ({ homeDir, projectRoot, setModelResponseFactories }) => {
            const { plans, planId, executionCwd, dispose } = await makePublicationOutcomeFixture(projectRoot);
            const plan = await plans.get(planId);
            setExactProjectCustomSetting("verification_command", "true", projectRoot);
            setExactProjectCustomSetting("codereview", "always", projectRoot);
            const writer = await plans.lock(planId, "seed the review limit");
            const advance = (hostResume?: ValidationHostResume) =>
                runValidationAttempt({
                    projectRoot,
                    planName: plan.name,
                    writer,
                    hostResume,
                    runtime: { kind: "host" },
                });
            try {
                let result = await advance();
                for (let round = 1; round <= 3; round++) {
                    const review = result.hostRequest;
                    assert.equal(review?.kind, "reviewer");
                    const rejected = await advance({
                        kind: "reviewer",
                        identity: review.identity,
                        outcome: {
                            approved: false,
                            findings:
                                round === 1
                                    ? [{ title: "The feature is incomplete." }]
                                    : [
                                          {
                                              id: "R1-1",
                                              title: "The feature is incomplete.",
                                              status: "fix_rejected",
                                              rejectionReason: "No change.",
                                          },
                                      ],
                        },
                        coverage: [
                            { scope: "full", path: "feature.txt", start: 0, end: Buffer.byteLength(review.fullDiff) },
                        ],
                    });
                    const repair = rejected.hostRequest;
                    assert.equal(repair?.kind, "repair", rejected.reason ?? "Expected repair");
                    result = await advance({
                        kind: "task_completed",
                        identity: repair.identity,
                        report: "Please recheck.",
                    });
                }
                assert.equal(result.hostRequest?.kind, "decision");
                assert.equal(result.hostRequest.identity.key, "semantic_limit");
            } finally {
                await plans.unlock(writer);
            }

            await writeFile(join(executionCwd, "feature.txt"), "externally updated feature\n");
            const fixture = await makeManagedSessionFixture({ home: homeDir, projectRoot });
            const handle = fixture.openRuntime("test", "native-full-review");
            try {
                let systemPrompt = "";
                setModelResponseFactories([
                    (context) => {
                        systemPrompt = context.messages
                            .filter((message) => message.role === "system")
                            .map(getSystemMessageText)
                            .join("\n");
                        return fauxAssistantMessage(
                            fauxToolCall("review_diff", { command: "show", path: "feature.txt" }),
                        );
                    },
                    () =>
                        fauxAssistantMessage(
                            fauxToolCall("review_complete", {
                                approved: true,
                                findings: [
                                    { id: "R1-1", title: "The feature is incomplete.", status: "fix_confirmed" },
                                ],
                            }),
                        ),
                ]);
                handle.runtime.setInteractionAdapter(handle.adoptedSessionId, {
                    requestInteraction: (request) =>
                        request.type === "select"
                            ? { outcome: "selected", value: "continue" }
                            : { outcome: "canceled" },
                });
                const result = await handle.runtime.runValidation(handle.adoptedSessionId, { planName: plan.name });
                assert.match(
                    systemPrompt,
                    /Finding one issue does not finish the round/,
                    result?.reason ?? "Expected the full review prompt",
                );
                assert.doesNotMatch(systemPrompt, /Do Not Re-Derive the Plan/);
                assert.equal((await plans.get(planId)).validationCounts?.fullReviews, 4);
            } finally {
                await handle.close();
                await fixture.cleanup();
                await dispose();
            }
        },
    );
});

test("ordinary replies continue a named Quick Fix Plan repair and its completion restarts CI", async () => {
    await withRuntimeCommandFixture(
        "deferred-mechanical-repair-",
        async ({ homeDir, projectRoot, setModelResponseFactories }) => {
            await git(projectRoot, ["init", "-b", "main"]);
            await configureFixtureIdentity(projectRoot);
            await writeFile(join(projectRoot, ".gitignore"), ".wld/\ncheck-runs.log\n");
            await writeFile(join(projectRoot, "implementation.txt"), "before\n");
            await git(projectRoot, ["add", "."]);
            await git(projectRoot, ["commit", "-m", "Project baseline"]);
            const { plans } = openPlanStore(await projects.open(projectRoot));
            const draft = await plans.write({
                name: "failed-check-repair",
                body: "# Failed check repair\n\nSet implementation.txt to the confirmed value.",
                settings: { classification: "QUICK_FIX", targetBranch: "main", humanReviewMode: "none" },
            });
            await plans.approve(draft.id, approvalHash(draft.body));
            setExactProjectCustomSetting(
                "verification_command",
                "echo checked >> check-runs.log; grep -qx confirmed implementation.txt",
                projectRoot,
            );
            const checkout = await openCheckoutWorkflow({ cwd: projectRoot, planId: draft.id, planName: draft.name });
            const attempt = await checkout.startOrResume();
            const execution = { ...attempt.state, writer: undefined };
            const { executionCwd } = execution;
            assert(executionCwd);
            await writeFile(join(executionCwd, "implementation.txt"), "worktree-only-value\n");
            await attempt.acceptCompletion({ executionReport: "Implementation ready for validation." });
            await attempt.release();

            const fixture = await makeManagedSessionFixture({ home: homeDir, projectRoot });
            let handle = fixture.openRuntime("test", "mechanical-before-restart");
            let sessionId = handle.adoptedSessionId;
            const question = "Which file needs a decision?";
            const blocker = "Should I replace the temporary project setting?";
            const reply = "I need your decision before changing the file.";
            const followUp = "Can we leave the other settings as they are?";
            const followUpReply = "Yes. I will change only the file we discussed.";
            const direction = "Yes, set the approved value now.";
            const checkpoint = async () => readValidationCheckpoint(await plans.get(draft.id));
            const checkRuns = () => readFile(join(executionCwd, "check-runs.log"), "utf8");
            const segments = () => handle.store.listSessionTranscriptSegments(fixture.session.runwieldSessionId);
            const activeAgent = () => handle.runtime.getSessionSnapshot(sessionId)?.activeAgent;
            try {
                setModelResponseFactories([
                    () => fauxAssistantMessage(fauxToolCall("read", { path: "implementation.txt" })),
                    () => fauxAssistantMessage(fauxText(blocker)),
                ]);
                const triageMeta = planTriage(await plans.get(draft.id));
                assert.equal(triageMeta.classification, "QUICK_FIX");
                const paused = await handle.runtime.runValidation(sessionId, {
                    planName: draft.name,
                    triageMeta,
                    executionContext: execution,
                });
                assert.equal(paused?.kind, "paused", paused?.reason ?? "Expected validation to pause");
                const pending = await checkpoint();
                assert.equal(pending?.step, "repair");
                const generation = pending.repair?.generation;
                assert(generation);
                assert.equal(await checkRuns(), "checked\n");
                const before = segments().map(({ segmentId }) => segmentId);
                const foreground = activeAgent();

                let modelInput = "";
                setModelResponseFactories([
                    (context) => {
                        modelInput = JSON.stringify(context.messages);
                        return fauxAssistantMessage(fauxText(reply));
                    },
                ]);
                assert.equal((await handle.runtime.promptUserTurn(sessionId, { initialRequest: question })).ok, true);
                assert.match(modelInput, /"toolName":"read"[^\n]*worktree-only-value/);
                assert(modelInput.includes(blocker));
                assert(modelInput.includes(question));
                assert.equal(activeAgent(), foreground);
                assert.deepEqual(await checkpoint(), pending);
                assert.equal(await checkRuns(), "checked\n");
                setModelResponseFactories([
                    (context) => {
                        modelInput = JSON.stringify(context.messages);
                        return fauxAssistantMessage(fauxText(followUpReply));
                    },
                ]);
                assert.equal((await handle.runtime.promptUserTurn(sessionId, { initialRequest: followUp })).ok, true);
                for (const text of [blocker, question, reply, followUp, "worktree-only-value"])
                    assert(modelInput.includes(text), `Second repair reply lost: ${text}`);
                assert.equal(foreground, "reviewer-feedback-engineer");
                assert.equal(activeAgent(), foreground);
                assert.deepEqual(await checkpoint(), pending);
                assert.equal(await checkRuns(), "checked\n");
                assert.equal(before.length, 2);
                assert.deepEqual(
                    segments().map(({ segmentId }) => segmentId),
                    before,
                );

                handle = await fixture.restartRuntime(handle, "mechanical-after-restart");
                const resumed = await handle.runtime.resumeSession({
                    cwd: projectRoot,
                    sessionId: fixture.session.runwieldSessionId,
                });
                sessionId = resumed.sessionId;
                assert.equal(activeAgent(), foreground);
                assert.equal(await checkRuns(), "checked\n");
                assert.deepEqual(
                    segments().map(({ segmentId }) => segmentId),
                    before,
                );
                let resumedInput = "";
                setModelResponseFactories([
                    (context) => {
                        resumedInput = JSON.stringify(context.messages);
                        return fauxAssistantMessage(
                            fauxToolCall("write", { path: "implementation.txt", content: "confirmed\n" }),
                        );
                    },
                    () => fauxAssistantMessage(fauxToolCall("task_completed", { message: "Set the confirmed value." })),
                    () => fauxAssistantMessage(fauxText("AI review still in progress.")),
                ]);
                assert.equal((await handle.runtime.promptUserTurn(sessionId, { initialRequest: direction })).ok, true);
                for (const text of [
                    blocker,
                    question,
                    reply,
                    followUp,
                    followUpReply,
                    direction,
                    "worktree-only-value",
                ])
                    assert(resumedInput.includes(text), `Resumed repair lost: ${text}`);
                assert.equal(resumedInput.split("RunWield validation found a problem.").length, 2);
                assert.deepEqual(
                    segments().map(({ segmentId }) => segmentId),
                    before,
                );
                assert.equal(await readFile(join(executionCwd, "implementation.txt"), "utf8"), "confirmed\n");
                assert.equal(await readFile(join(projectRoot, "implementation.txt"), "utf8"), "before\n");
                assert.equal(await checkRuns(), "checked\nchecked\n");
                assert.equal((await checkpoint())?.repairCompletedOperationId, generation);
                assert.equal((await checkpoint())?.step, "review");
                assert.equal((await checkpoint())?.lastRepairReport, "Set the confirmed value.");
                assert.notEqual(activeAgent(), foreground);
            } finally {
                await handle.close();
                await fixture.cleanup();
            }
        },
    );
});

test("loading another Plan does not resume the Session's pending validation repair", async () => {
    await withRuntimeCommandFixture(
        "deferred-repair-plan-selection-",
        async ({ homeDir, projectRoot, setModelResponseFactories }) => {
            const { plans, planId, state, dispose } = await makePublicationOutcomeFixture(projectRoot);
            const planA = await plans.get(planId);
            const draft = await plans.write({ name: "other-plan", body: "# Other Plan\n\nMake a separate change." });
            const planB = await plans.approve(draft.id, approvalHash(draft.body));
            setExactProjectCustomSetting("verification_command", "false", projectRoot);
            const fixture = await makeManagedSessionFixture({ home: homeDir, projectRoot });
            const handle = fixture.openRuntime("test", "repair-plan-selection");
            const sessionId = handle.adoptedSessionId;
            try {
                setModelResponseFactories([
                    () => fauxAssistantMessage(fauxText("I need a decision before fixing the failed check.")),
                ]);
                const paused = await handle.runtime.runValidation(sessionId, {
                    planName: planA.name,
                    executionContext: state,
                });
                assert.equal(paused?.kind, "paused", paused?.reason ?? "Expected validation to pause");
                const pending = readValidationCheckpoint(await plans.get(planA.id));
                assert.equal(pending?.step, "repair");

                const selected = await handle.runtime.runValidation(sessionId, {
                    planName: planB.name,
                });
                assert.equal(selected?.planName, planB.name);
                assert.equal(selected.reason, `Leave ${planA.name} before validating ${planB.name} in this Session.`);
                assert.deepEqual(readValidationCheckpoint(await plans.get(planA.id)), pending);
            } finally {
                await handle.close();
                await fixture.cleanup();
                await dispose();
            }
        },
    );
});

test("CORE-PUB-27: a saved Core staging setup repair can continue before a merge exists", async () => {
    await withRuntimeCommandFixture(
        "staging-setup-repair-",
        async ({ homeDir, projectRoot, setModelResponseFactories }) => {
            const { project, plans, planId, state, dispose } = await makePublicationOutcomeFixture(projectRoot);
            const stage = join(project.path, "staging", planId);
            await git(projectRoot, ["commit", "--allow-empty", "-m", "Advance landing without a conflict"]);
            setExactProjectCustomSetting("verification_command", "true", projectRoot);
            setExactProjectCustomSetting("codereview", "none", projectRoot);
            setExactProjectCustomSetting("worktree_setup_command", "echo setup-needs-repair >&2; exit 7", projectRoot);
            await workflowExecutionPreferences.update(projectRoot, "project", {
                key: "autoGenerateWorkRecords",
                enabled: false,
            });
            const fixture = await makeManagedSessionFixture({ home: homeDir, projectRoot });
            const handle = fixture.openRuntime("test", "staging-setup-repair");
            const sessionId = handle.adoptedSessionId;
            try {
                setModelResponseFactories([
                    () => fauxAssistantMessage(fauxToolCall("review_diff", { command: "show", path: "feature.txt" })),
                    () => fauxAssistantMessage(fauxToolCall("review_complete", { approved: true })),
                    (context) => {
                        assert.match(JSON.stringify(context.messages), /setup-needs-repair/);
                        return fauxAssistantMessage(fauxText("May I update the staging setup command?"));
                    },
                ]);
                const result = await handle.runtime.runValidation(sessionId, {
                    planName: (await plans.get(planId)).name,
                    executionContext: state,
                });
                assert.equal(result?.kind, "paused", JSON.stringify(result));
                const saved = readValidationCheckpoint(await plans.get(planId));
                assert.equal(saved?.publicationRepair?.setupPreMerge, true);
                assert.equal(saved?.publicationRepair?.setupOutput, "setup-needs-repair");
                setModelResponseFactories([
                    (context) => {
                        assert.match(JSON.stringify(context.messages), /May I update the staging setup command/);
                        return fauxAssistantMessage(
                            fauxToolCall("write", {
                                path: ".wld/settings.json",
                                content: JSON.stringify({
                                    worktree_setup_command: "printf 'setup fixed\\n' > stage-proof.txt",
                                }),
                            }),
                        );
                    },
                    () =>
                        fauxAssistantMessage(
                            fauxToolCall("task_completed", { message: "Corrected the staging command." }),
                        ),
                ]);
                assert.ok(
                    (
                        await handle.runtime.promptUserTurn(sessionId, {
                            initialRequest: "Yes, fix the staging setup command.",
                        })
                    ).ok,
                );
                const plan = await plans.get(planId);
                assert.ok(plan.state.publication.status === "published");
                assert.equal(await git(projectRoot, ["show", "main:stage-proof.txt"]), "setup fixed");
                assert.deepEqual(
                    plan.state.publication.hookAdjustments?.map(({ site, files }) => ({ site, files })),
                    [{ site: "setup", files: ["stage-proof.txt"] }],
                );
            } finally {
                await handle.close();
                await fixture.cleanup();
                await git(projectRoot, ["worktree", "remove", "--force", stage]).catch(() => {});
                await dispose();
            }
        },
    );
});

test("R4-16: two dispatched publication repairs preserve the recovery pause", async () => {
    await withRuntimeCommandFixture(
        "exhausted-publication-repair-",
        async ({ homeDir, projectRoot, setModelResponseFactories }) => {
            const { project, plans, planId, state, dispose } = await makePublicationOutcomeFixture(projectRoot);
            await writeFile(join(projectRoot, "feature.txt"), "landing feature\n");
            await git(projectRoot, ["commit", "-am", "Change the landing branch"]);
            setExactProjectCustomSetting("verification_command", "true", projectRoot);
            setExactProjectCustomSetting("codereview", "none", projectRoot);
            const fixture = await makeManagedSessionFixture({ home: homeDir, projectRoot });
            const handle = fixture.openRuntime("test", "publication-repair");
            try {
                const reportUnresolved = () =>
                    fauxAssistantMessage(fauxToolCall("task_completed", { message: "Checked the staging checkout." }));
                setModelResponseFactories([
                    () => fauxAssistantMessage(fauxToolCall("review_diff", { command: "show", path: "feature.txt" })),
                    () => fauxAssistantMessage(fauxToolCall("review_complete", { approved: true })),
                    reportUnresolved,
                    reportUnresolved,
                ]);
                const result = await handle.runtime.runValidation(handle.adoptedSessionId, {
                    planName: (await plans.get(planId)).name,
                    executionContext: state,
                });
                const checkpoint = readValidationCheckpoint(await plans.get(planId));
                assert.equal(checkpoint?.publicationRepair?.unresolvedCompletions, 2);
                assert.equal(result?.kind, "paused", JSON.stringify(result));
                assert.match(result.reason ?? "", /Two publication repairs did not pass staging checks/);
                assert.match(await git(join(project.path, "staging", planId), ["ls-files", "-u"]), /feature.txt/);
            } finally {
                await handle.close();
                await fixture.cleanup();
                await dispose();
            }
        },
    );
});

test("publication repair preserves staging through an unresolved report and recovery in a new Session", async () => {
    await withRuntimeCommandFixture(
        "deferred-publication-repair-",
        async ({ homeDir, projectRoot, setModelResponseFactories }) => {
            const { project, plans, planId, executionCwd, state, dispose } =
                await makePublicationOutcomeFixture(projectRoot);
            const stage = join(project.path, "staging", planId);
            await writeFile(join(projectRoot, "feature.txt"), "landing feature\n");
            await git(projectRoot, ["commit", "-am", "Change the landing branch"]);
            const target = await git(projectRoot, ["rev-parse", "HEAD"]);
            setExactProjectCustomSetting("verification_command", "true", projectRoot);
            setExactProjectCustomSetting("codereview", "none", projectRoot);
            const fixture = await makeManagedSessionFixture({ home: homeDir, projectRoot });
            const handle = fixture.openRuntime("test", "publication-repair");
            const sessionId = handle.adoptedSessionId;
            const repairNotice = "Repairing publication conflicts in the saved staging checkout.";
            let repairNotices = 0;
            const countRepairNotices = (id: string) => {
                handle.runtime.subscribeSessionEvents(id, (event) => {
                    if (event.type === "system_status" && event.message === repairNotice) repairNotices++;
                });
            };
            countRepairNotices(sessionId);
            try {
                setModelResponseFactories([
                    () => fauxAssistantMessage(fauxToolCall("review_diff", { command: "show", path: "feature.txt" })),
                    () => fauxAssistantMessage(fauxToolCall("review_complete", { approved: true })),
                    () => fauxAssistantMessage(fauxText("I need a decision about the merge conflict.")),
                ]);
                const result = await handle.runtime.runValidation(sessionId, {
                    planName: (await plans.get(planId)).name,
                    executionContext: state,
                });
                assert.equal(result?.kind, "paused", JSON.stringify(result));
                assert.equal(handle.runtime.getSessionSnapshot(sessionId)?.activeAgent, "reviewer-feedback-engineer");
                const pending = readValidationCheckpoint(await plans.get(planId));
                assert.equal(pending?.step, "publication_repair");
                assert(pending.publicationRepair);
                assert.equal(repairNotices, 1, "The saved handoff must not repeat the repair notice.");

                let modelInput = "";
                setModelResponseFactories([
                    () => fauxAssistantMessage(fauxToolCall("read", { path: "feature.txt" })),
                    (context) => {
                        modelInput = JSON.stringify(context.messages);
                        return fauxAssistantMessage(
                            fauxToolCall("task_completed", { message: "I resolved the conflict." }),
                        );
                    },
                    () => fauxAssistantMessage(fauxText("The merge still needs a resolution.")),
                ]);
                assert.equal(
                    (
                        await handle.runtime.promptUserTurn(sessionId, {
                            initialRequest: "Show me the conflicting lines.",
                        })
                    ).ok,
                    true,
                );
                assert.match(modelInput, /I need a decision about the merge conflict/);
                assert.match(modelInput, /"toolName":"read"[^\n]*<<<<<<<[^\n]*landing feature[^\n]*delivered feature/);
                assert.equal(await git(projectRoot, ["rev-parse", "main"]), target);
                assert.equal(await readFile(join(executionCwd, "feature.txt"), "utf8"), "delivered feature\n");
                assert.match(await git(stage, ["ls-files", "-u"]), /feature.txt/);
                const plan = await plans.get(planId);
                const saved = readValidationCheckpoint(plan);
                assert.equal(plan.state.publication.status, "failed");
                assert.equal(saved?.step, "publication_repair");
                assert.equal(saved.publicationRepair?.unresolvedCompletions, 1);
                assert.notEqual(saved.publicationRepair?.generation, pending.publicationRepair.generation);
                assert.notEqual(saved.repairCompletedOperationId, pending.publicationRepair.generation);
                assert.equal(handle.runtime.getSessionSnapshot(sessionId)?.activeAgent, "reviewer-feedback-engineer");
                assert.deepEqual(
                    handle.store
                        .listSessionTranscriptSegments(fixture.session.runwieldSessionId)
                        .map(({ kind }) => kind),
                    ["planning", "validation_repair", "validation_repair"],
                );

                assert.equal(repairNotices, 2, "The next repair round must show one new notice.");
                await handle.runtime.closeSession(sessionId);
                const recovery = await handle.runtime.createSession({ cwd: projectRoot });
                const recoveryId = recovery.sessionId;
                countRepairNotices(recoveryId);
                let recoveryInput = "";
                setModelResponseFactories([
                    (context) => {
                        recoveryInput = JSON.stringify(context.messages);
                        return fauxAssistantMessage(fauxText("The saved merge is ready for a resolution."));
                    },
                ]);
                const planName = (await plans.get(planId)).name;
                const resumed = await handle.runtime.runValidation(recoveryId, { planName });
                assert.equal(resumed?.kind, "paused", JSON.stringify(resumed));
                assert.equal(repairNotices, 3, "The recovery Session must show one repair notice.");
                assert.match(recoveryInput, /Finish and stage the remaining resolutions/);
                assert(!recoveryInput.includes("I need a decision about the merge conflict."));
                const recovered = readValidationCheckpoint(await plans.get(planId));
                assert.equal(recovered?.step, "publication_repair");
                assert.notEqual(recovered.publicationRepair?.generation, saved.publicationRepair?.generation);
                assert.equal(recovered.publicationRepair?.unresolvedCompletions, 1);
                assert.match(await git(stage, ["ls-files", "-u"]), /feature.txt/);

                await writeFile(join(stage, "feature.txt"), "resolved feature\n");
                await git(stage, ["add", "feature.txt"]);
                setModelResponseFactories([
                    () => fauxAssistantMessage(fauxToolCall("task_completed", { message: "Staged the resolution." })),
                ]);
                assert.equal(
                    (
                        await handle.runtime.promptUserTurn(recoveryId, {
                            initialRequest: "Publish the staged resolution.",
                        })
                    ).ok,
                    true,
                );
                assert.equal((await plans.get(planId)).state.publication.status, "published");
                assert.equal(repairNotices, 3, "Completing the repair must not repeat the notice.");
                assert.equal(handle.runtime.getRuntimeActiveExecutionWorkflow(recoveryId), null);
                assert.notEqual(
                    handle.runtime.getSessionSnapshot(recoveryId)?.activeAgent,
                    "reviewer-feedback-engineer",
                );
                await handle.runtime.switchAgent(recoveryId, { agentName: "guide" });
                const nextRequest = "Tell me where to find the help menu.";
                let nextModelInput = "";
                setModelResponseFactories([
                    (context) => {
                        nextModelInput = JSON.stringify(context.messages);
                        return fauxAssistantMessage(fauxText("Open the Help menu from the toolbar."));
                    },
                ]);
                assert.equal(
                    (await handle.runtime.promptUserTurn(recoveryId, { initialRequest: nextRequest })).ok,
                    true,
                );
                assert(nextModelInput.includes(nextRequest));
                assert.equal(handle.runtime.getSessionSnapshot(recoveryId)?.activeAgent, "guide");
            } finally {
                await handle.close();
                await fixture.cleanup();
                await git(projectRoot, ["worktree", "remove", "--force", stage]).catch(() => {});
                await dispose();
            }
        },
    );
});

test("Code Review keeps replies on an unchanged patch and saves a requested repair separately", async () => {
    await withRuntimeCommandFixture(
        "deferred-code-review-repair-",
        async ({ homeDir, projectRoot, setModelResponseFactories }) => {
            const { plans, planId, executionCwd, state, dispose } = await makePublicationOutcomeFixture(projectRoot);
            const checkLog = join(executionCwd, "repair-done");
            setExactProjectCustomSetting("verification_command", "echo checked >> repair-done", projectRoot);
            setExactProjectCustomSetting("codereview", "always", projectRoot);
            const fixture = await makeManagedSessionFixture({ home: homeDir, projectRoot });
            const handle = fixture.openRuntime("test", "review-repair");
            const sessionId = handle.adoptedSessionId;
            const segments = () => handle.store.listSessionTranscriptSegments(fixture.session.runwieldSessionId);
            let reviewTurns = 0;
            let reviewPatch: string | undefined;
            let reviewReply = "";
            let repairInput = "";
            try {
                handle.runtime.setInteractionAdapter(sessionId, {
                    async requestInteraction(request) {
                        if (request.type !== "code_review") return { outcome: "canceled" };
                        reviewTurns++;
                        if (reviewTurns === 1) {
                            reviewPatch = request._meta?.diffText;
                            return {
                                outcome: "accepted",
                                _meta: { conversationTurn: true, feedback: "What does the patch change?" },
                            };
                        }
                        assert.equal(reviewTurns, 2);
                        assert.match(reviewPatch ?? "", /\+delivered feature/);
                        assert.equal(request._meta?.diffText, reviewPatch);
                        reviewReply = JSON.stringify(request._meta?.reviewConversation?.events);
                        assert.equal(await readFile(checkLog, "utf8"), "checked\n");
                        assert.equal(segments().length, 1);
                        assert.equal(readValidationCheckpoint(await plans.get(planId))?.step, "human");
                        return {
                            outcome: "accepted",
                            _meta: { feedback: "Change the feature text before publishing." },
                        };
                    },
                });
                setModelResponseFactories([
                    () => fauxAssistantMessage(fauxToolCall("review_diff", { command: "show", path: "feature.txt" })),
                    () => fauxAssistantMessage(fauxToolCall("review_complete", { approved: true })),
                    () => fauxAssistantMessage(fauxText("The patch changes only the feature text.")),
                    () => fauxAssistantMessage(fauxToolCall("read", { path: "feature.txt" })),
                    (context) => {
                        repairInput = JSON.stringify(context.messages);
                        return fauxAssistantMessage(fauxText("What should the new feature text be?"));
                    },
                ]);
                const result = await handle.runtime.runValidation(sessionId, {
                    planName: (await plans.get(planId)).name,
                    executionContext: state,
                });
                assert.equal(result?.kind, "paused", JSON.stringify(result));
                assert.equal(reviewTurns, 2);
                assert.match(reviewReply, /The patch changes only the feature text/);
                assert.match(repairInput, /Change the feature text before publishing/);
                assert.match(repairInput, /"toolName":"read"[^\n]*delivered feature/);
                assert.equal(handle.runtime.getSessionSnapshot(sessionId)?.activeAgent, "reviewer-feedback-engineer");
                assert.equal(await readFile(checkLog, "utf8"), "checked\n");
                const pending = readValidationCheckpoint(await plans.get(planId));
                assert.equal(pending?.step, "repair");
                assert.equal(pending.repair?.trigger, "human");
                assert.deepEqual(
                    segments().map(({ kind }) => kind),
                    ["planning", "validation_repair"],
                );
            } finally {
                await handle.close();
                await fixture.cleanup();
                await dispose();
            }
        },
    );
});
