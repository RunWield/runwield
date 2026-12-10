/** Query parameter accepted for bootstrapping Workspace access. */
export const PLAN_UI_TOKEN_QUERY = "token";

/** Header accepted by Workspace API endpoints. */
export const PLAN_UI_TOKEN_HEADER = "x-runwield-workspace-token";

export const WORKSPACE_CWD_HEADER = "x-runwield-workspace-cwd";

export function hasWorkspaceToken(request: Request, expectedToken: string) {
    const url = new URL(request.url);
    return (
        url.searchParams.get(PLAN_UI_TOKEN_QUERY) === expectedToken ||
        request.headers.get(PLAN_UI_TOKEN_HEADER) === expectedToken
    );
}

export function withWorkspaceCwdHeader(request: Request, cwd: string) {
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
