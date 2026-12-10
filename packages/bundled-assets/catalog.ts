import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const modulePath = fileURLToPath(import.meta.url);
const moduleDir = dirname(modulePath);
// Source and installed workspaces colocate catalog.ts with its assets. Bun's
// executable and the root SSR bundle resolve embedded assets from the entrypoint.
const bundledAssetsRoot =
    basename(modulePath) === "catalog.ts" ? moduleDir : join(moduleDir, "packages", "bundled-assets");

export const PROMPT_TEMPLATES_DIR = join(bundledAssetsRoot, "prompt-templates");
export const SKILLS_DIR = join(bundledAssetsRoot, "skills");
export const SNIP_FILTERS_DIR = join(bundledAssetsRoot, "snip-filters");
