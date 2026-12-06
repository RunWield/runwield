export { CLI_BIN } from "./shared/cli-name.ts";
/**
 * @module constants
 * Shared constants for RunWield CLI orchestration.
 */

import { join } from "node:path";
import { RUNWIELD_ROOT, RUNWIELD_SOURCE_ROOT } from "../runtime-root.ts";

export { describeUnsandboxedTestRun, getCwd, getHomeDir, isTestModulePath } from "@runwield/resources/home";

/** Fallback source-run invocation used in contributor docs and local dev. */
export const DEV_CLI_RUN = "bun apps/cli/cli.ts";

/**
 * Resolve a bundled passive resource for file APIs, not module imports.
 * Assets embedded with `deno compile --include` are rooted under `src/` in
 * both source runs and the compiled virtual filesystem.
 */
function resolveBundledResourcePath(...parts: string[]) {
    return join(RUNWIELD_SOURCE_ROOT, ...parts);
}

/** Directory containing bundled default prompt template markdown files. */
export const PROMPT_TEMPLATES_DIR = resolveBundledResourcePath("prompt-templates");

/** Directory containing bundled default skill definitions. */
export const SKILLS_DIR = resolveBundledResourcePath("skills");

/** Directory containing bundled Snip filter definitions. */
export const SNIP_FILTERS_DIR = resolveBundledResourcePath("snip-filters");

/** Path to the bundled Catppuccin Mocha theme JSON. */
export const CATPPUCCIN_MOCHA_THEME_PATH = join(RUNWIELD_ROOT, "packages", "terminal-theme", "catppuccin-mocha.json");
/** Directory name where canonical Work Record markdown files are stored. */
export const WORK_RECORDS_DIR_NAME = "docs/work-records";

/** User-facing label for the Work Records command group. */
export const WORK_RECORDS_COMMAND_LABEL = "wr";

/** Default bind host for the local read-only Plans Workspace. */
export const PLAN_UI_DEFAULT_HOST = "127.0.0.1";

/** Default Plans Workspace port. 0 asks the OS for an available random port. */
export const PLAN_UI_DEFAULT_PORT = 0;

/** User-facing label for the Plans Workspace subcommand. */
export const PLAN_UI_COMMAND_LABEL = "plans ui";
