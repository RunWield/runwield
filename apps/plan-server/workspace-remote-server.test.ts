import { serveHttp } from "@runwield/resources/http-server";
import { tmpdir } from "node:os";
import { getCwd } from "@runwield/resources/home";
import { mkdtemp as fsMkdtemp, rm as fsRm, stat as fsStat } from "node:fs/promises";
import { test } from "node:test";
import process from "node:process";
import { assertEquals, assertStringIncludes } from "../../test-support/assertions.ts";
import { join } from "node:path";

import {
    parseMaxRequestBytes,
    parsePort,
    parseRetentionDays,
    readRemoteServerConfig,
    REMOTE_CLEANUP_INTERVAL_MS,
    runRemoteWorkspaceServer,
} from "./remote-server.ts";
import { handleRemoteSpaceApi } from "./server/remote-dev-api.ts";

import { createRemoteWorkspaceApp } from "./server.ts";
import {
    createRemoteWorkspaceApp as legacyCreateRemoteWorkspaceApp,
    createWorkspaceApp,
    startWorkspaceServer,
    type RemoteWorkspaceApp,
} from "../workspace/server.ts";
import { createWorkRecordMnemotecaFixture } from "../../test-support/integration/work-records/test-fixtures/mnemoteca-port.ts";

import { createTestApiContext, createTestEnv } from "../workspace/workspace-test-helpers.ts";
import { withProcessGlobalTestLock } from "../../test-support/process-global-lock.ts";

interface RemoteStatusResponse {
    ok: boolean;
    mode: "remote";
}

interface NotFoundResponse {
    error: string;
}

test("remote development API rejects non-development and non-remote requests", async () => {
    // RUNWIELD_WORKSPACE_MODE is process-global; without the lock this window is
    // visible to every other test file running concurrently.
    await withProcessGlobalTestLock(async () => {
        const originalMode = process.env["RUNWIELD_WORKSPACE_MODE"];
        try {
            process.env["RUNWIELD_WORKSPACE_MODE"] = "remote";
            const nonDevelopment = await handleRemoteSpaceApi(
                createTestApiContext(new Request("http://localhost/api/spaces")),
            );
            assertEquals(nonDevelopment.status, 404);
            assertEquals<NotFoundResponse, NotFoundResponse>(await nonDevelopment.json(), { error: "Not found" });

            process.env["RUNWIELD_WORKSPACE_MODE"] = "local";
            const nonRemote = await handleRemoteSpaceApi(
                createTestApiContext(new Request("http://localhost/api/spaces")),
            );
            assertEquals(nonRemote.status, 404);
            assertEquals<NotFoundResponse, NotFoundResponse>(await nonRemote.json(), { error: "Not found" });
        } finally {
            if (originalMode === undefined) delete process.env["RUNWIELD_WORKSPACE_MODE"];
            else process.env["RUNWIELD_WORKSPACE_MODE"] = originalMode;
        }
    });
});

test("remote Shared Space review route is isolated to remote mode", async () => {
    const localApp = createWorkspaceApp({
        cwd: getCwd(),
        token: "secret",
        mnemotecaPort: createWorkRecordMnemotecaFixture(),
    }).handler();
    const localResponse = await localApp(new Request("http://localhost/p/space-1?token=secret"));
    assertEquals(localResponse.status, 404);

    const remoteApp = createRemoteWorkspaceApp({ mode: "remote" }).handler();
    const remoteResponse = await remoteApp(new Request("http://localhost/p/space-1"));
    assertEquals(remoteResponse.status === 200 || remoteResponse.status === 503, true);
});

test("remote Workspace health and readiness endpoints are remote-only and non-secret", async () => {
    const localApp = createWorkspaceApp({
        cwd: getCwd(),
        token: "secret",
        mnemotecaPort: createWorkRecordMnemotecaFixture(),
    }).handler();
    assertEquals((await localApp(new Request("http://localhost/healthz?token=secret"))).status, 404);
    assertEquals((await localApp(new Request("http://localhost/readyz?token=secret"))).status, 404);

    const remoteApp = createRemoteWorkspaceApp({ mode: "remote" }).handler();
    const remoteResponse = await remoteApp(new Request("http://localhost/healthz"));
    assertEquals(remoteResponse.status, 200);
    assertEquals(remoteResponse.headers.get("cache-control"), "no-store");
    assertEquals<RemoteStatusResponse, RemoteStatusResponse>(await remoteResponse.json(), { ok: true, mode: "remote" });

    const readyResponse = await remoteApp(new Request("http://localhost/readyz"));
    assertEquals(readyResponse.status, 200);
    assertEquals<RemoteStatusResponse, RemoteStatusResponse>(await readyResponse.json(), { ok: true, mode: "remote" });
});

test("Workspace remote-mode factory and launcher keep Plan Server route admission", async () => {
    assertEquals(legacyCreateRemoteWorkspaceApp, createRemoteWorkspaceApp);
    async function assertRemoteRoutes(request: (path: string) => Promise<Response>) {
        const health = await request("/healthz");
        assertEquals(health.status, 200);
        assertEquals<RemoteStatusResponse, RemoteStatusResponse>(await health.json(), { ok: true, mode: "remote" });
        for (const path of ["/", "/api/plans", "/api/owner/projects", "/api/owner/notifications/stream"]) {
            const response = await request(path);
            assertEquals(response.status, 404, path);
            await response.text();
        }
        for (const [path, contentType] of [
            ["/workspace.webmanifest", "application/manifest+json"],
            ["/workspace-worker.js", "text/javascript"],
            ["/workspace-pwa.js", "text/javascript"],
            ["/connection-required", "text/html"],
            ["/pwa/icon-192.png", "image/png"],
            ["/pwa/icon-512.png", "image/png"],
            ["/pwa/icon-maskable-512.png", "image/png"],
            ["/pwa/apple-touch-icon.png", "image/png"],
        ]) {
            const response = await request(path);
            assertEquals(response.status, 200, path);
            assertStringIncludes(response.headers.get("content-type") || "", contentType);
            assertEquals(response.headers.get("cache-control"), "no-store");
            assertEquals((await response.arrayBuffer()).byteLength > 0, true, path);
        }
    }

    const app = createWorkspaceApp({ mode: "remote" }) as RemoteWorkspaceApp;
    if (!app.adapter) throw new Error("Expected the Plan Server adapter.");
    try {
        const handler = app.handler();
        await assertRemoteRoutes((path) => handler(new Request(new URL(path, "http://localhost"))));
    } finally {
        app.adapter.close();
    }

    const server = startWorkspaceServer({ mode: "remote", host: "127.0.0.1", port: 0 });
    try {
        await assertRemoteRoutes((path) => fetch(new URL(path, `http://127.0.0.1:${server.addr.port}`)));
    } finally {
        await server.shutdown();
    }
});

test("remote server entry reads env defaults and validates ports", () => {
    assertEquals(
        readRemoteServerConfig(
            createTestEnv({
                RUNWIELD_REMOTE_HOST: "127.0.0.1",
                RUNWIELD_REMOTE_PORT: "9001",
                RUNWIELD_REMOTE_DB_PATH: "/tmp/runwield.sqlite",
                RUNWIELD_REMOTE_MAX_REQUEST_BYTES: "2048",
                RUNWIELD_REMOTE_RETENTION_DAYS: "7",
            }),
        ),
        {
            host: "127.0.0.1",
            port: 9001,
            dbPath: "/tmp/runwield.sqlite",
            maxRequestBytes: 2048,
            retentionDays: 7,
        },
    );
    assertEquals(parsePort(undefined), 8080);
    assertEquals(parsePort("65535"), 65535);
    assertEquals(parseMaxRequestBytes(undefined), 5 * 1024 * 1024);
    assertEquals(parseRetentionDays("0"), undefined);
});

test("remote server entry runs the real adapter, HTTP server, and cleanup lifecycle", async () => {
    const cwd = await fsMkdtemp(join(tmpdir(), "runwield-remote-server-main-"));
    const listener = serveHttp({ hostname: "127.0.0.1", port: 0, onListen() {} }, () => new Response("reserved"));
    const port = listener.addr.port;
    await listener.shutdown();
    const controller = new AbortController();
    let cleanupCallback: (() => void) | undefined;
    let clearedTimer: number | undefined;
    try {
        const dbPath = `${cwd}/test-remote-server.sqlite`;
        const run = runRemoteWorkspaceServer(
            {
                host: "127.0.0.1",
                port,
                dbPath,
                maxRequestBytes: 2048,
                retentionDays: 7,
            },
            controller.signal,
            {
                setInterval(callback, delay) {
                    assertEquals(delay, REMOTE_CLEANUP_INTERVAL_MS);
                    cleanupCallback = callback;
                    return 73;
                },
                clearInterval(timer) {
                    clearedTimer = timer;
                },
            },
            () => {},
        );

        let healthResponse: Response | undefined;
        for (let attempt = 0; attempt < 50; attempt += 1) {
            healthResponse = await fetch(`http://127.0.0.1:${port}/healthz`).catch(() => undefined);
            if (healthResponse) break;
            await new Promise((resolve) => setTimeout(resolve, 10));
        }
        assertEquals<RemoteStatusResponse | undefined, RemoteStatusResponse>(await healthResponse?.json(), {
            ok: true,
            mode: "remote",
        });
        assertEquals(typeof cleanupCallback, "function");
        if (!cleanupCallback) throw new Error("Cleanup interval was not scheduled.");
        cleanupCallback();
        assertEquals((await fsStat(dbPath)).isFile(), true);

        controller.abort();
        await run;
        assertEquals(clearedTimer, 73);
    } finally {
        controller.abort();
        await fsRm(cwd, { recursive: true });
    }
});

test("remote Shared Space review route SSR smoke keeps fragments out of rendered shell", async () => {
    const remoteApp = createRemoteWorkspaceApp({ mode: "remote" }).handler();
    const response = await remoteApp(new Request("http://localhost/p/smoke-space#key=secret-key&cap=secret-cap"));
    assertEquals(response.status === 200 || response.status === 503, true);
    if (response.status === 200) {
        const html = await response.text();
        assertStringIncludes(html, "Remote Plan Review");
        assertEquals(html.includes("secret-key"), false);
        assertEquals(html.includes("secret-cap"), false);
        assertEquals(html.includes('rel="manifest"'), false);
        assertEquals(html.includes('src="/workspace-pwa.js"'), false);
    }
});
