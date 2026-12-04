import type { PlanFrontMatter } from "./document.ts";
import { planDocumentMarkdown, injectFrontMatter } from "./format.ts";
import { checkoutPlanDocumentFiles } from "./checkout-plan-document-files.ts";
import { checkoutPlanDocuments } from "./checkout-plan-documents.ts";
import { currentManagedPlanSelection } from "./managed-plan-scope.ts";
import { currentPackageSelection } from "./project-workflow-scope.ts";
import { projectPlanFiles } from "./project-plan-files.ts";
import { StalePlanWriteError } from "./store-errors.ts";
import {
    managedPlanStoreActive,
    managedExecutionRoot,
    withManagedProjectConnection,
} from "./managed-project-connection.ts";
import { captureManagedReviewInput, readManagedPlan } from "./managed-plan-client.ts";
import { selectManagedPlan } from "./managed-plan-review.ts";

import { checkoutPlanAccess } from "./checkout-access.ts";

async function captureManagedReview(cwd: string, reference: string, expectedRevision: string) {
    return await withManagedProjectConnection(async () => {
        const selection = await selectManagedPlan(cwd, reference);
        return await captureManagedReviewInput(cwd, selection.planId, expectedRevision);
    });
}

/** Coherent review documents and retained inputs for the selected Plan. */
export async function preparePlanReviewDocument(path: string, expectedRevision?: string) {
    if (managedPlanStoreActive()) {
        const selected = currentManagedPlanSelection();
        const managedRoot = managedExecutionRoot();
        const document = await readManagedPlan(managedRoot, selected?.planId || path);
        if (!document) throw new Error("Review Plan is unavailable.");
        const packageInput = await captureManagedReview(
            managedRoot,
            document.attrs.planId!,
            expectedRevision || document.revision,
        );
        return { document, packageInput };
    }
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
    if (managedPlanStoreActive()) return await captureManagedReview(cwd, planName, expectedRevision);
    return await checkoutPlanAccess.withWorkflow(cwd, planName, async () => {
        if (!currentPackageSelection()) return undefined;
        const plan = await checkoutPlanDocuments.open(cwd).load(planName);
        if (!plan) throw new Error("The selected Plan is unavailable.");
        return (await preparePlanReviewDocument(plan.path, expectedRevision)).packageInput;
    });
}

/** Render metadata only for retained legacy review documents; canonical prose stays metadata-free. */
export function renderPlanReviewMarkdown(body: string, attrs: Partial<PlanFrontMatter>): string {
    return currentPackageSelection() || currentManagedPlanSelection()
        ? body
        : planDocumentMarkdown(injectFrontMatter(body, attrs));
}
