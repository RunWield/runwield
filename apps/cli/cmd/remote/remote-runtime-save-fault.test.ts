import { test } from "node:test";
import { ok as assert } from "node:assert/strict";
import { assertEquals, assertStringIncludes } from "../../../../test-support/assertions.ts";
import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai";
import { postSessionRequest } from "./testing/session-channel-fixture.ts";
import { listSavedRemoteSessions } from "./laptop-session-control.ts";
import {
    assertRemoteStorageAbsent,
    assertSmallControlBodies,
    withRemoteRuntimeFixture,
} from "./testing/remote-runtime-test-fixture.ts";

test("lost first user-save acknowledgement stops the remote turn and resume does not replay the submitted request", async () => {
    await withRemoteRuntimeFixture(async (f) => {
        let modelRequests = 0;
        f.setModelResponseFactory(() => {
            modelRequests++;
            return fauxAssistantMessage(fauxText("This request must not run."));
        });
        let interrupted = false;
        f.policy.handle = async (input, path, response) => {
            if (
                path === "/session/request" &&
                input.kind === "append" &&
                "contents" in input &&
                input.contents.includes('"role":"user"')
            ) {
                interrupted = true;
                await response.text();
                return new Response("User save acknowledgement lost", { status: 503 });
            }
            return response;
        };
        const child = await f.start();
        await child.read();
        await child.send({ kind: "turn", text: "Never replay request violet-925." });
        const failed = await child.read();
        assert(interrupted);
        assert(failed.savedId, JSON.stringify(failed));
        assertEquals(failed.ok, false, JSON.stringify(failed));
        assertEquals(modelRequests, 0);
        const failedSave = f.saves.find((save) => save.kind === "append" && save.contents.includes("violet-925"));
        assert(failedSave);
        await child.send({ kind: "turn", text: "Refuse this second turn on the failed channel." });
        assertEquals((await child.read()).ok, false);
        assertEquals(modelRequests, 0);
        await child.close();
        f.policy.handle = undefined;
        const stale = await postSessionRequest(f.control.sessionConnection(failedSave.operation), failedSave);
        assertEquals(stale.status, 409);
        await stale.text();
        // Both offline and connected discovery include bytes saved before the reply was lost.
        const discovered = await f.control.list();
        assertEquals(
            discovered.map((session) => session.id),
            [failed.savedId],
        );
        assertEquals(discovered[0].firstMessage, "Never replay request violet-925.");
        assertEquals(discovered[0].messageCount, 2);
        assertEquals(
            listSavedRemoteSessions(f.store.path).map((session) => session.summary.id),
            [failed.savedId],
        );
        const fresh = await f.start();
        await fresh.read();
        await fresh.send({ kind: "load", sessionId: discovered[0].id });
        const loaded = await fresh.read();
        assertEquals(loaded.ok, true, loaded.error);
        assertEquals(loaded.savedId, failed.savedId);
        assertEquals(modelRequests, 0);
        const contents = (await f.control.list(failed.savedId))[0].contents || "";
        assertStringIncludes(contents, "Never replay request violet-925.");
        assertEquals(contents.split("violet-925").length - 1, 1);
        assertEquals(contents.includes('"role":"assistant"'), false);
        assertSmallControlBodies(f);
        await assertRemoteStorageAbsent(f);
    });
});
