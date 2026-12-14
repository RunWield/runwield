import type { AstroIntegration } from "astro";

export function planServerRoutes(): AstroIntegration {
    return {
        name: "runwield-plan-server",
        hooks: {
            "astro:config:setup": ({ injectRoute }) => {
                const review = new URL("./pages/shared-space.astro", import.meta.url);
                const api = new URL("./pages/shared-space-api.ts", import.meta.url);
                injectRoute({ pattern: "/p/[spaceId]", entrypoint: review });
                injectRoute({ pattern: "/api/spaces", entrypoint: api });
                injectRoute({ pattern: "/api/spaces/[...segments]", entrypoint: api });
            },
        },
    };
}
