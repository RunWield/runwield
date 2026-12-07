import { test } from "node:test";
import { writeFile as fsWriteFile } from "node:fs/promises";
import { spyOn } from "bun:test";
import { assertEquals, assertStringIncludes } from "../../assertions.ts";
import { join } from "node:path";
import { coverage, hostFixture, hostRequest } from "./testing/validation-host-fixture.ts";
import { sessionScript } from "../session-runtime/testing/validation-session-script.ts";
import { validationRecovery } from "@runwield/workflow/validation-recovery";

const protocolCorrectionLimit = 3;

interface OperationalRecoveryMetric {
    v: number;
    event: string;
    category: string;
    outcome: string;
    planId: string;
    attemptId: string;
    operationId: string;
    eventId: string;
}

test("fresh reviewer corrections spend the same limit as Session nudges and cannot reset it", async () => {
    const host = await hostFixture();
    const core = await hostFixture();
    try {
        for (const fixture of [host, core]) await fsWriteFile(join(fixture.cwd, "marker"), "fixed");
        let reviewer = hostRequest(await host.processTurn(), "reviewer");
        for (let count = 1; count <= protocolCorrectionLimit; count++) {
            reviewer = hostRequest(
                await host.processTurn({
                    kind: "reviewer",
                    identity: reviewer.identity,
                    outcome: null,
                    coverage: coverage(reviewer),
                }),
                "reviewer",
            );
            assertEquals(reviewer.identity.correctionCount, count);
        }
        const metrics = await host.metrics();
        const ledger = (await host.plan()).attrs.validationCheckpoint?.reviewState;
        assertEquals(
            (
                await host.processTurn({
                    kind: "reviewer",
                    identity: { ...reviewer.identity, correctionCount: 0 },
                    outcome: { approved: true },
                    coverage: coverage(reviewer),
                })
            ).kind,
            "failed",
        );
        assertEquals(await host.metrics(), metrics);
        assertEquals((await host.plan()).attrs.validationCheckpoint?.reviewState, ledger);
        const result = await host.processTurn({
            kind: "reviewer",
            identity: reviewer.identity,
            outcome: null,
            coverage: coverage(reviewer),
        });
        const session = await sessionScript(core, {
            outcomes: Array(protocolCorrectionLimit + 1).fill(null),
        });
        assertEquals(result.kind, "paused");
        if (result.kind !== "paused") throw new Error("Expected the correction pause.");
        assertStringIncludes(result.reason, "Protocol correction budget is spent");
        assertEquals(result.recovery, session.result.recovery);
        assertEquals(
            (await host.plan()).attrs.validationCheckpoint?.hostReview?.correctionCount,
            protocolCorrectionLimit + 1,
        );
        assertEquals(await host.ciCount(), 1);
        assertEquals(session.reviewerTurn, protocolCorrectionLimit + 1);
        assertEquals(new Set(session.managers).size, 1, "Session nudges must share the same Pi manager.");
    } finally {
        await host.close();
        await core.close();
    }
});
test("host operational retries pause without sleeping and retain their budget across processes", async () => {
    const fixture = await hostFixture();
    const timers = spyOn(globalThis, "setTimeout");
    try {
        await fsWriteFile(join(fixture.cwd, "marker"), "fixed");
        let reviewer = hostRequest(await fixture.processTurn(), "reviewer");
        const failure = validationRecovery.classify({
            source: "provider",
            kind: "rate_limited",
            operation: "semantic_review",
            message: "Provider is busy.",
            retryAfter: 53,
        });
        for (let attempt = 1; attempt <= 3; attempt++) {
            timers.mockClear();
            const report = {
                kind: "reviewer" as const,
                identity: reviewer.identity,
                outcome: null,
                coverage: [],
                failure,
            };
            const result = await fixture.turn(report);
            assertEquals(
                timers.mock.calls.some(([, delay]) => delay === 53_000),
                false,
                "Host mode scheduled the provider retry delay.",
            );
            assertEquals(result.kind, "paused");
            if (result.kind !== "paused") throw new Error("Expected retry pause.");
            const retriesRemain = attempt < 3;
            const message = retriesRemain
                ? `Provider is busy. Retrying semantic_review (${attempt}/3) in 53000ms.`
                : "Provider is busy. Retry budget is spent. Validation is paused at this phase.";
            assertEquals(result.reason, message);
            assertEquals(result.recovery, {
                kind: "retry_later",
                action: "retry_later",
                code: "provider/rate_limited",
                operation: "semantic_review",
                recoveryClass: "transient",
                attempt,
                maxAttempts: 3,
                nextPhase: "semantic",
                ...(retriesRemain ? { delayMs: 53_000 } : {}),
                message,
            });
            assertEquals(await fixture.ciCount(), 1);
            assertEquals(await fixture.turn(report), result);
            if (retriesRemain) {
                reviewer = hostRequest(await fixture.processTurn(), "reviewer");
                assertEquals(reviewer.identity.retryCount, attempt);
            }
        }
        const recoveryMetrics = (await fixture.metrics())
            .trim()
            .split("\n")
            .filter(Boolean)
            .map((line): OperationalRecoveryMetric => JSON.parse(line))
            .filter(({ event }) => event === "operational_recovery");
        assertEquals(recoveryMetrics.length, 3);
        assertEquals(new Set(recoveryMetrics.map(({ operationId }) => operationId)).size, 3);
        for (const metric of recoveryMetrics) {
            assertEquals(metric.v, 2);
            assertEquals(metric.category, "recovery");
            assertEquals(metric.outcome, "ongoing");
            assertEquals(metric.planId, fixture.issuedPlan.attrs.planId);
            assertEquals(metric.attemptId, fixture.id);
            assertEquals(metric.eventId, `operational_recovery:${metric.operationId}`);
            assertEquals(Object.hasOwn(metric, "details"), false);
        }
    } finally {
        timers.mockRestore();
        await fixture.close();
    }
});
