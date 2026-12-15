import { approvalHash, openPlanStore } from "@runwield/plan-store";
import { projects } from "@runwield/projects";
import { openCheckoutWorkflow } from "@runwield/workflow/checkout";
import { workflowExecutionPreferences } from "@runwield/workflow/execution-preferences";
import { planTriage } from "@runwield/workflow/state";
import { readFile as fsReadFile } from "node:fs/promises";

import { test } from "node:test";
import { ok as assert } from "node:assert/strict";
import { assertEquals, assertStringIncludes } from "../../assertions.ts";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import { withRuntimeCommandFixture } from "../../../apps/cli/cmd/testing/runtime-command-fixture.ts";

import { makeManagedSessionFixture } from "../session-runtime/testing/managed-session-fixture.ts";
import { openPersistedRootSession } from "@runwield/session-runtime/persistence/host";
import { loadPlanActionEvidence } from "@runwield/workflow/plan-actions";
import {
    normalizeSegmentLineageEvidence,
    PENDING_SEGMENT_CONTINUATION_CUSTOM_TYPE,
    SEGMENT_LINEAGE_CUSTOM_TYPE,
    type SessionSegmentLineageEvidence,
} from "@runwield/session-runtime/transcript";
import type { SegmentHandoffPayload } from "@runwield/workflow/segment-handoff";
import { workflowSegmentHandoffs } from "@runwield/workflow/segment-handoff";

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
                const project = await projects.open(projectRoot);
                const { plans } = openPlanStore(project);
                const draft = await plans.write({ name: "execution-handoff", body: "# Execution Handoff\n\nApproved" });
                const plan = await plans.approve(draft.id, approvalHash(draft.body));
                const evidence = await loadPlanActionEvidence(fixture.projectRoot, plan.id);
                if (evidence.kind !== "success") throw new Error(evidence.message);
                const continuation = workflowSegmentHandoffs.prepareExecution({
                    runwieldSessionId: fixture.session.runwieldSessionId,
                    planId: plan.id,
                    planName: "execution-handoff",
                    approvedRevision: evidence.evidence.revision,
                    approvedStatus: evidence.evidence.status,
                    approvedMarkdown: plan.body,
                    preparedEvidence: evidence.evidence,
                    activeWorkflow: { planName: plan.name, triageMeta: planTriage(plan), executionAgent: "engineer" },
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
                await plans.write({ id: plan.id, body: "# Execution Handoff\n\nChanged", expectedBody: plan.body });
                const rejected = await runtimeHandle.runtime.executePlan(runtimeHandle.adoptedSessionId, {
                    planName: plan.name,
                    planContent: plan.body,
                    triageMeta: planTriage(plan),
                });
                assertStringIncludes(rejected.error ?? "", "changed Plan");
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
                assertEquals(pending.preparedEvidence, JSON.parse(JSON.stringify(continuation.preparedEvidence)));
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

test("a saved execution handoff dispatches one seed in its successor after restart", async () => {
    await withRuntimeCommandFixture(
        "execution-segment-resume-",
        async ({ homeDir, projectRoot, setModelResponseFactory }) => {
            const fixture = await makeManagedSessionFixture({ home: homeDir, projectRoot });
            let handle = fixture.openRuntime("test", "execution-handoff");
            try {
                const project = await projects.open(projectRoot);
                const { plans } = openPlanStore(project);
                const draft = await plans.write({ name: "resume-work", body: "# Resume approved work" });
                await plans.approve(draft.id, approvalHash(draft.body));
                workflowExecutionPreferences.rememberNonGitConsent(projectRoot, "featurePlan");
                const workflow = await openCheckoutWorkflow({
                    cwd: projectRoot,
                    planId: draft.id,
                    planName: draft.name,
                });
                const attempt = await workflow.startOrResume();
                const active = { ...attempt.state, writer: undefined };
                await attempt.release();
                const plan = await plans.get(draft.id);
                const evidence = await loadPlanActionEvidence(projectRoot, plan.id);
                if (evidence.kind !== "success") throw new Error(evidence.message);
                const continuation = workflowSegmentHandoffs.prepareExecution({
                    runwieldSessionId: fixture.session.runwieldSessionId,
                    planId: plan.id,
                    planName: plan.name,
                    approvedRevision: evidence.evidence.revision,
                    approvedStatus: evidence.evidence.status,
                    approvedMarkdown: plan.body,
                    approvalFeedback: "Use the approved input and preserve the reviewed scope.",
                    preparedEvidence: evidence.evidence,
                    activeWorkflow: active,
                    executionOwner: "plan-engineer",
                    collaborationStyle: "autonomous",
                    collaborationRecommendation: "autonomous",
                });

                const rolled = await handle.runtime.rollManagedSessionSegment(handle.adoptedSessionId, {
                    kind: "execution",
                    continuation,
                    expectedGeneration: 0,
                });
                handle = await fixture.restartRuntime(handle, "handoff-reopened");
                const seen: string[] = [];
                setModelResponseFactory((context) => {
                    seen.push(JSON.stringify(context.messages));
                    return fauxAssistantMessage(fauxText("Continuing the saved execution."));
                });
                const result = await handle.runtime.executePlan(handle.adoptedSessionId, {});
                assertEquals(result.error, undefined);
                assertEquals(seen.length, 1);
                assertStringIncludes(seen[0], "Use the approved input and preserve the reviewed scope.");
                const transcript = await fsReadFile(rolled.transcriptPath, "utf8");
                assertEquals(executionSeedCount(transcript), 1);

                handle = await fixture.restartRuntime(handle, "handoff-consumed");
                const saved = handle.store.listSessionTranscriptSegments(fixture.session.runwieldSessionId);
                assertEquals(saved.length, 2);
                assertEquals(saved.at(-1)?.segmentId, rolled.successorSegmentId);
                assertEquals(executionSeedCount(await fsReadFile(rolled.transcriptPath, "utf8")), 1);
            } finally {
                await handle.close();
                await fixture.cleanup();
            }
        },
    );
});
