import { test } from "node:test";
import { strict as assert } from "node:assert";
import { Buffer } from "node:buffer";
import { openFileSessionStore } from "@runwield/session-runtime/persistence/file-store";
import { sessionDigest } from "@runwield/session-runtime/persistence/jsonl";
import {
    makeSaveChannelFixture,
    postSessionRequest,
} from "../../../apps/cli/cmd/remote/testing/session-channel-fixture.ts";
import { customEntry } from "../../../apps/cli/cmd/remote/testing/session-save-test-fixture.ts";

async function withSession(run: (fixture: Awaited<ReturnType<typeof makeSaveChannelFixture>>) => void | Promise<void>) {
    const fixture = await makeSaveChannelFixture();
    try {
        await run(fixture);
    } finally {
        await fixture.close();
    }
}

test("hydrate returns the selected Pi transcript and exact saved bytes", async () => {
    await withSession(async (f) => {
        const seed = f.initialChannel;
        await seed.send("hydrate", 0);
        const entry = customEntry("saved-😀");
        await seed.send("append", 1, entry);
        await seed.close();

        const reopened = await f.begin();
        const contents = f.initial + entry;
        assert.deepEqual(await reopened.send("hydrate", 0), {
            operation: reopened.operation,
            sequence: 0,
            contents,
            selection: {
                projectId: f.segment.projectId,
                segmentId: f.segment.segmentId,
                piSessionId: f.segment.piSessionId,
            },
            evidence: {
                digestHex: sessionDigest(contents),
                byteLength: Buffer.byteLength(contents),
                terminalEntryId: "saved-😀",
            },
        });
        assert.equal(f.read(), contents);
    });
});

test("a save needs hydration and the next request sequence", async () => {
    await withSession(async (f) => {
        const channel = f.initialChannel;
        const entry = customEntry();
        await assert.rejects(() => channel.send("append", 0, entry), /409/);
        await assert.rejects(() => channel.send("hydrate", 1), /409/);
        await channel.send("hydrate", 0);
        await assert.rejects(() => channel.send("append", 2, entry), /409/);
        assert.equal(f.read(), f.initial);
        await channel.send("append", 1, entry);
        assert.equal(f.read(), f.initial + entry);
    });
});

test("append retries return the original receipt after later saves and refuse conflicting payloads", async () => {
    await withSession(async (f) => {
        const channel = f.initialChannel;
        await channel.send("hydrate", 0);
        const first = customEntry("café");
        const second = customEntry("second", "café");
        const receipt = await channel.send("append", 1, first);
        assert.deepEqual(receipt, {
            operation: channel.operation,
            sequence: 1,
            contents: "",
            evidence: {
                digestHex: sessionDigest(first),
                byteLength: Buffer.byteLength(first),
                terminalEntryId: "café",
            },
        });
        await channel.send("append", 2, second);
        assert.deepEqual(await channel.send("append", 1, first), receipt);
        await assert.rejects(() => channel.send("append", 1, first.trimEnd() + "\n"), /409/);
        await assert.rejects(() => channel.send("inspect", 1), /409/);
        assert.equal(f.read(), f.initial + first + second);
    });
});

test("only an authenticated open Session channel can save", async () => {
    await withSession(async (f) => {
        const channel = f.initialChannel;
        await channel.send("hydrate", 0);
        const contents = customEntry();
        const request = channel.request("append", 1, contents);
        const unauthorized = await postSessionRequest(channel.connection, request, "invalid-credential");
        assert.equal(unauthorized.status, 401);
        await unauthorized.text();
        const foreign = await postSessionRequest(channel.connection, {
            ...request,
            operation: crypto.randomUUID(),
        });
        assert.equal(foreign.status, 409);
        await foreign.text();
        assert.equal(f.read(), f.initial);
        await channel.send("append", 1, contents);
        await channel.close();
        await assert.rejects(() => channel.send("append", 1, contents), /409/);
        assert.equal(f.read(), f.initial + contents);
    });
});

for (const [description, contents] of [
    ["an unknown parent", customEntry("orphan", "missing")],
    ["two entries in one append", customEntry("one") + customEntry("two", "one")],
    ["an existing entry ID", customEntry()],
]) {
    test(`append refuses ${description} without changing the transcript`, async () => {
        await withSession(async (f) => {
            const channel = f.initialChannel;
            await channel.send("hydrate", 0);
            const saved = customEntry();
            await channel.send("append", 1, saved);
            await assert.rejects(() => channel.send("append", 2, contents), /409/);
            assert.equal(f.read(), f.initial + saved);
        });
    });
}

test("remote rewrite permits the unchanged Pi tree and refuses history replacement", async () => {
    await withSession(async (f) => {
        const channel = f.initialChannel;
        await channel.send("hydrate", 0);
        const entry = customEntry();
        await channel.send("append", 1, entry);
        await channel.send("rewrite", 2, f.initial + entry);
        await assert.rejects(() => channel.send("rewrite", 3, f.initial), /409/);
        assert.equal(f.read(), f.initial + entry);
    });
});

test("callers cannot replace the laptop store or channel save methods", async () => {
    await withSession((f) => {
        const store = openFileSessionStore({ baseDir: f.baseDir });
        try {
            const owner = store.createRemoteSessionOwner(f.segment);
            const unwantedSave = () => {
                throw new Error("replacement save");
            };
            assert.equal(Reflect.set(store, "appendSessionTranscript", unwantedSave), false);
            assert.equal(Reflect.set(owner, "handle", unwantedSave), false);
            assert.equal(Reflect.set(Object.getPrototypeOf(owner), "handle", unwantedSave), false);
            owner.handle({
                operation: owner.operation,
                sequence: 0,
                kind: "hydrate",
                contents: "",
            });
            const contents = customEntry();
            owner.handle({
                operation: owner.operation,
                sequence: 1,
                kind: "append",
                contents,
            });
            assert.equal(f.read(), f.initial + contents);
        } finally {
            store.close();
        }
    });
});
