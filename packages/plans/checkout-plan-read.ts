import { join, resolve } from "node:path";
import { readCheckoutMarkdown } from "./checkout-markdown.ts";
import { ProjectRuntimeReadPendingError, WORKFLOW_DETAILS_PENDING } from "@runwield/project-runtime/layout";
import { effectivePlanLifecycleAttrs } from "./controller-state.ts";
import type { PendingControllerRepair } from "./checkout-controller.ts";
import type { PlanFrontMatter } from "./document.ts";
import {
    canonicalizeStoredPlanName,
    isEpicArtifactPlanName,
    parsePlanTextStrict,
    PLANS_DIR_NAME,
    splitPlanMarkdownBody,
} from "./format.ts";
import { isRetainedOriginalDocument } from "./retained-checkout.ts";
import type { ProjectPlanReadAvailability as PlanReadAvailability } from "./store.ts";
import { inspectControllerView } from "./workflow-controller.ts";

/** @param {string} filePath */
export function planControllerLocation(filePath: string) {
    const path = resolve(filePath).replaceAll("\\", "/");
    const marker = `/${PLANS_DIR_NAME}/`;
    const split = path.lastIndexOf(marker);
    if (split < 0) return null;
    return { cwd: path.slice(0, split), planName: path.slice(split + marker.length).replace(/\.md$/, "") };
}

/** @returns {PlanReadAvailability} */
function pendingPlanReadAvailability(): PlanReadAvailability {
    return { kind: "pending", message: WORKFLOW_DETAILS_PENDING };
}

/** @param {PlanFrontMatter} attrs @param {PendingControllerRepair[]} [pendingControllerRepairs] */
function pendingControllerMetadata(attrs: PlanFrontMatter, pendingControllerRepairs: PendingControllerRepair[] = []) {
    return {
        attrs: effectivePlanLifecycleAttrs(attrs, {}),
        controllerRevision: 0,
        readAvailability: pendingPlanReadAvailability(),
        pendingControllerRepairs,
    };
}

/** @param {string} filePath @param {PlanFrontMatter} attrs */
export async function withControllerMetadata(filePath: string, attrs: PlanFrontMatter) {
    const location = planControllerLocation(filePath);
    if (!location) return pendingControllerMetadata(attrs);
    try {
        const view = await inspectControllerView(
            location.cwd,
            { planId: attrs.planId, planName: location.planName },
            attrs,
        );
        const readAvailability: PlanReadAvailability =
            attrs.planId && !view.pendingRepairs.length ? { kind: "ready" } : pendingPlanReadAvailability();
        return {
            attrs: effectivePlanLifecycleAttrs(attrs, view.state, view.publicationConfirmed),
            controllerRevision: view.revision,
            readAvailability,
            pendingControllerRepairs: view.pendingRepairs,
        };
    } catch (error) {
        if (error instanceof ProjectRuntimeReadPendingError) return pendingControllerMetadata(attrs);
        throw error;
    }
}

/**
 * Join strict document bytes with checked local controller evidence, without writes.
 * @param {string} markdown
 * @param {string} filePath
 * @param {string} [controllerPath] - Local document location for a Git snapshot.
 * @returns {Promise<PlanTextLoaded | PlanTextMalformed>}
 */
export async function inspectPlanTextStrict(markdown: string, filePath: string, controllerPath: string = filePath) {
    const parsed = await parsePlanTextStrict(markdown, filePath);
    if (parsed.kind !== "loaded") return parsed;
    const body =
        parsed.hasFrontMatter && isRetainedOriginalDocument(filePath, parsed.attrs.planId)
            ? splitPlanMarkdownBody(markdown).body
            : parsed.body;
    return { ...parsed, body, ...(await withControllerMetadata(controllerPath, parsed.attrs)) };
}

export function storedCheckoutPlanPath(cwd: string, planName: string): string {
    return join(cwd, PLANS_DIR_NAME, ...canonicalizeStoredPlanName(planName).segments) + ".md";
}

export async function readCheckoutPlanFile(path: string) {
    const source = await readCheckoutMarkdown(path);
    return source.kind === "read" ? await inspectPlanTextStrict(source.markdown, path) : source;
}

export async function readCheckoutPlan(cwd: string, name: string) {
    const path = storedCheckoutPlanPath(cwd, name);
    if (isEpicArtifactPlanName(canonicalizeStoredPlanName(name).name)) return { kind: "not_found" as const, path };
    return await readCheckoutPlanFile(path);
}
