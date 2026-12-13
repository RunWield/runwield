import { env, versions } from "node:process";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL as toFileUrl } from "node:url";
import { RUNWIELD_ROOT } from "@runwield/resources/runtime-root";

// The Workspace build emits one renderer for the Workspace host, Plan Server, and
// standalone reviews. Source runs load the Astro output and packaged hosts can
// load the same renderer bundled into the portable runtime.
export const ASTRO_SOURCE_DIST_DIR = join(RUNWIELD_ROOT, "dist", versions.bun ? "workspace-bun" : "workspace");
export const ASTRO_RUNTIME_DIR = join(RUNWIELD_ROOT, "dist", "workspace-runtime");
const ASTRO_SOURCE_ENTRY_PATH = join(ASTRO_SOURCE_DIST_DIR, "server", "entry.mjs");
const ASTRO_RUNTIME_ENTRY_PATH = join(ASTRO_RUNTIME_DIR, "server.mjs");

type AstroHandle = (request: Request) => Response | Promise<Response>;

interface AstroRendererModule {
    handle?: AstroHandle;
}

let astroHandlePromise: Promise<AstroHandle | null> | null | undefined;
let astroImportFailure = false;

export function loadAstroHandle() {
    if (env.WLD_WORKSPACE_DISABLE_BUILT_SERVER === "1") return null;
    if (!astroHandlePromise) {
        astroHandlePromise = (async () => {
            const entryPaths = [ASTRO_SOURCE_ENTRY_PATH, ASTRO_RUNTIME_ENTRY_PATH];
            for (const entryPath of entryPaths) {
                try {
                    if (!(await isAstroEntryImportable(entryPath))) continue;
                    const entry: AstroRendererModule = await import(/* @vite-ignore */ toFileUrl(entryPath).href);
                    if (typeof entry.handle === "function") {
                        return entry.handle;
                    }
                } catch (error) {
                    astroImportFailure = true;
                    console.error(
                        `Workspace renderer module evaluation failed at ${entryPath}. Repair the build and restart the Workspace server; JavaScript may cache this failure.`,
                        error,
                    );
                    // Try the source build after the opaque runtime build, or vice versa.
                }
            }
            return null;
        })().then(
            (handle) => {
                if (!handle) astroHandlePromise = null;
                return handle;
            },
            (error) => {
                astroHandlePromise = null;
                throw error;
            },
        );
    }
    return astroHandlePromise;
}

async function isAstroEntryImportable(entryPath: string) {
    try {
        const source = await readFile(entryPath, "utf8");
        return source.includes('"key":');
    } catch {
        return false;
    }
}

export function workspaceBuildUnavailable() {
    return new Response(
        astroImportFailure
            ? "Workspace renderer module evaluation failed. Repair the build and restart the Workspace server; JavaScript may cache the failure."
            : "Workspace Astro build unavailable. Run `bun run workspace:build` before serving page routes.",
        {
            status: 503,
            headers: { "content-type": "text/plain; charset=utf-8" },
        },
    );
}

export function escapeHtml(value: string) {
    return String(value)
        .replaceAll("&", "&amp;")
        .replaceAll("<", "&lt;")
        .replaceAll(">", "&gt;")
        .replaceAll('"', "&quot;");
}
