import { deepEqual, ok, throws } from "node:assert/strict";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { SessionHost } from "@runwield/session-runtime/host";
import { openLocalFileSessionStore } from "@runwield/session-runtime/persistence";
import { createInteractiveSessionRuntime, InteractiveSessionRuntime } from "@runwield/session-runtime/services";

for (const borrowed of [false, true]) {
    test(`closing a SessionRuntime ${borrowed ? "preserves a caller-owned" : "releases its owned"} Session writer lock`, async () => {
        const cwd = await realpath(await mkdtemp(join(tmpdir(), "session-store-owner-")));
        const store = openLocalFileSessionStore();
        const contender = openLocalFileSessionStore();
        const runtime = borrowed
            ? createInteractiveSessionRuntime({ sessionStore: store })
            : new InteractiveSessionRuntime({
                  sessionStore: store,
                  ownsSessionStore: true,
                  sessionHost: new SessionHost(),
                  ownerInstanceId: "runtime",
                  ownerProcessKind: "test",
              });
        try {
            const { sessionId } = await runtime.createSession({ cwd });
            const managed = runtime.getSessionSnapshot(sessionId)?.managed;
            ok(managed);
            const request = {
                runwieldSessionId: managed.runwieldSessionId,
                projectId: managed.projectId,
                ownerInstanceId: "holding-writer",
                ownerProcessKind: "test" as const,
                expectedGeneration: managed.generation,
                expectedCurrentSegmentId: managed.currentSegmentId,
            };
            store.acquireSessionActivation(request);
            const compete = () => contender.acquireSessionActivation({ ...request, ownerInstanceId: "second-surface" });
            throws(compete, /another RunWield surface/);

            deepEqual(await runtime.closeAllSessions(), { ok: true, closed: 1 });
            if (borrowed) {
                throws(compete, /another RunWield surface/);
                store.close();
            }
            const acquired = compete();
            contender.releaseUnchangedActivation(acquired);
        } finally {
            await runtime.closeAllSessions();
            store.close();
            contender.close();
            await rm(cwd, { recursive: true, force: true });
        }
    });
}
