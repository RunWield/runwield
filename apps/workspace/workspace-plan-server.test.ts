import { getCwd } from "@runwield/resources/home";
import { test } from "node:test";
import { assertEquals, assertStringIncludes } from "../../test-support/assertions.ts";
import { createWorkRecordMnemotecaFixture } from "../../test-support/integration/work-records/test-fixtures/mnemoteca-port.ts";
import { createRemoteWorkspaceApp } from "../plan-server/server.ts";
import {
    createRemoteWorkspaceApp as legacyCreateRemoteWorkspaceApp,
    createWorkspaceApp,
    startWorkspaceServer,
    type RemoteWorkspaceApp,
} from "./server.ts";

interface RemoteStatusResponse {
    ok: boolean;
    mode: "remote";
}

test("remote Shared Space review route is isolated to remote mode", async () => {
    const localApp = createWorkspaceApp({
        cwd: getCwd(),
        token: "secret",
        mnemotecaPort: createWorkRecordMnemotecaFixture(),
    }).handler();
    const localResponse = await localApp(new Request("http://localhost/p/space-1?token=secret"));
    assertEquals(localResponse.status, 404);
});

test("local Workspace excludes Plan Server health and readiness routes", async () => {
    const localApp = createWorkspaceApp({
        cwd: getCwd(),
        token: "secret",
        mnemotecaPort: createWorkRecordMnemotecaFixture(),
    }).handler();
    assertEquals((await localApp(new Request("http://localhost/healthz?token=secret"))).status, 404);
    assertEquals((await localApp(new Request("http://localhost/readyz?token=secret"))).status, 404);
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
