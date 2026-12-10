import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { PLANS_DIR_NAME, type PlanFrontMatterInput } from "../format.ts";
import { storedCheckoutPlanPath } from "../checkout-plan-read.ts";
import { saveRetainedCheckoutPlan } from "../checkout-plan-writes.ts";
import { prepareWorktreeRegistry } from "../checkout-worktree-registry.ts";
import { saveLocalPlan } from "../project-plan-authoring.ts";
import type { PlanWriteOptions } from "../checkout-plan-mutations.ts";

export function getPlansDir(cwd: string): string {
    return join(cwd, PLANS_DIR_NAME);
}

export async function ensurePlansDir(cwd: string): Promise<string> {
    const dir = getPlansDir(cwd);
    await mkdir(dir, { recursive: true });
    return dir;
}

export { storedCheckoutPlanPath as getStoredPlanPath };

/**
 * Save a plan to the plans directory with front matter.
 *
 * @param {string} cwd - Project root
 * @param {string} planName - Filename without .md (e.g., "add-dark-mode-toggle")
 * @param {string} content - Plan markdown content
 * @param {PlanFrontMatterInput} [fmOverrides] - Front matter fields, including preserved unknown metadata
 * @param {PlanWriteOptions} [options]
 * @returns {Promise<string>} The full path where the plan was saved
 */
export async function savePlan(
    cwd: string,
    planName: string,
    content: string,
    fmOverrides: PlanFrontMatterInput = {},
    options: PlanWriteOptions = {},
): Promise<string> {
    const localPath = await saveLocalPlan(cwd, planName, content, fmOverrides, options);
    if (localPath !== null) return localPath;
    await prepareWorktreeRegistry(cwd);
    return (await saveRetainedCheckoutPlan(cwd, planName, content, fmOverrides, options)).path;
}

export {
    clearPlanCollaborationMetadata,
    createPulledCollaborationPlan,
    updatePlanCollaborationMetadata,
} from "../checkout-plan-mutations.ts";
