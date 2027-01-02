import { PlanStatuses } from "@runwield/plan-lifecycle";
import type { ReviewConversation, ReviewServerOutput } from "@runwield/session-runtime/interactions";
import type { ReviewPayload, ReviewRequestState } from "../routes/api/review-handlers.ts";
import type { ReviewAgentPayload } from "../routes/api/review-agent-handlers.ts";

import { realpath } from "node:fs/promises";
import { readContainedTextFile } from "@runwield/resources/fs";
import { sessionArtifactKindLabel } from "@runwield/workflow-presentation/session-sidebar";
import { basename, dirname, extname, relative, resolve } from "node:path";
import { getCwd } from "@runwield/resources/home";
import {
    projects,
    readReviewWorktreeStatus,
    type CodeReviewStatus,
    type ReviewSnapshot,
    type ReviewTrees,
} from "@runwield/projects";
import { openPlanStore, type PrototypeListItem } from "@runwield/plan-store";
import { readSessionPrototype } from "@runwield/session-runtime/session-prototypes";
import { extractYaml, splitYamlFrontMatter } from "@runwield/parsing/front-matter";
import { savedAttachmentResponse } from "../saved-markdown.ts";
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
    resolveWorkspaceFile,
    reviewFileContentApi,
    reviewSnapshotFileApi,
    reviewSnapshotImageApi,
    reviewLocalConfigApi,
    reviewOpenInAppsApi,
} from "../routes/api/review-file-handlers.ts";
import { ForgeReviewPublication } from "../standalone/forge-review.ts";
import { isPublicWorkspaceAsset } from "./public-workspace-assets.ts";
import { jsonNotFound } from "./router.ts";
import { handleStaticRoute } from "./static-assets.ts";
import { loadAstroHandle } from "./astro-renderer.ts";
import { reviewHost } from "./review-host.ts";

import { escapeHtml } from "./astro-renderer.ts";
import { hasWorkspaceToken, rebuildRequestWithHeaders, WORKSPACE_CWD_HEADER, PLAN_UI_TOKEN_QUERY } from "./request.ts";

interface CurrentReviewPagePayloadOptions {
    cwd: string;
    reviewPayload: WorkspaceReviewPayload;
    reviewType: "plan" | "code";
    token: string;
}

export type WorkspaceApp = {
    handler: () => (request: Request) => Promise<Response>;
};
const REVIEW_PAYLOAD_HEADER = "x-runwield-review-payload";
const STANDALONE_RELOAD_GRACE_MS = 2000;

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
                const headers = {
                    "cache-control": "no-store",
                    "referrer-policy": "same-origin",
                };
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
                if (!authenticated)
                    return new Response("Document token required.", {
                        status: 401,
                        headers,
                    });
                if (imageRequest) return await reviewImageApi(request, { cwd, projectOnly: true });
                if (request.method !== "GET" || url.pathname !== "/review/plan") {
                    return new Response("Not found", { status: 404, headers });
                }
                const path = url.searchParams.get("path") || "";
                try {
                    if (extname(path).toLowerCase() !== ".md") {
                        return new Response("Markdown document required.", {
                            status: 400,
                            headers,
                        });
                    }
                    const file = resolveWorkspaceFile(cwd, path);
                    if (!file || extname(file.absolutePath).toLowerCase() !== ".md") {
                        return new Response("Document not found.", {
                            status: 404,
                            headers,
                        });
                    }
                    const markdown = await readContainedTextFile(await realpath(cwd), file.absolutePath);
                    if (markdown === null)
                        return new Response("Document not found.", {
                            status: 404,
                            headers,
                        });
                    const artifactKind = linkedDocumentKind(file.path);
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
                        ...(artifactKind === "work-record" && { notices: linkedRecordNotices(markdown) }),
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
        const parts = path.split("/");
        return parts.length > 3 && ["manual-qa.md", "integration-report.md"].includes(parts.at(-1) ?? "")
            ? "epic-artifact"
            : "plan";
    }
    if (path.startsWith("docs/prd/")) return "prd";
    if (path.startsWith("docs/adr/")) return "adr";
    if (path.startsWith("docs/work-records/")) return "work-record";
    return "document";
}

function linkedRecordNotices(markdown: string): string[] {
    if (!splitYamlFrontMatter(markdown)) return [];
    try {
        const { attrs } = extractYaml(markdown);
        if (attrs.kind !== "work_record") return [];
        return [
            ...(attrs.completionMode === PlanStatuses.USER_VERIFIED
                ? ["Completion verification was attested by the user."]
                : []),
            ...(typeof attrs.supersededBy === "string"
                ? [`This record was superseded by ${attrs.supersededBy.slice(0, 8)}.`]
                : []),
        ];
    } catch {
        return ["WARNING: Work Record metadata could not be read."];
    }
}

export function createReviewWorkspaceApp(options: ReviewWorkspaceServerOptions) {
    const { cwd = getCwd(), token, reviewPayload, reviewType, reviewConversation } = options;
    const forgeReview =
        reviewType === "code" && reviewPayload.standaloneReview?.mode === "pr"
            ? new ForgeReviewPublication()
            : undefined;
    let planRefreshRequests = 0;
    let publishedPlanRefresh = 0;
    let standalonePageId: string | undefined;
    let standaloneClose: ReturnType<typeof setTimeout> | undefined;
    const isDisplayedSnapshot = (snapshot: ReviewSnapshot) =>
        snapshot.diff === reviewPayload.rawPatch &&
        snapshot.ancestor === options.sourceTrees?.ancestor &&
        snapshot.tree === options.sourceTrees?.tree;
    const refreshCodeReviewPage = async () => {
        let readSnapshot: ReviewRoundOptions["readCodeReviewSnapshot"];
        while ((readSnapshot = options.readCodeReviewSnapshot)) {
            const revision = reviewPayload.reviewRevision;
            const comparisonCwd = reviewPayload.agentCwd ?? cwd;
            const snapshot = await readSnapshot();
            const status = await readReviewWorktreeStatus(comparisonCwd, snapshot.tree);
            if (revision !== reviewPayload.reviewRevision || readSnapshot !== options.readCodeReviewSnapshot) continue;
            reviewPayload.reviewStatus = status;
            if (!isDisplayedSnapshot(snapshot)) {
                reviewPayload.rawPatch = snapshot.diff;
                options.sourceTrees = snapshot;
                reviewPayload.reviewRevision = (revision ?? 0) + 1;
            }
            return;
        }
    };
    const reviewDecisionSink = () => {
        const onDecision = options.onDecision;
        const readSnapshot = options.readCodeReviewSnapshot;
        if (!readSnapshot) return onDecision;
        const revision = reviewPayload.reviewRevision;
        return (async (decision) => {
            if (!decision.exit && !decision.canceled) {
                let snapshot: ReviewSnapshot;
                try {
                    snapshot = await readSnapshot();
                } catch {
                    throw new Error("The current diff is unavailable. Reload Code Review and try again.");
                }
                if (revision !== reviewPayload.reviewRevision || !isDisplayedSnapshot(snapshot))
                    throw new Error("The diff changed. Reload Code Review and review the latest changes.");
            }
            return await onDecision?.(decision);
        }) satisfies NonNullable<ReviewRequestState["onDecision"]>;
    };
    function loadCodeReviewAgent() {
        return import("../routes/api/review-agent-handlers.ts").then((module) => ({
            module,
            state: module.createReviewAgentState({
                cwd,
                token,
                reviewPayload,
                runGuideCommand: module.getGuideRunner(),
            }),
        }));
    }
    let codeReviewAgent: ReturnType<typeof loadCodeReviewAgent> | undefined;
    return {
        forgeReview,
        async cleanup() {
            clearTimeout(standaloneClose);
            try {
                await forgeReview?.close();
            } finally {
                const agent = await codeReviewAgent?.catch(() => undefined);
                if (agent) await agent.module.cleanupReviewAgentState(agent.state);
            }
        },
        handler() {
            return async (request: Request) => {
                const url = new URL(request.url);
                if (isPublicWorkspaceAsset(url.pathname)) return await handleStaticRoute(url.pathname);
                if (request.method === "POST" && url.pathname === "/api/upload") {
                    if (!hasReviewAssetToken(request, token)) {
                        return new Response("Review token required.", { status: 401 });
                    }
                    return await (forgeReview ? forgeReview.upload(request) : reviewImageUploadApi(request));
                }
                if (request.method === "GET" && url.pathname === "/api/image") {
                    if (!hasReviewAssetToken(request, token)) {
                        return new Response("Review token required.", { status: 401 });
                    }
                    if (forgeReview) {
                        const image = forgeReview.image(url.searchParams.get("path") ?? "");
                        if (image) {
                            const file = Bun.file(image.filePath);
                            if (!(await file.exists())) return new Response("Image not found.", { status: 404 });
                            return new Response(file, {
                                headers: { "content-type": image.mimeType, "cache-control": "no-store" },
                            });
                        }
                        return await reviewImageApi(request, { cwd, projectOnly: true });
                    }
                    const digest = /^(?:\.\/)?attachments\/([a-f0-9]{64})$/.exec(
                        url.searchParams.get("path") ?? "",
                    )?.[1];
                    if (reviewType === "plan" && digest && reviewPayload.planId) {
                        const project = projects.inspect(cwd);
                        if (project) {
                            const { plans } = openPlanStore(project);
                            const reviewedIds = [
                                reviewPayload.planId,
                                ...(reviewPayload.sequenceDocuments?.map((document) => document.planId) ?? []),
                            ];
                            for (const planId of new Set(reviewedIds)) {
                                const attachment = await savedAttachmentResponse(digest, (hash) =>
                                    plans.attachment(planId, hash),
                                );
                                if (attachment.ok) return attachment;
                            }
                        }
                    }
                    return await reviewImageApi(request, { cwd });
                }
                const imageRequest = url.pathname === "/api/review-image" || url.pathname === "/api/review-image-sizes";
                if (request.method === "GET" && (url.pathname === "/api/file-content" || imageRequest)) {
                    if (!hasReviewAssetToken(request, token)) {
                        return new Response("Review token required.", { status: 401 });
                    }
                    const planId = url.searchParams.get("planId");
                    if (
                        planId &&
                        planId !== reviewPayload.planId &&
                        !reviewPayload.sequenceDocuments?.some((document) => document.planId === planId)
                    ) {
                        return Response.json({ error: "Plan is outside this review." }, { status: 403 });
                    }
                    if (reviewType === "code") {
                        const revision = reviewPayload.reviewRevision;
                        const trees = options.sourceTrees;
                        return await (imageRequest ? reviewSnapshotImageApi : reviewSnapshotFileApi)(
                            request,
                            trees && {
                                cwd,
                                trees,
                                patch: reviewPayload.rawPatch ?? "",
                                revision: String(revision ?? 0),
                                isCurrent: () =>
                                    trees === options.sourceTrees && revision === reviewPayload.reviewRevision,
                            },
                        );
                    }
                    if (imageRequest) return await reviewSnapshotImageApi(request);
                    return await reviewFileContentApi(request, { cwd });
                }
                if (request.method === "GET" && url.pathname === "/api/plan-prototype") {
                    if (!hasReviewAssetToken(request, token)) {
                        return new Response("Review token required.", { status: 401 });
                    }
                    if (reviewType !== "plan") {
                        return Response.json(
                            { error: "Prototypes are only available during Plan review." },
                            { status: 404 },
                        );
                    }
                    const targetPlanId = url.searchParams.get("planId") || reviewPayload.planId || "";
                    const prototypeId = url.searchParams.get("prototypeId") || "";
                    const revisionId = url.searchParams.get("revisionId") || "";
                    const allowedPlans = new Set([
                        ...(reviewPayload.planId ? [reviewPayload.planId] : []),
                        ...(reviewPayload.sequenceDocuments?.map((doc) => doc.planId) || []),
                    ]);
                    if (!targetPlanId || !allowedPlans.has(targetPlanId)) {
                        return Response.json({ error: "Plan is outside this review." }, { status: 403 });
                    }
                    const project = projects.inspect(cwd);
                    if (!project) return Response.json({ error: "No saved Project." }, { status: 404 });
                    try {
                        const result = await openPlanStore(project).plans.readPrototype(
                            { planId: targetPlanId, prototypeId, revisionId },
                            { requestingPlanId: targetPlanId },
                        );
                        return Response.json(result, { headers: { "cache-control": "no-store" } });
                    } catch (error) {
                        return Response.json(
                            { error: error instanceof Error ? error.message : String(error) },
                            { status: 404 },
                        );
                    }
                }
                if (request.method === "GET" && url.pathname === "/api/session-prototype") {
                    if (!hasReviewAssetToken(request, token)) {
                        return new Response("Review token required.", { status: 401 });
                    }
                    const sessionId = url.searchParams.get("sessionId") || "";
                    const prototypeId = url.searchParams.get("prototypeId") || "";
                    const revisionId = url.searchParams.get("revisionId") || "";
                    if (
                        reviewPayload.surface !== "prototype-artifact" ||
                        !sessionId ||
                        sessionId !== reviewPayload.sessionId ||
                        prototypeId !== reviewPayload.prototype?.prototypeId
                    ) {
                        return Response.json({ error: "Prototype is outside this review." }, { status: 403 });
                    }
                    const project = projects.inspect(cwd);
                    if (!project) return Response.json({ error: "No saved Project." }, { status: 404 });
                    try {
                        const result = await readSessionPrototype(project, { sessionId, prototypeId, revisionId });
                        return Response.json(result, { headers: { "cache-control": "no-store" } });
                    } catch (error) {
                        return Response.json(
                            { error: error instanceof Error ? error.message : String(error) },
                            { status: 404 },
                        );
                    }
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
                        return new Response("Review revision unavailable.", {
                            status: 404,
                        });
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
                    const page = url.searchParams.get("page");
                    if (page === null) reviewConversation.onExit();
                    else if (page === standalonePageId && standaloneClose === undefined) {
                        // A reload requests a replacement page before the grace period ends.
                        standaloneClose = setTimeout(() => reviewConversation.onExit?.(), STANDALONE_RELOAD_GRACE_MS);
                    }
                    return Response.json({ ok: true });
                }
                if (request.method === "GET" && url.pathname === "/api/review/conversation") {
                    if (!reviewConversation || !hasReviewAssetToken(request, token)) {
                        return new Response("Review conversation unavailable.", {
                            status: 404,
                        });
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
                            frontmatter:
                                reviewType === "plan" ? { delivery: reviewPayload.frontmatter?.delivery } : undefined,
                            ...(reviewConversation.turns && {
                                turns: reviewConversation.turns,
                                pending: reviewConversation.pending,
                            }),
                            error: reviewConversation.error,
                            sequenceDocuments: reviewSequenceDocuments(cwd, reviewPayload.sequenceDocuments),
                            ...(reviewType === "plan"
                                ? {
                                      prototypes: Array.isArray(reviewPayload.prototypes)
                                          ? reviewPayload.prototypes
                                          : [],
                                  }
                                : {}),
                            previousPlan: reviewType === "plan" ? reviewPayload.previousPlan : undefined,
                            changed: reviewType === "plan" ? reviewPayload.changed : undefined,
                            plan: typeof reviewPayload.plan === "string" ? reviewPayload.plan : "",
                            rawPatch: typeof reviewPayload.rawPatch === "string" ? reviewPayload.rawPatch : "",
                            gitRef: typeof reviewPayload.gitRef === "string" ? reviewPayload.gitRef : "",
                            reviewStatus: reviewPayload.reviewStatus || null,
                            sourceReadable: Boolean(options.sourceTrees),
                            events: reviewConversation.events.map((event) => ({ ...event })),
                        },
                        { headers: { "cache-control": "no-store" } },
                    );
                }
                if (
                    reviewType === "code" &&
                    (url.pathname.startsWith("/api/agents/") ||
                        url.pathname.startsWith("/api/guide/") ||
                        url.pathname.startsWith("/api/review/widgets/") ||
                        url.pathname.startsWith("/api/ai-review/"))
                ) {
                    if (
                        !hasReviewAssetToken(request, token) &&
                        request.headers.get("x-runwield-review-token") !== token
                    ) {
                        return new Response("Review token required.", { status: 401 });
                    }
                    const agent = await (codeReviewAgent ??= loadCodeReviewAgent());
                    const response = await agent.module.reviewAgentApi(request, url, agent.state);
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
                if (!hasWorkspaceToken(request, token)) return new Response("Review token required.", { status: 401 });
                const expectedPath = reviewType === "plan" ? "/review/plan" : "/review/code";
                if (url.pathname === expectedPath) {
                    const page =
                        reviewPayload.standaloneReview && reviewConversation?.onExit && request.method === "GET"
                            ? crypto.randomUUID()
                            : undefined;
                    if (page) {
                        standalonePageId = page;
                        clearTimeout(standaloneClose);
                        standaloneClose = undefined;
                    }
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
                            reviewPayload.prototypes = refreshed.payload.prototypes;
                            reviewPayload.reviewKind = refreshed.payload.reviewKind;
                            reviewPayload.productReview = refreshed.payload.productReview;
                            options.onDecision = refreshed.onDecision;
                        }
                    }
                    try {
                        await refreshCodeReviewPage();
                    } catch {
                        const message = "The current diff is unavailable. Reload Code Review and try again.";
                        const headers = new Headers({ "cache-control": "no-store" });
                        if (!page) return new Response(message, { status: 500, headers });
                        // The error page replaces the review page and owns the next exit beacon.
                        const exitUrl = `/api/review/exit?${new URLSearchParams({ token, page })}`;
                        const exit = escapeReviewPayloadJson(JSON.stringify(exitUrl));
                        headers.set("content-type", "text/html; charset=utf-8");
                        return new Response(
                            `<!doctype html><html lang="en"><title>Code Review</title><p>${message}</p>
<script>addEventListener("pagehide", () => navigator.sendBeacon(${exit}));</script></html>`,
                            { status: 500, headers },
                        );
                    }
                    const payload = currentReviewPagePayload({
                        cwd,
                        reviewPayload,
                        reviewType,
                        token,
                    });
                    if (reviewType === "code") payload.sourceReadable = Boolean(options.sourceTrees);
                    if (page) payload.standalonePageId = page;
                    const response =
                        (await renderAstroReviewPage(request, cwd, payload)) ||
                        renderStaticReviewFallback(reviewType, payload);
                    response.headers.set("cache-control", "no-store");
                    return response;
                }
                return new Response("Not found", { status: 404 });
            };
        },
    };
}

function currentReviewPagePayload({ cwd, reviewPayload, reviewType, token }: CurrentReviewPagePayloadOptions) {
    const payload: WorkspaceReviewPayload = {
        ...reviewPayload,
        token,
        mode: "workflow",
    };
    if (reviewType === "plan") {
        if (typeof payload.planPath === "string") payload.planPath = relativeReviewPlanPath(cwd, payload.planPath);
        payload.sequenceDocuments = reviewSequenceDocuments(cwd, payload.sequenceDocuments);
        if (typeof payload.prototypeReadUrl !== "string") payload.prototypeReadUrl = "/api/plan-prototype";
    }
    delete payload.agentCwd;
    return payload;
}

function relativeReviewPlanPath(cwd: string, path: string): string {
    return relative(cwd, resolve(cwd, path)).replaceAll("\\", "/");
}

function reviewSequenceDocuments(cwd: string, documents: WorkspaceReviewPayload["sequenceDocuments"]) {
    return Array.isArray(documents)
        ? documents.map((document) => ({
              ...document,
              planPath: document.planPath ? relativeReviewPlanPath(cwd, document.planPath) : "",
          }))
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
        planName?: string;
        previousPlan?: string;
        changed?: boolean;
        planPath?: string;
        reviewRevisionUrl?: string;
        plan?: string;
        reviewStatus?: CodeReviewStatus | null;
        token?: string;
        mode?: string;
        sourceReadable?: boolean;
        agentCwd?: string;
        standalonePageId?: string;
        surface?: string;
        markdown?: string;
        artifactKind?: string;
        title?: string;
        artifactPath?: string;
        imageBaseDir?: string;
        notices?: string[];
        sessionId?: string;
        prototype?: PrototypeListItem;
        prototypes?: PrototypeListItem[];
        prototypeReadUrl?: string;
        reviewKind?: "product_plan" | "plan_written";
        productReview?: import("@runwield/session-runtime/interactions").ProductReviewMetadata;
    };

interface ReviewRoundOptions {
    reviewPayload: WorkspaceReviewPayload;
    reviewConversation?: ReviewConversation;
    sourceTrees?: ReviewTrees;
    readCodeReviewSnapshot?(): Promise<ReviewSnapshot>;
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
                : {
                      approved: false,
                      feedback: "",
                      annotations: [],
                      exit: true,
                      canceled: true,
                  };
        resolveReviewDecision(options.token, canceledDecision);
        stopPromise ??= Promise.resolve(app.cleanup())
            .finally(() => registration.release())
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
        forgeReview: app.forgeReview,
        waitForDecision: () => decision.promise,
        beginReviewRound({
            reviewPayload,
            reviewConversation,
            sourceTrees,
            readCodeReviewSnapshot,
            onDecision,
            onReviewOpen,
            refreshPlanReview,
        }: ReviewRoundOptions) {
            appOptions.onDecision = onDecision;
            appOptions.onReviewOpen = onReviewOpen;
            appOptions.readCodeReviewSnapshot = readCodeReviewSnapshot;
            appOptions.refreshPlanReview = refreshPlanReview;
            const priorRevision = options.reviewPayload.reviewRevision;
            // Hosted Code Review replaces the decision callback even when the patch is unchanged.
            const codeRoundChanged =
                reviewPayload.agentTurnOwner === "host" ||
                options.reviewPayload.rawPatch !== reviewPayload.rawPatch ||
                appOptions.sourceTrees?.ancestor !== sourceTrees?.ancestor ||
                appOptions.sourceTrees?.tree !== sourceTrees?.tree;
            if (codeRoundChanged) appOptions.sourceTrees = sourceTrees;
            for (const key of Object.keys(options.reviewPayload))
                delete options.reviewPayload[key as keyof WorkspaceReviewPayload];
            Object.assign(options.reviewPayload, reviewPayload);
            if (options.reviewType === "code")
                options.reviewPayload.reviewRevision = (priorRevision ?? 0) + (codeRoundChanged ? 1 : 0);
            else if (reviewPayload.reviewRevisionUrl) options.reviewPayload.reviewRevision = (priorRevision ?? 0) + 1;
            if (options.reviewConversation && reviewConversation) {
                options.reviewConversation.agentLabel = reviewConversation.agentLabel;
                options.reviewConversation.revision += 1;
            }
            decision = registerReviewDecisionPromise(options.token);
        },
        stop,
    };
}
