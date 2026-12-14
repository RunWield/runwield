import source from "@runwield/design-system/sidebar-motion?raw";
import { transpileSidebarMotionScript } from "@runwield/browser-review/server/public-workspace-assets";

export const prerender = false;

export const GET = () =>
    new Response(transpileSidebarMotionScript(source), {
        headers: { "content-type": "text/javascript; charset=utf-8" },
    });
