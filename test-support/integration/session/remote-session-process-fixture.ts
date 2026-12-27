import { strict as assert } from "node:assert";
import { stdinStream } from "../../stdin-stream.ts";
import { configureRemotePersonalResources } from "@runwield/resources/personal";
import type { RemoteSessionConnection } from "@runwield/session-runtime/remote";
import { createRemoteRootSessionManager, getRemoteSessionSaveBridge } from "@runwield/session-runtime/remote/save";

interface ProcessInput {
    connection: RemoteSessionConnection;
    cwd: string;
    mount: string;
}

const input: ProcessInput = JSON.parse(await new Response(stdinStream()).text());
configureRemotePersonalResources({
    globalRoot: input.mount,
    personalOwner: { kind: "managed-remote", identity: input.cwd },
});
const manager = await createRemoteRootSessionManager(input.cwd, input.connection);
const bridge = getRemoteSessionSaveBridge(manager);
assert.ok(bridge);
try {
    assert.equal(manager.getSessionFile(), undefined);
    const read = manager.getEntries;
    const save = manager.appendCustomEntry;
    assert.throws(() => save("runwield.test", { effect: "must not save" }), /Laptop Session save refused \(409\)/);
    assert.equal(bridge.signal.aborted, true);
    assert.throws(() => read(), /Laptop Session save refused \(409\)/);
    assert.throws(() => save("runwield.test", { effect: "must not retry" }), /Laptop Session save refused \(409\)/);
    assert.throws(() => bridge.request("inspect"), /Laptop Session save refused \(409\)/);
} finally {
    bridge.close();
}
