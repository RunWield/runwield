import { ProjectStorePreconditionError } from "@runwield/plans/store-errors";
import { checkoutPlanDocuments } from "@runwield/plans/checkout-plan-documents";
import { workRecords } from "@runwield/plans/work-records";
import type { ReviewConversation, ReviewServerOutput } from "@runwield/session-runtime/interactions";
import type { ReviewPayload, ReviewRequestState } from "../routes/api/review-handlers.ts";
import type { ReviewAgentPayload } from "../routes/api/review-agent-handlers.ts";
import type { CodeReviewStatus } from "../review-launcher.ts";

import { checkoutPlanAccess } from "@runwield/plans/checkout-access";

import { realpath } from "node:fs/promises";
import { readContainedTextFile } from "@runwield/resources/fs";
import { sessionArtifactKindLabel } from "@runwield/workflow-presentation/session-sidebar";
import { basename, dirname, extname, relative, resolve } from "node:path";
import { isEpicArtifactPlanName } from "@runwield/plans/format";
import { getCwd } from "../../../src/constants.ts";
import { getWorktreeReviewDiff } from "@runwield/project-runtime/git-snapshot";
import {
    registerReviewDecisionPromise,
    resolveReviewDecision,
    reviewDecisionApi,
    reviewDenyApi,
    reviewExitApi,
    reviewFeedbackApi,
} from "../routes/api/review-handlers.ts";
import { escapeReviewPayloadJson } from "./review-payload-json.ts";
import { reviewImageApi, reviewImageUploadApi } from "../routes/api/review-image-handlers.ts";
import {
    cleanupReviewAgentState,
    createReviewAgentState,
    reviewAgentApi,
    getGuideRunner,
} from "../routes/api/review-agent-handlers.ts";
import {
    resolveWorkspaceFile,
    reviewFileContentApi,
    reviewLocalConfigApi,
    reviewOpenInAppsApi,
} from "../routes/api/review-file-handlers.ts";
import { reviewWidgetApi } from "../routes/api/review-widget-handlers.ts";
import { isPublicWorkspaceAsset } from "./public-workspace-assets.ts";
import { jsonNotFound } from "./router.ts";
import { handleStaticRoute } from "./static-assets.ts";
import { loadAstroHandle } from "./astro-renderer.ts";
import { reviewHost } from "./review-host.ts";

import { escapeHtml } from "./astro-renderer.ts";
import { hasWorkspaceToken, rebuildRequestWithHeaders, WORKSPACE_CWD_HEADER, PLAN_UI_TOKEN_QUERY } from "./request.ts";

interface CurrentReviewPagePayloadOptions {
    refreshPlanPresentation: boolean;
    cwd: string;
    reviewPayload: WorkspaceReviewPayload;
    reviewType: "plan" | "code";
    token: string;
}

export type WorkspaceApp = { handler: () => (request: Request) => Promise<Response> };
const REVIEW_PAYLOAD_HEADER = "x-runwield-review-payload";

export type ReviewServerOutputListener = (output: ReviewServerOutput) => void;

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

async function handleReviewApiRequest(request: Request, state: ReviewRequestState, pathname: string) {
    const context = { req: request, state };
    if (request.method === "POST" && (pathname === "/api/review/decision" || pathname === "/api/decision")) {
        return await reviewDecisionApi(context);
    }
    if (request.method === "POST" && (pathname === "/api/review/deny" || pathname === "/api/deny")) {
        return await reviewDenyApi(context);
    }
    if (request.method === "POST" && (pathname === "/api/review/feedback" || pathname === "/api/feedback")) {
        return await reviewFeedbackApi(context);
    }
    if (request.method === "POST" && (pathname === "/api/review/exit" || pathname === "/api/exit")) {
        return await reviewExitApi(context);
    }
    return jsonNotFound();
}

async function renderAstroReviewPage(request: Request, cwd: string, payload: WorkspaceReviewPayload) {
    const handle = await loadAstroHandle();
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
