import type { AstroIntegration } from "astro";
import viteReact from "@vitejs/plugin-react";

/**
 * Astro React integration for Workspace.
 *
 * Uses local React client and server entrypoints to handle Astro virtual modules
 * and Vite React/Fast Refresh consistently across dev and compiled builds.
 */
export default function workspaceReact(): AstroIntegration {
    return {
        name: "@astrojs/react",
        hooks: {
            "astro:config:setup": ({ addRenderer, updateConfig, injectScript, command }) => {
                addRenderer({
                    name: "@astrojs/react",
                    clientEntrypoint: new URL("./react-client.ts", import.meta.url).href,
                    serverEntrypoint: new URL("./react-server.ts", import.meta.url).href,
                });
                updateConfig({
                    vite: {
                        plugins: [viteReact()],
                        optimizeDeps: {
                            include: ["@astrojs/react/client.js"],
                        },
                    },
                });
                if (command === "dev") {
                    injectScript(
                        "before-hydration",
                        `import RefreshRuntime from "/@react-refresh";
RefreshRuntime.injectIntoGlobalHook(window);
window.$RefreshReg$ = () => {};
window.$RefreshSig$ = () => (type) => type;
window.__vite_plugin_react_preamble_installed__ = true;`,
                    );
                }
            },
        },
    };
}
