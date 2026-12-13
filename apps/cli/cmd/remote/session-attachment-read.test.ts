import { collectProcessOutput } from "../../../../test-support/subprocess-output.ts";
import { open as fsOpen } from "node:fs/promises";
import { runtimeSourceArgs } from "../../../../test-support/runtime-source-args.ts";
import { mkdir as fsMkdir, writeFile as fsWriteFile, stat as fsStat, truncate as fsTruncate } from "node:fs/promises";
import { getCwd } from "@runwield/resources/home";
import { spawnNativeProcess } from "@runwield/resources/process";
import { test } from "node:test";
import { readdirSync } from "node:fs";
import { serveHttp } from "@runwield/resources/http-server";
import { ok as assert } from "node:assert/strict";
import { assertEquals, assertRejects } from "../../../../test-support/assertions.ts";
import { dirname, join } from "node:path";
import { within } from "./testing/session-save-test-fixture.ts";
import { makeSaveChannelFixture, postSessionRequest } from "./testing/session-channel-fixture.ts";
import { MAX_SESSION_BYTES } from "@runwield/session-runtime/persistence/jsonl";
import { type RemoteSessionResponse, type SessionAttachmentData } from "@runwield/session-runtime/remote";
import type { ImageAttachment } from "@runwield/session-runtime/events";
import process from "node:process";

type Fixture = Awaited<ReturnType<typeof makeSaveChannelFixture>>;
interface ClientResult {
    attachment?: ImageAttachment;
    local?: ImageAttachment;
    images?: string[];
    pathDenied?: boolean;
    file?: string | null;
    failed?: boolean;
    stopped?: boolean;
    aborted?: boolean;
}
async function client(
    f: Fixture,
    mode: "upload" | "read" | "fault",
    ref?: string,
    baseUrl = f.baseUrl,
    operation = f.initialChannel.operation,
): Promise<ClientResult> {
    await fsMkdir(f.mount, { recursive: true });
    const child = spawnNativeProcess(process.execPath, {
        args: runtimeSourceArgs([
            "run",
            "-A",
            "--node-modules-dir=manual",
            "--quiet",
            new URL("./testing/session-attachment-read-test-client.ts", import.meta.url).pathname,
        ]),
        env: { HOME: f.home, MNEMOTECA_DB_PATH: join(f.home, "memory.sqlite3") },
        stdin: "piped",
        stdout: "piped",
        stderr: "piped",
        cwd: getCwd(),
    });
    const output = collectProcessOutput(child);
    try {
        const writer = child.stdin.getWriter();
        await writer.write(
            new TextEncoder().encode(
                JSON.stringify({
                    connection: { baseUrl, operation, credential: f.service.credential },
                    cwd: f.remoteProject,
                    mount: f.mount,
                    mode,
                    ref,
                }),
            ),
        );
        await writer.close();
        writer.releaseLock();
        const result = await within(output, 20_000);
        assertEquals(result.code, 0, new TextDecoder().decode(result.stderr));
        return JSON.parse(new TextDecoder().decode(result.stdout));
    } finally {
        try {
            child.kill("SIGKILL");
        } catch {
            /* Already exited. */
        }
        await output;
    }
}
function imageDirectory({ segment }: Fixture): string {
    return join(dirname(segment.transcriptPath), `${segment.piSessionId}_images`);
}

test("remote upload and fresh hydrated manager read laptop attachment bytes through see_image without a mount", async () => {
    const f = await makeSaveChannelFixture();
    await fsWriteFile(join(f.remoteProject, "project.png"), new Uint8Array([5, 6]));
    try {
        const first = await client(f, "upload");
        assert(first.attachment?.ref);
        const expected = { base64: "AQIDBA==", mimeType: "image/png", ref: first.attachment.ref };
        assertEquals(first.attachment, expected);
        assertEquals(first.local, { base64: "BQY=", mimeType: "image/png", ref: "project.png" });
        assertEquals(first.images, ["image/png:AQIDBA==", "image/png:BQY="]);
        assertEquals(first.pathDenied, true);
        assertEquals(first.file, null);
        await assertRejects(() => fsStat(f.mount), Error, "ENOENT");
        const saved = f.read();
        await f.initialChannel.close();
        const fresh = await f.begin();
        const second = await client(f, "read", first.attachment.ref, f.baseUrl, fresh.operation);
        assertEquals(second, first);
        await assertRejects(() => fsStat(f.mount), Error, "ENOENT");
        assertEquals(
            [...readdirSync(f.remoteProject, { withFileTypes: true })].map((entry) => entry.name),
            ["project.png"],
        );
        await assertRejects(() => fsStat(join(f.home, ".wld", "sessions")), Error, "ENOENT");
        assertEquals(f.read(), saved);
    } finally {
        await f.close();
    }
});

test("attachment read requires credentials, an open channel, and hydration", async () => {
    const f = await makeSaveChannelFixture();
    try {
        const channel = f.initialChannel;
        const input = channel.request("attachment-read", 0, `attachment:${crypto.randomUUID()}`);
        const unauthorized = await postSessionRequest(channel.connection, input, "wrong-credential");
        assertEquals(unauthorized.status, 401);
        await unauthorized.text();
        const stale = await postSessionRequest(channel.connection, { ...input, operation: crypto.randomUUID() });
        assertEquals(stale.status, 409);
        await stale.text();
        await assertRejects(() => channel.send("attachment-read", 0, input.contents), Error, "409");
        await channel.send("hydrate", 0);
        const uploaded = await channel.send(
            "attachment",
            1,
            JSON.stringify({ base64: "AQIDBA==", mimeType: "image/png" }),
        );
        const image: SessionAttachmentData = JSON.parse(uploaded.contents);
        await channel.close();
        await assertRejects(() => channel.send("attachment-read", 2, image.ref), Error, "409");
    } finally {
        await f.close();
    }
});

test("attachment read retries return the same path-free receipt and reject conflicting identities", async () => {
    const f = await makeSaveChannelFixture();
    try {
        const channel = f.initialChannel;
        await channel.send("hydrate", 0);
        const upload = await channel.send(
            "attachment",
            1,
            JSON.stringify({ base64: "AQIDBA==", mimeType: "image/jpeg" }),
        );
        const image: SessionAttachmentData = JSON.parse(upload.contents);
        const first = await channel.send("attachment-read", 2, image.ref);
        assertEquals(JSON.parse(first.contents), image);
        assertEquals(first.evidence, null);
        // A saved response remains stable even if the underlying file changes before a retry.
        await fsWriteFile(join(imageDirectory(f), `${image.ref.slice(11)}.jpg`), new Uint8Array([9]));
        assertEquals(await channel.send("attachment-read", 2, image.ref), first);
        await assertRejects(
            () => channel.send("attachment-read", 2, `attachment:${crypto.randomUUID()}`),
            Error,
            "409",
        );
        await channel.close();
        await assertRejects(() => channel.send("attachment-read", 2, image.ref), Error, "409");
    } finally {
        await f.close();
    }
});

for (const [label, ref] of [
    ["project path", "../outside.png"],
    ["invalid attachment ref", "attachment:../../outside"],
    ["missing attachment", "attachment:00000000-0000-0000-0000-000000000000"],
]) {
    test(`laptop channel refuses ${label} without fallback and keeps read failure sticky`, async () => {
        const f = await makeSaveChannelFixture();
        try {
            await f.initialChannel.send("hydrate", 0);
            await assertRejects(() => f.initialChannel.send("attachment-read", 1, ref), Error, "409");
            await assertRejects(() => f.initialChannel.send("inspect", 1), Error, "409");
            assertEquals(f.read(), f.initial);
        } finally {
            await f.close();
        }
    });
}

test("laptop channel bounds attachment bytes at 16 MiB before returning base64", async () => {
    const f = await makeSaveChannelFixture();
    try {
        await f.initialChannel.send("hydrate", 0);
        const ref = `attachment:${crypto.randomUUID()}`;
        const directory = imageDirectory(f);
        await fsMkdir(directory);
        const path = join(directory, `${ref.slice(11)}.png`);
        const file = await fsOpen(path, "w");
        await file.truncate(MAX_SESSION_BYTES);
        await file.close();
        const response = await f.initialChannel.send("attachment-read", 1, ref);
        const image: ImageAttachment = JSON.parse(response.contents);
        assertEquals(image.base64.length, Math.ceil(MAX_SESSION_BYTES / 3) * 4);
        assertEquals(Object.keys(image).sort(), ["base64", "mimeType", "ref"]);
        await fsTruncate(path, MAX_SESSION_BYTES + 1);
        await assertRejects(() => f.initialChannel.send("attachment-read", 2, ref), Error, "409");
    } finally {
        await f.close();
    }
});

test("Worker bounds an oversized attachment-read reply and stops the manager permanently", async () => {
    const f = await makeSaveChannelFixture();
    const ref = `attachment:${crypto.randomUUID()}`;
    const proxy = serveHttp({ hostname: "127.0.0.1", port: 0, onListen() {} }, async (request) => {
        const body = await request.text();
        const input = JSON.parse(body);
        if (input.kind === "attachment-read") {
            return new Response("x".repeat(Math.ceil(MAX_SESSION_BYTES / 3) * 4 + 4097));
        }
        return await fetch(`${f.baseUrl}/session/request`, { method: "POST", headers: request.headers, body });
    });
    assert(proxy.addr.transport === "tcp");
    try {
        assertEquals(await client(f, "fault", ref, `http://127.0.0.1:${proxy.addr.port}`), {
            failed: true,
            stopped: true,
            aborted: true,
        });
    } finally {
        await proxy.shutdown();
        await f.close();
    }
});

test("Worker carries attachment read payloads larger than a save acknowledgement", async () => {
    const f = await makeSaveChannelFixture();
    const ref = `attachment:${crypto.randomUUID()}`;
    const directory = imageDirectory(f);
    await fsMkdir(directory);
    await fsWriteFile(join(directory, `${ref.slice(11)}.webp`), new Uint8Array(64 * 1024).fill(7));
    await fsWriteFile(join(f.remoteProject, "project.png"), new Uint8Array([5, 6]));
    try {
        const result = await client(f, "read", ref);
        assertEquals(result.attachment, { base64: btoa("\x07".repeat(64 * 1024)), mimeType: "image/webp", ref });
    } finally {
        await f.close();
    }
});

for (const fault of ["path", "ref", "mime", "base64"] as const) {
    test(`invalid attachment ${fault} acknowledgement stops the remote manager`, async () => {
        const f = await makeSaveChannelFixture();
        const ref = `attachment:${crypto.randomUUID()}`;
        const directory = imageDirectory(f);
        await fsMkdir(directory);
        await fsWriteFile(join(directory, `${ref.slice(11)}.png`), new Uint8Array([1, 2, 3, 4]));
        const proxy = serveHttp({ hostname: "127.0.0.1", port: 0, onListen() {} }, async (request) => {
            const body = await request.text();
            const input = JSON.parse(body);
            const response = await fetch(`${f.baseUrl}/session/request`, {
                method: "POST",
                headers: request.headers,
                body,
            });
            if (input.kind !== "attachment-read") return response;
            const receipt: RemoteSessionResponse = await response.json();
            const image: ImageAttachment = JSON.parse(receipt.contents);
            if (fault === "path") image.path = f.segment.transcriptPath;
            if (fault === "ref") image.ref = `attachment:${crypto.randomUUID()}`;
            if (fault === "mime") image.mimeType = "text/plain";
            if (fault === "base64") image.base64 = "not base64";
            return Response.json({ ...receipt, contents: JSON.stringify(image) });
        });
        assert(proxy.addr.transport === "tcp");
        try {
            assertEquals(await client(f, "fault", ref, `http://127.0.0.1:${proxy.addr.port}`), {
                failed: true,
                stopped: true,
                aborted: true,
            });
        } finally {
            await proxy.shutdown();
            await f.close();
        }
    });
}
