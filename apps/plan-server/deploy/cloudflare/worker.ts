import { createWorkspaceRouter, jsonNotFound } from "@runwield/browser-review/server/router";
import { registerRemoteApiRoutes, type RemoteApiState } from "../../routes/remote-api.ts";
import { createRemoteWorkspaceAdapter, SYSTEM_REMOTE_WORKSPACE_CLOCK } from "../../server/remote-adapter.ts";
import { parseMaxRequestBytes, parseRetentionDays } from "../../server/remote-config.ts";
import { openDurableObjectRemoteDatabase, type CloudflareDurableObjectStorage } from "./do-sqlite.ts";

interface RemoteConfigEnv {
    RUNWIELD_REMOTE_MAX_REQUEST_BYTES?: string;
    RUNWIELD_REMOTE_RETENTION_DAYS?: string;
}

interface RequestFetcher {
    fetch(request: Request): Promise<Response>;
}

interface PlanServerBindings {
    PLAN_SERVER_DO: { getByName(name: string): RequestFetcher };
    ASSETS: RequestFetcher;
}

interface PlanServerStorage extends CloudflareDurableObjectStorage {
    setAlarm(time: number): Promise<void>;
    deleteAlarm(): Promise<void>;
}

interface PlanServerState {
    blockConcurrencyWhile<T>(callback: () => Promise<T>): Promise<T>;
    storage: PlanServerStorage;
}

export class PlanServerDurableObject {
    readonly #storage: PlanServerStorage;
    readonly #retentionDays: number | undefined;
    readonly #ready: Promise<ReturnType<typeof createRemoteWorkspaceAdapter>>;
    readonly #handle: (request: Request) => Promise<Response>;

    constructor(state: PlanServerState, env: RemoteConfigEnv) {
        this.#storage = state.storage;
        this.#retentionDays = parseRetentionDays(env.RUNWIELD_REMOTE_RETENTION_DAYS);
        const maxRequestBytes = parseMaxRequestBytes(env.RUNWIELD_REMOTE_MAX_REQUEST_BYTES);
        this.#ready = state.blockConcurrencyWhile(async () => {
            const adapter = createRemoteWorkspaceAdapter({
                database: openDurableObjectRemoteDatabase(state.storage),
                retention: { days: this.#retentionDays },
                clock: SYSTEM_REMOTE_WORKSPACE_CLOCK,
            });
            adapter.reconcileRetentionPolicy();
            adapter.cleanupExpiredSharedSpaces();
            await this.#scheduleExpiry(adapter);
            return adapter;
        });
        const app = createWorkspaceRouter<RemoteApiState>();
        app.use(async (ctx) => {
            ctx.state.collaboration = await this.#ready;
            ctx.state.maxRequestBytes = maxRequestBytes;
            return ctx.next();
        });
        registerRemoteApiRoutes(app);
        app.get("/healthz", () => remoteJson({ ok: true, mode: "remote" }));
        app.get("/readyz", (ctx) => {
            try {
                return remoteJson(ctx.state.collaboration.ready());
            } catch {
                return remoteJson({ ok: false, mode: "remote" }, 503);
            }
        });
        this.#handle = app.handler();
    }

    async fetch(request: Request): Promise<Response> {
        const response = await this.#handle(request);
        // A replay can remove an expired space and return 410 instead of 2xx.
        if (this.#retentionDays && request.method === "POST" && (response.ok || response.status === 410)) {
            await this.#scheduleExpiry(await this.#ready);
        }
        return response;
    }

    async alarm(): Promise<void> {
        const adapter = await this.#ready;
        adapter.cleanupExpiredSharedSpaces();
        await this.#scheduleExpiry(adapter);
    }

    async #scheduleExpiry(adapter: ReturnType<typeof createRemoteWorkspaceAdapter>): Promise<void> {
        if (this.#retentionDays) {
            const next = adapter.database.handle
                .prepare("SELECT MIN(expires_at) AS next_expiry FROM shared_spaces WHERE expires_at IS NOT NULL")
                .get()?.next_expiry;
            if (typeof next === "string") {
                await this.#storage.setAlarm(Math.max(Date.now() + 1000, Date.parse(next)));
                return;
            }
        }
        await this.#storage.deleteAlarm();
    }
}

function remoteJson<Body>(body: Body, status = 200): Response {
    return Response.json(body, { status, headers: { "cache-control": "no-store" } });
}

export default {
    async fetch(request: Request, env: PlanServerBindings): Promise<Response> {
        const { pathname } = new URL(request.url);
        if (pathname.startsWith("/api/") || pathname === "/healthz" || pathname === "/readyz") {
            return env.PLAN_SERVER_DO.getByName("default").fetch(request);
        }
        if (request.method === "GET" && /^\/p\/[^/]+$/.test(pathname)) {
            const asset = await env.ASSETS.fetch(new Request(new URL("/review.html", request.url), { method: "GET" }));
            const response = new Response(asset.body, asset);
            response.headers.set("X-Content-Type-Options", "nosniff");
            response.headers.set("Referrer-Policy", "no-referrer");
            response.headers.set("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
            return response;
        }
        return jsonNotFound();
    },
};
