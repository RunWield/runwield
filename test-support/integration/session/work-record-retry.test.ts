import { checkoutPlanDocuments } from "@runwield/plans/checkout-plan-documents";
import { seedPlan } from "../../../src/shared/testing/plan-state-fixture.ts";
import { withRetainedPlanFixture } from "../../../src/shared/testing/retained-plan-fixture.ts";
import { assertEquals } from "../../../src/testing/assertions.ts";
import { test } from "node:test";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { withRuntimeCommandFixture as withBaseRuntimeCommandFixture } from "../../../apps/cli/cmd/testing/runtime-command-fixture.ts";

import { listWorkRecords } from "@runwield/plans/work-record-store";
import { createInteractiveSessionRuntime as createSessionRuntime } from "@runwield/session-runtime/services";

// These cases exercise recording a retained checkout completion, before package delivery receipts existed.
const withRuntimeCommandFixture: typeof withBaseRuntimeCommandFixture = (prefix, run) =>
    withBaseRuntimeCommandFixture(prefix, (fixture) =>
        withRetainedPlanFixture(fixture.projectRoot, () => run(fixture)),
    );

test("record retry belongs to the active Session and cancellation preserves delivered code", async () => {
    await withRuntimeCommandFixture("record-retry-cancel-", async ({ projectRoot, setModelResponseFactory }) => {
        await seedPlan(projectRoot, "delivered", "# Delivered", {
            planId: "delivered",
            classification: "PLANNED_CHANGE",
            status: "verified",
        });
        let release = () => {};
        let entered = () => {};
        const started = new Promise<void>((resolve) => (entered = resolve));
        const held = new Promise<void>((resolve) => (release = resolve));
        setModelResponseFactory(async () => {
            entered();
            await held;
            return fauxAssistantMessage(
                fauxToolCall("work_record_completed", {
                    title: "Too late",
                    summary: "Canceled work must not write this.",
                }),
            );
        });
        const runtime = createSessionRuntime({ ownerProcessKind: "test" });
        try {
            const { sessionId } = await runtime.createSession({ cwd: projectRoot });
            const retry = runtime.retryWorkRecord(sessionId, "delivered");
            await started;
            assertEquals(runtime.getSessionSnapshot(sessionId)?.busy, true);
            assertEquals(runtime.cancelSession(sessionId).aborted, true);
            release();
            const result = await retry;
            assertEquals(result.status, "failed");
            assertEquals(runtime.getSessionSnapshot(sessionId)?.busy, false);
            assertEquals((await checkoutPlanDocuments.open(projectRoot).load("delivered"))?.attrs.status, "verified");
            assertEquals((await listWorkRecords(projectRoot)).length, 0);
        } finally {
            release();
            await runtime.closeAllSessionsWhenIdle();
        }
    });
});
