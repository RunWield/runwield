import source from "@runwield/browser-review/static/workspace-shell?raw";
import type { APIRoute } from "astro";

export const prerender = false;

export const GET: APIRoute = () =>
    new Response(source, {
        headers: { "content-type": "text/javascript; charset=utf-8", "cache-control": "no-store" },
    });
