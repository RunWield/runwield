import { projects } from "@runwield/projects";
import { readCheckoutWorktree } from "@runwield/project-runtime/retained-worktrees";
import { setCustomSetting } from "@runwield/pi-ai/settings";
import { addEntry } from "@runwield/project-runtime/test-fixtures";
import { workflowMetrics } from "@runwield/workflow/metrics";
import { test } from "node:test";
import {
    realpath as fsRealpath,
    mkdir as fsMkdir,
    writeFile as fsWriteFile,
    readFile as fsReadFile,
} from "node:fs/promises";
import { ok as assert } from "node:assert/strict";
import { assertEquals } from "../../testing/assertions.ts";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { withWorkflowMetricsFixture } from "../../testing/workflow-metrics-fixture.ts";
import { openFileSessionStore } from "../session/file-session-store.ts";
import { getRunWieldSessionsBaseDir } from "@runwield/session-runtime/persistence/host";
import { recordWorkflowOutcome } from "./outcome-observations.ts";

test("outcomes use only the committed Plan association in their observation time scope", async () => {
    await withWorkflowMetricsFixture(async (metrics) => {
        const store = openFileSessionStore();
        try {
            const project = store.ensureRuntimeProject({ root: metrics.projectRoot });
            const directory = join(
                getRunWieldSessionsBaseDir(),
                projects.directory.sessionKey(await fsRealpath(metrics.projectRoot)),
            );
            await fsMkdir(directory, { recursive: true });
            const transcriptPath = join(directory, "2026-01-01T00-00-00-000Z_two-plan-session.jsonl");
            const start = "2026-01-01T00:00:00.000Z";
            await fsWriteFile(
                transcriptPath,
                JSON.stringify({
                    type: "session",
                    id: "two-plan-session",
                    version: 3,
                    timestamp: start,
                    cwd: metrics.projectRoot,
                }) + "\n",
            );
            const session = await store.ensureSessionCatalogRecord({
                projectId: project.projectId,
                piSessionId: "two-plan-session",
                transcriptPath,
                transcriptCwd: metrics.projectRoot,
                source: "created",
            });
            const segment = store.getCurrentSessionSegment(session.runwieldSessionId);
            assert(segment);
            let proof = store.acquireSessionActivation({
                runwieldSessionId: session.runwieldSessionId,
                projectId: project.projectId,
                ownerInstanceId: "owner",
                ownerProcessKind: "test",
            });
            for (const [planName, second] of [
                ["alpha", "10"],
                ["beta", "20"],
            ]) {
                const data = {
                    planId: `plan-${planName}`,
                    planName,
                    purpose: "execution" as const,
                    segmentId: segment.segmentId,
                    segmentKind: segment.kind,
                    recordedAt: `2026-01-01T00:00:${second}.000Z`,
                };
                await fsWriteFile(
                    transcriptPath,
                    JSON.stringify({
                        type: "custom",
                        customType: "runwield.plan_association",
                        id: `association-${planName}`,
                        timestamp: data.recordedAt,
                        data,
                    }) + "\n",
                    { flag: "a" },
                );
                store.stagePlanAssociation(proof, data);
            }
            proof = store.changeSessionActivationPhase(proof, "hydrated");
            proof = store.changeSessionActivationPhase(proof, "checkpointing");
            const bytes = await fsReadFile(transcriptPath);
            store.publishGenerationAndRelease(proof, {
                generation: 0,
                byteLength: bytes.byteLength,
                terminalEntryId: "association-beta",
                digestHex: createHash("sha256").update(bytes).digest("hex"),
            });
            const pendingProof = store.acquireSessionActivation({
                runwieldSessionId: session.runwieldSessionId,
                projectId: project.projectId,
                ownerInstanceId: "owner",
                ownerProcessKind: "test",
            });
            store.stagePlanAssociation(pendingProof, {
                planId: "plan-pending",
                planName: "pending",
                purpose: "execution",
                segmentId: segment.segmentId,
                segmentKind: segment.kind,
                recordedAt: "2026-01-01T00:00:30.000Z",
            });
            const metadata = { runwieldSessionId: session.runwieldSessionId, currentSegmentId: segment.segmentId };
            const attemptId = "registered-attempt";
            await addEntry(metrics.projectRoot, {
                id: attemptId,
                planId: "plan-attempt",
                planName: "beta",
                baseBranch: "main",
                baseRef: "refs/heads/main",
                baseCommit: "a".repeat(40),
                branch: "worktree/beta",
                path: join(metrics.projectRoot, "execution"),
                status: "completed",
                createdAt: "2026-01-01T00:00:10.000Z",
                updatedAt: "2026-01-01T00:00:10.000Z",
            });
            assertEquals((await readCheckoutWorktree(metrics.projectRoot, attemptId))?.planId, "plan-attempt");
            const cases = [
                { second: "05", planName: "alpha", expected: undefined },
                { second: "15", planName: "alpha", expected: "plan-alpha" },
                { second: "15", planName: "beta", expected: undefined },
                { second: "25", planName: "beta", expected: "plan-beta" },
                { second: "25", planName: "alpha", expected: undefined },
                { second: "25", planName: undefined, expected: undefined },
                { second: "35", planName: "pending", expected: undefined },
                { second: "35", planName: "beta", expected: "plan-beta" },
            ];
            const withoutSegment = { runwieldSessionId: session.runwieldSessionId };
            const fallbackCases = [
                { second: "05", planName: "beta", expected: undefined },
                { second: "15", planName: "beta", expected: "plan-attempt" },
                { second: "15", planName: "alpha", expected: undefined },
                { second: "15", planName: undefined, expected: "plan-attempt" },
            ];
            for (const [index, item] of [...cases, ...fallbackCases].entries()) {
                await recordWorkflowOutcome(metrics.projectRoot, {
                    event: "validation_attempt",
                    category: "validation",
                    operationId: `operation-${index}`,
                    outcome: "failed",
                    planName: item.planName,
                    session: index < cases.length ? metadata : withoutSegment,
                    attemptId,
                    ts: `2026-01-01T00:00:${item.second}.000Z`,
                    attempt: 1,
                });
            }
            for (const [operationId, scope] of [
                ["explicit-plan", metadata],
                ["explicit-plan-without-segment", withoutSegment],
            ] as const) {
                await recordWorkflowOutcome(metrics.projectRoot, {
                    category: "validation",
                    event: "validation_attempt",
                    operationId,
                    outcome: "failed",
                    planId: "plan-explicit",
                    planName: "beta",
                    session: scope,
                    attemptId,
                    ts: "2026-01-01T00:00:15.000Z",
                });
            }
            const rows = await metrics.readMetrics();
            assertEquals(rows.length, cases.length + fallbackCases.length + 2);
            assertEquals(
                rows.map((row) => row.planId),
                [...[...cases, ...fallbackCases].map((item) => item.expected), "plan-explicit", "plan-explicit"],
            );
            const segmentless = rows.find(
                ({ eventId }) => eventId === "validation_attempt:explicit-plan-without-segment",
            );
            assertEquals(segmentless?.planId, "plan-explicit");
            assertEquals(segmentless?.managedSessionId, session.runwieldSessionId);
            assertEquals(segmentless?.segmentId, undefined);
            assertEquals(rows.filter((row) => row.outcome === "abandoned").length, 0);
            assertEquals(
                rows.every((row) => !row.planName),
                true,
            );
            assertEquals(rows[0].managedSessionId, session.runwieldSessionId);
            assertEquals(rows[0].segmentId, segment.segmentId);
            assertEquals(rows[cases.length].segmentId, undefined);
            assertEquals(rows[5].planId, undefined); // General discussion is not an undelivered Plan.
            store.close();
            const reopened = openFileSessionStore();
            try {
                reopened.sealSessionTranscriptSegment({
                    runwieldSessionId: session.runwieldSessionId,
                    segmentId: segment.segmentId,
                    now: () => "2026-01-01T00:00:40.000Z",
                    evidence: {
                        byteLength: bytes.byteLength,
                        terminalEntryId: "association-beta",
                        digestHex: createHash("sha256").update(bytes).digest("hex"),
                    },
                });
                await recordWorkflowOutcome(metrics.projectRoot, {
                    category: "validation",
                    event: "validation_attempt",
                    operationId: "after-seal",
                    outcome: "incomplete",
                    planName: "beta",
                    session: metadata,
                    ts: "2026-01-01T00:00:41.000Z",
                });
                assertEquals((await metrics.readMetrics()).at(-1)?.planId, undefined);
            } finally {
                reopened.close();
            }
        } finally {
            store.close();
        }
    });
});

test("Workflow owns stable outcome and recorder IDs across repeated writes", async () => {
    await withWorkflowMetricsFixture(async (metrics) => {
        const operationId = "recovery step/".repeat(12);
        const expectedEventId = `validation_attempt:${createHash("sha256").update(operationId).digest("hex")}`;
        const observation = {
            category: "validation",
            event: "validation_attempt",
            operationId,
            outcome: "failed",
            ts: "2026-01-01T00:00:00.000Z",
        } as const;
        const first = await workflowMetrics.outcomes.record(metrics.projectRoot, observation);
        const retry = await workflowMetrics.outcomes.record(metrics.projectRoot, observation);
        assert(first.persisted);
        assert(retry.persisted);
        const expired = await workflowMetrics.outcomes.recordWithAttempt(metrics.projectRoot, {
            ...observation,
            operationId: "expired",
            persistenceDeadline: Date.now() - 1,
        });
        assertEquals(expired, { persisted: false, reason: "lock_timeout" });
        await setCustomSetting("workflowMetrics", false, "project", metrics.projectRoot);
        const declined = await workflowMetrics.outcomes.recordWithAttempt(metrics.projectRoot, {
            ...observation,
            operationId: "declined",
            attemptId: "unknown-attempt",
        });
        assertEquals(declined.persisted, false);
        assertEquals(declined.reason, "disabled");
        const rows = await metrics.readMetrics();
        assertEquals(rows.length, 1);
        assertEquals(workflowMetrics.outcomes.eventId(observation.event, operationId), expectedEventId);
        assertEquals(rows[0].eventId, expectedEventId);
        assertEquals(rows[0].recorderId, createHash("sha256").update(expectedEventId).digest("hex"));
        assertEquals(rows[0].ts, observation.ts);
    });
});
