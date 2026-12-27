import { strict as assert } from "node:assert";
import { existsSync } from "node:fs";
import { configureRemotePersonalResources } from "@runwield/resources/personal";
import { SessionHost } from "@runwield/session-runtime/host";
import { getRunWieldSessionsBaseDir } from "@runwield/session-runtime/persistence/host";
import { RemoteSessionControl } from "@runwield/session-runtime/remote";
import { InteractiveSessionRuntime } from "@runwield/session-runtime/services";

const [cwd, port, credential, savedId] = process.argv.slice(2);
const remoteSessionDirectory = getRunWieldSessionsBaseDir();
configureRemotePersonalResources({ globalRoot: cwd, personalOwner: { kind: "managed-remote", identity: cwd } });
const sessionHost = new SessionHost();
const runtime = new InteractiveSessionRuntime({
    sessionHost,
    sessionStore: null,
    remoteSessionControl: new RemoteSessionControl({ port: Number(port), credential }),
    ownerProcessKind: "test",
    ownerInstanceId: crypto.randomUUID(),
});
const { sessionId } = await runtime.resumeSession({ cwd, sessionId: savedId });
const hosted = sessionHost.requireSession(sessionId);
const manager = hosted.getRootSessionManager();
assert.ok(manager);
try {
    assert.equal((await runtime.renameSession(sessionId, "Name from first operation")).ok, true);
    assert.equal(hosted.getRootSessionManager(), manager);
    assert.equal((await runtime.renameSession(sessionId, "Name from second operation")).ok, true);
    assert.equal(hosted.getRootSessionManager(), manager);
    assert.equal(manager.getSessionFile?.(), undefined);
    assert.equal(existsSync(remoteSessionDirectory), false);
} finally {
    await runtime.closeSession(sessionId);
}
