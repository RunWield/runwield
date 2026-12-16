import { basename, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isStandaloneExecutable } from "./runtime-identity.ts";

const modulePath = fileURLToPath(import.meta.url);

export function resolveRuntimeRoot(path: string, standalone: boolean): string {
    const directory = dirname(path);
    if (standalone) return directory;
    if (
        basename(path) === "runtime-root.ts" &&
        basename(directory) === "resources" &&
        basename(dirname(directory)) === "packages"
    ) {
        return resolve(directory, "../..");
    }
    return directory;
}

// Bun bundles this module into an entrypoint beside the embedded or packaged asset directories.
export const RUNWIELD_ROOT = resolveRuntimeRoot(modulePath, isStandaloneExecutable());
