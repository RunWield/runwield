# Native HTTP listener

`@runwield/resources/http-server` starts a native Bun listener and passes each request to the supplied handler.
Workspace servers, the remote control bridge, and the native Agent MCP bridge supply their own request handling
and access policy. Release smoke checks use the same entry point. The repository's `.bun-version` selects Bun
through `scripts/with-bun.sh` for builds and tests.

```ts
type HttpHandler = (request: Request) => Response | Promise<Response>;

interface HttpServerOptions {
    hostname?: string;
    port?: number;
    unix?: string;
    signal?: AbortSignal;
    automaticCompression?: boolean;
    onListen?(address: HttpAddress): void;
    onError?(error: Error): Response | Promise<Response>;
}

interface HttpAddress {
    transport: "tcp" | "udp" | "unix";
    path?: string;
    hostname: string;
    port: number;
}

interface HttpServer {
    readonly addr: HttpAddress;
    readonly finished: Promise<void>;
    shutdown(): Promise<void>;
    ref(): void;
    unref(): void;
    [Symbol.asyncDispose](): PromiseLike<void>;
}

declare function serveHttp(options: HttpServerOptions, handler: HttpHandler): HttpServer;
```

| Member                                     | Behavior                                                                                                                                                                                                                                                                                                                                                                                                           |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `hostname`, `port`, and `unix`             | A nonempty `unix` path selects a Unix socket and takes precedence over the TCP options. Otherwise Bun binds the supplied TCP host and port, with Bun's defaults for omitted values. Port `0` requests an available port.                                                                                                                                                                                           |
| `addr` and `onListen(address)`             | On return from `serveHttp`, `addr` contains `transport: "tcp"`, the hostname, and the bound port for TCP. For Unix it contains `transport: "unix"`, the socket path, an empty hostname, and port `0`. The optional callback receives the same address in a microtask after startup.                                                                                                                                |
| `onError(error)`                           | The optional handler returns the response for a request error. The default logs the error and returns a generic HTTP 500 response.                                                                                                                                                                                                                                                                                 |
| `automaticCompression`                     | Off by default. When enabled, it streams gzip for eligible text, JSON, JavaScript, XML, and SVG responses if `Accept-Encoding` permits gzip. It skips HEAD, partial responses, responses without a body, pre-encoded responses, responses marked `no-transform`, and server-sent events. When compressing, it removes `Content-Length`, adds `Accept-Encoding` to `Vary` when needed, and weakens a strong `ETag`. |
| `shutdown()` and `[Symbol.asyncDispose]()` | Both initiate the same graceful shutdown. The listener stops accepting connections and waits for active requests. Repeated calls return the same shutdown promise.                                                                                                                                                                                                                                                 |
| `signal` and `finished`                    | Aborting the signal closes active connections, including during graceful shutdown. `finished` resolves after the listener stops and rejects if shutdown fails. The caller can also await `finished` when a different part of the host initiates shutdown.                                                                                                                                                          |
| `ref()` and `unref()`                      | Control whether the open listener keeps the Bun process alive.                                                                                                                                                                                                                                                                                                                                                     |

The listener disables Bun's connection idle timeout to allow long-lived streams. Hosts decide when to cancel requests
and shut down the listener.

[Implementation](../../../packages/resources/http-server.ts) ·
[Listener tests](../../../packages/resources/http-server.test.ts) ·
[Unix socket review test](../../../packages/browser-review/server/review-host.test.ts)
