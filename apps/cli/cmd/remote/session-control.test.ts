import { test } from "node:test";
import { assertEquals, assertRejects, assertThrows } from "../../../../test-support/assertions.ts";
import { customEntry } from "./testing/session-save-test-fixture.ts";
import { makeSaveChannelFixture, makeSessionServiceFixture } from "./testing/session-channel-fixture.ts";

test("Session HTTP rejects bad credentials before applying a save", async () => {
    const f = await makeSaveChannelFixture();
    try {
        const channel = f.initialChannel;
        await channel.send("hydrate", 0);
        const input = JSON.stringify(channel.request("append", 1, customEntry()));
        const response = await f.post("/session/request", input, "wrong-credential");
        assertEquals(response.status, 401);
        await response.text();
        assertEquals(f.read(), f.initial);
        await channel.send("append", 1, customEntry());
        assertEquals(f.read(), f.initial + customEntry());
    } finally {
        await f.close();
    }
});

test("Session HTTP requires connection readiness for admission and saves", async () => {
    const f = await makeSessionServiceFixture();
    const sessionId = crypto.randomUUID();
    const create = JSON.stringify({ kind: "create", sessionId, name: "", admissionId: crypto.randomUUID() });
    try {
        const notReady = await f.post("/session/control", create);
        assertEquals(notReady.status, 403);
        await notReady.text();
        const notReadySave = await f.post(
            "/session/request",
            JSON.stringify({
                operation: crypto.randomUUID(),
                sequence: 0,
                kind: "hydrate",
                contents: "",
            }),
        );
        assertEquals(notReadySave.status, 403);
        await notReadySave.text();
        assertEquals(f.store.getCurrentSessionSegment(sessionId), null);
        await f.ready();
        const ready = await f.post("/session/control", create);
        assertEquals(ready.status, 200);
        await ready.text();
    } finally {
        await f.close();
    }
});

test("Session HTTP rejects unknown and closed operations", async () => {
    const f = await makeSaveChannelFixture();
    try {
        const input = f.initialChannel.request("hydrate", 0);
        const stale = await f.post("/session/request", JSON.stringify({ ...input, operation: crypto.randomUUID() }));
        assertEquals(stale.status, 409);
        await stale.text();
        await f.initialChannel.close();
        const removed = await f.post("/session/request", JSON.stringify(input));
        assertEquals(removed.status, 409);
        await removed.text();
        assertEquals(f.read(), f.initial);
    } finally {
        await f.close();
    }
});

test("Session HTTP does not accept laptop transcript paths or extra authority fields", async () => {
    const f = await makeSaveChannelFixture();
    try {
        const hydrate = f.initialChannel.request("hydrate", 0);
        for (const input of [
            { ...hydrate, proof: { operation: hydrate.operation } },
            { ...hydrate, path: f.segment.transcriptPath },
            { ...hydrate, sequence: -1 },
            { ...hydrate, contents: "unexpected" },
        ]) {
            const response = await f.post("/session/request", JSON.stringify(input));
            assertEquals(response.status, 400);
            await response.text();
        }
        assertEquals((await f.initialChannel.send("hydrate", 0)).contents, f.initial);
    } finally {
        await f.close();
    }
});

test("Session HTTP returns duplicate receipt but refuses conflicting exact bytes", async () => {
    const f = await makeSaveChannelFixture();
    try {
        const channel = f.initialChannel;
        await channel.send("hydrate", 0);
        const input = JSON.stringify(channel.request("append", 1, customEntry()));
        const first = await f.post("/session/request", input);
        const receipt = await first.text();
        assertEquals(first.status, 200);
        const duplicate = await f.post("/session/request", input);
        assertEquals(duplicate.status, 200);
        assertEquals(await duplicate.text(), receipt);
        const conflict = await f.post(
            "/session/request",
            JSON.stringify(channel.request("append", 1, customEntry("other"))),
        );
        assertEquals(conflict.status, 409);
        await conflict.text();
        assertEquals(f.read(), f.initial + customEntry());
    } finally {
        await f.close();
    }
});

test("Session HTTP registration refuses an operation not constructed by the file store", async () => {
    const f = await makeSessionServiceFixture();
    try {
        assertThrows(() => f.service.registerSessionOperation(crypto.randomUUID()), Error, "Stale Session operation");
    } finally {
        await f.close();
    }
});

test("Session HTTP shutdown refuses further saves, reads, and admission and closes the listener", async () => {
    const f = await makeSaveChannelFixture();
    try {
        const channel = f.initialChannel;
        await channel.send("hydrate", 0);
        f.service.requestShutdown();
        for (const input of [channel.request("append", 1, customEntry()), channel.request("inspect", 1)]) {
            const response = await f.post("/session/request", JSON.stringify(input));
            assertEquals(response.status, 403);
            await response.text();
        }
        await assertRejects(() => f.begin(), Error, "refused begin (403)");
        assertEquals(f.read(), f.initial);
        await f.service.close();
        assertEquals(f.service.status().closed, true);
        await assertRejects(() => f.post("/health", ""), Error);
    } finally {
        await f.close();
    }
});
