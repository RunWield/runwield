import { strict as assert } from "node:assert";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { openFileSessionStore } from "@runwield/session-runtime/persistence/file-store";
import { sessionDigest } from "@runwield/session-runtime/persistence/jsonl";
import type { RemoteSessionRequest, RemoteRolloverReceipt } from "@runwield/session-runtime/remote";
import { captureScriptProcess } from "../../../../scripts/script-process.ts";
import { defineCommittedGitFixture } from "../../../../test-support/git-test-fixture.ts";
import { startRemoteControlService } from "./control.ts";
import { LaptopSessionControl } from "./laptop-session-control.ts";
import type { ResolvedRemoteTarget } from "./target.ts";

const repositories = defineCommittedGitFixture();

async function withLaptop(run: (setup: Awaited<ReturnType<typeof setupLaptop>>) => Promise<void>) {
    const fixture = await setupLaptop();
    try {
        await run(fixture);
    } finally {
        fixture.first.close();
        fixture.second.close();
        fixture.store.close();
        await rm(fixture.cwd, { recursive: true });
    }
}

async function setupLaptop() {
    const cwd = await repositories.checkout();
    const target: ResolvedRemoteTarget = {
        host: { hostname: "remote.example", user: "developer", port: 22, hostKeyFingerprint: "SHA256:verified" },
        cwd,
        home: cwd,
        os: "Linux",
        arch: "x86_64",
        gitRoot: cwd,
        gitDir: join(cwd, ".git"),
        gitCommonDir: join(cwd, ".git"),
        primaryRoot: cwd,
        isWorktree: false,
    };
    const baseDir = join(cwd, "laptop-sessions");
    const connection = { baseDir, target, targetLabel: `remote:${cwd}` };
    const first = new LaptopSessionControl(connection);
    const second = new LaptopSessionControl(connection);
    const store = openFileSessionStore({ baseDir });
    const sessionId = crypto.randomUUID();
    async function channel(laptop: LaptopSessionControl, kind: "create" | "begin") {
        const input = { sessionId, admissionId: crypto.randomUUID() };
        const { operation } = await laptop.handle(
            kind === "create" ? { ...input, kind, name: "" } : { ...input, kind },
        );
        assert.ok(operation);
        const send = (sequence: number, kind: RemoteSessionRequest["kind"], contents = "") =>
            laptop.handleSave({ operation, sequence, kind, contents });
        return { operation, send, initial: await send(0, "hydrate") };
    }
    return { cwd, connection, first, second, store, sessionId, channel };
}

function entry(id: string, parentId: string | null = null) {
    return (
        JSON.stringify({ type: "custom", id, parentId, timestamp: "2026-01-01T00:00:00.000Z", customType: "test" }) +
        "\n"
    );
}

test("each laptop channel acknowledges its own append while two Pi trees share a transcript", async () => {
    await withLaptop(async ({ first, second, store, sessionId, channel }) => {
        const a = await channel(first, "create");
        const b = await channel(second, "begin");
        assert.equal(b.initial.selection?.segmentId, a.initial.selection?.segmentId);
        const aEntry = entry("first-😀");
        const bEntry = entry("second");
        const receipt = await a.send(1, "append", aEntry);
        assert.deepEqual(receipt.evidence, {
            byteLength: Buffer.byteLength(aEntry),
            digestHex: sessionDigest(aEntry),
            terminalEntryId: "first-😀",
        });
        await b.send(1, "append", bEntry);
        assert.deepEqual(await a.send(1, "append", aEntry), receipt);
        await assert.rejects(
            () => Promise.try(() => a.send(1, "append", entry("conflicting-retry"))),
            /Conflicting Session request identity/,
        );
        assert.equal((await a.send(2, "inspect")).contents, a.initial.contents + aEntry);
        assert.equal((await b.send(2, "inspect")).contents, b.initial.contents + bEntry);
        const predecessor = store.getCurrentSessionSegment(sessionId);
        assert.ok(predecessor);
        assert.equal(store.readSessionTranscript(predecessor), a.initial.contents + aEntry + bEntry);
        await assert.rejects(
            () => Promise.try(() => a.send(3, "append", entry("not-seen-by-a", "second"))),
            /entry identity or parent/,
        );
        assert.equal(store.readSessionTranscript(predecessor), a.initial.contents + aEntry + bEntry);
    });
});

test("rollover keeps the other channel on its selected predecessor and reports a real save failure", async () => {
    await withLaptop(async ({ first, second, store, sessionId, channel }) => {
        const a = await channel(first, "create");
        const b = await channel(second, "begin");
        const predecessor = store.getCurrentSessionSegment(sessionId);
        assert.ok(predecessor);
        const options = JSON.stringify({ kind: "execution", continuation: { next: "engineer" } });
        const rollover = await a.send(1, "rollover", options);
        const receipt: RemoteRolloverReceipt = JSON.parse(rollover.contents);
        assert.deepEqual(await a.send(1, "rollover", options), rollover);
        const successor = await first.handleSave({
            operation: receipt.operation,
            sequence: 0,
            kind: "hydrate",
            contents: "",
        });
        assert.equal(successor.selection?.segmentId, receipt.result.successorSegmentId);
        assert.equal(JSON.parse((await b.send(1, "segment")).contents), "planning");
        const bEntry = entry("after-rollover");
        await b.send(2, "append", bEntry);
        const selected = store.getCurrentSessionSegment(sessionId);
        assert.ok(selected);
        assert.equal(store.readSessionTranscript(predecessor), b.initial.contents + bEntry);
        assert.equal(store.readSessionTranscript(selected), successor.contents);

        await rm(predecessor.transcriptPath);
        await assert.rejects(
            () => Promise.try(() => b.send(3, "append", entry("missing-save", "after-rollover"))),
            /ENOENT/,
        );
        const saved = entry("successor-save");
        await first.handleSave({ operation: receipt.operation, sequence: 1, kind: "append", contents: saved });
        assert.ok(store.readSessionTranscript(selected).endsWith(saved));
    });
});

test("remote operations retain the same Pi manager and save only on the laptop", async () => {
    await withLaptop(async ({ cwd, connection, first, store, sessionId, channel }) => {
        await channel(first, "create");
        const identity = { buildId: "a".repeat(64), protocol: 1 };
        const service = startRemoteControlService(identity, connection);
        try {
            for (const [action, body] of [
                ["handshake", JSON.stringify(identity)],
                ["readiness", ""],
            ]) {
                const response = await fetch(`http://127.0.0.1:${service.port}/${action}`, {
                    method: "POST",
                    headers: { Authorization: `Bearer ${service.credential}` },
                    body,
                });
                assert.equal(response.status, 200);
                await response.text();
            }
            const child = await captureScriptProcess(
                fileURLToPath(new URL("../../../../scripts/with-bun.sh", import.meta.url)),
                {
                    args: [
                        fileURLToPath(new URL("./testing/laptop-session-channel-client.ts", import.meta.url)),
                        cwd,
                        String(service.port),
                        service.credential,
                        sessionId,
                    ],
                    signal: AbortSignal.timeout(12_000),
                },
            );
            assert.equal(child.code, 0, new TextDecoder().decode(child.stderr));
            const segment = store.getCurrentSessionSegment(sessionId);
            assert.ok(segment);
            const saved = store.readSessionTranscript(segment);
            assert.match(saved, /Name from first operation/);
            assert.match(saved, /Name from second operation/);
        } finally {
            await service.close();
        }
    });
});
