import { loadAstroHandle, workspaceBuildUnavailable } from "@runwield/browser-review/server/astro-renderer";
import { createWorkspaceRouter } from "@runwield/browser-review/server/router";
import { registerStaticRoutes } from "@runwield/browser-review/server/static-assets";
import { registerRemoteApiRoutes, type RemoteApiState } from "./routes/remote-api.ts";
import type { RemoteWorkspaceAdapter } from "./server/remote-adapter.ts";
import { openRemoteWorkspaceAdapter } from "./server/remote-db.ts";

export interface RemoteWorkspaceApp {
    handler(): (request: Request) => Promise<Response>;
    adapter: RemoteWorkspaceAdapter;
}

export interface RemoteWorkspaceAppOptions {
    mode: "remote";
    dbPath?: string;
    maxRequestBytes?: number;
    retentionDays?: number;
}

export function createRemoteWorkspaceApp(options: RemoteWorkspaceAppOptions = { mode: "remote" }): RemoteWorkspaceApp {
    const app = createWorkspaceRouter<RemoteApiState>();
    const adapter = openRemoteWorkspaceAdapter({
        dbPath: options.dbPath,
        retention: { days: options.retentionDays },
    });
    registerStaticRoutes(app);
    app.use(async (ctx) => {
        ctx.state.collaboration = adapter;
        ctx.state.maxRequestBytes = options.maxRequestBytes;
        return await ctx.next();
    });
    registerRemoteApiRoutes(app);
    app.get("/healthz", () => remoteJson({ ok: true, mode: "remote" }));
    app.get("/readyz", () => {
        try {
            return remoteJson(adapter.ready());
        } catch {
            return remoteJson({ ok: false, mode: "remote" }, 503);
        }
    });
    app.get("/p/:spaceId", async (ctx) => {
        const astroResponse = await renderRemoteAstroPage(ctx.req);
        if (astroResponse) return astroResponse;
        return workspaceBuildUnavailable();
    });
    return Object.assign(app, { adapter });
}

function remoteJson<Body>(data: Body, status: number = 200) {
    return Response.json(data, {
        status,
        headers: { "cache-control": "no-store" },
    });
}

async function renderRemoteAstroPage(request: Request) {
    const handle = await loadAstroHandle();
    if (!handle) return null;
    const response = await handle(request);
    return response.status === 404 ? null : response;
}
