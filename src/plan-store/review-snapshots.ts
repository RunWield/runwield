import { checkoutPlanDocumentFiles } from "@runwield/plans/checkout-plan-document-files";
import { checkoutPlanDocuments } from "@runwield/plans/checkout-plan-documents";
import { currentManagedPlanSelection } from "@runwield/plans/managed-plan-scope";
import { currentPackageSelection } from "@runwield/plans/project-workflow-scope";
import { projectPlanFiles } from "@runwield/plans/project-plan-files";
import { StalePlanWriteError } from "@runwield/plans/store";
import {
    managedPlanStoreActive,
    managedExecutionRoot,
    withManagedProjectConnection,
} from "@runwield/plans/managed-project-connection";
import { captureManagedReviewInput, readManagedPlan } from "@runwield/plans/managed-plan-client";
import { selectManagedPlan } from "@runwield/plans/managed-plan-review";

import { checkoutPlanAccess } from "@runwield/plans/checkout-access";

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
        const cwd = managedExecutionRoot();
        const document = await readManagedPlan(cwd, selected?.planId || path);
        if (!document) throw new Error("Review Plan is unavailable.");
        const packageInput = await captureManagedReview(
            cwd,
            document.attrs.planId!,
            expectedRevision || document.revision,
        );
        return { document, packageInput, access: checkoutPlanAccess.capture() };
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
        return { document, packageInput: undefined, access: undefined };
    }
    const captured = await projectPlanFiles
        .forOwner(selection.identity)
        .captureReviewDocument(selection, expectedRevision);
    return { ...captured, access: checkoutPlanAccess.capture() };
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
