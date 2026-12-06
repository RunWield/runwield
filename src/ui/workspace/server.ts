import { ProjectStorePreconditionError } from "@runwield/plans/store-errors";
import { checkoutPlanDocuments } from "@runwield/plans/checkout-plan-documents";
import { workRecords } from "@runwield/plans/work-records";
import { parseProjectId } from "@runwield/projects";
import type { WorkRecordMnemotecaPort } from "@runwield/plans/work-record-mnemoteca";
import type { OwnerCoordinationStore } from "../../shared/owner-coordination/index.ts";
import type {
    ReviewConversation,
    ReviewServerOutput,
    RuntimeInteractionRequest,
} from "@runwield/session-runtime/interactions";
import type { WorkspaceApiState, WorkspaceLifecycleApiState } from "./routes/api/handlers.ts";
import type { ReviewPayload, ReviewRequestState } from "./routes/api/review-handlers.ts";
import type { ReviewAgentPayload } from "./routes/api/review-agent-handlers.ts";
import type { CodeReviewStatus } from "../review/review-launcher.ts";
import type { OwnerRouteContext, OwnerSessionState, OwnerStoreState, ProjectParams } from "./routes/owner-api.ts";

import { checkoutPlanAccess } from "@runwield/plans/checkout-access";

import { ownerPlanContinuationApi } from "./routes/owner-plan-continuation.ts";
import { serveHttp } from "@runwield/resources/http-server";
import { env } from "node:process";
import { realpath } from "node:fs/promises";
import { readContainedTextFile } from "@runwield/resources/fs";
import { sessionArtifactKindLabel } from "../../shared/session/session-sidebar.ts";
import { basename, dirname, extname, join, relative, resolve } from "node:path";
import { pathToFileURL as toFileUrl } from "node:url";
import { isEpicArtifactPlanName } from "@runwield/plans/format";
import { RUNWIELD_SOURCE_ROOT } from "../../../runtime-root.ts";
import { getCwd, PLAN_UI_TOKEN_HEADER, PLAN_UI_TOKEN_QUERY } from "../../constants.ts";
import { getWorktreeReviewDiff } from "@runwield/project-runtime/git-snapshot";
import {
    boardApi,
    lifecycleActionApi,
    planBodyApi,
    planDetailApi,
    plansApi,
    workspaceApi,
} from "./routes/api/handlers.ts";
import {
    registerReviewDecisionPromise,
    resolveReviewDecision,
    reviewDecisionApi,
    reviewDenyApi,
    reviewExitApi,
    reviewFeedbackApi,
} from "./routes/api/review-handlers.ts";
import { escapeReviewPayloadJson } from "./server/review-payload-json.ts";
import { withAccessLogger } from "./server-access-logger.ts";
import { SYSTEM_WORK_RECORD_MNEMOTECA_PORT } from "@runwield/plans/work-record-mnemoteca";
import { reviewImageApi, reviewImageUploadApi } from "./routes/api/review-image-handlers.ts";
import {
    cleanupReviewAgentState,
    createReviewAgentState,
    reviewAgentApi,
    getGuideRunner,
} from "./routes/api/review-agent-handlers.ts";
import {
    resolveWorkspaceFile,
    reviewFileContentApi,
    reviewLocalConfigApi,
    reviewOpenInAppsApi,
} from "./routes/api/review-file-handlers.ts";
import { reviewWidgetApi } from "./routes/api/review-widget-handlers.ts";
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
    ownerSessionBootstrapApi,
    ownerSessionConfigureApi,
    ownerSessionContinuationStartApi,
    ownerSessionCreateApi,
    ownerSessionForceRecoverApi,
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
import { setAstroOwnerWorkspaceSessionContinuation, setAstroOwnerWorkspaceStore } from "./server/astro-owner-data.ts";
import { isPublicWorkspaceAsset } from "./server/public-workspace-assets.ts";
import { createWorkspaceRouter, decodeRouteSegment, jsonNotFound } from "./server/router.ts";
import { handleStaticRoute, registerStaticRoutes } from "./server/static-assets.ts";
import { loadAstroHandle, workspaceBuildUnavailable } from "./server/astro-renderer.ts";
import { reviewHost } from "./server/review-host.ts";
import { createWorkspaceSearchService } from "./server/workspace-search.ts";
import { createRemoteWorkspaceApp, type RemoteWorkspaceAppOptions } from "../../../apps/plan-server/server.ts";

export { createRemoteWorkspaceApp };
export type { RemoteWorkspaceApp, RemoteWorkspaceAppOptions } from "../../../apps/plan-server/server.ts";

/**
 * Programmatic Workspace server composition.
 *
 * Local Workspace serving is RunWield-owned: token checks, cwd state,
 * static/theme routes, and JSON APIs stay in this wrapper while page SSR can
 * delegate to the Astro Deno adapter output when it is available.
 */

const WORKSPACE_CWD_HEADER = "x-runwield-workspace-cwd";
const WORKSPACE_PLAN_ADAPTER_URL_KEY = Symbol.for("runwield.workspace.plan-adapter-url");

(globalThis as typeof globalThis & WorkspacePlanAdapterRuntime)[WORKSPACE_PLAN_ADAPTER_URL_KEY] = toFileUrl(
    join(RUNWIELD_SOURCE_ROOT, "ui", "workspace", "server", "plan-adapter.ts"),
).href;

interface WorkspacePlanAdapterRuntime {
    [WORKSPACE_PLAN_ADAPTER_URL_KEY]?: string;
}

interface SessionPageParams extends ProjectParams {
    runwieldSessionId: string;
}

type OwnerProjectPageContext = OwnerRouteContext<OwnerStoreState, ProjectParams>;
type OwnerSessionPageContext = OwnerRouteContext<OwnerStoreState, SessionPageParams>;

export interface WorkspaceQuestionPayload extends Partial<
    Pick<RuntimeInteractionRequest, "prompt" | "defaultValue" | "placeholder" | "allowEmpty" | "options">
> {
    mode?: string;
    action?: string;
    sessionId?: string;
    questionId?: string;
}

interface CreateSessionQuestionWorkspaceAppOptions {
    cwd: string;
    token: string;
    questionPayload: WorkspaceQuestionPayload;
    answerQuestion: (request: Request) => Promise<Response> | Response;
}

interface CurrentReviewPagePayloadOptions {
    refreshPlanPresentation: boolean;
    cwd: string;
    reviewPayload: WorkspaceReviewPayload;
    reviewType: "plan" | "code";
    token: string;
}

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

interface StartSessionQuestionWorkspaceServerOptions {
    cwd?: string;
    token: string;
    questionPayload: WorkspaceQuestionPayload;
    answerQuestion: (request: Request) => Promise<Response> | Response;
    host?: string;
    port?: number;
    signal?: AbortSignal;
}

export type WorkspaceApp = { handler: () => (request: Request) => Promise<Response> };
const REVIEW_PAYLOAD_HEADER = "x-runwield-review-payload";
const QUESTION_PAYLOAD_HEADER = "x-runwield-question-payload";

export type ReviewServerOutputListener = (output: ReviewServerOutput) => void;

export interface OwnerWorkspaceAppOptions {
    mode: "owner";
    publicOrigin: string;
    store: OwnerCoordinationStore;
}

export function hasWorkspaceToken(request: Request, expectedToken: string) {
    const url = new URL(request.url);
    return (
        url.searchParams.get(PLAN_UI_TOKEN_QUERY) === expectedToken ||
        request.headers.get(PLAN_UI_TOKEN_HEADER) === expectedToken
    );
}

export interface LocalWorkspaceAppOptions {
    mode?: "local";
    cwd: string;
    token: string;
    skipTokenCheck?: boolean;
    mnemotecaPort: WorkRecordMnemotecaPort;
}

export function createWorkspaceApp(
    options: LocalWorkspaceAppOptions | OwnerWorkspaceAppOptions | RemoteWorkspaceAppOptions,
) {
    if (options.mode === "remote") return createRemoteWorkspaceApp(options);
    if (options.mode === "owner") return createOwnerWorkspaceApp(options);
    return createLocalWorkspaceApp(options);
}

export function createOwnerWorkspaceApp(options: OwnerWorkspaceAppOptions) {
    const admissionRoot = checkoutPlanAccess.controllerRoot("") || undefined;
    const packageAccess = checkoutPlanAccess.captureReadContext({ preserveSelection: false });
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
            const responseRoot = projectRoute
                ? projectId
                    ? store.projects.get(projectId)?.currentRoot
                    : undefined
                : admissionRoot;
            // Handlers enforce availability; settings and recovery actions must work without a usable root.
            const registrationRoute = settingsRoute || /^\/api\/owner\/projects\/[^/]+\/action$/.test(path);
            let response = await packageAccess(registrationRoute ? undefined : responseRoot, () => ctx.next());
            if (
                ctx.state.ownerDevice &&
                ctx.req.method === "GET" &&
                response.headers.get("content-type")?.includes("text/html")
            ) {
                response = renewDeviceCookies(ctx.req, response, ctx.state, ctx.state.ownerDevice.deviceId);
            }
            response = withOwnerSecurityHeaders(response);
            // File-content requests need the live review context, but never send it to another origin.
            if (/^\/projects\/[^/]+\/sessions\/[^/]+\/review\/code$/.test(path)) {
                response.headers.set("referrer-policy", "same-origin");
            }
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
    app.get("/api/owner/projects/:projectId/plans/view/:view", ownerProjectBoardApi);
    app.get("/api/owner/projects/:projectId/plans/:planId/progress", ownerProjectPlanProgressApi);
    app.get("/api/owner/projects/:projectId/plans/:planId/sessions", ownerProjectPlanSessionsApi);
    app.get("/api/owner/projects/:projectId/plans/:planId", ownerProjectPlanDetailApi);
    app.get("/api/owner/projects/:projectId/files/content", ownerProjectFileContentApi);
    app.get("/api/file-content", ownerInSituReviewFileContent);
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
    app.post("/api/owner/projects/:projectId/sessions/:runwieldSessionId/bootstrap", ownerSessionBootstrapApi);
    app.post("/api/owner/projects/:projectId/sessions/:runwieldSessionId/continue", ownerSessionContinuationStartApi);
    app.post("/api/owner/projects/:projectId/sessions/:runwieldSessionId/plan-review", ownerSessionPlanReviewApi);
    app.post("/api/owner/projects/:projectId/sessions/:runwieldSessionId/plan-workflow", ownerSessionPlanWorkflowApi);
    app.post("/api/owner/projects/:projectId/sessions/:runwieldSessionId/configure", ownerSessionConfigureApi);
    app.post("/api/owner/projects/:projectId/sessions/:runwieldSessionId/force-recovery", ownerSessionForceRecoverApi);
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

function createLocalWorkspaceApp({ cwd, token, skipTokenCheck = false, mnemotecaPort }: LocalWorkspaceAppOptions) {
    const packageAccess = checkoutPlanAccess.captureReadContext({ preserveSelection: false });
    return {
        handler() {
            return async (request: Request) => {
                const url = new URL(request.url);
                if (isPublicWorkspaceAsset(url.pathname)) return await handleStaticRoute(url.pathname);
                if (!skipTokenCheck && !hasWorkspaceToken(request, token)) {
                    return new Response("Workspace token required.", { status: 401 });
                }
                return await packageAccess(cwd, () => handleLocalWorkspaceRequest(request, { cwd, mnemotecaPort }));
            };
        },
    };
}

export function createSessionQuestionWorkspaceApp({
    cwd,
    token,
    questionPayload,
    answerQuestion,
}: CreateSessionQuestionWorkspaceAppOptions) {
    return {
        handler() {
            return async (request: Request) => {
                const url = new URL(request.url);
                if (isPublicWorkspaceAsset(url.pathname)) return await handleStaticRoute(url.pathname);
                if (!hasWorkspaceToken(request, token)) {
                    return new Response("Question token required.", { status: 401 });
                }
                if (request.method === "POST" && url.pathname === "/api/session-question/answer") {
                    return await answerQuestion(request);
                }
                if (request.method === "GET" && url.pathname === "/session-question") {
                    const payload = {
                        ...questionPayload,
                        action: `/api/session-question/answer?${PLAN_UI_TOKEN_QUERY}=${encodeURIComponent(token)}`,
                    };
                    const astroResponse = await renderAstroQuestionPage(request, cwd, payload);
                    if (astroResponse) return astroResponse;
                    return workspaceBuildUnavailable();
                }
                return new Response("Not found", { status: 404 });
            };
        },
    };
}

export interface DocumentReadWorkspaceAppOptions {
    cwd: string;
    token: string;
}

/**
 * Passive, current-file reader. It owns no review decisions or lifecycle actions.
 */
export function createDocumentReadWorkspaceApp({ cwd, token }: DocumentReadWorkspaceAppOptions): WorkspaceApp {
    return {
        handler() {
            return async (request: Request) => {
                const url = new URL(request.url);
                if (isPublicWorkspaceAsset(url.pathname)) return await handleStaticRoute(url.pathname);
                const headers = { "cache-control": "no-store", "referrer-policy": "same-origin" };
                const imageRequest = request.method === "GET" && url.pathname === "/api/image";
                let authenticated = hasWorkspaceToken(request, token);
                if (imageRequest && !authenticated) {
                    try {
                        const referer = new URL(request.headers.get("referer") || "");
                        authenticated =
                            referer.origin === url.origin &&
                            referer.pathname === "/review/plan" &&
                            referer.searchParams.get(PLAN_UI_TOKEN_QUERY) === token;
                    } catch {
                        authenticated = false;
                    }
                }
                if (!authenticated) return new Response("Document token required.", { status: 401, headers });
                if (imageRequest) return await reviewImageApi(request, { cwd, projectOnly: true });
                if (request.method !== "GET" || url.pathname !== "/review/plan") {
                    return new Response("Not found", { status: 404, headers });
                }
                const path = url.searchParams.get("path") || "";
                try {
                    if (extname(path).toLowerCase() !== ".md") {
                        return new Response("Markdown document required.", { status: 400, headers });
                    }
                    const file = resolveWorkspaceFile(cwd, path);
                    if (!file || extname(file.absolutePath).toLowerCase() !== ".md") {
                        return new Response("Document not found.", { status: 404, headers });
                    }
                    const markdown = await readContainedTextFile(await realpath(cwd), file.absolutePath);
                    if (markdown === null) return new Response("Document not found.", { status: 404, headers });
                    const artifactKind = linkedDocumentKind(file.path);
                    let notices: string[] = [];
                    if (artifactKind === "work-record" && dirname(file.path) === "docs/work-records") {
                        try {
                            const record = workRecords.documents.parse(markdown, { relativePath: file.path });
                            notices = workRecords.views.notices(record);
                        } catch {
                            notices = ["WARNING: Work Record metadata could not be read."];
                        }
                    }
                    const payload = {
                        surface: "artifact-read",
                        launch: "linked",
                        mode: "workflow",
                        token,
                        markdown,
                        artifactKind,
                        title: markdown.match(/^#\s+(.+)$/m)?.[1]?.trim() || basename(file.path),
                        artifactPath: file.path,
                        imageBaseDir: dirname(file.path),
                        notices,
                    };
                    const response =
                        (await renderAstroReviewPage(request, cwd, payload)) ||
                        renderStaticReviewFallback("plan", payload);
                    response.headers.set("cache-control", "no-store");
                    response.headers.set("referrer-policy", "same-origin");
                    return response;
                } catch (error) {
                    const status = ["EACCES", "EPERM"].includes((error as NodeJS.ErrnoException).code!)
                        ? 403
                        : ["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code!)
                          ? 404
                          : 500;
                    return new Response(
                        status === 403
                            ? "Document path is outside this Project."
                            : status === 404
                              ? "Document not found."
                              : "Unable to read document.",
                        { status, headers },
                    );
                }
            };
        },
    };
}

function linkedDocumentKind(path: string) {
    if (path.startsWith("docs/plans/")) {
        return isEpicArtifactPlanName(path.slice("docs/plans/".length)) ? "epic-artifact" : "plan";
    }
    if (path.startsWith("docs/prd/")) return "prd";
    if (path.startsWith("docs/adr/")) return "adr";
    if (path.startsWith("docs/work-records/")) return "work-record";
    return "document";
}

export function createReviewWorkspaceApp(options: ReviewWorkspaceServerOptions) {
    const packageAccess = checkoutPlanAccess.captureReadContext();
    const { cwd = getCwd(), token, reviewPayload, reviewType, reviewConversation } = options;
    let planRefreshRequests = 0;
    let publishedPlanRefresh = 0;
    const hasLiveCodeReviewPatch = () =>
        reviewType === "code" && Boolean(options.readCodeReviewPatch || reviewPayload.targetBranch?.trim());
    const readCodeReviewPatch = () =>
        options.readCodeReviewPatch?.() ??
        getWorktreeReviewDiff(cwd, reviewPayload.targetBranch ?? "", reviewPayload.targetBaseRef);
    const refreshCodeReviewPage = async () => {
        while (hasLiveCodeReviewPatch()) {
            const revision = reviewPayload.reviewRevision;
            const patch = await readCodeReviewPatch();
            if (revision !== reviewPayload.reviewRevision) continue;
            if (patch !== reviewPayload.rawPatch) {
                reviewPayload.rawPatch = patch;
                reviewPayload.reviewRevision = (revision ?? 0) + 1;
            }
            return;
        }
    };
    const reviewDecisionSink = () => {
        const onDecision = options.onDecision;
        if (!hasLiveCodeReviewPatch()) return onDecision;
        const revision = reviewPayload.reviewRevision;
        const patch = reviewPayload.rawPatch;
        return (async (decision) => {
            if (!decision.exit && !decision.canceled) {
                let current: string;
                try {
                    current = await readCodeReviewPatch();
                } catch {
                    throw new Error("The current diff is unavailable. Reload Code Review and try again.");
                }
                if (revision !== reviewPayload.reviewRevision || patch !== current)
                    throw new Error("The diff changed. Reload Code Review and review the latest changes.");
            }
            return await onDecision?.(decision);
        }) satisfies NonNullable<ReviewRequestState["onDecision"]>;
    };
    const reviewAgentState =
        reviewType === "code"
            ? createReviewAgentState({ cwd, token, reviewPayload, runGuideCommand: getGuideRunner() })
            : null;
    return {
        cleanup: () => (reviewAgentState ? cleanupReviewAgentState(reviewAgentState) : Promise.resolve()),
        handler() {
            return async (request: Request) =>
                await packageAccess(cwd, async () => {
                    const url = new URL(request.url);
                    if (isPublicWorkspaceAsset(url.pathname)) return await handleStaticRoute(url.pathname);
                    if (request.method === "POST" && url.pathname === "/api/upload") {
                        if (!hasReviewAssetToken(request, token)) {
                            return new Response("Review token required.", { status: 401 });
                        }
                        return await reviewImageUploadApi(request);
                    }
                    if (request.method === "GET" && url.pathname === "/api/image") {
                        if (!hasReviewAssetToken(request, token)) {
                            return new Response("Review token required.", { status: 401 });
                        }
                        return await reviewImageApi(request, { cwd });
                    }
                    if (request.method === "GET" && url.pathname === "/api/file-content") {
                        if (!hasReviewAssetToken(request, token)) {
                            return new Response("Review token required.", { status: 401 });
                        }
                        if (typeof reviewPayload.planId === "string") {
                            try {
                                const planId = url.searchParams.get("planId") || reviewPayload.planId;
                                const sequenceDocument = reviewPayload.sequenceDocuments?.find(
                                    (document) => document.planId === planId,
                                );
                                if (planId !== reviewPayload.planId && !sequenceDocument)
                                    return Response.json({ error: "Plan is outside this review." }, { status: 403 });
                                const document = await checkoutPlanDocuments.readLink(
                                    planId,
                                    url.searchParams.get("path") || "",
                                    {
                                        expectedRevision: sequenceDocument
                                            ? url.searchParams.get("planRevision") || undefined
                                            : undefined,
                                    },
                                );
                                if (document) {
                                    return Response.json({
                                        codeFile: true,
                                        contents: document.body,
                                        filepath: document.resource,
                                    });
                                }
                            } catch (error) {
                                if (error instanceof ProjectStorePreconditionError)
                                    return Response.json({ error: error.message }, { status: 409 });
                                return Response.json(
                                    { error: "Document link is outside this Project." },
                                    { status: 403 },
                                );
                            }
                        }
                        const source = reviewPayload.standaloneReview;
                        return await reviewFileContentApi(request, {
                            cwd: source && typeof reviewPayload.agentCwd === "string" ? reviewPayload.agentCwd : cwd,
                            headRef:
                                source &&
                                typeof source === "object" &&
                                "headRef" in source &&
                                typeof source.headRef === "string"
                                    ? source.headRef
                                    : undefined,
                            targetBranch:
                                typeof reviewPayload.targetBranch === "string" ? reviewPayload.targetBranch : undefined,
                            targetBaseRef:
                                typeof reviewPayload.targetBaseRef === "string"
                                    ? reviewPayload.targetBaseRef
                                    : undefined,
                        });
                    }
                    if (request.method === "GET" && url.pathname === "/api/open-in/apps") {
                        if (!hasReviewAssetToken(request, token)) {
                            return new Response("Review token required.", { status: 401 });
                        }
                        return reviewOpenInAppsApi();
                    }
                    if (request.method === "POST" && url.pathname === "/api/config") {
                        if (!hasReviewAssetToken(request, token)) {
                            return new Response("Review token required.", { status: 401 });
                        }
                        return reviewLocalConfigApi();
                    }
                    if (request.method === "GET" && url.pathname === "/api/review/revision") {
                        if (!reviewPayload.reviewRevisionUrl || !hasReviewAssetToken(request, token)) {
                            return new Response("Review revision unavailable.", { status: 404 });
                        }
                        return Response.json(
                            { revision: reviewPayload.reviewRevision },
                            {
                                headers: { "cache-control": "no-store" },
                            },
                        );
                    }
                    if (
                        request.method === "POST" &&
                        url.pathname === "/api/review/exit" &&
                        reviewPayload.standaloneReview &&
                        reviewConversation?.onExit
                    ) {
                        if (!hasReviewAssetToken(request, token)) {
                            return new Response("Review token required.", { status: 401 });
                        }
                        reviewConversation.onExit();
                        return Response.json({ ok: true });
                    }
                    if (request.method === "GET" && url.pathname === "/api/review/conversation") {
                        if (!reviewConversation || !hasReviewAssetToken(request, token)) {
                            return new Response("Review conversation unavailable.", { status: 404 });
                        }
                        await reviewConversation.refresh?.();
                        if (reviewConversation.completed) reviewConversation.completionDelivered = true;
                        return Response.json(
                            {
                                completed: reviewConversation.completed,
                                resultMessage: reviewConversation.resultMessage,
                                standaloneReview: reviewPayload.standaloneReview,
                                agentLabel: reviewConversation.agentLabel,
                                revision: reviewConversation.revision,
                                reviewRevision: reviewPayload.reviewRevision,
                                documentRevision: reviewType === "plan" ? reviewPayload.documentRevision : undefined,
                                ...(reviewConversation.turns && {
                                    turns: reviewConversation.turns,
                                    pending: reviewConversation.pending,
                                }),
                                error: reviewConversation.error,
                                sequenceDocuments: reviewSequenceDocuments(cwd, reviewPayload.sequenceDocuments),
                                plan: typeof reviewPayload.plan === "string" ? reviewPayload.plan : "",
                                rawPatch: typeof reviewPayload.rawPatch === "string" ? reviewPayload.rawPatch : "",
                                gitRef: typeof reviewPayload.gitRef === "string" ? reviewPayload.gitRef : "",
                                reviewStatus: reviewPayload.reviewStatus || null,
                                events: reviewConversation.events.map((event) => ({ ...event })),
                            },
                            { headers: { "cache-control": "no-store" } },
                        );
                    }
                    if (
                        reviewType === "code" &&
                        (url.pathname.startsWith("/api/agents/") ||
                            url.pathname.startsWith("/api/guide/") ||
                            url.pathname.startsWith("/api/ai-review/"))
                    ) {
                        if (
                            !hasReviewAssetToken(request, token) &&
                            request.headers.get("x-runwield-review-token") !== token
                        ) {
                            return new Response("Review token required.", { status: 401 });
                        }
                        const response = await reviewAgentApi(request, url, reviewAgentState!);
                        if (response) return response;
                    }
                    if (reviewType === "code" && url.pathname.startsWith("/api/review/widgets/")) {
                        if (
                            !hasReviewAssetToken(request, token) &&
                            request.headers.get("x-runwield-review-token") !== token
                        ) {
                            return new Response("Review token required.", { status: 401 });
                        }
                        const response = reviewWidgetApi(request, url, {
                            token,
                            reviewPayload,
                            widgets: reviewAgentState!.widgets,
                        });
                        if (response) return response;
                    }
                    if (url.pathname.startsWith("/api/review/") || isLegacyReviewApiPath(url.pathname)) {
                        return await handleReviewApiRequest(
                            request,
                            {
                                cwd,
                                reviewToken: token,
                                reviewType,
                                reviewPayload: { ...reviewPayload },
                                onDecision: reviewDecisionSink(),
                                keepConversationTurns: Boolean(reviewConversation?.refresh),
                            },
                            url.pathname,
                        );
                    }
                    if (!hasWorkspaceToken(request, token))
                        return new Response("Review token required.", { status: 401 });
                    const expectedPath = reviewType === "plan" ? "/review/plan" : "/review/code";
                    if (url.pathname === expectedPath) {
                        const opened = await options.onReviewOpen?.();
                        if (opened instanceof Response) return opened;
                        const refreshPlan = options.refreshPlanReview;
                        if (reviewType === "plan" && refreshPlan) {
                            const refreshRequest = ++planRefreshRequests;
                            const refreshed = await refreshPlan();
                            if (refreshed instanceof Response) return refreshed;
                            // Do not replace a newer round or a later successful reload.
                            if (options.refreshPlanReview === refreshPlan && refreshRequest > publishedPlanRefresh) {
                                publishedPlanRefresh = refreshRequest;
                                if (
                                    reviewPayload.reviewRevision !== undefined &&
                                    reviewPayload.documentRevision !== refreshed.payload.documentRevision
                                )
                                    reviewPayload.reviewRevision += 1;
                                Object.assign(reviewPayload, refreshed.payload);
                                options.onDecision = refreshed.onDecision;
                            }
                        }
                        try {
                            await refreshCodeReviewPage();
                        } catch {
                            return new Response("The current diff is unavailable. Reload Code Review and try again.", {
                                status: 500,
                                headers: { "cache-control": "no-store" },
                            });
                        }
                        const payload = await currentReviewPagePayload({
                            cwd,
                            reviewPayload,
                            reviewType,
                            token,
                            refreshPlanPresentation: !refreshPlan,
                        });
                        const response =
                            (await renderAstroReviewPage(request, cwd, payload)) ||
                            renderStaticReviewFallback(reviewType, payload);
                        response.headers.set("cache-control", "no-store");
                        return response;
                    }
                    return new Response("Not found", { status: 404 });
                });
        },
    };
}

async function currentReviewPagePayload({
    cwd,
    reviewPayload,
    reviewType,
    token,
    refreshPlanPresentation,
}: CurrentReviewPagePayloadOptions) {
    if (reviewType === "plan" && refreshPlanPresentation && typeof reviewPayload.planId === "string") {
        const presentation = await checkoutPlanDocuments.readReviewPresentation(reviewPayload.planId);
        if (presentation) Object.assign(reviewPayload, presentation);
    }
    const payload: WorkspaceReviewPayload = { ...reviewPayload, token, mode: "workflow" };
    if (reviewType === "plan") {
        if (typeof payload.planPath === "string") payload.planPath = relativeReviewPlanPath(cwd, payload.planPath);
        payload.sequenceDocuments = reviewSequenceDocuments(cwd, payload.sequenceDocuments);
    }
    delete payload.targetBranch;
    delete payload.targetBaseRef;
    delete payload.agentCwd;
    return payload;
}

function relativeReviewPlanPath(cwd: string, path: string): string {
    return relative(cwd, resolve(cwd, path)).replaceAll("\\", "/");
}

function reviewSequenceDocuments(cwd: string, documents: WorkspaceReviewPayload["sequenceDocuments"]) {
    return Array.isArray(documents)
        ? documents.map((document) => ({ ...document, planPath: relativeReviewPlanPath(cwd, document.planPath) }))
        : undefined;
}

function hasReviewAssetToken(request: Request, token: string) {
    if (hasWorkspaceToken(request, token)) return true;
    const referer = request.headers.get("referer");
    if (!referer) return false;
    try {
        return new URL(referer).searchParams.get(PLAN_UI_TOKEN_QUERY) === token;
    } catch {
        return false;
    }
}

async function handleLocalWorkspaceRequest(request: Request, state: WorkspaceLifecycleApiState) {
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

async function handleLocalApiRequest(request: Request, state: WorkspaceLifecycleApiState, pathname: string) {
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

async function handleReviewApiRequest(request: Request, state: ReviewRequestState, pathname: string) {
    if (request.method === "POST" && (pathname === "/api/review/decision" || pathname === "/api/decision")) {
        return await reviewDecisionApi(ctx(request, state));
    }
    if (request.method === "POST" && (pathname === "/api/review/deny" || pathname === "/api/deny")) {
        return await reviewDenyApi(ctx(request, state));
    }
    if (request.method === "POST" && (pathname === "/api/review/feedback" || pathname === "/api/feedback")) {
        return await reviewFeedbackApi(ctx(request, state));
    }
    if (request.method === "POST" && (pathname === "/api/review/exit" || pathname === "/api/exit")) {
        return await reviewExitApi(ctx(request, state));
    }
    return jsonNotFound();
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
        Reflect.set(
            globalThis,
            Symbol.for("runwield.workspace.project-artifacts-module"),
            import("./server/project-artifacts.ts"),
        );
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

async function renderAstroReviewPage(request: Request, cwd: string, payload: WorkspaceReviewPayload) {
    const handle = await loadLocalAstroHandle();
    if (!handle) return null;
    const headers = new Headers(request.headers);
    headers.set(WORKSPACE_CWD_HEADER, cwd);
    headers.set(REVIEW_PAYLOAD_HEADER, encodeURIComponent(JSON.stringify(payload)));
    try {
        const response = await handle(rebuildRequestWithHeaders(request, headers));
        return response.status === 404 ? null : response;
    } catch {
        return null;
    }
}

async function renderAstroQuestionPage(request: Request, cwd: string, payload: WorkspaceQuestionPayload) {
    const handle = await loadLocalAstroHandle();
    if (!handle) return null;
    const headers = new Headers(request.headers);
    headers.set(WORKSPACE_CWD_HEADER, cwd);
    headers.set(QUESTION_PAYLOAD_HEADER, encodeURIComponent(JSON.stringify(payload)));
    try {
        const response = await handle(rebuildRequestWithHeaders(request, headers));
        return response.status === 404 ? null : response;
    } catch {
        return null;
    }
}

function isLegacyReviewApiPath(pathname: string) {
    return (
        pathname === "/api/decision" ||
        pathname === "/api/deny" ||
        pathname === "/api/feedback" ||
        pathname === "/api/exit"
    );
}

function renderStaticReviewFallback(reviewType: "plan" | "code", payload: WorkspaceReviewPayload) {
    const title =
        payload?.surface === "artifact-read"
            ? `${sessionArtifactKindLabel(payload.artifactKind!)} · RunWield Workspace`
            : reviewType === "plan"
              ? "Plan Review · RunWield Workspace"
              : "Code Review · RunWield Workspace";
    const payloadAttribute = reviewType === "plan" ? "data-review-payload" : "data-code-review-payload";
    const payloadJson = escapeReviewPayloadJson(JSON.stringify(payload));
    return new Response(
        `<!doctype html>
<html lang="en">
    <head>
        <meta charset="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <title>${escapeHtml(title)}</title>
        <link rel="icon" href="/brand/logo.svg" type="image/svg+xml" />
        <link rel="stylesheet" href="/tokens.css" />
        <link rel="stylesheet" href="/components.css" />
        <link rel="stylesheet" href="/workspace.css" />
        <link rel="stylesheet" href="/theme.css" />
    </head>
    <body>
        <main class="review-shell" data-astro-review-shell>
            <script type="application/json" ${payloadAttribute}>${payloadJson}</script>
            <section class="empty-state">
                <h1>${escapeHtml(title)}</h1>
                <p>Workspace review UI assets are unavailable in this environment.</p>
            </section>
        </main>
    </body>
</html>`,
        {
            status: 200,
            headers: { "content-type": "text/html; charset=utf-8" },
        },
    );
}

function escapeHtml(value: string) {
    return String(value)
        .replaceAll("&", "&amp;")
        .replaceAll("<", "&lt;")
        .replaceAll(">", "&gt;")
        .replaceAll('"', "&quot;");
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

async function ownerInSituReviewFileContent(ctx: Pick<OwnerRouteContext<OwnerSessionState, never>, "req" | "state">) {
    const projectId = ownerReviewProjectId(ctx.req);
    if (!projectId) return ownerErrorJson(new Error("Review Project context is missing."), 400);
    try {
        const root = requireOwnerProjectRoot(ctx.state.store, projectId);
        const context = ownerCodeReviewContext(ctx.req);
        const checkout = context ? await ctx.state.sessionContinuation.getLiveCodeReviewCheckout(context) : null;
        return await reviewFileContentApi(ctx.req, checkout || { cwd: root });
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

function withWorkspaceCwdHeader(request: Request, cwd: string) {
    const headers = new Headers(request.headers);
    headers.set(WORKSPACE_CWD_HEADER, cwd);
    return rebuildRequestWithHeaders(request, headers);
}

/**
 * Rebuild a server request with replacement headers without inheriting its
 * signal. Cloning a Deno.serve request also clones the runtime's legacy abort
 * signal, which emits a native stderr warning after every successful response
 * unless the parent process was started with an unstable flag.
 */
export function rebuildRequestWithHeaders(request: Request, headers: Headers): Request {
    const init: RequestInit = {
        method: request.method,
        headers,
        redirect: request.redirect,
    };
    if (request.method !== "GET" && request.method !== "HEAD") {
        init.body = request.body;
    }
    return new Request(request.url, init);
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
                    mnemotecaPort: SYSTEM_WORK_RECORD_MNEMOTECA_PORT,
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

export function startSessionQuestionWorkspaceServer(options: StartSessionQuestionWorkspaceServerOptions) {
    const host = options.host ?? "127.0.0.1";
    const app = createSessionQuestionWorkspaceApp({
        cwd: options.cwd ?? getCwd(),
        token: options.token,
        questionPayload: options.questionPayload,
        answerQuestion: options.answerQuestion,
    });
    return serveHttp(
        {
            hostname: host,
            port: options.port ?? 0,
            signal: options.signal,
            automaticCompression: true,
            onListen() {},
        },
        app.handler(),
    );
}

export interface ReviewWorkspaceConversationEvent {
    type: string;
    delta: string;
    messageId: string;
    agentName: string;
}

export interface ReviewWorkspaceConversation {
    id: string;
    agentLabel: string;
    revision: number;
    events: ReviewWorkspaceConversationEvent[];
}

export type ReviewPageOpenListener = () => Promise<void | Response>;

type WorkspaceReviewAgentFields = Pick<
    ReviewAgentPayload,
    "agentTurnOwner" | "rawPatch" | "gitRef" | "planContent" | "planAttrs" | "standaloneReview" | "guidedReviewFixture"
>;

type WorkspaceReviewPayload = Pick<ReviewPayload, keyof ReviewPayload> &
    WorkspaceReviewAgentFields & {
        planId?: string;
        planPath?: string;
        reviewRevisionUrl?: string;
        plan?: string;
        reviewStatus?: CodeReviewStatus | null;
        token?: string;
        mode?: string;
        targetBranch?: string;
        targetBaseRef?: string;
        agentCwd?: string;
        surface?: string;
        markdown?: string;
        artifactKind?: string;
        title?: string;
        artifactPath?: string;
        imageBaseDir?: string;
        notices?: string[];
    };

interface ReviewRoundOptions {
    reviewPayload: WorkspaceReviewPayload;
    reviewConversation?: ReviewConversation;
    readCodeReviewPatch?(): Promise<string>;
    onDecision?: ReviewRequestState["onDecision"];
    onReviewOpen?: ReviewPageOpenListener;
    refreshPlanReview?: () => Promise<RefreshedPlanReview | Response>;
}

interface RefreshedPlanReview {
    payload: Partial<WorkspaceReviewPayload>;
    onDecision?: ReviewRequestState["onDecision"];
}

export interface ReviewWorkspaceServerOptions extends ReviewRoundOptions {
    cwd?: string;
    token: string;
    reviewType: "plan" | "code";
    host?: string;
    port?: number;
    signal?: AbortSignal;
    onOutput?: ReviewServerOutputListener;
}

export function startReviewWorkspaceServer(options: ReviewWorkspaceServerOptions) {
    const cwd = options.cwd ?? getCwd();
    if (options.reviewType === "code") options.reviewPayload.reviewRevision = 0;
    let decision = registerReviewDecisionPromise(options.token);
    const appOptions = { ...options, cwd };
    const app = createReviewWorkspaceApp(appOptions);
    let registration;
    try {
        registration = reviewHost.register(options.token, app.handler(), {
            onError(error) {
                const text = error instanceof Error ? error.stack || error.message : String(error);
                options.onOutput?.({ stream: "stderr", text: `${text}\n` });
                return new Response("Internal Server Error", { status: 500 });
            },
        });
    } catch (error) {
        const text = error instanceof Error ? error.stack || error.message : String(error);
        options.onOutput?.({ stream: "stderr", text: `${text}\n` });
        throw error;
    }
    const url = registration.origin;
    options.onOutput?.({ stream: "stdout", text: `Listening on ${url}/\n` });
    let stopPromise: Promise<void> | null = null;

    const stop = () => {
        options.signal?.removeEventListener("abort", onAbort);
        const canceledDecision =
            options.reviewType === "plan"
                ? { approved: false, feedback: "", exit: true, canceled: true }
                : { approved: false, feedback: "", annotations: [], exit: true, canceled: true };
        resolveReviewDecision(options.token, canceledDecision);
        stopPromise ??= Promise.resolve(app.cleanup())
            .then(() => registration.release())
            .catch((error) => {
                const text = error instanceof Error ? error.stack || error.message : String(error);
                options.onOutput?.({ stream: "stderr", text: `${text}\n` });
                throw error;
            });
        return stopPromise;
    };
    const onAbort = () => {
        void stop().catch(() => {});
    };
    options.signal?.addEventListener("abort", onAbort, { once: true });
    if (options.signal?.aborted) onAbort();

    return {
        url,
        waitForDecision: () => decision.promise,
        beginReviewRound({
            reviewPayload,
            reviewConversation,
            readCodeReviewPatch,
            onDecision,
            onReviewOpen,
            refreshPlanReview,
        }: ReviewRoundOptions) {
            appOptions.onDecision = onDecision;
            appOptions.onReviewOpen = onReviewOpen;
            appOptions.readCodeReviewPatch = readCodeReviewPatch;
            appOptions.refreshPlanReview = refreshPlanReview;
            const priorRevision = options.reviewPayload.reviewRevision;
            for (const key of Object.keys(options.reviewPayload))
                delete options.reviewPayload[key as keyof WorkspaceReviewPayload];
            Object.assign(options.reviewPayload, reviewPayload);
            if (options.reviewType === "code" || reviewPayload.reviewRevisionUrl)
                options.reviewPayload.reviewRevision = (priorRevision ?? 0) + 1;
            if (options.reviewConversation && reviewConversation) {
                options.reviewConversation.agentLabel = reviewConversation.agentLabel;
                options.reviewConversation.revision += 1;
            }
            decision = registerReviewDecisionPromise(options.token);
        },
        stop,
    };
}
