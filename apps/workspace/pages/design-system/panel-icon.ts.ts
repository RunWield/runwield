import source from "@runwield/design-system/panel-icon?raw";
import type { APIRoute } from "astro";

export const prerender = false;

export const GET: APIRoute = () =>
    new Response(source, {
        headers: { "content-type": "text/javascript; charset=utf-8" },
    });
