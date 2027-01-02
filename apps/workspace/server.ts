import { escapeHtml } from "@runwield/browser-review/server/astro-renderer";
import { hasWorkspaceToken, withWorkspaceCwdHeader } from "@runwield/browser-review/server/request";
import { parseProjectId } from "@runwield/projects";
import type { OwnerCoordinationStore } from "@runwield/owner-coordination";
import type { WorkspaceApiState } from "./routes/api/handlers.ts";
import type { OwnerRouteContext, OwnerSessionState, OwnerStoreState, ProjectParams } from "./routes/owner-api.ts";

import { ownerPlanContinuationApi } from "./routes/owner-plan-continuation.ts";
import { serveHttp } from "@runwield/resources/http-server";
import { env } from "node:process";
import { join } from "node:path";
import { pathToFileURL as toFileUrl } from "node:url";
import { RUNWIELD_ROOT } from "@runwield/resources/runtime-root";
import { getCwd } from "@runwield/resources/home";
import {
    boardApi,
    lifecycleActionApi,
    planBodyApi,
    planDetailApi,
    plansApi,
    workspaceApi,
} from "./routes/api/handlers.ts";
import { withAccessLogger } from "./server-access-logger.ts";
import { reviewImageApi, reviewImageUploadApi } from "@runwield/browser-review/routes/api/review-image-handlers";
import {
    reviewFileContentApi,
    reviewSnapshotFileApi,
    reviewSnapshotImageApi,
    reviewLocalConfigApi,
    reviewOpenInAppsApi,
} from "@runwield/browser-review/routes/api/review-file-handlers";
import {
    devicesApi,
    ownerDashboardApi,
    ownerDashboardStreamApi,
    ownerErrorJson,
    ownerProjectBoardApi,
    ownerProjectFileContentApi,
    ownerProjectPlanActionApi,
    ownerProjectPlanDetailApi,
    ownerProjectPlanDocumentApi,
    ownerProjectPlanPrototypeApi,
    ownerProjectSessionPrototypeApi,
    ownerProjectPlanProgressApi,
    ownerSidebarApi,
    ownerUsageApi,
    ownerUsageSettingsApi,
    ownerUsageSettingsMutationApi,
    ownerWorkspaceSearchApi,
    ownerWorkspaceSearchRefreshApi,
    pairingClaimApi,
    pairingRequestApi,
    pairingStatusApi,
    projectActionApi,
    projectsApi,
    registerProjectApi,
    revokeDeviceApi,
} from "./routes/owner-api.ts";
import {
    authenticateOwnerRequest,
    authorizeOwnerUpgradeRequest,
    isOwnerUpgradeRequest,
    renewDeviceCookies,
} from "./server/owner-auth.ts";
import { createWorkspaceSessionContinuationService } from "./server/session-continuation.ts";
import {
    ownerNotificationsStreamApi,
    ownerProjectCommandMetricsApi,
    ownerProjectSessionsApi,
    ownerSessionArchiveApi,
    ownerSessionAttachApi,
    ownerSessionConfigureApi,
    ownerSessionContinuationStartApi,
    ownerSessionCreateApi,
    ownerSessionInteractionAnswerApi,
    ownerSessionLiveApi,
    ownerSessionOperationCancelApi,
    ownerSessionOperationStatusApi,
    ownerSessionOperationStreamApi,
    ownerSessionOptionsApi,
    ownerSessionPlanReviewApi,
    ownerSessionPlanWorkflowApi,
    ownerSessionSteerApi,
    ownerSessionTimelineApi,
    ownerSessionUnarchiveApi,
} from "./routes/owner-session-api.ts";
import {
    assertOwnerHost,
    assertOwnerOrigin,
    isStateChangingRequest,
    withOwnerSecurityHeaders,
} from "./server/owner-origin.ts";
import { requireOwnerProjectRoot, sessionBelongsToOwnerProject } from "./server/owner-projects.ts";
import { ownerProjectPlanSessionsApi } from "./server/owner-plan-sessions.ts";
import { createOwnerConnectionRegistry } from "./server/owner-connections.ts";
import {
    setAstroOwnerWorkspaceArtifactModules,
    setAstroOwnerWorkspaceSessionContinuation,
    setAstroOwnerWorkspaceStore,
} from "./server/astro-owner-data.ts";
import { isPublicWorkspaceAsset } from "@runwield/browser-review/server/public-workspace-assets";
import { createWorkspaceRouter, decodeRouteSegment, jsonNotFound } from "@runwield/browser-review/server/router";
import { handleStaticRoute, registerStaticRoutes } from "@runwield/browser-review/server/static-assets";
import { loadAstroHandle, workspaceBuildUnavailable } from "@runwield/browser-review/server/astro-renderer";
import { createWorkspaceSearchService } from "./server/workspace-search.ts";
import { createRemoteWorkspaceApp, type RemoteWorkspaceAppOptions } from "../plan-server/server.ts";

export { createRemoteWorkspaceApp };
export type { RemoteWorkspaceApp, RemoteWorkspaceAppOptions } from "../plan-server/server.ts";

/**
 * Programmatic Workspace server composition.
 *
 * Local Workspace serving is RunWield-owned: token checks, cwd state,
 * static/theme routes, and JSON APIs stay in this wrapper while page SSR can
 * delegate to the compiled Astro server adapter output when it is available.
 */

const WORKSPACE_PLAN_ADAPTER_URL_KEY = Symbol.for("runwield.workspace.plan-adapter-url");

(globalThis as typeof globalThis & WorkspacePlanAdapterRuntime)[WORKSPACE_PLAN_ADAPTER_URL_KEY] = toFileUrl(
    join(RUNWIELD_ROOT, "apps", "workspace", "server", "plan-adapter.ts"),
).href;

interface WorkspacePlanAdapterRuntime {
    [WORKSPACE_PLAN_ADAPTER_URL_KEY]?: string;
}

interface SessionPageParams extends ProjectParams {
    runwieldSessionId: string;
}

type OwnerProjectPageContext = OwnerRouteContext<OwnerStoreState, ProjectParams>;
type OwnerSessionPageContext = OwnerRouteContext<OwnerStoreState, SessionPageParams>;

interface OwnerHtmlResponseOptions {
    status?: number;
    surfaceTitle?: string;
}

interface AssertWorkspaceServerTransportPolicyOptions {
    mode?: string;
    host: string;
    port: number;
    publicOrigin?: string;
    trustTlsTerminator?: boolean;
}

interface StartWorkspaceServerOptions {
    mode?: "local" | "remote" | "owner";
    cwd?: string;
    host: string;
    port: number;
    token?: string;
    signal?: AbortSignal;
    dbPath?: string;
    maxRequestBytes?: number;
    retentionDays?: number;
    publicOrigin?: string;
    trustTlsTerminator?: boolean;
    store?: OwnerCoordinationStore;
}

export interface OwnerWorkspaceAppOptions {
    mode: "owner";
    publicOrigin: string;
    store: OwnerCoordinationStore;
}

export interface LocalWorkspaceAppOptions {
    mode?: "local";
    cwd: string;
    token: string;
    skipTokenCheck?: boolean;
}

export function createWorkspaceApp(
    options: LocalWorkspaceAppOptions | OwnerWorkspaceAppOptions | RemoteWorkspaceAppOptions,
) {
    if (options.mode === "remote") return createRemoteWorkspaceApp(options);
    if (options.mode === "owner") return createOwnerWorkspaceApp(options);
    return createLocalWorkspaceApp(options);
}

export function createOwnerWorkspaceApp(options: OwnerWorkspaceAppOptions) {
    const app = createWorkspaceRouter<OwnerWorkspaceRouterState>();
    const store = options.store;
    setAstroOwnerWorkspaceStore(store);
    const connections = createOwnerConnectionRegistry();
    const sessionContinuation = createWorkspaceSessionContinuationService({ store });
    const workspaceSearch = createWorkspaceSearchService({ store });
    setAstroOwnerWorkspaceSessionContinuation(sessionContinuation);
    const pairingRateLimit = createInProcessRateLimit({ limit: 4, windowMs: 60_000 });
    registerStaticRoutes(app);
    app.use(async (ctx) => {
        try {
            assertOwnerHost(ctx.req, { publicOrigin: options.publicOrigin });
            if (isStateChangingRequest(ctx.req)) assertOwnerOrigin(ctx.req, { publicOrigin: options.publicOrigin });
            ctx.state.store = store;
            ctx.state.publicOrigin = options.publicOrigin;
            ctx.state.ownerConnections = connections;
            ctx.state.sessionContinuation = sessionContinuation;
            ctx.state.workspaceSearch = workspaceSearch;
            ctx.state.pairingRateLimit = pairingRateLimit;
            ctx.state.bootstrapProofCookieHeader = (proof) =>
                `rw_pairing_proof=${encodeURIComponent(proof)}; Max-Age=300; Path=/; SameSite=Strict${
                    options.publicOrigin.startsWith("https:") ? "; Secure" : ""
                }; HttpOnly`;
            const path = ctx.url.pathname;
            const reviewWidget = ctx.req.method === "GET" && path.startsWith("/api/review/widgets/");
            if (reviewWidget) {
                const asset = await sessionContinuation.handleCodeReviewWidgetAsset(ctx.req, ctx.url);
                if (asset) return withOwnerSecurityHeaders(asset, "guide-widget");
            }
            if (isOwnerUpgradeRequest(ctx.req)) {
                ctx.state.ownerDevice = authorizeOwnerUpgradeRequest(ctx.req, ctx.state);
                return withOwnerSecurityHeaders(await ctx.next());
            }
            const pairingPath = path === "/pair" || path.startsWith("/api/owner/pairing");
            const publicAssetPath = isPublicWorkspaceAsset(path);
            if (path === "/pair" && ctx.req.method === "GET") {
                const device = authenticateOwnerRequest(ctx.req, ctx.state);
                if (device) {
                    return withOwnerSecurityHeaders(
                        renewDeviceCookies(ctx.req, redirectResponse("/"), ctx.state, device.deviceId),
                    );
                }
            }
            if (!pairingPath && !publicAssetPath) {
                const ownerDevice = authenticateOwnerRequest(ctx.req, ctx.state);
                if (!ownerDevice) {
                    if (path.startsWith("/api/")) {
                        return ownerJsonResponse({ error: "Owner Workspace device pairing required." }, 401);
                    }
                    return redirectResponse("/pair");
                }
                ctx.state.ownerDevice = ownerDevice;
            }
            const projectRoute = /^\/(?:api\/owner\/)?projects\/([^/]+)(?:\/|$)/.exec(path);
            const settingsRoute = /^\/projects\/[^/]+\/settings$/.test(path);
            const projectId = projectRoute && parseProjectId(decodeRouteSegment(projectRoute[1]));
            if (projectRoute && !projectId && !settingsRoute) {
                return path.startsWith("/api/")
                    ? ownerJsonResponse({ error: "Project not found." }, 404)
                    : withOwnerSecurityHeaders(
                          ownerHtmlResponse(
                              "Project not found",
                              '<section class="error-panel"><h2>Project not found</h2><p>The requested Project is not registered.</p></section>',
                              { status: 404 },
                          ),
                      );
            }
            let response = await ctx.next();
            if (
                ctx.state.ownerDevice &&
                !reviewWidget &&
                ctx.req.method === "GET" &&
                response.headers.get("content-type")?.includes("text/html")
            ) {
                response = renewDeviceCookies(ctx.req, response, ctx.state, ctx.state.ownerDevice.deviceId);
            }
            // Only the semantic worker may compile WASM. The review page keeps the normal script policy.
            const semanticWorker = response.ok && /^\/_astro\/semDiffWorker-[\w-]+\.js$/.test(path);
            const reviewImagePolicy =
                path === "/api/review-image" ? response.headers.get("content-security-policy") : null;
            const codeReviewPage = /^\/projects\/[^/]+\/sessions\/[^/]+\/review\/code$/.test(path);
            response = withOwnerSecurityHeaders(
                response,
                semanticWorker
                    ? "semantic-worker"
                    : codeReviewPage
                      ? "code-review"
                      : reviewWidget
                        ? "guide-widget"
                        : undefined,
            );
            if (reviewImagePolicy) response.headers.set("content-security-policy", reviewImagePolicy);
            // File-content requests need the live review context, but never send it to another origin.
            if (codeReviewPage) response.headers.set("referrer-policy", "same-origin");
            return response;
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            if (ctx.url.pathname.startsWith("/api/")) return ownerJsonResponse({ error: message }, 403);
            return ownerHtmlResponse(
                "RunWield Workspace",
                `<section class=\"error-panel\"><h2>Workspace request blocked</h2><p>${escapeHtml(
                    message,
                )}</p></section>`,
                { status: 403 },
            );
        }
    });
    app.get("/api/owner/notifications/stream", ownerNotificationsStreamApi);
    app.get("/", async (ctx) => {
        const headers = new Headers(ctx.req.headers);
        headers.set("x-runwield-owner-dashboard", "true");
        return await renderRequiredOwnerAstroPage({ ...ctx, req: new Request(ctx.req, { headers }) });
    });
    app.get("/pair", renderRequiredOwnerAstroPage);
    app.get("/devices", renderRequiredOwnerAstroPage);
    app.get("/usage", renderRequiredOwnerAstroPage);
    app.get("/usage/settings", renderRequiredOwnerAstroPage);
    app.get("/search", renderRequiredOwnerAstroPage);
    app.get("/projects", renderRequiredOwnerAstroPage);
    app.get("/projects/:projectId/plans", renderRequiredOwnerAstroPage);
    app.get("/projects/:projectId/plans/closed", renderRequiredOwnerAstroPage);
    app.get("/projects/:projectId/plans/on-hold", renderRequiredOwnerAstroPage);
    app.get("/projects/:projectId/plans/:planId", renderRequiredOwnerAstroPage);
    // Settings manages the registration, including missing roots and inactive Projects.
    app.get("/projects/:projectId/settings", renderRequiredOwnerAstroPage);
    app.get("/projects/:projectId/artifacts/:artifactType/:sourceId", renderOwnerProjectArtifactPage);
    app.get("/projects/:projectId/sessions", renderOwnerProjectSessionsPage);
    app.get("/projects/:projectId/sessions/new", renderOwnerProjectSessionNewPage);
    app.get("/projects/:projectId/sessions/:runwieldSessionId/review/code", renderRequiredOwnerAstroPage);
    app.get("/projects/:projectId/sessions/:runwieldSessionId", renderOwnerProjectSessionDetailPage);
    app.get(
        "/projects/:projectId/sessions/:runwieldSessionId/artifacts/:artifactId",
        renderOwnerProjectSessionDetailPage,
    );
    app.post("/api/owner/pairing/request", pairingRequestApi);
    app.get("/api/owner/pairing/status", pairingStatusApi);
    app.post("/api/owner/pairing/claim", pairingClaimApi);
    app.get("/api/owner/projects", projectsApi);
    app.get("/api/owner/dashboard", ownerDashboardApi);
    app.get("/api/owner/usage", ownerUsageApi);
    app.get("/api/owner/usage/settings", ownerUsageSettingsApi);
    app.post("/api/owner/usage/settings/:action", ownerUsageSettingsMutationApi);
    app.post("/api/owner/usage/clear", ownerUsageSettingsMutationApi);
    app.get("/api/owner/dashboard/stream", ownerDashboardStreamApi);
    app.get("/api/owner/sidebar", ownerSidebarApi);
    app.get("/api/owner/search", ownerWorkspaceSearchApi);
    app.post("/api/owner/search/refresh", ownerWorkspaceSearchRefreshApi);
    app.post("/api/owner/projects", registerProjectApi);
    app.post("/api/owner/projects/:projectId/action", projectActionApi);
    app.get("/api/owner/projects/:projectId/plans", ownerProjectBoardApi);
    app.get("/api/owner/projects/:projectId/plans/:planId/documents/:document", ownerProjectPlanDocumentApi);
    app.post("/api/owner/projects/:projectId/plans/:planId/documents/:document", ownerProjectPlanDocumentApi);
    app.get(
        "/api/owner/projects/:projectId/plans/:planId/prototypes/:prototypeId/:revisionId",
        ownerProjectPlanPrototypeApi,
    );
    app.get(
        "/api/owner/projects/:projectId/sessions/:runwieldSessionId/prototypes/:prototypeId/:revisionId",
        ownerProjectSessionPrototypeApi,
    );
    app.get("/api/owner/projects/:projectId/plans/view/:view", ownerProjectBoardApi);
    app.get("/api/owner/projects/:projectId/plans/:planId/progress", ownerProjectPlanProgressApi);
    app.get("/api/owner/projects/:projectId/plans/:planId/sessions", ownerProjectPlanSessionsApi);
    app.get("/api/owner/projects/:projectId/plans/:planId", ownerProjectPlanDetailApi);
    app.get("/api/owner/projects/:projectId/files/content", ownerProjectFileContentApi);
    app.get("/api/file-content", ownerInSituReviewFileContent);
    app.get("/api/agents/capabilities", ownerCodeReviewGuide);
    app.get("/api/agents/jobs", ownerCodeReviewGuide);
    app.post("/api/agents/jobs", ownerCodeReviewGuide);
    app.get("/api/guide/:jobId", ownerCodeReviewGuide);
    app.get("/api/review/widgets/:widgetId/:asset", ownerCodeReviewGuide);
    app.get("/api/review-image", ownerInSituReviewFileContent);
    app.get("/api/review-image-sizes", ownerInSituReviewFileContent);
    app.get("/api/open-in/apps", () => reviewOpenInAppsApi());
    app.post("/api/config", () => reviewLocalConfigApi());
    app.post("/api/upload", (ctx) => reviewImageUploadApi(ctx.req));
    app.get("/api/image", async (ctx) => {
        const projectId = ownerReviewProjectId(ctx.req);
        if (!projectId) return ownerErrorJson(new Error("Review Project context is missing."), 400);
        try {
            const root = requireOwnerProjectRoot(ctx.state.store, projectId);
            return await reviewImageApi(ctx.req, { cwd: root });
        } catch (error) {
            return ownerErrorJson(error, 404);
        }
    });
    app.post("/api/owner/projects/:projectId/plans/:planId/actions", ownerProjectPlanActionApi);
    app.post("/api/owner/projects/:projectId/plans/:planId/workflow", ownerPlanContinuationApi);
    app.get("/api/owner/projects/:projectId/session-options", ownerSessionOptionsApi);
    app.get("/api/owner/projects/:projectId/sessions", ownerProjectSessionsApi);
    app.post("/api/owner/projects/:projectId/sessions", ownerSessionCreateApi);
    app.post("/api/owner/projects/:projectId/sessions/:runwieldSessionId/archive", ownerSessionArchiveApi);
    app.post("/api/owner/projects/:projectId/sessions/:runwieldSessionId/unarchive", ownerSessionUnarchiveApi);
    app.get("/api/owner/projects/:projectId/sessions/:runwieldSessionId/timeline", ownerSessionTimelineApi);
    app.get("/api/owner/projects/:projectId/sessions/:runwieldSessionId/live", ownerSessionLiveApi);
    app.post("/api/owner/projects/:projectId/sessions/:runwieldSessionId/live/attach", ownerSessionAttachApi);
    app.post("/api/owner/projects/:projectId/sessions/:runwieldSessionId/continue", ownerSessionContinuationStartApi);
    app.post("/api/owner/projects/:projectId/sessions/:runwieldSessionId/plan-review", ownerSessionPlanReviewApi);
    app.post("/api/owner/projects/:projectId/sessions/:runwieldSessionId/plan-workflow", ownerSessionPlanWorkflowApi);
    app.post("/api/owner/projects/:projectId/sessions/:runwieldSessionId/configure", ownerSessionConfigureApi);
    app.post(
        "/api/owner/projects/:projectId/session-operations/:operationId/interactions/:interactionId/answer",
        ownerSessionInteractionAnswerApi,
    );
    app.post("/api/owner/projects/:projectId/session-operations/:operationId/steer", ownerSessionSteerApi);
    app.post("/api/owner/projects/:projectId/command-metrics", ownerProjectCommandMetricsApi);
    app.post("/api/owner/session-operations/:operationId/cancel", ownerSessionOperationCancelApi);
    app.get("/api/owner/session-operations/:operationId/stream", ownerSessionOperationStreamApi);
    app.get("/api/owner/session-operations/:operationId", ownerSessionOperationStatusApi);
    app.get("/api/owner/devices", devicesApi);
    app.post("/api/owner/devices/:deviceId/revoke", revokeDeviceApi);
    app.notFound((ctx) => {
        if (ctx.url.pathname.startsWith("/api/owner/")) {
            return ownerErrorJson(new Error("Owner API route not found."), 404);
        }
        return ownerHtmlResponse("Not found", `<section class=\"error-panel\"><h2>Not found</h2></section>`, {
            status: 404,
        });
    });
    let closePromise: Promise<void> | undefined;
    const close = () => {
        closePromise ||= Promise.resolve(workspaceSearch.close()).finally(() => {
            connections.closeAll();
            return sessionContinuation.close();
        });
        return closePromise;
    };
    return Object.assign(app, {
        store,
        ownerConnections: connections,
        sessionContinuation,
        workspaceSearch,
        close,
    });
}

function createLocalWorkspaceApp({ cwd, token, skipTokenCheck = false }: LocalWorkspaceAppOptions) {
    return {
        handler() {
            return async (request: Request) => {
                const url = new URL(request.url);
                if (isPublicWorkspaceAsset(url.pathname)) return await handleStaticRoute(url.pathname);
                if (!skipTokenCheck && !hasWorkspaceToken(request, token)) {
                    return new Response("Workspace token required.", { status: 401 });
                }
                return await handleLocalWorkspaceRequest(request, { cwd });
            };
        },
    };
}

async function handleLocalWorkspaceRequest(request: Request, state: WorkspaceApiState) {
    const url = new URL(request.url);
    const pathname = url.pathname;
    const apiResponse = await handleLocalApiRequest(request, state, pathname);
    if (apiResponse) return apiResponse;

    if (isAstroPageRoute(pathname)) {
        const astroResponse = await renderAstroPage(request, state.cwd);
        if (astroResponse) return astroResponse;
        return workspaceBuildUnavailable();
    }

    return new Response("Not found", { status: 404 });
}

function isAstroPageRoute(pathname: string) {
    return pathname === "/" || pathname === "/closed" || pathname === "/on-hold" || pathname.startsWith("/plans/");
}

async function handleLocalApiRequest(request: Request, state: WorkspaceApiState, pathname: string) {
    if (request.method === "GET" && pathname === "/api/workspace") return await workspaceApi(ctx(request, state));
    if (request.method === "GET" && pathname === "/api/plans") return await plansApi(ctx(request, state));
    if (request.method === "GET" && pathname === "/api/board") return await boardApi(ctx(request, state));

    const planDetailMatch = /^\/api\/plans\/([^/]+)$/.exec(pathname);
    if (request.method === "GET" && planDetailMatch) {
        return await planDetailApi(ctx(request, state, { planId: decodeURIComponent(planDetailMatch[1]) }));
    }

    const lifecycleMatch = /^\/api\/plans\/([^/]+)\/lifecycle-action$/.exec(pathname);
    if (request.method === "POST" && lifecycleMatch) {
        return await lifecycleActionApi(ctx(request, state, { planId: decodeURIComponent(lifecycleMatch[1]) }));
    }

    const bodyMatch = /^\/api\/plans\/([^/]+)\/body$/.exec(pathname);
    if (request.method === "POST" && bodyMatch) {
        return await planBodyApi(ctx(request, state, { planId: decodeURIComponent(bodyMatch[1]) }));
    }

    if (pathname.startsWith("/api/")) return jsonNotFound();
    return null;
}

function ctx<State extends WorkspaceApiState>(req: Request, state: State, params: Record<string, string> = {}) {
    return { req, request: req, url: new URL(req.url), state, params };
}

let astroAdapterModulesBound = false;

async function loadLocalAstroHandle() {
    const handle = await loadAstroHandle();
    if (handle && !astroAdapterModulesBound) {
        // The renderer consumes the running Core's adapter and its request-local authority.
        Reflect.set(
            globalThis,
            Symbol.for("runwield.workspace.plan-adapter-module"),
            import("./server/plan-adapter.ts"),
        );
        setAstroOwnerWorkspaceArtifactModules({
            project: import("./server/project-artifacts.ts"),
            session: import("@runwield/session-runtime/read-session-artifact"),
        });
        astroAdapterModulesBound = true;
    }
    return handle;
}

async function renderAstroPage(request: Request, cwd: string) {
    const handle = await loadLocalAstroHandle();
    if (!handle) return null;
    const response = await handle(withWorkspaceCwdHeader(request, cwd));
    return response.status === 404 ? null : response;
}

function ownerJsonResponse<Body>(body: Body, status: number = 200) {
    const response = new Response(JSON.stringify(body), {
        status,
        headers: { "content-type": "application/json; charset=utf-8" },
    });
    return withOwnerSecurityHeaders(response);
}

function redirectResponse(location: string) {
    return withOwnerSecurityHeaders(new Response(null, { status: 302, headers: { location } }));
}

function ownerHtmlResponse(title: string, body: string, options: OwnerHtmlResponseOptions = {}) {
    const status = options.status ?? 200;
    const headerTitle = options.surfaceTitle
        ? `<strong class="workspace-main-session-name" data-workspace-surface-title>${escapeHtml(
              options.surfaceTitle,
          )}</strong>`
        : `<a class="brand workspace-main-brand" href="/" aria-label="RunWield Workspace home"><img class="brand-logo" src="/brand/logo.svg" alt="" aria-hidden="true"><span>RunWield Workspace</span></a>`;
    const headerClass = options.surfaceTitle
        ? "workspace-main-header workspace-main-surface-header"
        : "workspace-main-header";
    const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${escapeHtml(
        title,
    )}</title><link rel="icon" href="/brand/logo.svg" type="image/svg+xml"><link rel="stylesheet" href="/tokens.css"><link rel="stylesheet" href="/components.css"><link rel="stylesheet" href="/workspace.css"><link rel="stylesheet" href="/theme.css"></head><body class="theme-runwield"><div class="workspace-shell workspace-shell-with-sidebar owner-workspace-shell"><aside class="workspace-sidebar" data-workspace-sidebar aria-label="Workspace navigation"><p class="workspace-sidebar-empty"><span class="rw-thinking-dots" role="status"><span class="rw-thinking-glyph" aria-hidden="true"></span>Loading Workspace</span></p></aside><div class="workspace-main-shell"><header class="${headerClass}"><div class="workspace-main-header-left" data-workspace-main-header-left>${headerTitle}</div></header><main>${body}</main></div></div><script type="module" src="/workspace-shell.js"></script></body></html>`;
    return withOwnerSecurityHeaders(
        new Response(html, { status, headers: { "content-type": "text/html; charset=utf-8" } }),
    );
}

interface RateLimitOptions {
    limit: number;
    windowMs: number;
}

interface RateLimitBucket {
    count: number;
    resetAt: number;
}

function createInProcessRateLimit({ limit, windowMs }: RateLimitOptions) {
    const buckets = new Map<string, RateLimitBucket>();
    return {
        check(request: Request) {
            const now = Date.now();
            const url = new URL(request.url);
            const key = `${url.protocol}//${url.host}:${request.headers.get("user-agent") || "unknown"}`;
            const bucket = buckets.get(key) || { count: 0, resetAt: now + windowMs };
            if (bucket.resetAt <= now) {
                bucket.count = 0;
                bucket.resetAt = now + windowMs;
            }
            bucket.count += 1;
            buckets.set(key, bucket);
            if (bucket.count > limit) throw new Error("Too many pairing requests. Wait briefly before retrying.");
        },
    };
}

function ownerReviewProjectId(request: Request) {
    const referer = request.headers.get("referer");
    if (!referer) return "";
    try {
        const match = /^\/projects\/([^/]+)\//.exec(new URL(referer).pathname);
        return match ? decodeURIComponent(match[1]) : "";
    } catch {
        return "";
    }
}

function ownerCodeReviewContext(request: Request) {
    try {
        const url = new URL(request.headers.get("referer") || "");
        const match = /^\/projects\/([^/]+)\/sessions\/([^/]+)\/review\/code$/.exec(url.pathname);
        const operationId = url.searchParams.get("operation");
        const interactionId = url.searchParams.get("interaction");
        if (!match || !operationId || !interactionId) return null;
        return {
            projectId: decodeURIComponent(match[1]),
            runwieldSessionId: decodeURIComponent(match[2]),
            operationId,
            interactionId,
        };
    } catch {
        return null;
    }
}

async function ownerCodeReviewGuide(ctx: Pick<OwnerRouteContext<OwnerSessionState, never>, "req" | "state">) {
    const context = ownerCodeReviewContext(ctx.req);
    if (!context) return jsonNotFound();
    return (await ctx.state.sessionContinuation.handleLiveCodeReviewGuide(ctx.req, context)) ?? jsonNotFound();
}

async function ownerInSituReviewFileContent(ctx: Pick<OwnerRouteContext<OwnerSessionState, never>, "req" | "state">) {
    const projectId = ownerReviewProjectId(ctx.req);
    if (!projectId) return ownerErrorJson(new Error("Review Project context is missing."), 400);
    try {
        const root = requireOwnerProjectRoot(ctx.state.store, projectId);
        const context = ownerCodeReviewContext(ctx.req);
        const images = new URL(ctx.req.url).pathname.startsWith("/api/review-image");
        if (context) {
            if (context.projectId !== projectId)
                return ownerErrorJson(new Error("Review Project does not match."), 403);
            return await (images ? reviewSnapshotImageApi : reviewSnapshotFileApi)(
                ctx.req,
                await ctx.state.sessionContinuation.getLiveCodeReviewSource(context),
            );
        }
        if (images) return await reviewSnapshotImageApi(ctx.req);
        if (/\/review\/code(?:\?|$)/.test(ctx.req.headers.get("referer") ?? ""))
            return await reviewSnapshotFileApi(ctx.req);
        return await reviewFileContentApi(ctx.req, { cwd: root });
    } catch (error) {
        return ownerErrorJson(error, 404);
    }
}

/**
 * Owner pages have one production renderer. Unlike the optional local-page
 * bridge, a genuine Astro 404 must remain a 404 instead of looking like a
 * missing build.
 */
async function renderRequiredOwnerAstroPage(ctx: Pick<OwnerProjectPageContext, "req">, cwd: string = getCwd()) {
    const handle = await loadLocalAstroHandle();
    if (!handle) return workspaceBuildUnavailable();
    return await handle(withWorkspaceCwdHeader(ctx.req, cwd));
}

async function renderOwnerProjectArtifactPage(ctx: OwnerProjectPageContext) {
    const root = requireOwnerProjectRoot(ctx.state.store, ctx.params.projectId);
    return await renderRequiredOwnerAstroPage(ctx, root);
}

async function renderOwnerProjectSessionsPage(ctx: OwnerProjectPageContext) {
    const root = requireOwnerProjectRoot(ctx.state.store, ctx.params.projectId);
    const response = await renderAstroPage(ctx.req, root);
    if (response) return response;
    return ownerHtmlResponse(
        "Project Sessions",
        `<section class="page-header"><a class="detail-back-link" href="/">← Projects</a><h1>Project Sessions</h1><p>Build the Workspace frontend to enable the interactive phone Session list.</p></section><section class="owner-card empty-state"><h2>Workspace build unavailable</h2><p>Run <code>bun run workspace:build</code>, then reopen Sessions.</p></section>`,
        { status: 503 },
    );
}

async function renderOwnerProjectSessionNewPage(ctx: OwnerProjectPageContext) {
    const root = requireOwnerProjectRoot(ctx.state.store, ctx.params.projectId);
    const response = await renderAstroPage(ctx.req, root);
    if (response) return response;
    return ownerHtmlResponse(
        "New Project Session",
        `<section class="page-header"><a class="detail-back-link" href="/projects/${encodeURIComponent(
            ctx.params.projectId,
        )}/sessions">← Sessions</a><h1>New Session</h1></section><section class="owner-card empty-state"><h2>Workspace build unavailable</h2><p>Run <code>bun run workspace:build</code>, then reopen New Session.</p></section>`,
        { status: 503 },
    );
}

async function renderOwnerProjectSessionDetailPage(ctx: OwnerSessionPageContext) {
    const root = requireOwnerProjectRoot(ctx.state.store, ctx.params.projectId);
    const session = ctx.state.store.getSessionById(ctx.params.runwieldSessionId);
    if (!session || !sessionBelongsToOwnerProject(ctx.state.store, session, ctx.params.projectId)) {
        return ownerHtmlResponse(
            "Session not found",
            `<section class="error-panel"><h2>Session not found</h2><p>The requested Session is not cataloged under this Project.</p></section>`,
            { status: 404 },
        );
    }
    const response = await renderAstroPage(ctx.req, root);
    if (response) return response;
    return ownerHtmlResponse(
        "Project Session",
        `<section class="page-header"><a class="detail-back-link" href="/projects/${encodeURIComponent(
            ctx.params.projectId,
        )}/sessions">← Sessions</a><h1>Session Continuation</h1><p>Build the Workspace frontend to enable interactive Session continuation.</p></section><section class="owner-card empty-state"><h2>Workspace build unavailable</h2><p>Run <code>bun run workspace:build</code>, then reopen this Session.</p></section>`,
        { status: 503 },
    );
}

interface OwnerWorkspaceRouterState extends OwnerSessionState {
    publicOrigin: string;
    ownerConnections: ReturnType<typeof createOwnerConnectionRegistry>;
    workspaceSearch: ReturnType<typeof createWorkspaceSearchService>;
    pairingRateLimit: ReturnType<typeof createInProcessRateLimit>;
    bootstrapProofCookieHeader(proof: string): string;
    ownerDevice: NonNullable<ReturnType<typeof authenticateOwnerRequest>>;
}

function isLoopbackWorkspaceHost(host: string) {
    const value = String(host || "").toLowerCase();
    return value === "localhost" || value === "127.0.0.1" || value === "::1" || value === "[::1]";
}

function normalizeWorkspacePublicOrigin(origin: string) {
    const url = new URL(origin);
    if (url.pathname !== "/" || url.search || url.hash) {
        throw new Error("Owner Workspace public origin must be an origin only, with no path, query, or fragment.");
    }
    return url.origin;
}

function assertWorkspaceServerTransportPolicy(options: AssertWorkspaceServerTransportPolicyOptions) {
    if (options.mode !== "owner") return;
    const publicOrigin = normalizeWorkspacePublicOrigin(
        options.publicOrigin || `http://${options.host}:${options.port}`,
    );
    if (isLoopbackWorkspaceHost(options.host)) return;
    if (!options.trustTlsTerminator || !publicOrigin.startsWith("https://")) {
        throw new Error(
            "Non-loopback owner Workspace bind requires trustTlsTerminator: true and an https:// publicOrigin.",
        );
    }
}

export function startWorkspaceServer(options: StartWorkspaceServerOptions) {
    assertWorkspaceServerTransportPolicy(options);
    if (options.mode === "owner" && !options.store) {
        throw new Error("Owner Workspace requires an open owner-coordination store.");
    }
    const ownerPublicOrigin =
        options.mode === "owner"
            ? normalizeWorkspacePublicOrigin(options.publicOrigin || `http://${options.host}:${options.port}`)
            : "";
    const app =
        options.mode === "remote"
            ? createRemoteWorkspaceApp({
                  mode: "remote",
                  dbPath: options.dbPath,
                  maxRequestBytes: options.maxRequestBytes,
                  retentionDays: options.retentionDays,
              })
            : options.mode === "owner"
              ? createOwnerWorkspaceApp({
                    mode: "owner",
                    store: options.store!,
                    publicOrigin: ownerPublicOrigin,
                })
              : createLocalWorkspaceApp({
                    cwd: options.cwd ?? getCwd(),
                    token: options.token ?? "",
                });
    const server = serveHttp(
        {
            hostname: options.host,
            port: options.port,
            signal: options.signal,
            automaticCompression: true,
        },
        withAccessLogger(app.handler(), {
            mode:
                env.RUNWIELD_LOG_MODE?.toLowerCase() === "prod" || env.RUNWIELD_LOG_MODE?.toLowerCase() === "production"
                    ? "prod"
                    : "dev",
        }),
    );
    if (options.mode !== "owner") return server;
    const owner = app as ReturnType<typeof createOwnerWorkspaceApp>;
    owner.sessionContinuation.recoverPendingWorkspacePlanReviews();
    const finished = server.finished.finally(() => owner.close());
    return new Proxy(server, {
        get(target, property) {
            if (property === "finished") return finished;
            if (property === "shutdown") {
                return async () => {
                    await target.shutdown();
                    await owner.close();
                };
            }
            const value = Reflect.get(target, property, target);
            return typeof value === "function" ? value.bind(target) : value;
        },
    });
}
