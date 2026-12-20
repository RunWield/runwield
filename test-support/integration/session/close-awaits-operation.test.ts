import { assertEquals } from "../../assertions.ts";
import { readFile as fsReadFile, writeFile } from "node:fs/promises";
import { test } from "node:test";
import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai";
import { withRuntimeCommandFixture } from "../../../apps/cli/cmd/testing/runtime-command-fixture.ts";
import {
    gatedShellResponse,
    turnMarker,
    waitForTurnMarker,
} from "../session-runtime/testing/overlapping-turn-fixture.ts";
import { openOwnerCoordinationStore } from "@runwield/owner-coordination";
import { RuntimeEventTypes } from "@runwield/session-runtime/events";
import { createInteractiveSessionRuntime as createSessionRuntime } from "@runwield/session-runtime/services";

function delay(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

test("closeSession waits for the outer managed operation before disposal", async () => {
    await withRuntimeCommandFixture(
        "close-awaits-operation-",
        async ({ homeDir: home, projectRoot: cwd, setModelResponseFactories }) => {
            const marker = (stage: string) => turnMarker(cwd, "close", stage);
            setModelResponseFactories([
                () => gatedShellResponse(cwd, "close"),
                () => fauxAssistantMessage(fauxText("Managed prompt completed.")),
            ]);
            const store = openOwnerCoordinationStore({ dbPath: `${home}/owner.sqlite3` });
            const runtime = createSessionRuntime({
                sessionStore: store,
                ownerProcessKind: "test",
                ownerInstanceId: "close-awaits-operation-owner",
            });
            let prompt: Promise<{ ok: boolean; turns: number; error?: string }> | null = null;
            try {
                store.projects.register({ root: cwd });
                const created = await runtime.createSession({ cwd });
                await runtime.switchAgent(created.sessionId, { agentName: "engineer" });
                const managed = runtime.getSessionSnapshot(created.sessionId)?.managed;
                if (!managed) throw new Error("Expected managed Session metadata");
                const cataloged = store.getSessionById(managed.runwieldSessionId);
                if (!cataloged) throw new Error("Expected cataloged Session");
                let closedEvents = 0;
                runtime.subscribeSessionEvents(created.sessionId, (event) => {
                    if (event.type === RuntimeEventTypes.SESSION_CLOSED) {
                        closedEvents++;
                    }
                });

                prompt = runtime.promptManagedSession(created.sessionId, {
                    initialRequest: "hold the managed operation open",
                });
                await waitForTurnMarker(marker("started"));
                assertEquals(runtime.getSessionSnapshot(created.sessionId)?.busy, true);

                let closeSettled = false;
                const close = runtime.closeSession(created.sessionId).then((result) => {
                    closeSettled = true;
                    return result;
                });
                await delay(10);
                assertEquals(closeSettled, false);
                assertEquals(runtime.getSessionSnapshot(created.sessionId)?.busy, true);

                await writeFile(marker("release"), "release");
                assertEquals((await prompt).ok, true);
                assertEquals(await close, { ok: true, closed: true });
                assertEquals(runtime.getSessionSnapshot(created.sessionId), null);
                assertEquals(closedEvents, 1);
                const transcript = await fsReadFile(cataloged.transcriptPath, "utf8");
                assertEquals(transcript.includes("Managed prompt completed."), true);

                const reopened = await runtime.resumeSession({
                    cwd,
                    sessionId: cataloged.piSessionId,
                    sessionPath: cataloged.transcriptPath,
                });
                assertEquals(reopened.sessionManagerId, cataloged.piSessionId);
                assertEquals(await runtime.closeSession(reopened.sessionId), { ok: true, closed: true });
            } finally {
                await writeFile(marker("release"), "release");
                if (prompt) await prompt.catch(() => undefined);
                await runtime.closeAllSessionsWhenIdle();
                store.close();
            }
        },
    );
});
