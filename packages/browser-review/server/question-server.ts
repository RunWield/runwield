import { serveHttp } from "@runwield/resources/http-server";
import type { RuntimeInteractionRequest } from "@runwield/session-runtime/interactions";
import { getCwd } from "../../../src/constants.ts";
import { loadAstroHandle, workspaceBuildUnavailable } from "./astro-renderer.ts";
import { isPublicWorkspaceAsset } from "./public-workspace-assets.ts";
import { hasWorkspaceToken, rebuildRequestWithHeaders, WORKSPACE_CWD_HEADER, PLAN_UI_TOKEN_QUERY } from "./request.ts";
import { handleStaticRoute } from "./static-assets.ts";

const QUESTION_PAYLOAD_HEADER = "x-runwield-question-payload";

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

interface StartSessionQuestionWorkspaceServerOptions {
    cwd?: string;
    token: string;
    questionPayload: WorkspaceQuestionPayload;
    answerQuestion: (request: Request) => Promise<Response> | Response;
    host?: string;
    port?: number;
    signal?: AbortSignal;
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

async function renderAstroQuestionPage(request: Request, cwd: string, payload: WorkspaceQuestionPayload) {
    const handle = await loadAstroHandle();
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
