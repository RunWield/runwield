import type { BrowserPort } from "@runwield/resources/browser";

export interface SavedMarkdownOptions {
    title: string;
    markdown: string;
    browser: BrowserPort;
    readAttachment?(digest: string): Promise<Uint8Array>;
}

const attachmentPath = /^\/?attachments\/([a-f0-9]{64})$/;
const pngSignature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function rasterImageType(bytes: Uint8Array): string | undefined {
    const header = Buffer.from(bytes.buffer, bytes.byteOffset, Math.min(bytes.byteLength, 12));
    if (header.subarray(0, 8).equals(pngSignature)) return "image/png";
    if (header[0] === 0xff && header[1] === 0xd8 && header[2] === 0xff) return "image/jpeg";
    if (/^GIF8[79]a$/.test(header.toString("latin1", 0, 6))) return "image/gif";
    if (header.toString("latin1", 0, 4) === "RIFF" && header.toString("latin1", 8, 12) === "WEBP") return "image/webp";
    return undefined;
}

export async function savedAttachmentResponse(
    digest: string,
    read: NonNullable<SavedMarkdownOptions["readAttachment"]>,
): Promise<Response> {
    let bytes: Uint8Array;
    try {
        bytes = await read(digest);
    } catch {
        return new Response("Not found", { status: 404 });
    }
    const type = rasterImageType(bytes);
    const headers = new Headers({
        "Content-Type": type ?? "application/octet-stream",
        "Cache-Control": "no-store",
        "Content-Security-Policy": "sandbox; default-src 'none'",
        "Referrer-Policy": "no-referrer",
        "X-Content-Type-Options": "nosniff",
    });
    if (!type) headers.set("Content-Disposition", `attachment; filename="${digest}"`);
    return new Response(Uint8Array.from(bytes), { headers });
}

export async function startSavedMarkdownReadSurface({
    title,
    markdown,
    browser,
    readAttachment,
}: SavedMarkdownOptions) {
    const token = crypto.randomUUID();
    const done = Promise.withResolvers<void>();
    const query = new URLSearchParams({ token });
    const closePath = `/api/review/exit?${query}`;
    const attachments = new Set<string>();
    const rendered = Bun.markdown.html(markdown, {
        noHtmlBlocks: true,
        noHtmlSpans: true,
    });
    const content = readAttachment
        ? new HTMLRewriter()
              .on("a[href], img[src]", {
                  element(element) {
                      const attribute = element.tagName === "a" ? "href" : "src";
                      const link = element.getAttribute(attribute)?.replace(/^\.\//, "") ?? "";
                      const digest = attachmentPath.exec(link)?.[1];
                      if (!digest) return;
                      attachments.add(digest);
                      element.setAttribute(attribute, `/attachments/${digest}?${query}`);
                  },
              })
              .transform(rendered)
        : rendered;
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
        img { max-width: 100%; height: auto; }
        pre, table { overflow: auto; }
        pre { padding: 1rem; border: 1px solid currentColor; }
    </style>
</head>
<body>
    <header>
        <strong>${Bun.escapeHTML(title)}</strong>
        <form action="${closePath}" method="post"><button>Close</button></form>
    </header>
    <main>${content}</main>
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
            const digest = attachmentPath.exec(url.pathname)?.[1];
            if (request.method === "GET" && readAttachment && digest && attachments.has(digest)) {
                return savedAttachmentResponse(digest, readAttachment);
            }
            if (request.method !== "GET" || url.pathname !== "/review/plan") {
                return new Response("Not found", { status: 404 });
            }
            return new Response(html, {
                headers: {
                    "Content-Type": "text/html; charset=utf-8",
                    "Cache-Control": "no-store",
                    "Content-Security-Policy":
                        "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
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
