import source from "@runwield/design-system/components.css?raw";
import type { APIRoute } from "astro";

export const GET: APIRoute = () =>
    new Response(source, {
        headers: { "content-type": "text/css; charset=utf-8" },
    });
