import { createRequire } from "node:module";
import { dirname, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import type { Plugin } from "vite";

const reviewStylesheet = createRequire(import.meta.url).resolve("@runwield/browser-review/react/plannotator.css");
const appSources = ["../components", "../react", "../../plan-server/react"].map((path) =>
    relative(dirname(reviewStylesheet), fileURLToPath(new URL(path, import.meta.url)))
        .split(sep)
        .join("/"),
);

export function reviewStyleSources(): Plugin {
    return {
        name: "runwield:review-style-sources",
        enforce: "pre",
        transform(css, id) {
            if (id.split("?")[0] !== reviewStylesheet.split(sep).join("/")) return;
            return `${css}\n${appSources.map((path) => `@source "${path}";`).join("\n")}\n`;
        },
    };
}
