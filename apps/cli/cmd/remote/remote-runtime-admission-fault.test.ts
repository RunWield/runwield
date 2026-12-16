import { postSessionRequest, sessionChannel } from "./testing/session-channel-fixture.ts";
import { test } from "node:test";
import { readFile as fsReadFile } from "node:fs/promises";
import { ok as assert } from "node:assert/strict";
import { assertEquals } from "../../../../test-support/assertions.ts";
import { join } from "node:path";
import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai";
import {
    assertRemoteStorageAbsent,
    assertSmallControlBodies,
    latch,
    withRemoteRuntimeFixture,
} from "./testing/remote-runtime-test-fixture.ts";

for (const kind of ["create", "begin"] as const) {
    for (const fault of ["held", "lost"] as const) {
        test(`${fault} ${kind} admission reply stops work and closes the admitted channel with live heartbeats`, async () => {
            await withRemoteRuntimeFixture(async (f) => {
                let modelRequests = 0;
                f.setModelResponseFactory(() => {
                    modelRequests++;
                    return fauxAssistantMessage(fauxText("Saved seed answer."));
                });
                const child = await f.start();
                await child.read();
                let seedId: string | undefined;
                if (kind === "begin") {
                    await child.send({ kind: "turn", text: "Seed conversation." });
                    const seeded = await child.read();
                    assertEquals(seeded.ok, true, seeded.error);
                    seedId = seeded.savedId;
                    assert(seedId);
                }
                const requestsBeforeFault = modelRequests;
                const held = latch();
                let admittedSession = "";
                let admittedOperation = "";
                f.policy.handle = async (input, path, response) => {
                    if (path === "/session/control" && input.kind === kind && "sessionId" in input) {
                        admittedSession = input.sessionId;
                        // The laptop has completely sent its reply to the proxy. A laptop
                        // Request.signal listener cannot detect loss on the remaining hop.
                        const body = await response.text();
                        admittedOperation = JSON.parse(body).operation;
                        if (fault === "held") await held.promise;
                        else return new Response("Admission acknowledgement lost", { status: 503 });
                        return new Response(body, { headers: { "Content-Type": "application/json" } });
                    }
                    return response;
                };
                let stopHeartbeat = false;
                let heartbeats = 0;
                const heartbeat = (async () => {
                    while (!stopHeartbeat) {
                        const response = await fetch(`http://127.0.0.1:${f.control.connection.port}/health`, {
                            method: "POST",
                            headers: { Authorization: `Bearer ${f.control.connection.credential}` },
                        });
                        assertEquals(await response.json(), { shutdown: false });
                        heartbeats++;
                        await new Promise((resolve) => setTimeout(resolve, 500));
                    }
                })();
                try {
                    if (seedId) await child.send({ kind: "load", sessionId: seedId });
                    else
                        await child.send({
                            kind: "turn",
                            text: "Never replay admission violet-926 or edit sentinel.txt.",
                        });
                    const failed = await child.read();
                    assert(admittedSession);
                    assert(admittedOperation);
                    assertEquals(failed.ok, false, JSON.stringify(failed));
                    assertEquals(
                        modelRequests,
                        requestsBeforeFault,
                        "Admission failure must not start a model or tool",
                    );
                    const stale = sessionChannel(f.control, admittedOperation);
                    const rejected = await postSessionRequest(stale.connection, stale.request("hydrate", 0));
                    assertEquals(rejected.status, 409);
                    await rejected.text();
                    assertEquals(await fsReadFile(join(f.remoteProject, "sentinel.txt"), "utf8"), "remote initial\n");
                    assertEquals(await fsReadFile(join(f.projectRoot, "sentinel.txt"), "utf8"), "laptop initial\n");
                    assertEquals(
                        f.controls.filter((entry) => entry.request.kind === kind).length,
                        1,
                        "The failed admission must not be replayed",
                    );
                    assert(heartbeats > 0);
                    held.release();
                    f.policy.handle = undefined;
                    // Same connection, new admission: recovery must not need SSH closure.
                    const next = await f.control.begin(admittedSession);
                    const hydrated = await fetch(`http://127.0.0.1:${f.control.connection.port}/session/request`, {
                        method: "POST",
                        headers: { Authorization: `Bearer ${f.control.connection.credential}` },
                        body: JSON.stringify({ operation: next, sequence: 0, kind: "hydrate", contents: "" }),
                    });
                    assertEquals(hydrated.ok, true);
                    const contents = (await hydrated.json()).contents;
                    assertEquals(
                        contents.includes("violet-926"),
                        false,
                        "Failed admission must not save or replay the request",
                    );
                    assertEquals(contents.split("Seed conversation.").length - 1, kind === "begin" ? 1 : 0);
                    await f.control.close(next);
                    assertEquals(modelRequests, requestsBeforeFault, "Recovery must not replay effects");
                    assertSmallControlBodies(f);
                    await assertRemoteStorageAbsent(f);
                } finally {
                    stopHeartbeat = true;
                    held.release();
                    await heartbeat;
                }
            });
        });
    }
}
