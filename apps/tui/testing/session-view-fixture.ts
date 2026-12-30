import {
    withRuntimeCommandFixture,
    type RuntimeCommandFixture,
} from "../../cli/cmd/testing/runtime-command-fixture.ts";
import { SessionHost, type HostedSession } from "@runwield/session-runtime/host";
import { InteractiveSessionRuntime as SessionRuntime } from "@runwield/session-runtime/services";
import { openLocalFileSessionStore } from "@runwield/session-runtime/persistence";
import type { LocalFileSessionStore as FileSessionStore } from "@runwield/session-runtime/persistence";

export interface SessionViewFixture {
    runtime: SessionRuntime;
    host: SessionHost;
    sessionId: string;
    session: HostedSession;
    store: FileSessionStore;
    projectRoot: string;
    setModelMessages: RuntimeCommandFixture["setModelMessages"];
}

/** Real Session owner and file bundle; only the model/environment are scripted. */
export async function withSessionViewFixture(run: (fixture: SessionViewFixture) => void | Promise<void>) {
    await withRuntimeCommandFixture("session-view-", async ({ projectRoot, setModelMessages }) => {
        const host = new SessionHost();
        const store = openLocalFileSessionStore();
        const runtime = new SessionRuntime({
            sessionHost: host,
            sessionStore: store,
            ownsSessionStore: true,
            ownerProcessKind: "test",
            ownerInstanceId: crypto.randomUUID(),
        });
        try {
            const { sessionId } = await runtime.createSession({ cwd: projectRoot });
            await run({
                runtime,
                host,
                sessionId,
                session: host.requireSession(sessionId),
                store,
                projectRoot,
                setModelMessages,
            });
        } finally {
            await runtime.closeAllSessions();
        }
    });
}
