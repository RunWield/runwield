/**
 * The set of first-party source files, for tools that need to see all of them.
 *
 * Shared so the type checker and any future whole-tree tool agree on what "all our
 * source" means, rather than each carrying its own glob that can drift.
 */

import { dirname } from "node:path";
import { fileURLToPath as fromFileUrl } from "node:url";
import { listCiFiles } from "./ci-files.ts";

const REPO_ROOT = dirname(dirname(fromFileUrl(import.meta.url)));
const SOURCE_ROOTS = ["src", "apps", "scripts", "packages", "test-support/integration", "test-support/connect"];

/**
 * Directories that are not ours to check: vendored code, build output, and caches.
 *
 * Workspace and the shared browser UI use Astro's type checker and tsconfig.
 */
const SKIP_DIRS = new Set([".astro", ".vite", "_fresh", "coverage", "dist", "node_modules"]);

const SKIP_PATHS = new Set(["apps/workspace", "apps/plan-server/react", "packages/browser-review/react"]);

const SOURCE_FILE_PATTERN = /\.(?:jsx?|tsx?|mjs|mts)$/;

/** Every first-party source file, sorted for stable output. */
export async function walkSourceFiles(roots: string[] = SOURCE_ROOTS): Promise<string[]> {
    const files = await listCiFiles(REPO_ROOT);
    return files.filter((path) => {
        if (!SOURCE_FILE_PATTERN.test(path)) return false;
        if (!roots.some((root) => path === root || path.startsWith(`${root}/`))) return false;
        if ([...SKIP_PATHS].some((skipped) => path === skipped || path.startsWith(`${skipped}/`))) return false;
        return !path.split("/").some((part) => SKIP_DIRS.has(part));
    });
}
