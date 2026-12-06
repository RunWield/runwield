import { seedPlan } from "../../../src/shared/testing/plan-state-fixture.ts";
import { assertEquals } from "../../assertions.ts";
import { mkdtemp as fsMkdtemp, rm } from "node:fs/promises";
import { addEntry } from "@runwield/project-runtime/test-fixtures";
import { enterProjectRuntime } from "@runwield/project-runtime/layout";
import { loadPlanActionEvidence } from "@runwield/plans/workflow-observations";
import {
    createRootSessionManager,
    openPersistedRootSession,
    resolveCreatedRootSessionPath,
} from "@runwield/session-runtime/persistence/host";
import {
    PENDING_SEGMENT_CONTINUATION_CUSTOM_TYPE,
    recordPendingSegmentContinuation,
} from "@runwield/session-runtime/transcript";
import { defineCommittedGitFixture, git } from "../../../src/shared/git-test-fixture.ts";
import { withRetainedPlanFixture } from "../../../src/shared/testing/retained-plan-fixture.ts";
import type { JsonValue } from "@runwield/parsing/jsonc";
import { test } from "node:test";
import { join } from "node:path";
import { tmpdir } from "node:os";

import { workflowSegmentHandoffs } from "@runwield/workflow/segment-handoff";

test("rejects changed canonical Plan and worktree evidence before handoff", async () => {
    const root = await fsMkdtemp(join(tmpdir(), "runwield-handoff-"));
    await seedPlan(root, "demo", "# Demo\n\nApproved", {
        planId: "plan-demo",
        status: "ready_for_work",
        classification: "PLANNED_CHANGE",
    });
    const preparedEvidence = {
        planId: "plan-demo",
        planName: "demo",
        revision: "old-revision",
        status: "ready_for_work",
        worktree: { kind: "none" as const },
    };
    const continuation = workflowSegmentHandoffs.prepareExecution({
        runwieldSessionId: "session-one",
        planId: "plan-demo",
        planName: "demo",
        approvedRevision: "old-revision",
        approvedStatus: "ready_for_work",
        approvedMarkdown: "# Demo\n\nApproved",
        preparedEvidence,
        activeWorkflow: { planName: "demo", triageMeta: {}, executionAgent: "engineer" },
        executionOwner: "plan-engineer",
        collaborationStyle: "autonomous",
        collaborationRecommendation: "autonomous",
    });

    const result = await workflowSegmentHandoffs.resolvePending({
        marker: { payload: continuation, entryIndex: 0, entries: [{ type: "custom" }] },
        projectRoot: root,
        runwieldSessionId: "session-one",
    });

    assertEquals(result.kind, "refresh_required");

    const current = await loadPlanActionEvidence(root, preparedEvidence.planId);
    if (current.kind !== "success") throw new Error(current.message);
    assertEquals(current.evidence.worktree, { kind: "none" });
    const inPlace = {
        ...continuation,
        preparedEvidence: current.evidence,
        activeWorkflow: { ...continuation.activeWorkflow, executionMode: "non_git_in_place" as const },
    };
    const recovered = await workflowSegmentHandoffs.resolvePending({
        marker: { payload: inPlace, entryIndex: 0, entries: [{ type: "custom" }] },
        projectRoot: root,
        runwieldSessionId: "session-one",
    });
    assertEquals(recovered.kind, "pending");
    for (const entries of [[{ type: "custom" }], [{ type: "custom" }, { type: "message" }]]) {
        const differentSession = await workflowSegmentHandoffs.resolvePending({
            marker: { payload: inPlace, entryIndex: 0, entries },
            projectRoot: root,
            runwieldSessionId: "another-session",
        });
        assertEquals(differentSession, {
            kind: "recovery_required",
            message: "Segment handoff belongs to a different Session.",
        });
    }
});

test("treats a marker as consumed after Pi's first seeded message entry", async () => {
    const continuation = workflowSegmentHandoffs.prepareExecution({
        runwieldSessionId: "session-one",
        planId: "plan-demo",
        planName: "demo",
        approvedRevision: "rev",
        approvedStatus: "ready_for_work",
        approvedMarkdown: "# Demo",
        preparedEvidence: {
            planId: "plan-demo",
            planName: "demo",
            revision: "rev",
            status: "ready_for_work",
            worktree: { kind: "none" },
        },
        activeWorkflow: { planName: "demo", triageMeta: {}, executionAgent: "engineer" },
        executionOwner: "plan-engineer",
        collaborationStyle: "autonomous",
        collaborationRecommendation: "autonomous",
    });

    const result = await workflowSegmentHandoffs.resolvePending({
        marker: {
            payload: continuation,
            entryIndex: 0,
            entries: [{ type: "custom" }, { type: "message" }],
        },
        projectRoot: "/not-read-because-consumed",
        runwieldSessionId: "session-one",
    });

    assertEquals(result.kind, "consumed");
});

test("a marker written before the Plan Engineer split still resumes", async () => {
    // Pre-split markers name `engineer`; rejecting them would strand a segment
    // that was handed off before the split landed.
    const root = await fsMkdtemp(join(tmpdir(), "runwield-handoff-legacy-"));
    await seedPlan(root, "legacy", "# Legacy\n\nApproved", {
        planId: "plan-legacy",
        status: "ready_for_work",
        classification: "PLANNED_CHANGE",
    });
    const preparedEvidence = {
        planId: "plan-legacy",
        planName: "legacy",
        revision: "old-revision",
        status: "ready_for_work",
        worktree: { kind: "none" as const },
    };
    const legacyMarker = {
        ...workflowSegmentHandoffs.prepareExecution({
            runwieldSessionId: "session-legacy",
            planId: "plan-legacy",
            planName: "legacy",
            approvedRevision: "old-revision",
            approvedStatus: "ready_for_work",
            approvedMarkdown: "# Legacy\n\nApproved",
            preparedEvidence,
            activeWorkflow: { planName: "legacy", triageMeta: {}, executionAgent: "engineer" },
            executionOwner: "plan-engineer",
            collaborationStyle: "autonomous",
            collaborationRecommendation: "autonomous",
        }),
        executionOwner: "engineer" as const,
    };

    const result = await workflowSegmentHandoffs.resolvePending({
        marker: { payload: legacyMarker, entryIndex: 0, entries: [{ type: "custom" }] },
        projectRoot: root,
        runwieldSessionId: "session-legacy",
    });

    // Evidence drift is what stops it, not an unrecognized owner.
    assertEquals(result.kind, "refresh_required");
    assertEquals("message" in result && result.message.includes("invalid execution owner"), false);
});

const repository = defineCommittedGitFixture();

test("persisted execution and repair markers require positive evidence for their recorded worktree", async () => {
    const root = await repository.checkout();
    const checkout = `${root}-handoff`;
    try {
        await withRetainedPlanFixture(root, async () => {
            const plan = { planId: "plan-demo", status: "in_progress", classification: "PLANNED_CHANGE" } as const;
            const markdown = "# Prepared worktree Plan\n";
            const attemptId = "handoff-attempt";
            await seedPlan(root, "demo", markdown, plan);
            await git(root, ["worktree", "add", "-b", "handoff", checkout]);
            await enterProjectRuntime(checkout);
            await seedPlan(checkout, "demo", markdown, plan);
            await addEntry(root, {
                id: attemptId,
                planId: plan.planId,
                planName: "demo",
                branch: "handoff",
                baseBranch: "main",
                baseRef: "refs/heads/main",
                baseCommit: await git(root, ["rev-parse", "HEAD"]),
                path: checkout,
                status: "active",
                createdAt: "2026-01-01T00:00:00.000Z",
                updatedAt: "2026-01-01T00:00:00.000Z",
            });
            const observation = await loadPlanActionEvidence(root, plan.planId);
            if (observation.kind !== "success" || observation.evidence.worktree.kind !== "attempt") {
                throw new Error(JSON.stringify(observation));
            }
            const { worktree, ...prepared } = observation.evidence;
            const staleBaseCommit = await git(root, ["commit-tree", "HEAD^{tree}", "-m", "Previous base evidence"]);
            const runwieldSessionId = "session-worktree";
            const resolve = (payload: JsonValue) =>
                workflowSegmentHandoffs.resolvePending({
                    marker: { payload, entryIndex: 0, entries: [{ type: "custom" }] },
                    projectRoot: root,
                    runwieldSessionId,
                });
            for (const kind of ["execution", "semantic_repair"]) {
                const marker = {
                    version: 1,
                    kind,
                    session: { runwieldSessionId },
                    plan: {
                        planId: plan.planId,
                        planName: "demo",
                        approvedRevision: prepared.revision,
                        approvedStatus: "ready_for_work",
                        markdown,
                    },
                    activeWorkflow: {
                        planName: "demo",
                        triageMeta: {},
                        executionAgent: "engineer",
                        executionMode: "worktree",
                        worktreeId: attemptId,
                    },
                    executionOwner: "plan-engineer",
                    ...(kind === "execution"
                        ? {
                              approval: { images: [] },
                              collaboration: { style: "autonomous", recommendation: "autonomous" },
                          }
                        : { repair: { semanticRound: 1, repairGeneration: "saved-repair", reviewLedger: null } }),
                };
                assertEquals(
                    (await resolve({ ...marker, preparedEvidence: { ...prepared, worktree } })).kind,
                    "pending",
                );
                for (const evidence of [
                    prepared,
                    { ...prepared, worktree: null },
                    { ...prepared, worktree: { kind: "none" } },
                    { ...prepared, worktree: { kind: "unrecognized" } },
                    { ...prepared, worktree: { ...worktree, baseRef: "" } },
                    { ...prepared, worktree: { ...worktree, id: "different-attempt" } },
                    { ...prepared, worktree: { ...worktree, planId: "different-plan" } },
                ]) {
                    const result = await resolve({ ...marker, preparedEvidence: evidence });
                    assertEquals(result.kind, "recovery_required", `${kind}: ${JSON.stringify(evidence)}`);
                }
                const writer = await createRootSessionManager("new", root);
                const stale = {
                    ...marker,
                    preparedEvidence: { ...prepared, worktree: { ...worktree, baseCommit: staleBaseCommit } },
                };
                recordPendingSegmentContinuation(writer, stale);
                const sessionPath = await resolveCreatedRootSessionPath(root, writer);
                const { sessionManager } = await openPersistedRootSession({
                    cwd: root,
                    sessionId: writer.getSessionId(),
                    sessionPath,
                });
                const entries = sessionManager.getBranch();
                const entryIndex = entries.findIndex(
                    (entry) => entry.type === "custom" && entry.customType === PENDING_SEGMENT_CONTINUATION_CUSTOM_TYPE,
                );
                const entry = entries[entryIndex];
                if (entry?.type !== "custom") throw new Error(`Missing persisted ${kind} marker`);
                assertEquals(entry.data, stale);
                assertEquals(
                    entries.some(({ type }) => type === "message"),
                    false,
                );
                assertEquals(
                    await workflowSegmentHandoffs.resolvePending({
                        marker: { payload: entry.data as JsonValue, entryIndex, entries },
                        projectRoot: root,
                        runwieldSessionId,
                    }),
                    {
                        kind: "refresh_required",
                        message: "Plan or worktree evidence changed after the handoff was prepared.",
                    },
                    kind,
                );
            }
        });
    } finally {
        await rm(root, { recursive: true, force: true });
        await rm(checkout, { recursive: true, force: true });
    }
});
