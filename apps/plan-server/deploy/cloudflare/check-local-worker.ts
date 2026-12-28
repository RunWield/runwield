import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import {
    createCollaborationClient,
    decryptJsonPayload,
    encryptJsonPayload,
    importContentKey,
    openPlanServerConnection,
    assertRecord,
    normalizeEncryptedCommentRecord,
    normalizeRevisionMetadata,
} from "@runwield/plan-server/transport";

async function checkWorker(origin: string) {
    const request = async (path: string, status = 200) => {
        const response = await fetch(new URL(path, origin), { redirect: "manual", signal: AbortSignal.timeout(5000) });
        assert.equal(response.status, status, `${path}: HTTP ${response.status}`);
        return response;
    };
    for (const path of ["/healthz", "/readyz"]) {
        assert.deepEqual(await (await request(path)).json(), { ok: true, mode: "remote" });
    }
    assert.equal((await request("/", 404)).headers.get("cache-control"), "no-store");

    const connection = openPlanServerConnection(origin);
    const plan = {
        planId: crypto.randomUUID(),
        title: "Cloudflare smoke Plan",
        body: "# Review this Plan",
        metadata: {},
    };
    const prepared = await connection.prepareSharedSpace(plan);
    const requestId = crypto.randomUUID();
    const space = await connection.replaySharedSpace(prepared.createPayload, requestId);
    assert.deepEqual(await connection.replaySharedSpace(prepared.createPayload, requestId), space);
    const client = createCollaborationClient({
        serverUrl: origin,
        bearerCapability: prepared.reviewerCapability,
        fetch,
    });
    assert.deepEqual(await client.getSharedSpace(space.spaceId), {
        ...space,
        revisions: [{ spaceId: space.spaceId, revision: 1, createdAt: space.createdAt }],
    });
    const revision = normalizeRevisionMetadata(
        assertRecord(await client.getRevision(space.spaceId, 1), "Revision response").revision,
    );
    assert.equal(revision.payloadCiphertext, prepared.createPayload.initialRevision.payloadCiphertext);
    const contentKey = await importContentKey(prepared.contentKey);
    assert.deepEqual(await decryptJsonPayload(revision.payloadCiphertext, contentKey), plan);
    const comment = { body: "Smoke comment" };
    const ciphertext = await encryptJsonPayload(comment, contentKey);
    const saved = await client.appendComment(space.spaceId, 1, { ciphertext });
    const { comments } = assertRecord(await client.listComments(space.spaceId, 1), "Comments response");
    assert(Array.isArray(comments));
    assert.equal(comments.length, 1);
    assert.deepEqual(saved, { comment: comments[0] });
    const stored = normalizeEncryptedCommentRecord(comments[0]);
    assert.equal(stored.ciphertext, ciphertext);
    assert.deepEqual(await decryptJsonPayload(stored.ciphertext, contentKey), comment);

    const page = await request(`/p/${space.spaceId}`);
    assert.equal(page.headers.get("x-content-type-options"), "nosniff");
    assert.equal(page.headers.get("referrer-policy"), "no-referrer");
    assert.equal(page.headers.get("permissions-policy"), "camera=(), microphone=(), geolocation=()");
    const html = await page.text();
    assert.match(html, /<astro-island[^>]*component-export="RemotePlanReview"[^>]*props="\{\}"/);
    const assets = new Set(html.match(/\/_astro\/[\w.-]+|\/[\w-]+\.css|\/brand\/logo\.svg/g));
    assert(assets.has("/workspace.css") && [...assets].some((path) => path.startsWith("/_astro/")));
    await Promise.all(
        [...assets].map(async (path) => {
            const asset = await request(path);
            if (path.startsWith("/_astro/")) assert.match(asset.headers.get("cache-control") ?? "", /immutable/);
            await asset.body?.cancel();
        }),
    );
}

const persistence = await mkdtemp(join(tmpdir(), "runwield-cloudflare-"));
const child = Bun.spawn(
    [
        "node",
        "node_modules/wrangler/bin/wrangler.js",
        "dev",
        "--local",
        "--ip",
        "127.0.0.1",
        "--port",
        "0",
        "--var",
        "RUNWIELD_REMOTE_RETENTION_DAYS:1",
        "--persist-to",
        persistence,
    ],
    { stdout: "pipe", stderr: "inherit", env: { ...process.env, WRANGLER_SEND_METRICS: "false" } },
);
const startup = Promise.withResolvers<string>();
const logs = (async () => {
    let output = "";
    for await (const chunk of child.stdout.pipeThrough(new TextDecoderStream())) {
        process.stdout.write(chunk);
        output = (output + chunk).slice(-4096);
        const origin = /Ready on (http:\/\/127\.0\.0\.1:\d+)/.exec(output)?.[1];
        if (origin) startup.resolve(origin);
    }
    startup.reject(new Error(`Wrangler stopped before it was ready (exit ${await child.exited}).`));
})();
const timeout = setTimeout(() => startup.reject(new Error("Wrangler did not start within 30 seconds.")), 30_000);
try {
    await checkWorker(await startup.promise);
    console.log("Cloudflare local Plan Server check passed.");
} finally {
    clearTimeout(timeout);
    child.kill("SIGTERM");
    const forceStop = setTimeout(() => child.kill("SIGKILL"), 5000);
    try {
        await Promise.all([child.exited, logs]);
    } finally {
        clearTimeout(forceStop);
        await rm(persistence, { recursive: true });
    }
}
