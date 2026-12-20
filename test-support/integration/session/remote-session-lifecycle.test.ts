import { test } from "node:test";
import { strict as assert } from "node:assert";
import { Buffer } from "node:buffer";
import { readFile, readdir, rename, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { getCwd } from "@runwield/resources/home";
import { savePlanReviewImages } from "@runwield/session-runtime/persistence";
import { parseRemoteSessionTranscript, serializeSessionTranscript } from "@runwield/session-runtime/persistence/jsonl";
import type {
    RemoteRolloverReceipt,
    RemoteSessionRecords,
    RemoteSessionRequest,
} from "@runwield/session-runtime/remote";
import {
    makeSaveChannelFixture,
    recordApprovedReview,
    sessionChannel,
} from "../../../apps/cli/cmd/remote/testing/session-channel-fixture.ts";
import { customEntry, timestamp } from "../../../apps/cli/cmd/remote/testing/session-save-test-fixture.ts";
import { verificationTransport } from "../../../apps/cli/cmd/remote/testing/session-save-verification-fixture.ts";
import { captureScriptProcess } from "../../../scripts/script-process.ts";

for (const version of [1, 2]) {
    test(`Pi v${version} history migrates before a remote append and keeps the migrated entry IDs`, async () => {
        const f = await makeSaveChannelFixture();
        try {
            await f.initialChannel.close();
            const [header] = parseRemoteSessionTranscript(f.initial);
            const legacyEntry = {
                type: "custom",
                timestamp,
                customType: "legacy-effect",
                data: { effect: "finished" },
                ...(version === 2 && { id: "legacy-entry", parentId: null }),
            };
            await writeFile(
                f.segment.transcriptPath,
                serializeSessionTranscript([{ ...header, version }, legacyEntry]),
            );

            const opened = await f.begin();
            const hydrated = await opened.send("hydrate", 0);
            const [migratedHeader, migratedEntry] = parseRemoteSessionTranscript(hydrated.contents);
            assert.deepEqual(migratedHeader, { ...header, version: 3 });
            assert.ok(migratedEntry.type === "custom" && migratedEntry.id);
            assert.deepEqual(migratedEntry.data, legacyEntry.data);
            assert.equal(migratedEntry.parentId, null);
            if (version === 2) assert.equal(migratedEntry.id, legacyEntry.id);
            assert.equal(f.read(), hydrated.contents);

            const append = customEntry("after-migration", migratedEntry.id);
            await opened.send("append", 1, append);
            await opened.close();
            const reopened = await f.begin();
            assert.equal((await reopened.send("hydrate", 0)).contents, hydrated.contents + append);
        } finally {
            await f.close();
        }
    });
}

for (const damage of ["byte-order mark", "malformed UTF-8", "malformed UTF-8 in a partial final record"] as const) {
    test(`fresh remote reads refuse ${damage} and leave the catalog and bytes intact`, async () => {
        const f = await makeSaveChannelFixture();
        try {
            const open = f.initialChannel;
            await open.send("hydrate", 0);
            const saved = customEntry("café");
            await open.send("append", 1, saved);
            const bytes = Buffer.from(f.initial + saved);
            let damaged: Buffer;
            if (damage === "byte-order mark") {
                damaged = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), bytes]);
            } else if (damage === "malformed UTF-8") {
                damaged = Buffer.from(bytes);
                const marker = damaged.indexOf("é");
                assert.ok(marker >= 0);
                damaged[marker] = 0xff;
            } else {
                damaged = Buffer.concat([bytes, Buffer.from('{"type":"custom","data":"'), Buffer.from([0xff])]);
            }
            const manifest = f.store.readSessionManifest(f.sessionId, f.segment.projectId);
            assert.ok(manifest);
            await writeFile(f.segment.transcriptPath, damaged);

            // The open Pi tree still has its original snapshot. A new channel reads the saved bytes.
            assert.equal((await open.send("inspect", 2)).contents, f.initial + saved);
            await assert.rejects(() => f.begin(), /409/);
            assert.deepEqual(await f.control.list(f.sessionId), []);
            assert.deepEqual(f.store.readSessionManifest(f.sessionId, f.segment.projectId), manifest);
            assert.deepEqual(await readFile(f.segment.transcriptPath), damaged);
        } finally {
            await f.close();
        }
    });
}

test("rollover and reopen keep the Plan review and approved image on their original segment", async () => {
    const f = await makeSaveChannelFixture();
    try {
        const review = {
            planId: "laptop-review-plan",
            planName: "laptop-review",
            planningAgentName: "planner",
        };
        const image = {
            name: "review evidence",
            base64: "AQIDBA==",
            mimeType: "image/png",
        };
        const approvalImages = savePlanReviewImages([image], f.segment);
        assert.ok(approvalImages);
        const channel = f.initialChannel;
        await recordApprovedReview(channel, review, approvalImages);
        const association = {
            planId: review.planId,
            planName: review.planName,
            purpose: "review",
            segmentId: f.segment.segmentId,
            segmentKind: f.segment.kind,
            recordedAt: timestamp,
        };
        await channel.send("plan-association", 3, JSON.stringify(association));
        const before: RemoteSessionRecords = JSON.parse((await channel.send("records", 4)).contents);
        assert.deepEqual(before.planAssociations, [association]);
        assert.deepEqual(before.lastPlanReview?.approvalImages, approvalImages);

        const continuation = {
            kind: "review-continue",
            planName: review.planName,
            maxCycles: 2,
            nextCycle: 1,
        };
        const options = JSON.stringify({ kind: "semantic_repair", continuation });
        const rolled = await channel.send("rollover", 5, options);
        const receipt: RemoteRolloverReceipt = JSON.parse(rolled.contents);
        assert.deepEqual(receipt.result.continuation, continuation);
        assert.equal(receipt.result.predecessorSegmentId, f.segment.segmentId);
        assert.equal("transcriptPath" in receipt.result, false);
        assert.deepEqual(await channel.send("rollover", 5, options), rolled);
        await assert.rejects(() => channel.send("append", 6, customEntry()), /409/);
        assert.equal(f.read(), f.initial);

        const successor = sessionChannel(f.control, receipt.operation);
        const query = JSON.stringify({
            segmentId: f.segment.segmentId,
            ref: approvalImages.attachments[0].ref,
        });
        const assertSuccessor = async (channel: ReturnType<typeof sessionChannel>) => {
            const snapshot = await channel.send("hydrate", 0);
            assert.equal(snapshot.selection?.segmentId, receipt.result.successorSegmentId);
            assert.equal(snapshot.selection?.piSessionId, receipt.result.piSessionId);
            assert.deepEqual(JSON.parse((await channel.send("records", 1)).contents), before);
            const read = await channel.send("plan-review-attachment-read", 2, query);
            assert.deepEqual(JSON.parse(read.contents), {
                base64: image.base64,
                mimeType: image.mimeType,
            });
        };
        await assertSuccessor(successor);
        await successor.close();
        await assert.rejects(() => channel.send("rollover", 5, options), /409/);
        await assertSuccessor(await f.begin());
    } finally {
        await f.close();
    }
});

test("an actual laptop append failure reaches the remote Pi caller without creating local history", async () => {
    const f = await makeSaveChannelFixture();
    let transport: ReturnType<typeof verificationTransport> | undefined;
    try {
        await f.initialChannel.send("hydrate", 0);
        const saved = f.initial + customEntry("durable-before-failure");
        await f.initialChannel.send("append", 1, customEntry("durable-before-failure"));
        await f.initialChannel.close();
        const channel = await f.begin();
        const path = f.segment.transcriptPath;
        const parkedPath = `${path}.test-backup`;
        const received: Array<[RemoteSessionRequest["kind"], number]> = [];
        transport = verificationTransport(f, async (request, response) => {
            received.push([request.kind, response.status]);
            if (request.kind === "hydrate" && response.ok) await rename(path, parkedPath);
            return response;
        });
        const result = await captureScriptProcess(
            fileURLToPath(new URL("../../../scripts/with-bun.sh", import.meta.url)),
            {
                args: [fileURLToPath(new URL("./remote-session-process-fixture.ts", import.meta.url))],
                cwd: getCwd(),
                env: {
                    HOME: f.home,
                    MNEMOTECA_DB_PATH: join(f.home, "mnemoteca.sqlite3"),
                },
                input: JSON.stringify({
                    connection: {
                        ...channel.connection,
                        baseUrl: transport.baseUrl,
                        timeoutMs: 5_000,
                    },
                    cwd: f.remoteProject,
                    mount: f.mount,
                }),
                signal: AbortSignal.timeout(15_000),
            },
        );
        assert.equal(result.code, 0, new TextDecoder().decode(result.stderr));
        assert.deepEqual(received, [
            ["hydrate", 200],
            ["append", 409],
        ]);
        await assert.rejects(() => stat(path), { code: "ENOENT" });
        assert.equal(await readFile(parkedPath, "utf8"), saved);
        assert.deepEqual(await readdir(f.remoteProject), []);
        assert.deepEqual(await readdir(f.mount), []);
        await assert.rejects(() => stat(join(f.home, ".wld", "sessions")), {
            code: "ENOENT",
        });
        await assert.rejects(() => stat(join(f.home, ".pi", "agent", "sessions")), {
            code: "ENOENT",
        });

        await channel.close();
        await rename(parkedPath, path);
        const reopened = await f.begin();
        assert.equal((await reopened.send("hydrate", 0)).contents, saved);
    } finally {
        await transport?.close();
        await f.close();
    }
});
