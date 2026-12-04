import { checkoutPlanAccess } from "./checkout-access.ts";
import { withPlanLock } from "./checkout-locks.ts";
import { checkoutPlanDocuments } from "./checkout-plan-documents.ts";
import { updatePlanFrontMatter } from "./checkout-plan-writes.ts";
import type { PlanFrontMatter } from "./document.ts";
import {
    appendPlanDeviation,
    PLAN_DEFINITION_FIELDS,
    type PlanDefinitionChanges,
    type PlanDeviationProposal,
} from "./format.ts";
import {
    recordManagedDeviation,
    saveManagedDefinition,
    saveManagedValidationCheckpoint,
    saveManagedEpicReview,
} from "./managed-checkout-plan-updates.ts";
import { managedPlanStoreActive } from "./managed-project-connection.ts";
import { PlanAccessMismatchError, StalePlanWriteError } from "./store-errors.ts";

export interface PlanWritePrecondition {
    expectedRevision: string;
    expectedControllerRevision?: number;
    expectedPlanId?: string;
}

/** Change authoring facts without allowing a caller to overwrite lifecycle or execution evidence. */
async function saveDefinition(
    cwd: string,
    name: string,
    changes: PlanDefinitionChanges,
    precondition: PlanWritePrecondition,
) {
    for (const field of Object.keys(changes))
        if (!PLAN_DEFINITION_FIELDS.some((allowed) => allowed === field))
            throw new Error(`Plan definition cannot change protected field: ${field}`);
    if (managedPlanStoreActive())
        return await saveManagedDefinition(
            cwd,
            name,
            changes,
            precondition.expectedRevision,
            precondition.expectedPlanId,
        );
    return await updatePlanFrontMatter(cwd, name, changes, {}, precondition);
}

/** A validation writer replaces only its checkpoint, under the Plan and controller preconditions it observed. */
async function saveValidationCheckpoint(
    cwd: string,
    name: string,
    checkpoint: PlanFrontMatter["validationCheckpoint"],
    precondition: PlanWritePrecondition,
) {
    if (managedPlanStoreActive())
        return await saveManagedValidationCheckpoint(
            cwd,
            name,
            checkpoint,
            precondition.expectedRevision,
            precondition.expectedPlanId,
        );
    return await updatePlanFrontMatter(cwd, name, { validationCheckpoint: checkpoint }, {}, precondition);
}

/** Retain an Epic review without changing its lifecycle or publication proof. */
async function saveEpicIntegrationReview(
    cwd: string,
    name: string,
    review: PlanFrontMatter["epicIntegrationReview"],
    precondition: PlanWritePrecondition,
) {
    if (managedPlanStoreActive())
        return await saveManagedEpicReview(
            cwd,
            name,
            review,
            precondition.expectedRevision,
            precondition.expectedPlanId,
        );
    return await updatePlanFrontMatter(cwd, name, { epicIntegrationReview: review }, {}, precondition);
}

interface ConfirmedPlanDeviationSource {
    expectedRevision: string;
    /** An absent ID represents an unidentified retained document. */
    expectedPlanId: string | undefined;
}

/** Persist a confirmed requirement replacement against the exact Plan that was shown for confirmation. */
async function recordDeviation(
    cwd: string,
    name: string,
    proposal: PlanDeviationProposal,
    { expectedRevision, expectedPlanId }: ConfirmedPlanDeviationSource,
) {
    if (managedPlanStoreActive())
        return await recordManagedDeviation(cwd, name, proposal, expectedRevision, expectedPlanId);
    return await checkoutPlanAccess.withWorkflow(cwd, name, () =>
        withPlanLock(cwd, name, async () => {
            const plan = await checkoutPlanDocuments.open(cwd).load(name);
            if (!plan || plan.revision !== expectedRevision)
                throw new StalePlanWriteError(expectedRevision, plan?.revision || "missing");
            if (plan.attrs.planId !== expectedPlanId)
                throw new PlanAccessMismatchError("The confirmed Plan identity changed.");
            const appended = appendPlanDeviation(plan.attrs.planDeviations, proposal);
            await updatePlanFrontMatter(cwd, name, { planDeviations: appended.entries }, plan.attrs, {
                expectedRevision,
                expectedPlanId,
            });
            return appended;
        }),
    );
}

/** Checked writes for the Plan definition and named Workflow evidence. */
export const checkoutPlanUpdates = {
    saveDefinition,
    saveValidationCheckpoint,
    saveEpicIntegrationReview,
    recordDeviation,
};
