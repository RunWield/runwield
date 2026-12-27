import { createRunningPlanFixture } from "./testing-plan.ts";
import { assertEquals } from "../../assertions.ts";
import { test } from "node:test";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { withRuntimeCommandFixture } from "../../../apps/cli/cmd/testing/runtime-command-fixture.ts";

import { createInteractiveSessionRuntime as createSessionRuntime } from "@runwield/session-runtime/services";

test("record retry belongs to the active Session and cancellation preserves delivered code", async () => {
    await withRuntimeCommandFixture("record-retry-cancel-", async ({ projectRoot, setModelResponseFactory }) => {
        const { plan, store } = await createRunningPlanFixture(projectRoot, { name: "delivered", status: "verified" });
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
            const retry = runtime.retryWorkRecord(sessionId, plan.name);
            await Promise.race([
                started,
                retry.then((result) => {
                    throw new Error(`Record retry settled before the model turn: ${JSON.stringify(result)}`);
                }),
            ]);
            assertEquals(runtime.getSessionSnapshot(sessionId)?.busy, true);
            assertEquals(runtime.cancelSession(sessionId).aborted, true);
            release();
            const result = await retry;
            assertEquals(result.status, "failed");
            assertEquals(runtime.getSessionSnapshot(sessionId)?.busy, false);
            assertEquals((await store.plans.get(plan.id)).state.status, "verified");
            assertEquals((await store.workRecords.list()).length, 0);
        } finally {
            release();
            await runtime.closeAllSessionsWhenIdle();
        }
    });
});
