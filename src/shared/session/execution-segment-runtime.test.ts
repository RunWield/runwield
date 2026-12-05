import { checkoutPlanReview } from "@runwield/plans/checkout-plan-review";
import { checkoutPlanDocuments } from "@runwield/plans/checkout-plan-documents";
import { seedPlan } from "../testing/plan-state-fixture.ts";
import { checkoutPlanAccess } from "@runwield/plans/checkout-access";

import { startActiveExecutionWorkflow, createExecutionStartPorts } from "../workflow/execution-start.ts";
import { readFile as fsReadFile, writeFile as fsWriteFile } from "node:fs/promises";

import { createPlanReviewSubmission, preparePlanReviewVersion } from "@runwield/plans/retained-plan-review";
import { test } from "node:test";
import { ok as assert, rejects } from "node:assert/strict";
import { assertEquals, assertRejects, assertStringIncludes } from "../../testing/assertions.ts";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { withRuntimeCommandFixture } from "../../cmd/testing/runtime-command-fixture.ts";

import { makeManagedSessionFixture } from "../../testing/managed-session-fixture.ts";
import { git } from "../git-test-fixture.ts";
import { openPersistedRootSession } from "@runwield/session-runtime/persistence/host";
import { RuntimeEventTypes } from "@runwield/session-runtime/events";
import {
    normalizeSegmentLineageEvidence,
    PENDING_SEGMENT_CONTINUATION_CUSTOM_TYPE,
    SEGMENT_LINEAGE_CUSTOM_TYPE,
    type SessionSegmentLineageEvidence,
} from "@runwield/session-runtime/transcript";
import type { SegmentHandoffPayload } from "@runwield/workflow/segment-handoff";
import { workflowSegmentHandoffs } from "@runwield/workflow/segment-handoff";
import { loadPlanActionEvidence } from "@runwield/plans/workflow-observations";

interface TranscriptEntry {
    type?: string;
    message?: { role?: string; content?: string | Array<{ type?: string; text?: string }> };
}

function executionSeedCount(transcript: string): number {
    const entries: TranscriptEntry[] = transcript
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line));
    return entries.filter(
        (entry) =>
            entry.type === "message" &&
            entry.message?.role === "user" &&
            JSON.stringify(entry.message.content).includes("Execution owner: plan-engineer."),
    ).length;
}

test("managed execution rollover writes one fresh successor and rejects stale Plan evidence before another roll", async () => {
    await withRuntimeCommandFixture(
        "execution-segment-runtime-",
        async ({ homeDir, projectRoot, setModelResponseFactory }) => {
            const fixture = await makeManagedSessionFixture({
                home: homeDir,
                projectRoot,
                dbPath: `${homeDir}/owner.sqlite3`,
            });
            let handle: ReturnType<typeof fixture.openRuntime> | null = null;
            try {
                await git(fixture.projectRoot, ["init", "-b", "main"]);
                await git(fixture.projectRoot, ["config", "user.email", "test@example.com"]);
                await git(fixture.projectRoot, ["config", "user.name", "RunWield Test"]);
                await fsWriteFile(`${fixture.projectRoot}/README.md`, "fixture\n");
                await git(fixture.projectRoot, ["add", "."]);
                await git(fixture.projectRoot, ["commit", "-m", "fixture: initial project"]);
                await seedPlan(fixture.projectRoot, "execution-handoff", "# Execution Handoff\n\nApproved", {
                    planId: "plan-execution-handoff",
                    status: "ready_for_work",
                    classification: "PLANNED_CHANGE",
                    executionAgent: "engineer",
                });
                const plan = await checkoutPlanDocuments.open(fixture.projectRoot).load("execution-handoff");
                if (!plan) throw new Error("Expected saved Plan");
                const evidence = await loadPlanActionEvidence(fixture.projectRoot, "plan-execution-handoff");
                if (evidence.kind !== "success") throw new Error(evidence.message);
                const continuation = workflowSegmentHandoffs.prepareExecution({
                    runwieldSessionId: fixture.session.runwieldSessionId,
                    planId: "plan-execution-handoff",
                    planName: "execution-handoff",
                    approvedRevision: evidence.evidence.revision,
                    approvedStatus: evidence.evidence.status,
                    approvedMarkdown: plan.markdown,
                    preparedEvidence: evidence.evidence,
                    activeWorkflow: { planName: "execution-handoff", triageMeta: {}, executionAgent: "engineer" },
                    executionOwner: "plan-engineer",
                    collaborationStyle: "autonomous",
                    collaborationRecommendation: "autonomous",
                });

                let modelCalls = 0;
                setModelResponseFactory(() => {
                    modelCalls += 1;
                    return fauxAssistantMessage(fauxToolCall("task_completed", { message: "unexpected" }));
                });
                const runtimeHandle = fixture.openRuntime("test", "execution-handoff-owner");
                handle = runtimeHandle;
                const before = runtimeHandle.store.listSessionTranscriptSegments(fixture.session.runwieldSessionId);
                await seedPlan(fixture.projectRoot, "execution-handoff", "# Execution Handoff\n\nChanged", plan.attrs, {
                    expectedRevision: plan.revision,
                });
                const rejected = await runtimeHandle.runtime.executePlan(runtimeHandle.adoptedSessionId, {
                    planName: "execution-handoff",
                    planContent: plan.markdown,
                    triageMeta: {
                        ...plan.attrs,
                        revision: evidence.evidence.revision,
                        status: evidence.evidence.status,
                        worktree: evidence.evidence.worktree,
                    },
                });
                assertStringIncludes(rejected.error || "", "not ready for work (status: draft)");
                assertEquals(
                    runtimeHandle.store.listSessionTranscriptSegments(fixture.session.runwieldSessionId).length,
                    1,
                );
                assertEquals(modelCalls, 0);
                const rolled = await runtimeHandle.runtime.rollManagedSessionSegment(runtimeHandle.adoptedSessionId, {
                    kind: "execution",
                    continuation,
                    expectedGeneration:
                        runtimeHandle.runtime.getSessionSnapshot(runtimeHandle.adoptedSessionId)?.managed?.generation ??
                        null,
                });
                const after = runtimeHandle.store.listSessionTranscriptSegments(fixture.session.runwieldSessionId);
                assertEquals(after.length, 2);
                assertEquals(after[0].segmentId, before[0].segmentId);
                assertEquals(after[1].segmentId, rolled.successorSegmentId);
                assertEquals(after[1].sealedAt, null);
                assertEquals(typeof after[0].sealedAt, "string");
                const successorText = await fsReadFile(rolled.transcriptPath, "utf8");
                assertEquals(successorText.includes("Committed hello."), false);

                const { sessionManager } = await openPersistedRootSession({
                    cwd: fixture.projectRoot,
                    sessionId: rolled.piSessionId,
                    sessionPath: rolled.transcriptPath,
                });
                const branch = sessionManager.getBranch();
                const pendingMarker = branch.findLast(
                    (entry) => entry.type === "custom" && entry.customType === PENDING_SEGMENT_CONTINUATION_CUSTOM_TYPE,
                );
                assert(pendingMarker?.type === "custom");
                const pending = pendingMarker.data as SegmentHandoffPayload;
                assert(pending && typeof pending === "object" && !Array.isArray(pending));
                assertEquals(pending.kind, "execution");
                assertEquals(pending.executionOwner, "plan-engineer");
                assertEquals(pending.preparedEvidence, continuation.preparedEvidence);
                const lineageMarker = branch.findLast(
                    (entry) => entry.type === "custom" && entry.customType === SEGMENT_LINEAGE_CUSTOM_TYPE,
                );
                assert(lineageMarker?.type === "custom");
                const lineage = normalizeSegmentLineageEvidence(lineageMarker.data as SessionSegmentLineageEvidence);
                assertEquals(lineage?.parentSegmentId, before[0].segmentId);
                const disposeManager = Reflect.get(sessionManager, "dispose");
                if (typeof disposeManager === "function") await disposeManager.call(sessionManager);

                assertEquals(
                    runtimeHandle.store.inspectSessionActivation(fixture.session.runwieldSessionId).activation?.state,
                    "idle",
                );
            } finally {
                if (handle) await handle.close();
                await fixture.cleanup();
            }
        },
    );
});

test("committed execution continuation reloads in one successor and writes one seed turn", async () => {
    await withRuntimeCommandFixture(
        "execution-segment-resume-",
        async ({ homeDir, projectRoot, setModelResponseFactories }) => {
            await git(projectRoot, ["init", "-b", "main"]);
            await git(projectRoot, ["config", "user.email", "test@example.com"]);
            await git(projectRoot, ["config", "user.name", "RunWield Test"]);
            await fsWriteFile(`${projectRoot}/README.md`, "fixture\n");
            await git(projectRoot, ["add", "."]);
            await git(projectRoot, ["commit", "-m", "fixture: initial project"]);
            const fixture = await makeManagedSessionFixture({
                home: homeDir,
                projectRoot,
                dbPath: `${homeDir}/owner.sqlite3`,
            });
            let handle: ReturnType<typeof fixture.openRuntime> | null = null;
            try {
                await seedPlan(fixture.projectRoot, "execution-resume", "# Execution Resume\n\nApproved", {
                    planId: "plan-execution-resume",
                    status: "draft",
                    classification: "PLANNED_CHANGE",
                    complexity: "MEDIUM",
                    summary: "Execution resume",
                    affectedPaths: ["implemented.txt"],
                    executionAgent: "engineer",
                });
                const draft = await checkoutPlanDocuments.open(fixture.projectRoot).load("execution-resume");
                assert(draft);
                const { displayedVersion } = await preparePlanReviewVersion(
                    fixture.projectRoot,
                    "execution-resume",
                    draft.path,
                    {
                        runwieldSessionId: fixture.session.runwieldSessionId,
                    },
                );
                const decision = {
                    approved: true,
                    approvalAction: "run",
                    executionAgent: "engineer",
                    collaborationRecommendation: "autonomous",
                } as const;
                const submission = createPlanReviewSubmission(displayedVersion, decision);
                assert(submission);
                const proof = fixture.store.acquireSessionActivation({
                    runwieldSessionId: fixture.session.runwieldSessionId,
                    projectId: fixture.project.projectId,
                    ownerInstanceId: "execution-resume-approval",
                    ownerProcessKind: "test",
                    expectedGeneration: 0,
                });
                try {
                    const review = {
                        planId: submission.planId,
                        planName: "execution-resume",
                        planningAgentName: "planner",
                    };
                    fixture.store.recordLastPlanReview(proof, review);
                    fixture.store.recordLastPlanReview(proof, { ...review, submission });
                    const approval = await checkoutPlanReview.accept(
                        fixture.projectRoot,
                        displayedVersion,
                        decision,
                        submission,
                    );
                    assertEquals(approval.approved, true, approval.feedback);
                } finally {
                    fixture.store.releaseUnchangedActivation(proof);
                }
                const active = await checkoutPlanAccess.withWorkflow(
                    fixture.projectRoot,
                    "execution-resume",
                    async () => {
                        const ready = await checkoutPlanDocuments.open(fixture.projectRoot).load("execution-resume");
                        if (!ready) throw new Error("Ready Plan missing");
                        return await startActiveExecutionWorkflow({
                            cwd: fixture.projectRoot,
                            planName: "execution-resume",
                            currentStatus: "ready_for_work",
                            triageMeta: ready.attrs,
                            reviewOperationId: submission.operationId,
                            ports: createExecutionStartPorts(),
                        });
                    },
                );
                const plan = await checkoutPlanDocuments.open(fixture.projectRoot).load("execution-resume");
                if (!plan) throw new Error("Expected saved Plan");
                const evidence = await loadPlanActionEvidence(fixture.projectRoot, "plan-execution-resume");
                if (evidence.kind !== "success") throw new Error(evidence.message);
                const approvalImage = {
                    base64: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
                    mimeType: "image/png",
                };
                let resumedRequest = "";
                let engineerTurns = 0;
                const continuation = workflowSegmentHandoffs.prepareExecution({
                    runwieldSessionId: fixture.session.runwieldSessionId,
                    planId: "plan-execution-resume",
                    planName: "execution-resume",
                    approvedRevision: evidence.evidence.revision,
                    approvedStatus: evidence.evidence.status,
                    approvedMarkdown: plan.markdown,
                    approvalFeedback: "Match this approved visual reference.",
                    approvalImages: [approvalImage],
                    reviewOperationId: submission.operationId,
                    preparedEvidence: evidence.evidence,
                    activeWorkflow: { ...active, triageMeta: plan.attrs },
                    executionOwner: "plan-engineer",
                    collaborationStyle: "autonomous",
                    collaborationRecommendation: "autonomous",
                });
                setModelResponseFactories([
                    (context) => {
                        engineerTurns++;
                        resumedRequest = JSON.stringify(context.messages);
                        return fauxAssistantMessage(fauxToolCall("bash", { command: "sleep 0.2" }));
                    },
                    () => {
                        engineerTurns++;
                        return fauxAssistantMessage(
                            fauxToolCall("write", { path: "implemented.txt", content: "implemented\n" }),
                        );
                    },
                    () => {
                        engineerTurns++;
                        return fauxAssistantMessage(
                            fauxToolCall("task_completed", { message: "- Implemented and verified the Plan." }),
                        );
                    },
                ]);

                handle = fixture.openRuntime("test", "execution-resume-owner");
                const rolled = await handle.runtime.rollManagedSessionSegment(handle.adoptedSessionId, {
                    kind: "execution",
                    continuation: { ...continuation, executionOwner: "engineer" },
                    expectedGeneration: 0,
                });
                handle = await fixture.restartRuntime(handle, "execution-resume-restarted-owner");
                const reopened = handle;
                const savedAttempt = {
                    planName: "execution-resume",
                    planContent: plan.markdown,
                    triageMeta: plan.attrs,
                    approvalEvidence: { ...evidence.evidence, reviewOperationId: submission.operationId },
                };
                await assertRejects(
                    () =>
                        reopened.runtime.executePlan(reopened.adoptedSessionId, {
                            ...savedAttempt,
                            planName: "another-plan",
                        }),
                    Error,
                    "different Plan",
                );
                assert(active.executionCwd && active.worktreeBranch);
                await git(active.executionCwd, ["checkout", "--detach"]);
                try {
                    await assertRejects(
                        () => reopened.runtime.executePlan(reopened.adoptedSessionId, savedAttempt),
                        Error,
                        "execution branch has changed",
                    );
                } finally {
                    await git(active.executionCwd, ["checkout", active.worktreeBranch]);
                }
                // Keep the original Git registration at a backup path so the fresh worktree
                // at the recorded path gets a different registration, even on the same branch.
                const executionCwd = active.executionCwd;
                const branch = active.worktreeBranch;
                const beforeReplacement = await checkoutPlanDocuments.open(projectRoot).load("execution-resume");
                const originalGitDir = await git(executionCwd, ["rev-parse", "--absolute-git-dir"]);
                const backup = `${executionCwd}-original`;
                await git(projectRoot, ["worktree", "move", executionCwd, backup]);
                await git(backup, ["checkout", "--detach"]);
                await git(projectRoot, ["worktree", "add", executionCwd, branch]);
                try {
                    assertEquals(await git(executionCwd, ["branch", "--show-current"]), branch);
                    assert((await git(executionCwd, ["rev-parse", "--absolute-git-dir"])) !== originalGitDir);
                    const checkoutBefore = await git(executionCwd, ["status", "--porcelain"]);
                    await rejects(
                        () => reopened.runtime.executePlan(reopened.adoptedSessionId, savedAttempt),
                        /recorded implementation|checkout|workflow details pending/i,
                    );
                    assertEquals(await git(executionCwd, ["status", "--porcelain"]), checkoutBefore);
                    assertEquals(engineerTurns, 0);
                } finally {
                    await git(projectRoot, ["worktree", "remove", "--force", executionCwd]);
                    await git(backup, ["checkout", branch]);
                    await git(projectRoot, ["worktree", "move", backup, executionCwd]);
                }
                assertEquals(await checkoutPlanDocuments.open(projectRoot).load("execution-resume"), beforeReplacement);
                assertEquals(executionSeedCount(await fsReadFile(rolled.transcriptPath, "utf8")), 0);
                let resolveToolStarted = () => {};
                const toolStarted = new Promise<void>((resolve) => {
                    resolveToolStarted = resolve;
                });
                handle.runtime.subscribeSessionEvents(handle.adoptedSessionId, (event) => {
                    if (event.type === RuntimeEventTypes.TOOL_START) resolveToolStarted();
                });
                const execution = handle.runtime.executePlan(handle.adoptedSessionId, savedAttempt);
                await toolStarted;
                let closeSettled = false;
                const close = handle.runtime.closeSession(handle.adoptedSessionId).then((result) => {
                    closeSettled = true;
                    return result;
                });
                await new Promise((resolve) => setTimeout(resolve, 20));
                assertEquals(closeSettled, false);
                assertEquals((await execution).executionComplete, true);
                assertStringIncludes(resumedRequest, "Match this approved visual reference.");
                assertStringIncludes(resumedRequest, approvalImage.base64);
                const committed = handle.store.inspectSessionActivation(fixture.session.runwieldSessionId).generation;
                assert(committed);
                assertEquals(committed.currentSegmentId, rolled.successorSegmentId);
                assertEquals((await fsReadFile(rolled.transcriptPath)).length, committed.byteLength);
                assertEquals(await close, { ok: true, closed: true });
                const resumedSegments = handle.store.listSessionTranscriptSegments(fixture.session.runwieldSessionId);
                assertEquals(resumedSegments.length, 2);
                assertEquals(resumedSegments[1].segmentId, rolled.successorSegmentId);
                assertEquals(executionSeedCount(await fsReadFile(rolled.transcriptPath, "utf8")), 1);

                handle = await fixture.restartRuntime(handle, "execution-resume-consumed-owner");
                const originalTurns = engineerTurns;
                setModelResponseFactories([
                    () => {
                        engineerTurns++;
                        throw new Error("Consumed execution dispatched an Engineer turn again.");
                    },
                ]);
                const retry = await handle.runtime.executePlan(handle.adoptedSessionId, savedAttempt);
                assertEquals(retry, { executionComplete: false });
                assertEquals(engineerTurns, originalTurns);
                const segments = handle.store.listSessionTranscriptSegments(fixture.session.runwieldSessionId);
                assertEquals(segments.length, 2);
                assertEquals(segments[1].segmentId, rolled.successorSegmentId);
                assertEquals(executionSeedCount(await fsReadFile(rolled.transcriptPath, "utf8")), 1);
                assertEquals(
                    handle.store.inspectSessionActivation(fixture.session.runwieldSessionId).activation?.state,
                    "idle",
                );
            } finally {
                if (handle) await handle.close();
                await fixture.cleanup();
            }
        },
    );
});
