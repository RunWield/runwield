import { deepEqual, equal, match, ok } from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { SEM_DIFF_WASM_FILES } from "@plannotator/sem-jiff/grammars";
import { openOwnerCoordinationStore } from "@runwield/owner-coordination";
import { ASTRO_SOURCE_DIST_DIR } from "@runwield/browser-review/server/astro-renderer";
import { createReviewWorkspaceApp } from "@runwield/browser-review/server/review-server";
import { createOwnerWorkspaceApp } from "./server.ts";

test("the built semantic worker and its parser assets load on both review hosts", async () => {
    const folder = await mkdtemp(join(tmpdir(), "runwield-review-semantic-assets-"));
    const store = openOwnerCoordinationStore({ dbPath: join(folder, "owner.sqlite3") });
    const origin = "http://127.0.0.1:8787";
    const workspace = createOwnerWorkspaceApp({ mode: "owner", publicOrigin: origin, store });
    const token = "semantic-assets-fixture";
    const standalone = createReviewWorkspaceApp({
        cwd: folder,
        reviewType: "code",
        token,
        reviewPayload: { mode: "workflow", token, rawPatch: "" },
    });
    try {
        const workspaceRequest = workspace.handler();
        const standaloneRequest = standalone.handler();
        const assets = await readdir(join(ASTRO_SOURCE_DIST_DIR, "client", "_astro"));
        const workerName = assets.find((name) => /^semDiffWorker-[\w-]+\.js$/.test(name));
        ok(workerName, "The semantic worker must have a built script URL.");
        const request = (name: string) => new Request(`${origin}/_astro/${name}`);
        for (const send of [workspaceRequest, standaloneRequest]) {
            const worker = await send(request(workerName));
            equal(worker.status, 200);
            match(worker.headers.get("content-type") ?? "", /^text\/javascript/);
            await worker.body?.cancel();
        }
        const worker = await workspaceRequest(request(workerName));
        match(worker.headers.get("content-security-policy") ?? "", /'wasm-unsafe-eval'/);
        await worker.body?.cancel();
        const pairing = await workspaceRequest(new Request(`${origin}/pair`));
        match(pairing.headers.get("content-security-policy") ?? "", /script-src 'self' 'unsafe-inline';/);
        await pairing.body?.cancel();

        for (const name of SEM_DIFF_WASM_FILES) {
            const stem = name.slice(0, -".wasm".length);
            const asset = assets.find((asset) => asset.startsWith(`${stem}.`) && asset.endsWith(".wasm"));
            ok(asset, `Missing built semantic asset: ${name}`);
            const expected = await readFile(new URL(import.meta.resolve(`@plannotator/sem-jiff/wasm/${name}`)));
            for (const send of [workspaceRequest, standaloneRequest]) {
                const response = await send(request(asset));
                equal(response.status, 200, asset);
                equal(response.headers.get("content-type"), "application/wasm", asset);
                deepEqual(Buffer.from(await response.arrayBuffer()), expected, asset);
            }
        }
    } finally {
        await standalone.cleanup();
        await workspace.close();
        store.close();
        await rm(folder, { recursive: true, force: true });
    }
});
