import { scriptReviewAndRecord } from "../../../apps/cli/cmd/remote/testing/remote-runtime-workflows-fixture.ts";
import { checkoutPlanDocuments } from "@runwield/plans/checkout-plan-documents";
import { seedPlan } from "../../../src/shared/testing/plan-state-fixture.ts";
import { withRetainedPlanFixture } from "../../../src/shared/testing/retained-plan-fixture.ts";
import {
    mkdtemp as fsMkdtemp,
    readFile as fsReadFile,
    realpath as fsRealpath,
    rm as fsRm,
    writeFile as fsWriteFile,
} from "node:fs/promises";
import { test } from "node:test";
import { tmpdir } from "node:os";
import { assertEquals, assertExists, assertStringIncludes } from "../../../src/testing/assertions.ts";
import { join } from "node:path";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import { withRuntimeCommandFixture } from "../../../apps/cli/cmd/testing/runtime-command-fixture.ts";

import { defineCommittedGitFixture, git } from "../../../src/shared/git-test-fixture.ts";
import { createTestWorktreeAttempt } from "../../../src/shared/worktree-test-helpers.ts";
import { createInteractiveSessionRuntime as createSessionRuntime } from "@runwield/session-runtime/services";
import { setCustomSetting } from "@runwield/pi-ai/settings";
import { openFileSessionStore } from "@runwield/session-runtime/persistence/file-store";

import { SessionManager } from "@earendil-works/pi-coding-agent";
import { SessionHost, HostedSession } from "@runwield/session-runtime/host";
import { InteractiveSessionRuntime } from "@runwield/session-runtime/services";
import { RuntimeEventTypes } from "@runwield/session-runtime/events";
import { makeValidationCheckpoint } from "@runwield/workflow/state";
import { workflowMetrics } from "@runwield/workflow/metrics";
import { listPendingTaskCompletions, recordAcceptedTaskCompletion } from "@runwield/workflow/completion-outbox";
import { getLockHostname } from "@runwield/resources/locks";
import { seedPlanState } from "../../../src/shared/testing/plan-state-fixture.ts";
import { makeValidationProjectRoot } from "../workflow/validation-test-helpers.ts";
import { workflowSegmentHandoffs } from "@runwield/workflow/segment-handoff";
import { openCheckoutWorkflow } from "@runwield/workflow/checkout";
import { loadPlanActionEvidence } from "@runwield/plans/workflow-observations";

const repository = defineCommittedGitFixture({
    ".gitignore": ".wld/internal/\n",
    "implementation.txt": "before\n",
});

test("a dispatched semantic repair retries its exact report while a newer report remains pending", async () => {
    await withRuntimeCommandFixture(
        "semantic-repair-receipt-retry-",
        async ({ projectRoot, setModelResponseFactories }) => {
            const planName = "repair-retry";
            await makeValidationProjectRoot(
                planName,
                {
                    classification: "PLANNED_CHANGE",
                    status: "implemented",
                    executionMode: "non_git_in_place",
                },
                "# Repair retry\n",
                projectRoot,
            );
            const plan = await checkoutPlanDocuments.open(projectRoot).load(planName);
            assertExists(plan?.attrs.planId);
            const planId = plan.attrs.planId;
            const attempt = await (await openCheckoutWorkflow({ cwd: projectRoot, planName, planId })).resumeAttempt();
            const validationGeneration = crypto.randomUUID();
            const repairGeneration = crypto.randomUUID();
            const unrelatedGeneration = crypto.randomUUID();
            const unrelatedAttempt = crypto.randomUUID();
            const checkpoint = makeValidationCheckpoint({
                attemptId: "in-place",
                generation: validationGeneration,
                status: "implemented",
                phase: "mechanical",
                state: "awaiting_repair",
                repairKind: "semantic",
                repairGeneration,
                ownerPid: process.pid,
                ownerHostname: getLockHostname(),
            });
            await seedPlanState(projectRoot, planName, { validationCheckpoint: checkpoint }, plan.attrs, {
                expectedRevision: plan.revision,
            });
            const prepared = await loadPlanActionEvidence(projectRoot, planId);
            assertEquals(prepared.kind, "success");
            if (prepared.kind !== "success") throw new Error(prepared.message);
            const activeWorkflow = {
                ...attempt.state,
                executionStarted: true,
                validationContinuation: true,
                validationGeneration,
                validationRepairGeneration: repairGeneration,
            };
            const host = new SessionHost();
            const store = openFileSessionStore();
            const runtime = new InteractiveSessionRuntime({
                sessionHost: host,
                sessionStore: store,
                ownerProcessKind: "test",
                ownerInstanceId: crypto.randomUUID(),
            });
            try {
                const { sessionId } = await runtime.createSession({ cwd: projectRoot, agentName: "engineer" });
                const managed = runtime.getSessionSnapshot(sessionId)?.managed;
                assertExists(managed);
                const continuation = workflowSegmentHandoffs.prepareRepair({
                    runwieldSessionId: managed.runwieldSessionId,
                    planId,
                    planName,
                    approvedRevision: prepared.evidence.revision,
                    approvedStatus: "implemented",
                    approvedMarkdown: plan.markdown,
                    preparedEvidence: prepared.evidence,
                    activeWorkflow,
                    executionOwner: "plan-engineer",
                    semanticRound: 1,
                    repairGeneration,
                    reviewLedger: { sequence: 0, items: [] },
                    diffText: "",
                    findingsSection: "Repair the review finding.",
                });
                const rolled = await runtime.rollManagedSessionSegment(sessionId, {
                    kind: "semantic_repair",
                    continuation,
                    expectedGeneration: managed.generation,
                });
                let repairTurns = 0;
                setModelResponseFactories([
                    () => {
                        repairTurns++;
                        return fauxAssistantMessage(fauxToolCall("task_completed", { message: "Done." }));
                    },
                ]);
                let unrelatedId: string | null = null;
                let wrongAttemptId: string | null = null;
                const unsubscribe = runtime.subscribeSessionEvents(sessionId, (event) => {
                    if (event.type !== RuntimeEventTypes.TOOL_END || event.toolName !== "task_completed" || unrelatedId)
                        return;
                    const hosted = host.getSession(sessionId);
                    const workflow = hosted?.getActiveExecutionWorkflow();
                    assertExists(hosted);
                    assertExists(workflow);
                    hosted.setActiveExecutionWorkflow({ ...workflow, validationRepairGeneration: unrelatedGeneration });
                    unrelatedId = recordAcceptedTaskCompletion({
                        hostedSession: hosted,
                        toolCallId: "unrelated-repair",
                        agentName: "reviewer-feedback-engineer",
                        report: "Done.",
                        timestampMs: Date.now() + 1,
                    });
                    hosted.setActiveExecutionWorkflow({ ...workflow, inPlaceAttemptId: unrelatedAttempt });
                    wrongAttemptId = recordAcceptedTaskCompletion({
                        hostedSession: hosted,
                        toolCallId: "unrelated-attempt-same-repair",
                        agentName: "reviewer-feedback-engineer",
                        report: "Do not accept the other attempt's report.",
                        timestampMs: Date.now() + 2,
                    });
                    hosted.setActiveExecutionWorkflow(workflow);
                });
                const readPending = () => {
                    const snapshot = new HostedSession({ id: "repair-retry-read", cwd: projectRoot });
                    snapshot.setRootSessionManager(SessionManager.open(rolled.transcriptPath));
                    try {
                        return listPendingTaskCompletions(snapshot);
                    } finally {
                        snapshot.dispose();
                    }
                };
                const first = await runtime.runValidation(sessionId, { planName }).catch((error: Error) => error);
                unsubscribe();
                assertEquals(repairTurns, 1, JSON.stringify(first));
                assertExists(unrelatedId);
                assertExists(wrongAttemptId);
                const pending = readPending();
                const original = pending.find(
                    ({ workflow }) =>
                        workflow?.validationRepairGeneration === repairGeneration &&
                        workflow?.inPlaceAttemptId !== unrelatedAttempt,
                );
                assertExists(original?.completionId);
                assertEquals(pending.length, 3);
                const stillOwned = await checkoutPlanDocuments.open(projectRoot).load(planName);
                assertExists(stillOwned);
                assertEquals(stillOwned.attrs.validationCheckpoint, checkpoint);
                await seedPlanState(
                    projectRoot,
                    planName,
                    {
                        validationCheckpoint: { ...checkpoint, ownerPid: undefined, ownerHostname: undefined },
                    },
                    stillOwned.attrs,
                    { expectedRevision: stillOwned.revision },
                );

                setModelResponseFactories([
                    () => {
                        repairTurns++;
                        return fauxAssistantMessage(fauxText("Unexpected second repair turn."));
                    },
                ]);
                await runtime.runValidation(sessionId, { planName });
                assertEquals(repairTurns, 1);
                assertEquals(
                    readPending()
                        .map(({ completionId }) => completionId)
                        .sort(),
                    [unrelatedId, wrongAttemptId].sort(),
                );
            } finally {
                await runtime.closeAllSessionsWhenIdle();
                store.close();
            }
        },
    );
});

for (const interruption of ["disconnect", "stop", "cancel", "disconnect_compaction", "overlap"]) {
    test(`first-command validation survives repair ${interruption} and accepts continue in the worktree`, async () => {
        await withRuntimeCommandFixture("deferred-validation-repair-", async (fixture) => {
            const { setModelResponseFactories, settingsPath } = fixture;
            const settings = JSON.parse(await fsReadFile(settingsPath, "utf8"));
            settings.retry = { enabled: false };
            await fsWriteFile(settingsPath, JSON.stringify(settings));
            const root = await repository.checkout();
            const worktreeRoot = await fsMkdtemp(join(tmpdir(), "deferred-repair-tree-"));
            const store = openFileSessionStore();
            const host = new SessionHost();
            const runtime = new InteractiveSessionRuntime({
                sessionStore: store,
                sessionHost: host,
                ownerProcessKind: "test",
                ownerInstanceId: crypto.randomUUID(),
            });
            try {
                await withRetainedPlanFixture(root, async () => {
                    const name = "interrupted-repair";
                    const body = "# Interrupted repair\n\nImplement the requested change.\n";
                    await seedPlan(root, name, body, {
                        planId: "interrupted-repair-plan",
                        classification: "PLANNED_CHANGE",
                        status: "validated_ci",
                        executionAgent: "engineer",
                        targetBranch: "main",
                    });
                    await git(root, ["add", "."]);
                    await git(root, ["commit", "-m", "Plan"]);
                    const baseline = await git(root, ["rev-parse", "HEAD^{tree}"]);
                    const tree = await createTestWorktreeAttempt({
                        projectRoot: root,
                        planName: name,
                        planId: "interrupted-repair-plan",
                        worktreeRoot,
                    });
                    await fsWriteFile(join(tree.path, "implementation.txt"), "implemented\n");
                    const plan = await checkoutPlanDocuments.open(tree.path).load(name);
                    assertExists(plan);
                    assertEquals(plan.attrs.status, "implemented");
                    assertEquals(plan.attrs.validationPhase, "semantic");
                    await seedPlan(
                        tree.path,
                        name,
                        body,
                        {
                            ...plan.attrs,
                            executionMode: "worktree",
                            executionBaselineTree: baseline,
                            worktreeId: tree.id,
                            worktreePath: tree.path,
                            worktreeBranch: tree.branch,
                            worktreeBaseBranch: "main",
                        },
                        { expectedRevision: plan.revision },
                    );
                    const ready = await checkoutPlanDocuments.open(tree.path).load(name);
                    assertExists(ready);
                    assertEquals(ready.attrs.status, "implemented");
                    assertEquals(ready.attrs.validationPhase, "semantic");
                    const { sessionId: id } = await runtime.createSession({
                        cwd: root,
                        agentName: "router",
                        deferPersistenceUntilFirstMessage: true,
                    });
                    assertEquals(runtime.getSessionSnapshot(id)?.managed, null);
                    let repairs = 0;
                    let canceled = false;
                    setModelResponseFactories([
                        () => fauxAssistantMessage(fauxToolCall("review_diff", { command: "list" })),
                        () =>
                            fauxAssistantMessage(
                                fauxToolCall("review_diff", { command: "show", path: "implementation.txt" }),
                            ),
                        () =>
                            fauxAssistantMessage(
                                fauxToolCall("review_diff", { command: "show", path: `docs/plans/${name}.md` }),
                            ),
                        () =>
                            fauxAssistantMessage(
                                fauxToolCall("review_complete", {
                                    approved: false,
                                    feedback: "The implementation is incomplete.",
                                    findings: [
                                        {
                                            title: "Missing guard",
                                            requirement: "Implement the requested change",
                                            evidence: "implementation.txt",
                                        },
                                    ],
                                }),
                            ),
                        () => {
                            repairs++;
                            if (interruption === "cancel") {
                                queueMicrotask(() => {
                                    canceled = runtime.cancelSession(id).aborted;
                                });
                                return fauxAssistantMessage(fauxText("Inspecting the missing guard.".repeat(100)));
                            }
                            if (interruption === "stop" || interruption === "overlap") {
                                return fauxAssistantMessage(fauxText("Inspecting the missing guard."));
                            }
                            const responseText =
                                interruption === "disconnect_compaction"
                                    ? "Inspecting the missing guard. ".repeat(18000)
                                    : "Inspecting the missing guard.";
                            return fauxAssistantMessage(fauxText(responseText), {
                                stopReason: "error",
                                errorMessage: "Unexpected EOF",
                            });
                        },
                        ...(interruption === "overlap"
                            ? [
                                  () => {
                                      repairs++;
                                      return fauxAssistantMessage(fauxText("Inspecting the same missing guard."));
                                  },
                              ]
                            : []),
                        ...(interruption === "disconnect_compaction"
                            ? [
                                  () =>
                                      fauxAssistantMessage(
                                          fauxText("Missing guard. Repair interrupted by EOF; resume it."),
                                      ),
                              ]
                            : []),
                    ]);
                    const validation = {
                        planName: name,
                        planContent: body,
                        triageMeta: { ...ready.attrs, revision: ready.revision },
                    };
                    const calls = { competing: null as ReturnType<typeof runtime.runValidation> | null };
                    if (interruption === "overlap") {
                        const session = host.getSession(id);
                        assertExists(session);
                        const publish = session.setManagedMetadata.bind(session);
                        session.setManagedMetadata = (metadata) => {
                            publish(metadata);
                            if (
                                metadata &&
                                !calls.competing &&
                                store.getCurrentSessionSegment(metadata.runwieldSessionId)?.kind === "semantic_repair"
                            ) {
                                // Start the competing real operation as soon as the rollover publishes
                                // the successor, before the initial call can launch its repair.
                                calls.competing = runtime.runValidation(id, validation);
                                void calls.competing.catch(() => {});
                            }
                        };
                    }
                    let result = await runtime.runValidation(id, validation);
                    if (interruption === "overlap") {
                        assertExists(calls.competing);
                        const competing = await calls.competing;
                        if (competing?.kind === "paused") result = competing;
                    }
                    assertEquals(repairs, 1, JSON.stringify(result));
                    assertExists(result);
                    assertEquals(result.kind, "paused");
                    assertEquals(canceled, interruption === "cancel");
                    const managed = runtime.getSessionSnapshot(id)?.managed;
                    assertExists(managed);
                    const segments = store.listSessionTranscriptSegments(managed.runwieldSessionId);
                    assertEquals(
                        segments.map((segment) => segment.kind),
                        ["planning", "semantic_repair"],
                    );
                    const repairSegment = segments[1];
                    const transcript = await fsReadFile(repairSegment.transcriptPath, "utf8");
                    if (interruption.startsWith("disconnect")) assertStringIncludes(transcript, "Unexpected EOF");
                    if (interruption === "disconnect_compaction") {
                        assertEquals(
                            transcript
                                .split("\n")
                                .filter(Boolean)
                                .some((line) => JSON.parse(line).type === "compaction"),
                            true,
                        );
                    }
                    assertEquals(store.inspectSessionActivation(managed.runwieldSessionId).activation?.state, "idle");
                    let replies = 0;
                    setModelResponseFactories([
                        (context) => {
                            replies++;
                            assertStringIncludes(JSON.stringify(context.messages), "continue");
                            assertStringIncludes(JSON.stringify(context.messages), "Missing guard");
                            return fauxAssistantMessage(fauxText("Continuing the interrupted repair."));
                        },
                    ]);
                    const followUp = await runtime.promptUserTurn(id, { initialRequest: "continue" });
                    assertEquals(followUp.ok, true);
                    assertEquals(replies, 1);
                    assertEquals(runtime.getSessionSnapshot(id)?.cwd, await fsRealpath(tree.path));
                    assertExists(runtime.getSessionSnapshot(id)?.managed);
                    await runtime.closeAllSessionsWhenIdle();
                    const restarted = createSessionRuntime({ sessionStore: store });
                    try {
                        const loaded = await restarted.resumeSession({
                            cwd: root,
                            sessionId: segments[0].piSessionId,
                            sessionPath: segments[0].transcriptPath,
                        });
                        setModelResponseFactories([
                            (context) => {
                                replies++;
                                assertStringIncludes(
                                    JSON.stringify(context.messages),
                                    "Continuing the interrupted repair.",
                                );
                                return fauxAssistantMessage(fauxText("Repair resumed after restart."));
                            },
                        ]);
                        assertEquals(
                            (await restarted.promptUserTurn(loaded.sessionId, { initialRequest: "continue" })).ok,
                            true,
                        );
                        assertEquals(restarted.getSessionSnapshot(loaded.sessionId)?.cwd, await fsRealpath(tree.path));
                        assertEquals(replies, 2);
                    } finally {
                        await restarted.closeAllSessionsWhenIdle();
                    }
                });
            } finally {
                await runtime.closeAllSessionsWhenIdle();
                store.close();
                await fsRm(worktreeRoot, { recursive: true });
                await fsRm(root, { recursive: true });
            }
        });
    });
}

interface RecoveryJournalRow {
    event: string;
    category: string;
    outcome: string;
    planId: string;
    attemptId: string;
    managedSessionId: string;
    segmentId: string;
}

test("paused AI review keeps Reviewer active and accepts new directions in the same Session", async () => {
    await withRuntimeCommandFixture("paused-review-continuation-", async (fixture) => {
        const settings = JSON.parse(await fsReadFile(fixture.settingsPath, "utf8"));
        settings.retry = { enabled: false };
        await fsWriteFile(fixture.settingsPath, JSON.stringify(settings));
        const root = await repository.checkout();
        const worktreeRoot = await fsMkdtemp(join(tmpdir(), "paused-review-tree-"));
        const store = openFileSessionStore();
        const runtime = createSessionRuntime({ sessionStore: store });
        try {
            await setCustomSetting("retry.enabled", false, "project", root);
            await withRetainedPlanFixture(root, async () => {
                const name = "paused-review";
                const planId = "paused-review-plan";
                const body = "# Paused review\n\nImplement the requested change.\n";
                await seedPlan(root, name, body, {
                    planId,
                    classification: "PLANNED_CHANGE",
                    status: "validated_ci",
                    executionAgent: "engineer",
                    targetBranch: "main",
                });
                await git(root, ["add", "."]);
                await git(root, ["commit", "-m", "Plan"]);
                const baseline = await git(root, ["rev-parse", "HEAD^{tree}"]);
                const tree = await createTestWorktreeAttempt({
                    projectRoot: root,
                    planName: name,
                    planId,
                    worktreeRoot,
                });
                await fsWriteFile(join(tree.path, "implementation.txt"), "review-continuity-sentinel\n");
                const plan = await checkoutPlanDocuments.open(tree.path).load(name);
                assertExists(plan);
                await seedPlan(
                    tree.path,
                    name,
                    body,
                    {
                        ...plan.attrs,
                        executionMode: "worktree",
                        executionBaselineTree: baseline,
                    },
                    { expectedRevision: plan.revision },
                );
                const ready = await checkoutPlanDocuments.open(tree.path).load(name);
                assertExists(ready);
                await setCustomSetting("workflowMetrics", true, "project", root);
                const { sessionId: id } = await runtime.createSession({ cwd: root, agentName: "engineer" });
                assertEquals(
                    (await runtime.recordPlanAssociation(id, { planId, planName: name, purpose: "execution" })).ok,
                    true,
                );
                const managed = runtime.getSessionSnapshot(id)?.managed;
                assertExists(managed?.currentSegmentId);
                let interruptedTurns = 0;
                const interrupted = () => {
                    interruptedTurns++;
                    return fauxAssistantMessage(fauxText("Review interrupted."), {
                        stopReason: "error",
                        errorMessage: "Unexpected EOF",
                    });
                };
                fixture.setModelResponseFactories([
                    () => fauxAssistantMessage(fauxToolCall("review_diff", { command: "list" })),
                    () =>
                        fauxAssistantMessage(
                            fauxToolCall("review_diff", { command: "show", path: "implementation.txt" }),
                        ),
                    interrupted,
                ]);
                const result = await runtime.runValidation(id, {
                    planName: name,
                    planContent: body,
                    triageMeta: { ...ready.attrs, revision: ready.revision },
                });
                assertEquals(result?.kind, "paused");
                assertEquals(interruptedTurns, 1);
                assertStringIncludes(result?.reason ?? "", "Retry budget is spent.");
                const paused = await checkoutPlanDocuments.open(tree.path).load(name);
                assertEquals(paused?.attrs.validationCheckpoint?.state, "paused");
                assertEquals(paused?.attrs.validationCheckpoint?.nextPhase, "semantic");
                const pausedSession = runtime.getSessionSnapshot(id);
                assertEquals(pausedSession?.activeAgent, "reviewer");
                assertEquals(pausedSession?.activeAgentInfo?.agentName, "reviewer");
                assertExists(pausedSession?.managed);
                const recoveryRows = (await fsReadFile(workflowMetrics.projects.journalPath(root), "utf8"))
                    .trim()
                    .split("\n")
                    .map((line): RecoveryJournalRow => JSON.parse(line))
                    .filter(({ event }) => event === "operational_recovery");
                assertEquals(recoveryRows.length, 1);
                for (const recovery of recoveryRows) {
                    assertEquals(recovery.category, "recovery");
                    assertEquals(recovery.outcome, "ongoing");
                    assertEquals(recovery.planId, planId);
                    assertEquals(recovery.attemptId, tree.id);
                    assertEquals(recovery.managedSessionId, managed.runwieldSessionId);
                    assertEquals(recovery.segmentId, managed.currentSegmentId);
                }
                let resumedTools = "";
                let resumedMessages = "";
                let resumedRequest = "";
                const steering = "Also check the acceptance criteria in the Plan.";
                let steered = false;
                let steeringReceived = false;
                let canceled = false;
                fixture.setModelResponseFactories([
                    async (context) => {
                        resumedTools = JSON.stringify(context.messages.filter((message) => message.role === "system"));
                        resumedMessages = JSON.stringify(context.messages);
                        resumedRequest = JSON.stringify(
                            context.messages.filter((message) => message.role === "user").at(-1),
                        );
                        steered = (await runtime.steerSession(id, steering)).queued;
                        return fauxAssistantMessage(fauxText("Checking the implementation boundary."));
                    },
                    (context) => {
                        steeringReceived = JSON.stringify(context.messages).includes(steering);
                        queueMicrotask(() => {
                            canceled = runtime.cancelSession(id).aborted;
                        });
                        return fauxAssistantMessage(fauxText("Checking the acceptance criteria.".repeat(100)));
                    },
                ]);
                const direction = "Pay particular attention to the implementation boundary.";
                const followUp = await runtime.promptUserTurn(id, { initialRequest: direction });
                assertEquals(followUp.ok, true);
                assertStringIncludes(resumedTools, "review_complete");
                assertStringIncludes(resumedRequest, direction);
                assertEquals(steered, true);
                assertEquals(steeringReceived, true);
                assertEquals(canceled, true);
                const stoppedSession = runtime.getSessionSnapshot(id);
                assertEquals(stoppedSession?.activeAgent, "reviewer");
                assertEquals(stoppedSession?.managed?.runwieldSessionId, pausedSession.managed.runwieldSessionId);
                assertEquals(stoppedSession?.managed?.currentSegmentId, pausedSession.managed.currentSegmentId);
                assertStringIncludes(resumedMessages, "review-continuity-sentinel");
                assertStringIncludes(resumedRequest, `docs/plans/${name}.md (full), unread bytes`);
                assertEquals(resumedRequest.includes("implementation.txt (full), unread bytes"), false);
                assertEquals(await fsRealpath(runtime.getSessionSnapshot(id)!.cwd), await fsRealpath(tree.path));

                // A different candidate must not inherit earlier coverage or findings.
                await fsWriteFile(join(tree.path, "implementation.txt"), "changed-candidate\n");
                fixture.setModelResponseFactories([
                    (context) => {
                        resumedTools = JSON.stringify(context.messages.filter((message) => message.role === "system"));
                        resumedMessages = JSON.stringify(context.messages);
                        return interrupted();
                    },
                ]);
                assertEquals((await runtime.promptUserTurn(id, { initialRequest: "retry" })).ok, true);
                assertStringIncludes(resumedTools, "review_complete");
                assertEquals(resumedMessages.includes("review-continuity-sentinel"), false);
            });
        } finally {
            await runtime.closeAllSessionsWhenIdle();
            store.close();
            await fsRm(worktreeRoot, { recursive: true });
            await fsRm(root, { recursive: true });
        }
    });
});

for (const entrypoint of ["prompt", "validation"] as const) {
    test(`Epic repair completion through ${entrypoint} replaces the completed child Session once`, async () => {
        await withRuntimeCommandFixture("epic-repair-continuation-", async ({ setModelResponseFactories }) => {
            const root = await repository.checkout();
            const worktreeRoot = await fsMkdtemp(join(tmpdir(), "epic-repair-tree-"));
            const store = openFileSessionStore();
            const runtime = createSessionRuntime({ sessionStore: store });
            try {
                await withRetainedPlanFixture(root, async () => {
                    await setCustomSetting("verification_command", "bun --version", "project", root);
                    const parentPlan = "repair-epic";
                    const name = `${parentPlan}/01-repair`;
                    const next = `${parentPlan}/02-next`;
                    const body = "# Repair child\n\nImplement the requested change.\n";
                    await seedPlan(root, parentPlan, "# Repair Epic\n", {
                        planId: "repair-epic-plan",
                        classification: "PROJECT",
                        status: "ready_for_work",
                    });
                    await seedPlan(root, next, "# Next child\n", {
                        planId: "next-child-plan",
                        classification: "PLANNED_CHANGE",
                        status: "draft",
                        parentPlan,
                        order: 2,
                    });
                    await seedPlan(root, name, body, {
                        planId: "repair-child-plan",
                        classification: "PLANNED_CHANGE",
                        status: "validated_ci",
                        executionAgent: "engineer",
                        targetBranch: "main",
                        parentPlan,
                        order: 1,
                        humanReviewMode: "none",
                    });
                    await git(root, ["add", "."]);
                    await git(root, ["commit", "-m", "Epic Plans"]);
                    const baseline = await git(root, ["rev-parse", "HEAD^{tree}"]);
                    const tree = await createTestWorktreeAttempt({
                        projectRoot: root,
                        planName: name,
                        planId: "repair-child-plan",
                        worktreeRoot,
                    });
                    await fsWriteFile(join(tree.path, "implementation.txt"), "implemented\n");
                    const plan = await checkoutPlanDocuments.open(tree.path).load(name);
                    assertExists(plan);
                    await seedPlan(
                        tree.path,
                        name,
                        body,
                        {
                            ...plan.attrs,
                            executionMode: "worktree",
                            executionBaselineTree: baseline,
                            worktreeId: tree.id,
                            worktreePath: tree.path,
                            worktreeBranch: tree.branch,
                            worktreeBaseBranch: "main",
                        },
                        { expectedRevision: plan.revision },
                    );
                    const { sessionId: id } = await runtime.createSession({ cwd: root, agentName: "engineer" });
                    await runtime.setActiveExecutionWorkflow(id, {
                        planName: name,
                        projectRoot: root,
                        executionCwd: tree.path,
                        executionAgent: "engineer",
                        executionMode: "worktree",
                        baselineTree: baseline,
                        worktreeId: tree.id,
                        worktreeBranch: tree.branch,
                        worktreeBaseBranch: "main",
                        triageMeta: { ...plan.attrs, classification: "PLANNED_CHANGE" },
                        validationContinuation: true,
                    });
                    const reviewDiff = () => [
                        () => fauxAssistantMessage(fauxToolCall("review_diff", { command: "list" })),
                        () =>
                            fauxAssistantMessage(
                                fauxToolCall("review_diff", { command: "show", path: "implementation.txt" }),
                            ),
                        () =>
                            fauxAssistantMessage(
                                fauxToolCall("review_diff", { command: "show", path: `docs/plans/${name}.md` }),
                            ),
                    ];
                    setModelResponseFactories([
                        ...(entrypoint === "prompt"
                            ? [
                                  () =>
                                      fauxAssistantMessage(
                                          fauxToolCall("task_completed", { message: "Implementation complete." }),
                                      ),
                              ]
                            : []),
                        ...reviewDiff(),
                        () =>
                            fauxAssistantMessage(
                                fauxToolCall("review_complete", {
                                    approved: false,
                                    feedback: "Missing guard",
                                    findings: [
                                        {
                                            title: "Missing guard",
                                            requirement: "Implement the requested change",
                                            evidence: "implementation.txt",
                                        },
                                    ],
                                }),
                            ),
                        () => fauxAssistantMessage(fauxToolCall("task_completed", { message: "Guard repaired." })),
                        ...reviewDiff(),
                        () =>
                            fauxAssistantMessage(
                                fauxToolCall("review_complete", {
                                    approved: true,
                                    findings: [{ id: "R1-1", resolved: true, title: "Missing guard" }],
                                }),
                            ),
                        () => fauxAssistantMessage(fauxText("Planning the next child.")),
                    ]);
                    const replacements: string[] = [];
                    runtime.subscribeSessionEvents(id, (event) => {
                        if (event.type === "session_replaced") replacements.push(event.newSessionId);
                    });
                    if (entrypoint === "prompt") {
                        const result = await runtime.promptUserTurn(id, {
                            initialRequest: "Yes, continue the repair.",
                        });
                        assertEquals(result.ok, true);
                        assertEquals(result.replacementSessionId, replacements[0]);
                    } else {
                        const result = await runtime.runValidation(id, { planName: name });
                        assertEquals(result?.kind, "verified");
                    }
                    assertEquals(replacements.length, 1);
                    assertEquals(runtime.getSessionSnapshot(id), null);
                    assertExists(runtime.getSessionSnapshot(replacements[0]));
                    assertEquals((await checkoutPlanDocuments.open(root).load(name))?.attrs.status, "verified");
                });
            } finally {
                await runtime.closeAllSessionsWhenIdle();
                store.close();
                await fsRm(worktreeRoot, { recursive: true });
                await fsRm(root, { recursive: true });
            }
        });
    });
}

test("two consecutive managed repairs release each segment before running the next review", async () => {
    await withRuntimeCommandFixture("two-managed-repairs-", async ({ setModelResponseFactories }) => {
        const root = await repository.checkout();
        const worktreeRoot = await fsMkdtemp(join(tmpdir(), "consecutive-repair-tree-"));
        const store = openFileSessionStore();
        const runtime = createSessionRuntime({ sessionStore: store });
        try {
            await withRetainedPlanFixture(root, async () => {
                const planName = "two-repairs";
                const planId = "two-repairs-plan";
                const markdown = "# Consecutive repairs\n\nDeliver the requested sentinel.\n";
                await setCustomSetting("verification_command", "bun --version", "project", root);
                await setCustomSetting("codereview", "none", "project", root);
                await setCustomSetting("workRecords", { autoGenerateOnPlanCompletion: false }, "project", root);
                await seedPlan(root, planName, markdown, {
                    planId,
                    classification: "PLANNED_CHANGE",
                    status: "validated_ci",
                    executionAgent: "engineer",
                    targetBranch: "main",
                });
                await git(root, ["add", "."]);
                await git(root, ["commit", "-m", "Save reviewed Plan"]);
                const baselineTree = await git(root, ["rev-parse", "HEAD^{tree}"]);
                const tree = await createTestWorktreeAttempt({ projectRoot: root, worktreeRoot, planName, planId });
                await fsWriteFile(join(tree.path, "sentinel.txt"), "first draft\n");
                const plan = await checkoutPlanDocuments.open(tree.path).load(planName);
                assertExists(plan);
                await seedPlan(
                    tree.path,
                    planName,
                    markdown,
                    {
                        ...plan.attrs,
                        executionMode: "worktree",
                        executionBaselineTree: baselineTree,
                        worktreeId: tree.id,
                        worktreePath: tree.path,
                        worktreeBranch: tree.branch,
                        worktreeBaseBranch: "main",
                    },
                    { expectedRevision: plan.revision },
                );
                const { sessionId } = await runtime.createSession({ cwd: root, agentName: "engineer" });
                const managed = runtime.getSessionSnapshot(sessionId)?.managed;
                assertExists(managed);
                const model = scriptReviewAndRecord({ setModelResponseFactories }, 2);
                const result = await runtime.runValidation(sessionId, { planName });
                assertEquals(result?.kind, "verified", JSON.stringify(result));
                assertEquals(model.reviews(), 3);
                assertEquals(model.repairs(), 2);
                const segments = store.listSessionTranscriptSegments(managed.runwieldSessionId);
                assertEquals(
                    segments.map(({ kind }) => kind),
                    ["planning", "semantic_repair", "semantic_repair"],
                );
                assertEquals(segments[2].lineageParentSegmentId, segments[1].segmentId);
                assertEquals(store.inspectSessionActivation(managed.runwieldSessionId).activation?.state, "idle");
                assertEquals(await git(root, ["show", "main:sentinel.txt"]), "remote delivered");
            });
        } finally {
            await runtime.closeAllSessionsWhenIdle();
            store.close();
            await fsRm(worktreeRoot, { recursive: true });
            await fsRm(root, { recursive: true });
        }
    });
});
