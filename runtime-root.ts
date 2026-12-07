/**
 * Stable repository/runtime roots for source runs and bundled executables.
 *
 * This module lives at the repository root so source runs and the embedded
 * Bun filesystem resolve assets against the same directory layout.
 */

import { dirname } from "node:path";
import { fileURLToPath as fromFileUrl } from "node:url";

/** Root containing the embedded packages, app assets, and built bundles. */
export const RUNWIELD_ROOT = dirname(fromFileUrl(import.meta.url));
