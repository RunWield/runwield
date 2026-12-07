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
import { assertEquals } from "../../assertions.ts";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { withWorkflowMetricsFixture } from "../../../src/testing/workflow-metrics-fixture.ts";
import { openFileSessionStore } from "../../../src/shared/session/file-session-store.ts";
import { getRunWieldSessionsBaseDir } from "@runwield/session-runtime/persistence/host";
import { HostedSession, type ManagedSessionMetadata } from "@runwield/session-runtime/host";
import { createValidationSessionPort } from "@runwield/session-runtime/host/validation";

test("outcomes use only the committed Plan association in their observation time scope", async () => {
    await withWorkflowMetricsFixture(async (metrics) => {
        const store = openFileSessionStore();
        const hosted = new HostedSession({ id: "two-plan-session", cwd: metrics.projectRoot });
        const segmentless = new HostedSession({ id: "no-segment-session", cwd: metrics.projectRoot });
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
            const metadata: ManagedSessionMetadata = {
                runwieldSessionId: session.runwieldSessionId,
                projectId: project.projectId,
                piSessionId: "two-plan-session",
                transcriptPath,
                generation: 0,
                name: null,
                activeAgent: null,
                workflowContext: null,
            };
            segmentless.setManagedMetadata(metadata);
            hosted.setManagedMetadata({ ...metadata, currentSegmentId: segment.segmentId });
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
            const fallbackCases = [
                { second: "05", planName: "beta", expected: undefined },
                { second: "15", planName: "beta", expected: "plan-attempt" },
                { second: "15", planName: "alpha", expected: undefined },
                { second: "15", planName: undefined, expected: "plan-attempt" },
            ];
            for (const [index, item] of [...cases, ...fallbackCases].entries()) {
                await workflowMetrics.outcomes.capture(metrics.projectRoot, {
                    event: "validation_attempt",
                    category: "validation",
                    operationId: `operation-${index}`,
                    outcome: "failed",
                    planName: item.planName,
                    session: index < cases.length ? hosted : segmentless,
                    attemptId,
                    ts: `2026-01-01T00:00:${item.second}.000Z`,
                    attempt: 1,
                });
            }
            for (const [operationId, scope] of [
                ["explicit-plan", hosted],
                ["explicit-plan-without-segment", segmentless],
            ] as const) {
                await workflowMetrics.outcomes.capture(metrics.projectRoot, {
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
            const workerRow = await workflowMetrics.outcomes.capture(metrics.projectRoot, {
                category: "validation",
                event: "validation_attempt",
                operationId: "worker-attempt",
                outcome: "failed",
                planName: "beta",
                attemptId,
                ts: "2026-01-01T00:00:15.000Z",
            });
            assert(workerRow.persisted);
            const expired = await workflowMetrics.outcomes.capture(metrics.projectRoot, {
                category: "validation",
                event: "validation_attempt",
                operationId: "expired-native-attempt",
                outcome: "failed",
                planName: "beta",
                session: hosted,
                attemptId,
                ts: "2026-01-01T00:00:25.000Z",
                persistenceDeadline: Date.now() - 1,
            });
            assertEquals(expired, { persisted: false, reason: "lock_timeout" });

            const rows = await metrics.readMetrics();
            assertEquals(rows.length, cases.length + fallbackCases.length + 3);
            assertEquals(
                rows.map((row) => row.planId),
                [
                    ...[...cases, ...fallbackCases].map((item) => item.expected),
                    "plan-explicit",
                    "plan-explicit",
                    "plan-attempt",
                ],
            );
            const segmentlessRow = rows.find(
                ({ eventId }) => eventId === "validation_attempt:explicit-plan-without-segment",
            );
            assertEquals(segmentlessRow?.planId, "plan-explicit");
            assertEquals(segmentlessRow?.managedSessionId, session.runwieldSessionId);
            assertEquals(segmentlessRow?.segmentId, undefined);
            assertEquals(rows.at(-1)?.managedSessionId, undefined);
            assertEquals(rows.at(-1)?.segmentId, undefined);
            assertEquals(rows.filter((row) => row.outcome === "abandoned").length, 0);
            assertEquals(
                rows.every((row) => !row.planName),
                true,
            );
            assertEquals(rows[0].managedSessionId, session.runwieldSessionId);
            assertEquals(rows[0].segmentId, segment.segmentId);
            assertEquals(rows[cases.length].segmentId, undefined);
            assertEquals(rows[5].planId, undefined); // General discussion is not an undelivered Plan.

            hosted.setActiveExecutionWorkflow({
                planName: "beta",
                triageMeta: { planId: "plan-attempt" },
                executionAgent: "engineer",
                worktreeId: attemptId,
            });
            const recoveryStartedAt = Date.now();
            await workflowMetrics.outcomes.recordOperationalRecovery(
                { planName: "beta", session: createValidationSessionPort(hosted) },
                metrics.projectRoot,
            );
            const recovery = (await metrics.readMetrics()).at(-1);
            assertEquals(recovery?.event, "operational_recovery");
            assertEquals(recovery?.attemptId, attemptId);
            assertEquals(recovery?.planId, "plan-beta");
            assertEquals(recovery?.managedSessionId, session.runwieldSessionId);
            assertEquals(recovery?.segmentId, segment.segmentId);
            assert(recovery && Date.parse(recovery.ts) >= recoveryStartedAt);

            await workflowMetrics.outcomes.capture(metrics.projectRoot, {
                category: "validation",
                event: "mechanical_validation_finished",
                operationId: "quick-fix",
                outcome: "succeeded",
                session: hosted,
                ts: "2026-01-01T01:00:25+01:00",
            });
            const quickFix = (await metrics.readMetrics()).at(-1);
            assertEquals(quickFix?.event, "mechanical_validation_finished");
            assertEquals(quickFix?.ts, "2026-01-01T00:00:25.000Z");
            assertEquals(quickFix?.planId, undefined);
            assertEquals(quickFix?.managedSessionId, session.runwieldSessionId);
            assertEquals(quickFix?.segmentId, segment.segmentId);

            for (const [index, ts] of ["", "not-an-instant", "2026-02-30T00:00:00Z"].entries()) {
                const observation = {
                    category: "validation",
                    event: "validation_attempt",
                    outcome: "failed",
                    attemptId,
                    ts,
                } as const;
                const native = await workflowMetrics.outcomes.capture(metrics.projectRoot, {
                    ...observation,
                    operationId: `invalid-native-${index}`,
                    planName: "beta",
                    session: hosted,
                });
                const worker = await workflowMetrics.outcomes.capture(metrics.projectRoot, {
                    ...observation,
                    operationId: `invalid-worker-${index}`,
                    planName: "beta",
                });
                const checkout = await workflowMetrics.outcomes.recordWithAttempt(metrics.projectRoot, {
                    ...observation,
                    operationId: `invalid-checkout-${index}`,
                    planName: "beta",
                });
                const resolved = await workflowMetrics.outcomes.record(metrics.projectRoot, {
                    ...observation,
                    operationId: `invalid-resolved-${index}`,
                    planId: "plan-explicit",
                });
                for (const result of [native, worker, checkout, resolved]) {
                    assertEquals(result, { persisted: false, reason: "invalid_record" });
                }
            }
            assertEquals((await metrics.readMetrics()).length, rows.length + 2);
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
                await workflowMetrics.outcomes.capture(metrics.projectRoot, {
                    category: "validation",
                    event: "validation_attempt",
                    operationId: "after-seal",
                    outcome: "incomplete",
                    planName: "beta",
                    session: hosted,
                    ts: "2026-01-01T00:00:41.000Z",
                });
                assertEquals((await metrics.readMetrics()).at(-1)?.planId, undefined);
            } finally {
                reopened.close();
            }
        } finally {
            hosted.dispose();
            segmentless.dispose();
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
        const first = await workflowMetrics.outcomes.capture(metrics.projectRoot, {
            ...observation,
            planId: "plan-first",
        });
        const retry = await workflowMetrics.outcomes.capture(metrics.projectRoot, {
            ...observation,
            planId: "plan-retry",
        });
        assert(first.persisted);
        assert(retry.persisted);
        const expired = await workflowMetrics.outcomes.capture(metrics.projectRoot, {
            ...observation,
            operationId: "expired",
            persistenceDeadline: Date.now() - 1,
        });
        assertEquals(expired, { persisted: false, reason: "lock_timeout" });
        await setCustomSetting("workflowMetrics", false, "project", metrics.projectRoot);
        const declined = await workflowMetrics.outcomes.capture(metrics.projectRoot, {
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
        assertEquals(rows[0].planId, "plan-first");
    });
});
