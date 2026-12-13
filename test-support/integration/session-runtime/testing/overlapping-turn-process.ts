import { equal, ok } from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { registerFauxProvider } from "@earendil-works/pi-ai/compat";
import { openOwnerCoordinationStore } from "@runwield/owner-coordination";
import { writeJsonAtomically } from "@runwield/resources/fs";
import { createInteractiveSessionRuntime } from "@runwield/session-runtime/services";
import { shellTurnResponses, turnMarker, waitForTurnMarker } from "./overlapping-turn-fixture.ts";

const [projectRoot, savedId, dbPath, sessionBaseDir, label] = process.argv.slice(2);
ok(projectRoot && savedId && dbPath && sessionBaseDir);
ok(label === "workspace" || label === "tui");
const marker = (stage: string) => turnMarker(projectRoot, label, stage);

const provider = registerFauxProvider({
    provider: "runtime-command-fixture",
    api: "runtime-command-faux",
    tokensPerSecond: 0,
    models: [{ id: "fixture-model", name: "Fixture Model" }],
});
const store = openOwnerCoordinationStore({ dbPath, sessionBaseDir });
const runtime = createInteractiveSessionRuntime({ sessionStore: store, ownerProcessKind: label });
try {
    const resumed = await runtime.resumeSession({ cwd: projectRoot, sessionId: savedId });
    ok(resumed, `Saved Session ${savedId} is unavailable`);
    const { sessionId, sessionManagerId, sessionPath } = resumed;
    const managedId = runtime.getSessionSnapshot(sessionId)?.managed?.runwieldSessionId;
    equal(managedId, savedId);
    const history: string[] = [];
    provider.setResponses(shellTurnResponses(projectRoot, label, history));
    writeJsonAtomically(marker("identity"), { pid: process.pid, sessionId, sessionManagerId, sessionPath });
    await waitForTurnMarker(marker("prompt"));
    const running = runtime.promptManagedSession(sessionId, {
        initialRequest: `${label} request`,
        agentName: "engineer",
    });
    if (label === "workspace") {
        try {
            await waitForTurnMarker(marker("stop"));
        } finally {
            const stopped = runtime.cancelSession(sessionId);
            await running;
            ok(stopped.ok && stopped.aborted, JSON.stringify(stopped));
        }
    } else {
        const result = await running;
        ok(result.ok, JSON.stringify(result));
    }
    await writeFile(marker("settled"), JSON.stringify(history));
} finally {
    await runtime.closeAllSessionsWhenIdle();
    store.close();
    provider.unregister?.();
}
