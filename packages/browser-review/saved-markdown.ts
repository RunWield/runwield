import type { BrowserPort } from "@runwield/resources/browser";

export interface SavedMarkdownOptions {
    title: string;
    markdown: string;
    browser: BrowserPort;
}

export async function startSavedMarkdownReadSurface({ title, markdown, browser }: SavedMarkdownOptions) {
    const token = crypto.randomUUID();
    const done = Promise.withResolvers<void>();
    const query = new URLSearchParams({ token });
    const closePath = `/api/review/exit?${query}`;
    const html = `<!doctype html>
<html lang="en">
<head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <title>${Bun.escapeHTML(title)}</title>
    <style>
        html { color-scheme: light dark; }
        body { max-width: 48rem; margin: 2rem auto; padding: 0 1rem; font: 1rem/1.6 system-ui; }
        header { display: flex; gap: 1rem; align-items: center; justify-content: space-between; }
        pre, table { overflow: auto; }
        pre { padding: 1rem; border: 1px solid currentColor; }
    </style>
</head>
<body>
    <header>
        <strong>${Bun.escapeHTML(title)}</strong>
        <form action="${closePath}" method="post"><button>Close</button></form>
    </header>
    <main>${Bun.markdown.html(markdown, { noHtmlBlocks: true, noHtmlSpans: true })}</main>
</body>
</html>`;
    const server = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch(request) {
            const url = new URL(request.url);
            if (url.searchParams.get("token") !== token) return new Response("Not found", { status: 404 });
            if (request.method === "POST" && url.pathname === "/api/review/exit") {
                done.resolve();
                return new Response("You can close this tab.");
            }
            if (request.method !== "GET" || url.pathname !== "/review/plan") {
                return new Response("Not found", { status: 404 });
            }
            return new Response(html, {
                headers: {
                    "Content-Type": "text/html; charset=utf-8",
                    "Cache-Control": "no-store",
                    "Content-Security-Policy":
                        "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
                    "Referrer-Policy": "no-referrer",
                },
            });
        },
    });
    const url = new URL(`/review/plan?${query}`, server.url).href;
    try {
        const opened = await browser.open(url);
        return {
            url,
            opened,
            waitForDecision: () => done.promise,
            async stop() {
                done.resolve();
                await server.stop();
            },
        };
    } catch (error) {
        await server.stop(true);
        throw error;
    }
}
