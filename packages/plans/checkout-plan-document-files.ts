import { readFile } from "node:fs/promises";
import { test as hasFrontMatter } from "@runwield/parsing/front-matter";
import type { PlanFrontMatter } from "./document.ts";
import { getPlanRevisionForText, injectFrontMatter, parsePlanFrontMatter } from "./format.ts";
import { loadPlanFileStrict } from "./checkout-plan-read.ts";

type LoadExternalPlanResult = {
    path: string;
    markdown: string;
    attrs: PlanFrontMatter;
    body: string;
    revision: string;
};

async function loadExternalPlan(absolutePath: string): Promise<LoadExternalPlanResult> {
    const markdown = await readFile(absolutePath, "utf8");
    const { attrs, body } = parsePlanFrontMatter(markdown, {
        missingOrigin: "external",
    });
    // Include defaults in the returned Markdown without changing the file.
    if (!hasFrontMatter(markdown)) {
        const withFm = injectFrontMatter(markdown, { origin: "external" });
        return {
            path: absolutePath,
            markdown: withFm,
            attrs,
            body,
            revision: await getPlanRevisionForText(withFm),
        };
    }
    return { path: absolutePath, markdown, attrs, body, revision: await getPlanRevisionForText(markdown) };
}

async function inspectPlanFileStrict(filePath: string) {
    const result = await loadPlanFileStrict(filePath);
    return result.kind === "loaded"
        ? { ...result, pendingControllerRepairs: result.pendingControllerRepairs || [] }
        : result;
}

/** Explicit path reads for file-backed diagnostics, review and import. */
export const checkoutPlanDocumentFiles = {
    /** Read a filesystem document strictly and optionally skip its controller projection. */
    read: loadPlanFileStrict,
    /** Inspect a filesystem document and include its pending controller repairs. */
    inspect: inspectPlanFileStrict,
    /** Read external Markdown with transient defaults when front matter is absent. */
    readExternal: loadExternalPlan,
};
