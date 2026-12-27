/** Native Bun request/response HTTP serving. */
import { versions } from "node:process";

/** Bound listener address. TCP listeners report the selected port, including for port 0. */
export interface HttpAddress {
    transport: "tcp" | "udp" | "unix";
    /** Socket path for Unix listeners. */
    path?: string;
    /** TCP host, or an empty string for a Unix listener. */
    hostname: string;
    /** TCP port, or 0 for a Unix listener. */
    port: number;
}

export interface HttpServer {
    /** Address selected when the listener starts. */
    readonly addr: HttpAddress;
    /** Settles when the listener and its connections close. */
    readonly finished: Promise<void>;
    /** Stop accepting connections and wait for active requests to finish. */
    shutdown(): Promise<void>;
    /** Keep the Bun process alive while the server listens. */
    ref(): void;
    /** Let the process exit while the server is still listening. */
    unref(): void;
    /** Shut down gracefully when leaving an async disposal scope. */
    [Symbol.asyncDispose](): PromiseLike<void>;
}

export interface HttpServerOptions {
    /** TCP bind host. Defaults to Bun's host. */
    hostname?: string;
    /** TCP port. Use 0 to choose an available port, or omit it for Bun's default. */
    port?: number;
    /** Listen on a Unix socket in place of TCP when a path is supplied. */
    unix?: string;
    /** Force shutdown when aborted, including during graceful shutdown. */
    signal?: AbortSignal;
    /** Enable gzip for eligible responses when the request accepts it. */
    automaticCompression?: boolean;
    /** Receive the bound address in a microtask after startup. */
    onListen?(address: HttpAddress): void;
    /** Replace the logged, generic 500 response for request errors. */
    onError?(error: Error): Response | Promise<Response>;
}

/** Handle one HTTP request and return its response. */
export type HttpHandler = (request: Request) => Response | Promise<Response>;

function acceptsGzip(header: string): boolean {
    let wildcard = false;
    for (const item of header.toLowerCase().split(",")) {
        const [encoding, ...parameters] = item.trim().split(";");
        const quality = parameters.map((part) => part.trim()).find((part) => part.startsWith("q="));
        const accepted = quality === undefined || Number(quality.slice(2)) > 0;
        if (encoding === "gzip") return accepted;
        if (encoding === "*") wildcard = accepted;
    }
    return wildcard;
}

function compressResponse(request: Request, response: Response): Response {
    const type = response.headers.get("content-type") || "";
    if (
        request.method === "HEAD" ||
        !response.body ||
        response.status === 206 ||
        response.headers.has("content-encoding") ||
        /\bno-transform\b/i.test(response.headers.get("cache-control") || "") ||
        type.startsWith("text/event-stream") ||
        !/^(text\/|application\/(json|javascript|xml)|image\/svg\+xml)/i.test(type) ||
        !acceptsGzip(request.headers.get("accept-encoding") || "")
    )
        return response;
    const headers = new Headers(response.headers);
    headers.set("content-encoding", "gzip");
    headers.delete("content-length");
    const vary = headers.get("vary");
    if (!vary?.split(",").some((field) => ["accept-encoding", "*"].includes(field.trim().toLowerCase()))) {
        headers.set("vary", vary ? `${vary}, Accept-Encoding` : "Accept-Encoding");
    }
    const etag = headers.get("etag");
    if (etag && !etag.startsWith("W/")) headers.set("etag", `W/${etag}`);
    return new Response(response.body.pipeThrough(new CompressionStream("gzip")), {
        status: response.status,
        statusText: response.statusText,
        headers,
    });
}

/** Start a native Bun HTTP listener with no idle timeout. */
export function serveHttp(options: HttpServerOptions, handler: HttpHandler): HttpServer {
    if (!versions.bun) throw new Error("HTTP serving requires Bun");
    const requestOptions = {
        // Hosts cancel long-running streams through their own lifecycle.
        idleTimeout: 0,
        fetch: options.automaticCompression
            ? async (request: Request) => compressResponse(request, await handler(request))
            : handler,
        error:
            options.onError ||
            ((error: Error) => {
                console.error(error);
                return new Response("Internal Server Error", { status: 500 });
            }),
    };
    const server = options.unix
        ? // @ts-expect-error Bun accepts idleTimeout on Unix sockets but declares it only for TCP.
          Bun.serve({ ...requestOptions, unix: options.unix })
        : Bun.serve({ ...requestOptions, hostname: options.hostname, port: options.port });
    let resolveFinished!: () => void;
    let rejectFinished!: (error: Error) => void;
    const finished = new Promise<void>((resolve, reject) => {
        resolveFinished = resolve;
        rejectFinished = reject;
    });
    let stopping: Promise<void> | undefined;
    function stop(force: boolean): Promise<void> {
        if (stopping && force) void server.stop(true).catch(() => {});
        if (!stopping) {
            stopping = server
                .stop(force)
                .then(resolveFinished, (error: Error) => {
                    rejectFinished(error);
                    throw error;
                })
                .finally(() => options.signal?.removeEventListener("abort", abort));
        }
        return stopping;
    }
    function abort() {
        void stop(true).catch(() => {});
    }
    // Bun omits hostname and port only for Unix listeners.
    const addr: HttpAddress = options.unix
        ? { transport: "unix", path: options.unix, hostname: "", port: 0 }
        : { transport: "tcp", hostname: server.hostname!, port: server.port! };
    options.signal?.addEventListener("abort", abort, { once: true });
    if (options.signal?.aborted) abort();
    queueMicrotask(() => options.onListen?.(addr));
    return {
        addr,
        finished,
        shutdown: () => stop(false),
        ref: () => server.ref(),
        unref: () => server.unref(),
        [Symbol.asyncDispose]: () => stop(false),
    };
}
