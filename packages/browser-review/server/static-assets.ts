import { readFile } from "node:fs/promises";
import { extname, join } from "node:path";
import { RUNWIELD_ROOT } from "@runwield/resources/runtime-root";
import { renderRunWieldThemeCss } from "@runwield/design-system/theme-bridge";
import { readWorkspaceStyles } from "../workspace-styles.ts";
import { ASTRO_RUNTIME_DIR, ASTRO_SOURCE_DIST_DIR } from "./astro-renderer.ts";
import {
    SIDEBAR_MOTION_JS_URL,
    SIDEBAR_MOTION_SOURCE,
    SIDEBAR_MOTION_URL,
    transpileSidebarMotionScript,
    WORKSPACE_PWA_PATHS,
} from "./public-workspace-assets.ts";
import type { createWorkspaceRouter } from "./router.ts";
import { workspacePwaResponse } from "./workspace-pwa.ts";

const WORKSPACE_DIR = join(RUNWIELD_ROOT, "packages", "browser-review");
const DESIGN_SYSTEM_DIR = join(RUNWIELD_ROOT, "packages", "design-system");
const STYLES_PATH = join(WORKSPACE_DIR, "static", "styles.css");
const TOKENS_CSS_PATH = join(DESIGN_SYSTEM_DIR, "tokens.css");
const COMPONENTS_CSS_PATH = join(DESIGN_SYSTEM_DIR, "components.css");
const WORKSPACE_CSS_PATH = join(WORKSPACE_DIR, "static", "workspace.css");
const SIDEBAR_MOTION_PATH = join(RUNWIELD_ROOT, SIDEBAR_MOTION_SOURCE);
const WORKSPACE_SHELL_JS_PATH = join(WORKSPACE_DIR, "static", "workspace-shell.ts");
const LOGO_PATH = join(RUNWIELD_ROOT, "brand", "logo.svg");
const ASTRO_SOURCE_CLIENT_ASSET_DIR = join(ASTRO_SOURCE_DIST_DIR, "client", "_astro");
const ASTRO_RUNTIME_CLIENT_ASSET_DIR = join(ASTRO_RUNTIME_DIR, "client", "_astro");

export function registerStaticRoutes<State>(app: ReturnType<typeof createWorkspaceRouter<State>>) {
    for (const path of WORKSPACE_PWA_PATHS) app.get(path, () => workspacePwaResponse(path));
    app.get("/styles.css", async () => await handleStaticRoute("/styles.css"));
    app.get("/tokens.css", async () => await handleStaticRoute("/tokens.css"));
    app.get("/components.css", async () => await handleStaticRoute("/components.css"));
    app.get("/workspace.css", async () => await handleStaticRoute("/workspace.css"));
    app.get("/workspace-shell.js", async () => await handleStaticRoute("/workspace-shell.js"));
    app.get("/design-system/panel-icon.ts", async () => await handleStaticRoute("/design-system/panel-icon.ts"));
    app.get(SIDEBAR_MOTION_JS_URL, async () => await handleStaticRoute(SIDEBAR_MOTION_URL));
    app.get(SIDEBAR_MOTION_URL, async () => await handleStaticRoute(SIDEBAR_MOTION_URL));
    app.get("/theme.css", async () => await handleStaticRoute("/theme.css"));
    app.get("/brand/logo.svg", async () => await handleStaticRoute("/brand/logo.svg"));
    app.get("/_astro/:asset", async (ctx) => await handleStaticRoute(ctx.url.pathname));
}

export async function handleStaticRoute(pathname: string) {
    if (pathname === "/design-system/panel-icon.ts") {
        return await textFileResponse(join(DESIGN_SYSTEM_DIR, "panel-icon.ts"), "text/javascript; charset=utf-8");
    }
    if (pathname === SIDEBAR_MOTION_URL || pathname === SIDEBAR_MOTION_JS_URL) {
        return await textFileResponse(SIDEBAR_MOTION_PATH, "text/javascript; charset=utf-8");
    }
    if (pathname === "/styles.css") return await textFileResponse(STYLES_PATH, "text/css; charset=utf-8");
    if (pathname === "/tokens.css") return await textFileResponse(TOKENS_CSS_PATH, "text/css; charset=utf-8");
    if (pathname === "/components.css") return await textFileResponse(COMPONENTS_CSS_PATH, "text/css; charset=utf-8");
    if (pathname === "/workspace.css") return await textFileResponse(WORKSPACE_CSS_PATH, "text/css; charset=utf-8");
    if (pathname === "/workspace-shell.js") {
        return await textFileResponse(WORKSPACE_SHELL_JS_PATH, "text/javascript; charset=utf-8");
    }
    if (pathname === "/theme.css") {
        const css = renderRunWieldThemeCss();
        return new Response(css, {
            headers: {
                "content-type": "text/css; charset=utf-8",
                "cache-control": "no-store",
            },
        });
    }
    if (pathname === "/brand/logo.svg") return await textFileResponse(LOGO_PATH, "image/svg+xml; charset=utf-8");
    if (pathname.startsWith("/_astro/")) return await handleAstroAsset(pathname);
    return new Response("Not found", { status: 404 });
}

async function handleAstroAsset(pathname: string) {
    const encodedName = pathname.slice("/_astro/".length);
    let assetName = "";
    try {
        assetName = decodeURIComponent(encodedName);
    } catch {
        return new Response("Not found", { status: 404 });
    }
    if (!assetName || assetName.includes("..") || assetName.includes("/")) {
        return new Response("Not found", { status: 404 });
    }

    const runtimeAssetName = getOpaqueWorkspaceAssetName(assetName);
    const assetPaths = [
        join(ASTRO_SOURCE_CLIENT_ASSET_DIR, assetName),
        join(ASTRO_RUNTIME_CLIENT_ASSET_DIR, runtimeAssetName),
    ];
    for (const assetPath of assetPaths) {
        try {
            const body = await readFile(assetPath);
            return new Response(body, {
                headers: {
                    "content-type": contentTypeForAsset(assetName),
                    "cache-control": "public, max-age=31536000, immutable",
                },
            });
        } catch {
            // Try the source build after the opaque runtime build, or vice versa.
        }
    }
    return new Response("Not found", { status: 404 });
}

function getOpaqueWorkspaceAssetName(name: string) {
    return [".js", ".jsx", ".mjs", ".cjs", ".ts", ".tsx", ".mts", ".cts"].includes(extname(name).toLowerCase())
        ? `${name}.asset`
        : name;
}

function contentTypeForAsset(path: string) {
    const extension = extname(path);
    if (extension === ".css") return "text/css; charset=utf-8";
    if (extension === ".js" || extension === ".mjs") return "text/javascript; charset=utf-8";
    if (extension === ".svg") return "image/svg+xml; charset=utf-8";
    if (extension === ".png") return "image/png";
    if (extension === ".jpg" || extension === ".jpeg") return "image/jpeg";
    if (extension === ".webp") return "image/webp";
    if (extension === ".wasm") return "application/wasm";
    if (extension === ".woff2") return "font/woff2";
    return "application/octet-stream";
}

async function textFileResponse(path: string, contentType: string) {
    try {
        const body =
            path === SIDEBAR_MOTION_PATH
                ? transpileSidebarMotionScript(await readFile(path, "utf8"))
                : path === WORKSPACE_CSS_PATH
                  ? await readWorkspaceStyles(path)
                  : await readFile(path, "utf8");
        return new Response(body, { headers: { "content-type": contentType } });
    } catch {
        return new Response("Not found", { status: 404 });
    }
}
