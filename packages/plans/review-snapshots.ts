import type { PlanFrontMatter } from "./document.ts";
import { planDocumentMarkdown, injectFrontMatter } from "./format.ts";
import { checkoutPlanDocumentFiles } from "./checkout-plan-document-files.ts";
import { checkoutPlanDocuments } from "./checkout-plan-documents.ts";
import { currentPackageSelection } from "./project-workflow-scope.ts";
import { projectPlanFiles } from "./project-plan-files.ts";
import { StalePlanWriteError } from "./store-errors.ts";

import { checkoutPlanAccess } from "./checkout-access.ts";

/** Coherent review documents and retained inputs for the selected Plan. */
export async function preparePlanReviewDocument(path: string, expectedRevision?: string) {
    const selection = currentPackageSelection();
    if (!selection) {
        const document = await checkoutPlanDocumentFiles.read(path);
        if (document.kind !== "loaded") {
            if (document.kind === "malformed") throw document.error;
            throw new Error("The Plan could not be opened for review. Your files have not been changed.");
        }
        if (expectedRevision && document.revision !== expectedRevision)
            throw new StalePlanWriteError(expectedRevision, document.revision);
        return { document, packageInput: undefined };
    }
    return await projectPlanFiles.forOwner(selection.identity).captureReviewDocument(selection, expectedRevision);
}

/** Capture against an already displayed revision; retained legacy review needs no package input. */
export async function capturePlanReviewInput(cwd: string, planName: string, expectedRevision: string) {
    return await checkoutPlanAccess.withWorkflow(cwd, planName, async () => {
        if (!currentPackageSelection()) return undefined;
        const plan = await checkoutPlanDocuments.open(cwd).load(planName);
        if (!plan) throw new Error("The selected Plan is unavailable.");
        return (await preparePlanReviewDocument(plan.path, expectedRevision)).packageInput;
    });
}

/** Render metadata only for retained legacy review documents; canonical prose stays metadata-free. */
export function renderPlanReviewMarkdown(body: string, attrs: Partial<PlanFrontMatter>): string {
    return currentPackageSelection() ? body : planDocumentMarkdown(injectFrontMatter(body, attrs));
}
