type PathParameter<Path extends string> = Path extends `${string}:${infer Name}/${infer Rest}`
    ? Name | PathParameter<Rest>
    : Path extends `${string}:${infer Name}`
      ? Name
      : never;

type RouteParams = Record<string, string>;

interface WorkspaceRouteContext<State, Params = RouteParams> {
    req: Request;
    request: Request;
    url: URL;
    state: State;
    params: Params;
    next(): Promise<Response>;
}

type WorkspaceRouteHandler<State, Params = RouteParams> = (
    context: WorkspaceRouteContext<State, Params>,
) => Response | Promise<Response>;

interface WorkspaceRoute<State> {
    method: string;
    pattern: string;
    handler: WorkspaceRouteHandler<State>;
}

export function createWorkspaceRouter<State>() {
    const routes: WorkspaceRoute<State>[] = [];
    const middleware: WorkspaceRouteHandler<State>[] = [];
    let notFoundHandler: WorkspaceRouteHandler<State> = () => jsonNotFound();
    const add = <Path extends string>(
        method: string,
        pattern: Path,
        handler: WorkspaceRouteHandler<State, Record<PathParameter<Path>, string>>,
    ) => routes.push({ method, pattern, handler: handler as WorkspaceRouteHandler<State> });
    return {
        get: <Path extends string>(
            pattern: Path,
            handler: WorkspaceRouteHandler<State, Record<PathParameter<Path>, string>>,
        ) => add("GET", pattern, handler),
        post: <Path extends string>(
            pattern: Path,
            handler: WorkspaceRouteHandler<State, Record<PathParameter<Path>, string>>,
        ) => add("POST", pattern, handler),
        use: (handler: WorkspaceRouteHandler<State>) => middleware.push(handler),
        notFound: (handler: WorkspaceRouteHandler<State>) => {
            notFoundHandler = handler;
        },
        handler:
            () =>
            async (request: Request): Promise<Response> => {
                const url = new URL(request.url);
                const route = routes.find(
                    (candidate) => candidate.method === request.method && matchRoute(candidate.pattern, url.pathname),
                );
                const params = route ? matchRoute(route.pattern, url.pathname) : {};
                // The mode-specific middleware initializes state before the matched handler runs.
                const state = {} as State;
                const context = {
                    req: request,
                    request,
                    url,
                    params: params!,
                    state,
                    next: async () => await runMiddleware(0),
                };
                const runMiddleware = async (index: number): Promise<Response> => {
                    const item = middleware[index];
                    if (!item) return route ? await route.handler(context) : await notFoundHandler(context);
                    context.next = async () => await runMiddleware(index + 1);
                    return await item(context);
                };
                return await runMiddleware(0);
            },
    };
}

export function decodeRouteSegment(segment: string): string | undefined {
    try {
        return decodeURIComponent(segment);
    } catch {
        return undefined;
    }
}

function matchRoute(pattern: string, pathname: string) {
    const patternParts = pattern.split("/").filter(Boolean);
    const pathParts = pathname.split("/").filter(Boolean);
    if (patternParts.length !== pathParts.length) return null;
    const params: RouteParams = {};
    for (let index = 0; index < patternParts.length; index += 1) {
        const patternPart = patternParts[index];
        const pathPart = pathParts[index];
        if (patternPart.startsWith(":")) {
            const value = decodeRouteSegment(pathPart);
            if (value === undefined) return null;
            params[patternPart.slice(1)] = value;
        } else if (patternPart !== pathPart) return null;
    }
    return params;
}

export function jsonNotFound() {
    return Response.json(
        { error: "not_found", message: "Not found.", status: 404 },
        {
            status: 404,
            headers: { "cache-control": "no-store" },
        },
    );
}
