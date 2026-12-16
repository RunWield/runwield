import { deepEqual, ok } from "node:assert/strict";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { SessionHost } from "@runwield/session-runtime/host";
import { openLocalFileSessionStore } from "@runwield/session-runtime/persistence";
import { openPersistedRootSession } from "@runwield/session-runtime/persistence/host";
import { InteractiveSessionRuntime } from "@runwield/session-runtime/services";

test("closing one runtime preserves another runtime's selected transcript and saved history", async () => {
    const cwd = await realpath(await mkdtemp(join(tmpdir(), "session-store-owner-")));
    const store = openLocalFileSessionStore();
    const firstHost = new SessionHost();
    const first = new InteractiveSessionRuntime({
        sessionStore: store,
        ownsSessionStore: true,
        sessionHost: firstHost,
        ownerProcessKind: "test",
        ownerInstanceId: "first-runtime",
    });
    const otherStore = openLocalFileSessionStore({ baseDir: store.path });
    const otherHost = new SessionHost();
    const second = new InteractiveSessionRuntime({
        sessionStore: otherStore,
        sessionHost: otherHost,
        ownerProcessKind: "test",
        ownerInstanceId: "second-runtime",
    });
    try {
        const { sessionId } = await first.createSession({ cwd });
        const saved = firstHost.requireSession(sessionId).getManagedMetadata();
        ok(saved);
        const { sessionManager } = await openPersistedRootSession({
            cwd,
            sessionId: saved.piSessionId,
            sessionPath: saved.transcriptPath,
        });
        const continuing = otherHost.createSession({ cwd, sessionManager, managed: saved });
        deepEqual(await first.closeAllSessions(), { ok: true, closed: 1 });
        ok(continuing.id !== sessionId);
        sessionManager.appendMessage({ role: "user", timestamp: Date.now(), content: "still writing" });
        const exported = await second.readSessionExport(continuing.id);
        deepEqual(exported.document.session.runwieldSessionId, saved.runwieldSessionId);
        ok(exported.timeline.some((event) => event.type === "user_message" && event.text === "still writing"));
    } finally {
        await first.closeAllSessions();
        await second.closeAllSessions();
        otherStore.close();
        await rm(cwd, { recursive: true, force: true });
    }
});
