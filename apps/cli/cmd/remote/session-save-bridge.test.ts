import { collectProcessOutput } from "../../../../test-support/subprocess-output.ts";
import { runtimeSourceArgs } from "../../../../test-support/runtime-source-args.ts";
import { serveHttp } from "@runwield/resources/http-server";
import { getCwd } from "@runwield/resources/home";
import { spawnNativeProcess } from "@runwield/resources/process";
import { PhotonImage } from "@silvia-odwyer/photon-node";
import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { readdirSync } from "node:fs";
import { stat as fsStat, readFile as fsReadFile } from "node:fs/promises";
import { test } from "node:test";
import { ok as assert } from "node:assert/strict";
import { assertEquals, assertRejects, assertStringIncludes } from "../../../../test-support/assertions.ts";
import { join } from "node:path";
import { deferred, makeControlFixture, within } from "./testing/session-save-test-fixture.ts";
import { openFileSessionStore } from "@runwield/session-runtime/persistence/file-store";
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

type ControlFixture = Awaited<ReturnType<typeof makeControlFixture>>;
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
    checkpointStopped?: boolean;
    lateReadStopped?: boolean;
    lateWriteStopped?: boolean;
    lateCheckpointStopped?: boolean;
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
                    credential: f.control.credential,
                    operation: options.operation ?? f.owner.operation,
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
        async releaseFault() {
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

function recordReviewImage(f: ControlFixture, bytes: Uint8Array, mimeType: string) {
    const segment = f.store.getCurrentSessionSegment(f.session.runwieldSessionId);
    assert(segment);
    const approvalImages = savePlanReviewImages(
        [{ name: "review evidence", base64: Buffer.from(bytes).toString("base64"), mimeType }],
        segment,
    );
    assert(approvalImages);
    const review = { planId: "image-review-plan", planName: "image-review", planningAgentName: "planner" };
    f.store.recordLastPlanReview(f.proof, review);
    f.store.recordLastPlanReview(f.proof, {
        ...review,
        submission: {
            planId: review.planId,
            operationId: crypto.randomUUID(),
            documentRevision: "a".repeat(64),
            decisionDigest: "b".repeat(64),
        },
        approvalImages,
    });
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
            const f = await makeControlFixture({ committedLegacy: true });
            let proxy: ReturnType<typeof startTransport> | undefined;
            let client: ReturnType<typeof startClient> | undefined;
            let reload: ReturnType<typeof startClient> | undefined;
            try {
                const source = detailedReviewImage();
                const reviewImage = recordReviewImage(f, source, "image/jpeg");
                const initialEvidence = f.owner.inspect().evidence;
                const digest = createHash("sha256");
                let offset = 0;
                let partCount = 0;
                let appendDigest: string | undefined;
                await f.ready();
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
                    assertEquals(receipt.evidence, initialEvidence);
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
                    assertEquals(await fsReadFile(f.transcriptPath, "utf8"), f.initial);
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
                client = startClient(f, proxy.baseUrl, { mode: "review-image", reviewImage, timeoutMs: 10_000 });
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
                        checkpointStopped: true,
                    });
                    f.owner.markUncertain();
                    f.owner.recoverUncertain();
                    const state = f.store.inspectSessionActivation(f.session.runwieldSessionId);
                    assertEquals(state.activation?.state, "idle");
                    assertEquals(state.generation?.digestHex, initialEvidence.digestHex);
                    assertEquals(await fsReadFile(f.transcriptPath, "utf8"), f.initial);
                    return;
                }

                assert(partCount > 1 && offset > MAX_SESSION_BYTES);
                assertEquals(offset, Math.ceil(result.normalizedImage.byteLength / 3) * 4);
                assertEquals(digest.digest("hex"), result.normalizedImage.digest);
                assertEquals(result.savedImage, result.normalizedImage);
                const persisted = await fsReadFile(f.transcriptPath, "utf8");
                const persistedEntry = persisted.slice(f.initial.length);
                assertEquals(sessionDigest(persistedEntry), appendDigest);
                const state = f.store.inspectSessionActivation(f.session.runwieldSessionId);
                assertEquals(state.generation?.digestHex, sessionDigest(persisted));
                const proof = f.store.acquireSessionActivation({
                    runwieldSessionId: f.session.runwieldSessionId,
                    projectId: f.session.projectId,
                    ownerInstanceId: "reloaded-plan-review-owner",
                    ownerProcessKind: "test",
                    phase: "preparing",
                    expectedGeneration: state.generation?.generation ?? null,
                });
                const freshOwner = f.store.createRemoteSessionOwner(proof);
                f.control.registerSessionOperation(freshOwner.operation);
                const ordinaryAppend = await f.post(
                    "/session/request",
                    JSON.stringify({ ...f.request("append", 1, persistedEntry), operation: freshOwner.operation }),
                );
                assertEquals(ordinaryAppend.status, 400);
                await ordinaryAppend.text();
                reload = startClient(f, f.baseUrl, { mode: "review-image-reload", operation: freshOwner.operation });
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
    const f = await makeControlFixture();
    try {
        const reviewImage = recordReviewImage(f, Buffer.from("AQIDBA==", "base64"), "image/png");
        await f.ready();
        f.owner.handle(f.request("hydrate", 0));
        const part: RemotePlanReviewImagePart = { ...reviewImage, index: 0, offset: 0, data: "BQYHCA==" };
        const body = JSON.stringify(f.request("plan-review-image-part", 1, JSON.stringify(part)));
        const unauthorized = await f.post("/session/request", body, "invalid-credential");
        assertEquals(unauthorized.status, 401);
        await unauthorized.text();
        const unread = await f.post("/session/request", body);
        assertEquals(unread.status, 409);
        await unread.text();
        assertEquals(await fsReadFile(f.transcriptPath, "utf8"), f.initial);
    } finally {
        await f.close();
    }
});

test("remote append cannot return or authorize a dependent action before laptop acknowledgement", async () => {
    const f = await makeControlFixture();
    await f.ready();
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
        const entries = parseRemoteSessionTranscript(f.owner.inspect().contents).slice(1);
        assertEquals(entries.length, 1);
        assertEquals(entries[0].type, "custom");
        await assertRejects(() => fsStat(client.marker), Error, "ENOENT");
        release.resolve();
        const result = await client.result();
        assertEquals(result, { entries: 3, file: null, persisted: false, cwd: f.remoteProject });
        const persisted = parseRemoteSessionTranscript(f.owner.inspect().contents).slice(1);
        assertEquals(
            persisted.map((entry) => entry.type),
            ["custom", "message", "compaction"],
        );
        assertEquals(await fsReadFile(client.marker, "utf8"), "dependent action");
        assertEquals(f.store.inspectSessionActivation(f.session.runwieldSessionId).activation?.state, "idle");
        await assertFileFree(f, true);
    } finally {
        release.resolve();
        await client.close();
        await proxy.close();
        await f.close();
    }
});

test("real HostedSession workflow waiter cannot advance before accepted event save acknowledgement", async () => {
    const f = await makeControlFixture();
    await f.ready();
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
        assertStringIncludes(f.owner.inspect().contents, '"state":"accepted"');
        await assertRejects(() => fsStat(client.marker), Error, "ENOENT");
        release.resolve();
        assertEquals(await client.result(), { kind: "plan_written", pending: 0, file: null });
        assertEquals(await fsReadFile(client.marker, "utf8"), "plan_written:remote-plan-call");
        assertStringIncludes(f.owner.inspect().contents, '"state":"settled"');
        await assertFileFree(f, true);
    } finally {
        release.resolve();
        await client.close();
        await proxy.close();
        await f.close();
    }
});

test("a fresh Session dispatches a native Sequence approved by the laptop-backed pathless manager", async () => {
    const f = await makeControlFixture();
    await f.ready();
    const client = startClient(f, f.baseUrl, { mode: "sequence-handoff", timeoutMs: 15_000 });
    try {
        // The runner bounds the full workflow; the connection bounds each remote save.
        assertEquals(await client.result(null), { reviews: 1, started: true, file: null });
        const saved = f.owner.inspect().contents;
        assertStringIncludes(saved, "Approve the Sequence.");
        assertEquals(saved.includes("runwield.workflow_tool_event"), false);
        await assertRejects(() => fsStat(join(f.home, ".wld", "sessions")), Error, "ENOENT");
        await assertRejects(() => fsStat(join(f.home, ".pi", "agent", "sessions")), Error, "ENOENT");
    } finally {
        await client.close();
        await f.close();
    }
});

test("swallowed manual-model save failure leaves retained reads, writes, workflow progress and settlement denied", async () => {
    const f = await makeControlFixture();
    await f.ready();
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
            checkpointStopped: true,
        });
        const transcript = f.owner.inspect().contents;
        assertStringIncludes(transcript, "runwield.manual_model");
        assert(!transcript.includes('"state":"settled"'));
        assert(!transcript.includes("after-fault"));
        f.owner.markUncertain();
        assertEquals(f.store.inspectSessionActivation(f.session.runwieldSessionId).activation?.state, "uncertain");
        await assertFileFree(f, false);
    } finally {
        await client.close();
        await proxy.close();
        await f.close();
    }
});

for (const fault of ["disconnect", "late-ack", "worker-invalid-json", "wrong-evidence"] as const) {
    test(`remote ${fault} is sticky and fresh reload uses saved laptop evidence without effect replay`, async () => {
        const f = await makeControlFixture();
        await f.ready();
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
        let reloaded: ReturnType<typeof openFileSessionStore> | undefined;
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
                    checkpointStopped: true,
                });
                release.resolve();
                await client.releaseFault();
            }
            assertEquals(await client.result(), {
                failed: true,
                readStopped: true,
                writeStopped: true,
                checkpointStopped: true,
                ...(faultGate ? { lateReadStopped: true, lateWriteStopped: true, lateCheckpointStopped: true } : {}),
            });
            const savedContents = f.owner.inspect().contents;
            assertStringIncludes(savedContents, "already finished");
            f.owner.markUncertain();
            release.resolve();
            f.owner.recoverUncertain();
            f.store.close();
            reloaded = openFileSessionStore({ baseDir: f.baseDir });
            const state = reloaded.inspectSessionActivation(f.session.runwieldSessionId);
            assertEquals(state.activation?.state, "idle");
            const proof = reloaded.acquireSessionActivation({
                runwieldSessionId: f.session.runwieldSessionId,
                projectId: f.session.projectId,
                ownerInstanceId: "reloaded-owner",
                ownerProcessKind: "test",
                phase: "preparing",
                expectedGeneration: state.generation?.generation ?? null,
            });
            const owner = reloaded.createRemoteSessionOwner(proof);
            f.control.registerSessionOperation(owner.operation);
            reload = startClient(f, f.baseUrl, { mode: "reload", operation: owner.operation });
            assertEquals(await reload.result(), { entries: 1, file: null });
            assertEquals(owner.inspect().contents, savedContents);
            await assertFileFree(f, false);
            const stale = await f.post("/session/request", JSON.stringify(f.request("append", 1, "")));
            assertEquals(stale.status, 409);
            await stale.text();
        } finally {
            release.resolve();
            await client.close();
            await reload?.close();
            await proxy.close();
            reloaded?.close();
            await f.close();
        }
    });
}

for (const blockedMethod of ["newSession", "setSessionFile", "createBranchedSession", "constructor", "forkFrom"]) {
    test(`remote lifecycle ${blockedMethod} fails closed without a local writer fallback`, async () => {
        const f = await makeControlFixture();
        await f.ready();
        const client = startClient(f, f.baseUrl, { mode: "lifecycle", blockedMethod });
        try {
            assertEquals(await client.result(), { stopped: true, readStopped: true });
            assertEquals(f.owner.inspect().contents, f.initial);
            await assertFileFree(f, false);
        } finally {
            await client.close();
            await f.close();
        }
    });
}

test("detached remote personal mount cannot create a local file store or root Session writer", async () => {
    const f = await makeControlFixture();
    await f.ready();
    const client = startClient(f, f.baseUrl, { mode: "mount" });
    try {
        assertEquals(await client.result(), {
            storeStopped: true,
            locatorStopped: true,
            lifecycleStopped: true,
            file: null,
        });
        assertStringIncludes(f.owner.inspect().contents, '"mount":"detached"');
        await assertFileFree(f, false);
    } finally {
        await client.close();
        await f.close();
    }
});

test("remote root persistence ignores caller-supplied save methods", async () => {
    const f = await makeControlFixture();
    let client: ReturnType<typeof startClient> | undefined;
    try {
        await f.ready();
        client = startClient(f, f.baseUrl, { mode: "bridge-override" });
        const result = await client.result();
        assertEquals(result.entries, 3);
        assertEquals(result.file, null);
        assertStringIncludes(f.owner.inspect().contents, '"immutable":true');
        assertEquals(f.store.inspectSessionActivation(f.session.runwieldSessionId).activation?.state, "idle");
    } finally {
        await client?.close();
        await f.close();
    }
});

test("save qualification measures the real persistence Worker without replacing the bridge", async () => {
    const f = await makeControlFixture();
    let client: ReturnType<typeof startClient> | undefined;
    try {
        await f.ready();
        client = startClient(f, f.baseUrl, { mode: "save", measure: true });
        const result = await client.result();
        assertEquals(
            result.samples?.map((sample) => sample.kind),
            ["hydrate", "append", "append", "append", "checkpoint"],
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
    const f = await makeControlFixture();
    let client: ReturnType<typeof startClient> | undefined;
    try {
        await f.ready();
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
        assertEquals(f.owner.inspect().contents, f.initial);
    } finally {
        await client?.close();
        await f.close();
    }
});

test("remote save Worker termination wakes the caller and leaves the manager permanently denied", async () => {
    const f = await makeControlFixture();
    await f.ready();
    const client = startClient(f, f.baseUrl, { mode: "worker-fault" });
    try {
        assertEquals(await client.result(), {
            failed: true,
            readStopped: true,
            writeStopped: true,
            checkpointStopped: true,
        });
        assertEquals(f.owner.inspect().contents, f.initial);
        f.owner.markUncertain();
        f.owner.recoverUncertain();
        assertEquals(f.store.inspectSessionActivation(f.session.runwieldSessionId).activation?.state, "idle");
        await assertFileFree(f, false);
    } finally {
        await client.close();
        await f.close();
    }
});
