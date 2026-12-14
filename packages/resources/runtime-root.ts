import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isStandaloneExecutable } from "./runtime-identity.ts";

const moduleDirectory = dirname(fileURLToPath(import.meta.url));

// Bun bundles this module into an entrypoint beside the embedded asset directories.
export const RUNWIELD_ROOT = isStandaloneExecutable() ? moduleDirectory : resolve(moduleDirectory, "../..");
