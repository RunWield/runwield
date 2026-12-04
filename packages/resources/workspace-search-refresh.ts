import { createHash } from "node:crypto";
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { mkdir, realpath, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { getHomeDir } from "./home.ts";

function refreshDirectory() {
    return join(getHomeDir(), ".runwield-workspace-search-refresh");
}

function markerPath(directory: string, canonicalRoot: string) {
    const key = createHash("sha256").update(canonicalRoot).digest("hex").slice(0, 32);
    return join(directory, key);
}

/**
 * Marker path for one Project root. Writers and the owner service can hold
 * different spellings of the same root (symlinks, `/var` versus
 * `/private/var`), so the key is derived from the canonical real path.
 * @param {string} root
 */
export async function getWorkspaceSearchRefreshMarker(root: string) {
    const directory = refreshDirectory();
    // An unresolvable root still gets a stable marker key.
    const canonical = await realpath(root).catch(() => root);
    return markerPath(directory, canonical);
}

/**
 * Request an early rebuild of derived Workspace search data. Canonical writes
 * stay successful when Workspace is not running or the marker cannot be written.
 * @param {string} root
 */
export async function requestWorkspaceSearchRefresh(root: string) {
    try {
        const path = await getWorkspaceSearchRefreshMarker(root);
        await mkdir(dirname(path), { recursive: true });
        await writeFile(path, `${Date.now()}\n`);
    } catch {
        // Search is derived data. The bounded background scan remains the fallback.
    }
}

/** Request a refresh before a synchronous writer returns. */
export function requestWorkspaceSearchRefreshSync(root: string): void {
    try {
        const directory = refreshDirectory();
        let canonical = root;
        try {
            canonical = realpathSync.native(root);
        } catch {
            // An unresolvable root still gets a stable marker key.
        }
        mkdirSync(directory, { recursive: true });
        writeFileSync(markerPath(directory, canonical), `${Date.now()}\n`);
    } catch {
        // Search is derived data. The bounded background scan remains the fallback.
    }
}
