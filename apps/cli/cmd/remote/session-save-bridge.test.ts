import { collectProcessOutput } from "../../../../test-support/subprocess-output.ts";
import { runtimeSourceArgs } from "../../../../test-support/runtime-source-args.ts";
import { serveHttp } from "@runwield/resources/http-server";
import { getCwd } from "@runwield/resources/home";
import { spawnNativeProcess } from "@runwield/resources/process";
import { PhotonImage } from "@silvia-odwyer/photon-node";
import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { existsSync, readdirSync } from "node:fs";
import { stat as fsStat, readFile as fsReadFile } from "node:fs/promises";
import { test } from "node:test";
import { ok as assert } from "node:assert/strict";
import { assertEquals, assertRejects, assertStringIncludes } from "../../../../test-support/assertions.ts";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { customEntry, deferred, within } from "./testing/session-save-test-fixture.ts";
import { makeSaveChannelFixture, postSessionRequest, recordApprovedReview } from "./testing/session-channel-fixture.ts";
import { savePlanReviewImages } from "@runwield/session-runtime/persistence";
import {
    MAX_SESSION_BYTES,
    parseRemoteSessionTranscript,
    sessionDigest,
} from "@runwield/session-runtime/persistence/jsonl";
import {
    MAX_PLAN_REVIEW_IMAGE_PART,
    type RemotePlanReviewAppend,
    type RemotePlanReviewAttachmentQuery,
    type RemotePlanReviewImagePart,
    type RemoteSessionRequest,
    type RemoteSessionResponse,
} from "@runwield/session-runtime/remote";
import process from "node:process";

type ControlFixture = Awaited<ReturnType<typeof makeSaveChannelFixture>>;
type TransportReply = (input: RemoteSessionRequest, response: Response) => Promise<Response>;
interface ClientOptions {
    mode:
        | "save"
        | "bridge-override"
        | "fault"
        | "manual-fault"
        | "workflow"
        | "sequence-handoff"
        | "lifecycle"
        | "mount"
        | "reload"
        | "review-image"
        | "review-image-reload"
        | "worker-fault";
    blockedMethod?: string;
    faultGate?: string;
    timeoutMs?: number;
    operation?: string;
    measure?: boolean;
    holdWorkerAppend?: boolean;
    reviewImage?: RemotePlanReviewAttachmentQuery;
}
interface ImageEvidence {
    digest: string;
    byteLength: number;
    mimeType: string;
}
interface ClientResult {
    failed?: boolean;
    aborted?: boolean;
    stopped?: boolean;
    readStopped?: boolean;
    writeStopped?: boolean;
    progressStopped?: boolean;
    pendingStopped?: boolean;
    settlementStopped?: boolean;
    inspectStopped?: boolean;
    lateReadStopped?: boolean;
    lateWriteStopped?: boolean;
    lateInspectStopped?: boolean;
    storeStopped?: boolean;
    locatorStopped?: boolean;
    lifecycleStopped?: boolean;
    entries?: number;
    file?: string | null;
    persisted?: boolean;
    pending?: number;
    kind?: string;
    cwd?: string;
    samples?: Array<{ kind: string; sequence: number; latencyMs: number; accepted: boolean }>;
    hydratedContents?: string;
    normalizedImage?: ImageEvidence;
    savedImage?: ImageEvidence;
}

/** Proxy only the genuine HTTP boundary. All accepted requests reach the actual control service and owner. */
function startTransport(f: ControlFixture, reply: TransportReply) {
    const server = serveHttp({ hostname: "127.0.0.1", port: 0, onListen() {} }, async (request) => {
        const contents = await request.text();
        const input: RemoteSessionRequest = JSON.parse(contents);
        const response = await fetch(`${f.baseUrl}/session/request`, {
            method: "POST",
            headers: request.headers,
            body: contents,
        });
        return await reply(input, response);
    });
    const addr = server.addr;
    if (addr.transport !== "tcp") throw new Error("Expected HTTP transport");
    return { baseUrl: `http://127.0.0.1:${addr.port}`, close: () => server.shutdown() };
}

function startClient(f: ControlFixture, baseUrl: string, options: ClientOptions) {
    const marker = join(f.remoteProject, "dependent-marker");
    const child = spawnNativeProcess(process.execPath, {
        args: runtimeSourceArgs([
            "run",
            "-A",
            "--node-modules-dir=manual",
            "--quiet",
            new URL("./testing/session-save-test-client.ts", import.meta.url).pathname,
            JSON.stringify({
                connection: {
                    baseUrl,
                    credential: f.initialChannel.connection.credential,
                    operation: options.operation ?? f.initialChannel.operation,
                    timeoutMs: options.timeoutMs ?? 5_000,
                },
                cwd: f.remoteProject,
                marker,
                mount: f.mount,
                ...options,
            }),
        ]),
        env: { HOME: f.home, MNEMOTECA_DB_PATH: join(f.home, "mnemoteca.sqlite3") },
        stdin: "piped",
        stdout: "piped",
        stderr: "piped",
        cwd: getCwd(),
    });
    const output = collectProcessOutput(child);
    return {
        marker,
        exited: child.status,
        async releaseInput() {
            const writer = child.stdin.getWriter();
            try {
                await writer.write(new Uint8Array([1]));
                await writer.close();
            } finally {
                writer.releaseLock();
            }
        },
        async result(timeoutMs: number | null = 20_000): Promise<ClientResult> {
            const result = await (timeoutMs === null ? output : within(output, timeoutMs));
            const stderr = new TextDecoder().decode(result.stderr);
            assertEquals(result.code, 0, stderr);
            return Object.assign(
                {},
                ...new TextDecoder()
                    .decode(result.stdout)
                    .trim()
                    .split("\n")
                    .map((line) => JSON.parse(line)),
            );
        },
        async close() {
            try {
                child.kill("SIGKILL");
            } catch {
                /* Process already exited. */
            }
            await output;
        },
    };
}

async function recordReviewImage(f: ControlFixture, bytes: Uint8Array, mimeType: string) {
    const { segment } = f;
    const approvalImages = savePlanReviewImages(
        [{ name: "review evidence", base64: Buffer.from(bytes).toString("base64"), mimeType }],
        segment,
    );
    assert(approvalImages);
    const review = { planId: "image-review-plan", planName: "image-review", planningAgentName: "planner" };
    await recordApprovedReview(f.initialChannel, review, approvalImages);
    await f.initialChannel.close();
    return { segmentId: segment.segmentId, ref: approvalImages.attachments[0].ref };
}

function detailedReviewImage(): Uint8Array {
    // Seeded pixel noise keeps Pi's resized JPEG above the Session request limit.
    const side = 3700;
    const pixels = new Uint8Array(side * side * 4);
    let random = 0x9856ba12;
    for (let index = 0; index < pixels.length; index += 4) {
        random ^= random << 13;
        random ^= random >>> 17;
        random ^= random << 5;
        pixels[index] = random;
        pixels[index + 1] = random >>> 8;
        pixels[index + 2] = random >>> 16;
        pixels[index + 3] = 255;
    }
    const image = new PhotonImage(pixels, side, side);
    try {
        return image.get_bytes_jpeg(75);
    } finally {
        image.free();
    }
}

async function assertFileFree(f: ControlFixture, markerExpected: boolean) {
    const files = Array.from(readdirSync(f.remoteProject, { withFileTypes: true }))
        .map((entry) => entry.name)
        .sort();
    assertEquals(files, markerExpected ? ["dependent-marker"] : []);
    assertEquals(
        Array.from(readdirSync(f.mount, { withFileTypes: true })).map((entry) => entry.name),
        [],
    );
    await assertRejects(() => fsStat(join(f.home, ".wld", "sessions")), Error, "ENOENT");
    await assertRejects(() => fsStat(join(f.home, ".pi", "agent", "sessions")), Error, "ENOENT");
}

for (const disconnect of [false, true]) {
    test(
        disconnect
            ? "disconnect after the owner receives a resized Plan review image part preserves the committed transcript"
            : "remote owner commits every resized Plan review image part and fresh Pi reload sees the exact bytes",
        async () => {
            const f = await makeSaveChannelFixture();
            let proxy: ReturnType<typeof startTransport> | undefined;
            let client: ReturnType<typeof startClient> | undefined;
            let reload: ReturnType<typeof startClient> | undefined;
            try {
                const source = detailedReviewImage();
                const reviewImage = await recordReviewImage(f, source, "image/jpeg");
                const channel = await f.begin();
                const digest = createHash("sha256");
                let offset = 0;
                let partCount = 0;
                let appendDigest: string | undefined;
                proxy = startTransport(f, async (input, response) => {
                    if (input.kind === "plan-review-append") {
                        const append: RemotePlanReviewAppend = JSON.parse(input.contents);
                        assertEquals(append.blocks, [{ ...reviewImage, index: 0 }]);
                        assert(input.contents.length < 4096);
                        assertEquals(response.status, 200);
                        appendDigest = append.digest;
                    }
                    if (input.kind !== "plan-review-image-part") return response;
                    assertEquals(response.status, 200);
                    const receipt: RemoteSessionResponse = await response.json();
                    assertEquals(receipt.evidence, null);
                    const part: RemotePlanReviewImagePart = JSON.parse(input.contents);
                    assertEquals(
                        { segmentId: part.segmentId, ref: part.ref, index: part.index, offset: part.offset },
                        {
                            ...reviewImage,
                            index: 0,
                            offset,
                        },
                    );
                    assert(part.data.length > 0 && part.data.length <= MAX_PLAN_REVIEW_IMAGE_PART);
                    assertEquals(await fsReadFile(f.segment.transcriptPath, "utf8"), f.initial);
                    digest.update(part.data, "base64");
                    offset += part.data.length;
                    partCount++;
                    if (disconnect) {
                        return new Response(
                            new ReadableStream<Uint8Array>({
                                start(controller) {
                                    controller.error(new Error("Disconnected after staging a Plan review image part"));
                                },
                            }),
                        );
                    }
                    return Response.json(receipt);
                });
                client = startClient(f, proxy.baseUrl, {
                    mode: "review-image",
                    reviewImage,
                    timeoutMs: 10_000,
                    operation: channel.operation,
                });
                // Pi encodes several candidates before the client can send the oversized image.
                const result = await client.result(60_000);
                assert(result.normalizedImage);
                assert(result.normalizedImage.digest !== sessionDigest(source));
                if (disconnect) {
                    assertEquals(partCount, 1);
                    assertEquals(appendDigest, undefined);
                    assertEquals(result, {
                        normalizedImage: result.normalizedImage,
                        failed: true,
                        aborted: true,
                        readStopped: true,
                        inspectStopped: true,
                    });
                    await channel.close();
                    const fresh = await f.begin();
                    assertEquals((await fresh.send("hydrate", 0)).contents, f.initial);
                    assertEquals(f.read(), f.initial);
                    await assertFileFree(f, false);
                    return;
                }

                assert(partCount > 1 && offset > MAX_SESSION_BYTES);
                assertEquals(offset, Math.ceil(result.normalizedImage.byteLength / 3) * 4);
                assertEquals(digest.digest("hex"), result.normalizedImage.digest);
                assertEquals(result.savedImage, result.normalizedImage);
                const persisted = await fsReadFile(f.segment.transcriptPath, "utf8");
                const persistedEntry = persisted.slice(f.initial.length);
                assertEquals(sessionDigest(persistedEntry), appendDigest);
                assertEquals(persisted.slice(0, f.initial.length), f.initial);
                await channel.close();
                const ordinary = await f.begin();
                await ordinary.send("hydrate", 0);
                const ordinaryAppend = await postSessionRequest(
                    ordinary.connection,
                    ordinary.request("append", 1, persistedEntry),
                );
                assertEquals(ordinaryAppend.status, 400);
                await ordinaryAppend.text();
                await ordinary.close();
                const fresh = await f.begin();
                reload = startClient(f, f.baseUrl, { mode: "review-image-reload", operation: fresh.operation });
                assertEquals(await reload.result(), { savedImage: result.normalizedImage, file: null });
                await assertFileFree(f, false);
            } finally {
                await reload?.close();
                await client?.close();
                await proxy?.close();
                await f.close();
            }
        },
    );
}

test("the owner requires authentication and a prior approved image read before staging a Plan review image part", async () => {
    const f = await makeSaveChannelFixture();
    try {
        const reviewImage = await recordReviewImage(f, Buffer.from("AQIDBA==", "base64"), "image/png");
        const channel = await f.begin();
        await channel.send("hydrate", 0);
        const part: RemotePlanReviewImagePart = { ...reviewImage, index: 0, offset: 0, data: "BQYHCA==" };
        const request = channel.request("plan-review-image-part", 1, JSON.stringify(part));
        const unauthorized = await postSessionRequest(channel.connection, request, "invalid-credential");
        assertEquals(unauthorized.status, 401);
        await unauthorized.text();
        const unread = await postSessionRequest(channel.connection, request);
        assertEquals(unread.status, 409);
        await unread.text();
        assertEquals(await fsReadFile(f.segment.transcriptPath, "utf8"), f.initial);
    } finally {
        await f.close();
    }
});

test("append receipts describe the exact bytes accepted for one request and retries do not write again", async () => {
    const f = await makeSaveChannelFixture();
    try {
        const first = f.initialChannel;
        const second = await f.begin();
        await first.send("hydrate", 0);
        await second.send("hydrate", 0);
        const contents = customEntry("effect-😀");
        const receipt = await first.send("append", 1, contents);
        assertEquals(receipt, {
            operation: first.operation,
            sequence: 1,
            contents: "",
            evidence: {
                byteLength: Buffer.byteLength(contents),
                digestHex: sessionDigest(contents),
                terminalEntryId: "effect-😀",
            },
        });
        const other = customEntry("other-channel");
        await second.send("append", 1, other);
        assertEquals(await first.send("append", 1, contents), receipt);
        const conflict = await postSessionRequest(
            first.connection,
            first.request("append", 1, `${contents.trimEnd()}\n`),
        );
        assertEquals(conflict.status, 409);
        await conflict.text();
        const saved = f.initial + contents + other;
        assertEquals(f.read(), saved);
        const fresh = await f.begin();
        const hydrated = await fresh.send("hydrate", 0);
        assertEquals(hydrated.contents, saved);
        assertEquals(hydrated.evidence, {
            byteLength: Buffer.byteLength(saved),
            digestHex: sessionDigest(saved),
            terminalEntryId: "other-channel",
        });
    } finally {
        await f.close();
    }
});

test("remote append cannot return or authorize a dependent action before laptop acknowledgement", async () => {
    const f = await makeSaveChannelFixture();
    const saved = deferred();
    const release = deferred();
    const proxy = startTransport(f, async (input, response) => {
        if (input.kind === "append" && input.sequence === 1) {
            assertEquals(response.status, 200);
            const bytes = await response.text();
            saved.resolve();
            await release.promise;
            return new Response(bytes, { status: 200 });
        }
        return response;
    });
    const client = startClient(f, proxy.baseUrl, { mode: "save" });
    try {
        await within(saved.promise);
        const entries = parseRemoteSessionTranscript(f.read()).slice(1);
        assertEquals(entries.length, 1);
        assertEquals(entries[0].type, "custom");
        await assertRejects(() => fsStat(client.marker), Error, "ENOENT");
        release.resolve();
        const result = await client.result();
        assertEquals(result, { entries: 3, file: null, persisted: false, cwd: f.remoteProject });
        const persisted = parseRemoteSessionTranscript(f.read()).slice(1);
        assertEquals(
            persisted.map((entry) => entry.type),
            ["custom", "message", "compaction"],
        );
        assertEquals(await fsReadFile(client.marker, "utf8"), "dependent action");
        await assertFileFree(f, true);
    } finally {
        release.resolve();
        await client.close();
        await proxy.close();
        await f.close();
    }
});

test("real HostedSession workflow waiter cannot advance before accepted event save acknowledgement", async () => {
    const f = await makeSaveChannelFixture();
    const saved = deferred();
    const release = deferred();
    const proxy = startTransport(f, async (input, response) => {
        if (input.kind === "append" && input.sequence === 1) {
            assertEquals(response.status, 200);
            const bytes = await response.text();
            saved.resolve();
            await release.promise;
            return new Response(bytes);
        }
        return response;
    });
    const client = startClient(f, proxy.baseUrl, { mode: "workflow" });
    try {
        await within(saved.promise);
        assertStringIncludes(f.read(), '"state":"accepted"');
        await assertRejects(() => fsStat(client.marker), Error, "ENOENT");
        release.resolve();
        assertEquals(await client.result(), { kind: "plan_written", pending: 0, file: null });
        assertEquals(await fsReadFile(client.marker, "utf8"), "plan_written:remote-plan-call");
        assertStringIncludes(f.read(), '"state":"settled"');
        await assertFileFree(f, true);
    } finally {
        release.resolve();
        await client.close();
        await proxy.close();
        await f.close();
    }
});

test("a fresh Session dispatches a native Sequence approved by the laptop-backed pathless manager", async () => {
    const f = await makeSaveChannelFixture();
    try {
        const client = startClient(f, f.baseUrl, { mode: "sequence-handoff", timeoutMs: 15_000 });
        const waitForApproval = async (signal: AbortSignal) => {
            while (!existsSync(client.marker)) await delay(20, undefined, { signal });
        };
        const waiting = new AbortController();
        try {
            await within(
                Promise.race([
                    waitForApproval(waiting.signal),
                    client.exited.then(async () => {
                        await client.result();
                        throw new Error("The Sequence client exited before reporting approval");
                    }),
                ]),
                30_000,
            );
            const saved = f.read();
            assertStringIncludes(saved, "Approve the Sequence.");
            assertStringIncludes(saved, "runwield.workflow_tool_event");
            await client.releaseInput();
            assertEquals(await client.result(), { reviews: 1, started: true, file: null });
            assertEquals(f.read(), saved);
            await assertRejects(() => fsStat(join(f.home, ".wld", "sessions")), Error, "ENOENT");
            await assertRejects(() => fsStat(join(f.home, ".pi", "agent", "sessions")), Error, "ENOENT");
        } finally {
            waiting.abort();
            await client.close();
        }
    } finally {
        await f.close();
    }
});

test("swallowed manual-model save failure leaves retained reads, writes, workflow progress and settlement denied", async () => {
    const f = await makeSaveChannelFixture();
    const proxy = startTransport(f, async (input, response) => {
        if (input.kind === "append" && input.contents.includes("runwield.manual_model")) {
            assertEquals(response.status, 200);
            await response.text();
            return new Response(null, { status: 503 });
        }
        return response;
    });
    const client = startClient(f, proxy.baseUrl, { mode: "manual-fault" });
    try {
        assertEquals(await client.result(), {
            readStopped: true,
            writeStopped: true,
            progressStopped: true,
            pendingStopped: true,
            settlementStopped: true,
            inspectStopped: true,
        });
        const transcript = f.read();
        assertStringIncludes(transcript, "runwield.manual_model");
        assert(!transcript.includes('"state":"settled"'));
        assert(!transcript.includes("after-fault"));
        await f.initialChannel.close();
        assertEquals((await (await f.begin()).send("hydrate", 0)).contents, transcript);
        await assertFileFree(f, false);
    } finally {
        await client.close();
        await proxy.close();
        await f.close();
    }
});

for (const fault of ["disconnect", "late-ack", "worker-invalid-json", "wrong-evidence"] as const) {
    test(`remote ${fault} is sticky and fresh reload uses saved laptop evidence without effect replay`, async () => {
        const f = await makeSaveChannelFixture();
        const saved = deferred();
        const release = deferred();
        const proxy = startTransport(f, async (input, response) => {
            if (input.kind !== "append") return response;
            assertEquals(response.status, 200);
            const bytes = await response.text();
            saved.resolve();
            if (fault === "late-ack") {
                await release.promise;
                return new Response(bytes);
            }
            if (fault === "worker-invalid-json") return new Response("not-json");
            if (fault === "wrong-evidence") {
                const acknowledgement = JSON.parse(bytes);
                acknowledgement.evidence.digestHex = "0".repeat(64);
                return Response.json(acknowledgement);
            }
            // An abruptly closed response stream is a real network disconnect after save.
            return new Response(
                new ReadableStream<Uint8Array>({
                    start(controller) {
                        controller.error(new Error("Disconnected laptop acknowledgement"));
                    },
                }),
            );
        });
        const faultGate = fault === "late-ack" ? join(f.home, "fault-observed.json") : undefined;
        const client = startClient(f, proxy.baseUrl, { mode: "fault", timeoutMs: 1_500, faultGate });
        let reload: ReturnType<typeof startClient> | undefined;
        try {
            await within(saved.promise);
            if (faultGate) {
                for (let attempt = 0; ; attempt++) {
                    try {
                        await fsStat(faultGate);
                        break;
                    } catch (error) {
                        if (!(error instanceof Error && "code" in error && error.code === "ENOENT") || attempt >= 1_000)
                            throw error;
                        await new Promise((resolve) => setTimeout(resolve, 10));
                    }
                }
                assertEquals(JSON.parse(await fsReadFile(faultGate, "utf8")), {
                    failed: true,
                    readStopped: true,
                    writeStopped: true,
                    inspectStopped: true,
                });
                release.resolve();
                await client.releaseInput();
            }
            assertEquals(await client.result(), {
                failed: true,
                readStopped: true,
                writeStopped: true,
                inspectStopped: true,
                ...(faultGate ? { lateReadStopped: true, lateWriteStopped: true, lateInspectStopped: true } : {}),
            });
            const savedContents = f.read();
            assertStringIncludes(savedContents, "already finished");
            await f.initialChannel.close();
            release.resolve();
            const fresh = await f.begin();
            reload = startClient(f, f.baseUrl, { mode: "reload", operation: fresh.operation });
            assertEquals(await reload.result(), { entries: 1, file: null });
            assertEquals(f.read(), savedContents);
            await assertFileFree(f, false);
            const stale = await postSessionRequest(
                f.initialChannel.connection,
                f.initialChannel.request("append", 1, ""),
            );
            assertEquals(stale.status, 409);
            await stale.text();
        } finally {
            release.resolve();
            await client.close();
            await reload?.close();
            await proxy.close();
            await f.close();
        }
    });
}

for (const blockedMethod of ["newSession", "setSessionFile", "createBranchedSession", "constructor", "forkFrom"]) {
    test(`remote lifecycle ${blockedMethod} fails closed without a local writer fallback`, async () => {
        const f = await makeSaveChannelFixture();
        const client = startClient(f, f.baseUrl, { mode: "lifecycle", blockedMethod });
        try {
            assertEquals(await client.result(), { stopped: true, readStopped: true });
            assertEquals(f.read(), f.initial);
            await assertFileFree(f, false);
        } finally {
            await client.close();
            await f.close();
        }
    });
}

test("detached remote personal mount cannot create a local file store or root Session writer", async () => {
    const f = await makeSaveChannelFixture();
    const client = startClient(f, f.baseUrl, { mode: "mount" });
    try {
        assertEquals(await client.result(), {
            storeStopped: true,
            locatorStopped: true,
            lifecycleStopped: true,
            file: null,
        });
        assertStringIncludes(f.read(), '"mount":"detached"');
        await assertFileFree(f, false);
    } finally {
        await client.close();
        await f.close();
    }
});

test("remote root persistence ignores caller-supplied save methods", async () => {
    const f = await makeSaveChannelFixture();
    let client: ReturnType<typeof startClient> | undefined;
    try {
        client = startClient(f, f.baseUrl, { mode: "bridge-override" });
        const result = await client.result();
        assertEquals(result.entries, 3);
        assertEquals(result.file, null);
        assertStringIncludes(f.read(), '"immutable":true');
    } finally {
        await client?.close();
        await f.close();
    }
});

test("save qualification measures the real persistence Worker without replacing the bridge", async () => {
    const f = await makeSaveChannelFixture();
    let client: ReturnType<typeof startClient> | undefined;
    try {
        client = startClient(f, f.baseUrl, { mode: "save", measure: true });
        const result = await client.result();
        assertEquals(
            result.samples?.map((sample) => sample.kind),
            ["hydrate", "append", "append", "append"],
        );
        assertEquals(
            result.samples?.every((sample) => sample.accepted && sample.latencyMs >= 0),
            true,
        );
        assertEquals(result.hydratedContents, f.initial);
    } finally {
        await client?.close();
        await f.close();
    }
});

test("save qualification records a failed Worker deadline without replacing persistence", async () => {
    const f = await makeSaveChannelFixture();
    let client: ReturnType<typeof startClient> | undefined;
    try {
        client = startClient(f, f.baseUrl, {
            mode: "fault",
            measure: true,
            holdWorkerAppend: true,
            timeoutMs: 1_000,
        });
        const result = await client.result();
        assertEquals(result.failed, true);
        assertEquals(
            result.samples?.some((sample) => sample.kind === "append" && !sample.accepted && sample.latencyMs >= 900),
            true,
        );
        assertEquals(f.read(), f.initial);
    } finally {
        await client?.close();
        await f.close();
    }
});

test("remote save Worker termination wakes the caller and leaves the manager permanently denied", async () => {
    const f = await makeSaveChannelFixture();
    const client = startClient(f, f.baseUrl, { mode: "worker-fault" });
    try {
        assertEquals(await client.result(), {
            failed: true,
            readStopped: true,
            writeStopped: true,
            inspectStopped: true,
        });
        assertEquals(f.read(), f.initial);
        await f.initialChannel.close();
        assertEquals((await (await f.begin()).send("hydrate", 0)).contents, f.initial);
        await assertFileFree(f, false);
    } finally {
        await client.close();
        await f.close();
    }
});
