import { checkoutPlanDocuments } from "@runwield/plans/checkout-plan-documents";
import { managedPlanStoreActive } from "@runwield/plans/managed-project-connection";
import { PLAN_DEFINITION_FIELDS } from "@runwield/plans/format";
import type { PlanDefinitionChanges } from "@runwield/plans/format";
import type { PlanHumanReviewMetadata } from "@runwield/plans/lifecycle";
import { currentManagedRetainedExecution } from "@runwield/plans/managed-retained-execution";
import { StalePlanWriteError } from "@runwield/plans/store";
import {
    recordManagedDeviation,
    saveManagedDefinition,
    saveManagedValidationCheckpoint,
    recordManagedHumanReview,
    saveManagedEpicReview,
} from "./managed.ts";
import { type PlanFrontMatter } from "@runwield/plans";
import { updatePlanFrontMatter } from "@runwield/plans/checkout-plan-writes";
import { updatePackageWorkflowMetadata } from "@runwield/plans/lifecycle-metadata";
import { hasRetainedCheckoutSource } from "@runwield/plans/retained-checkout";

export interface PlanWritePrecondition {
    expectedRevision: string;
    expectedControllerRevision?: number;
    expectedPlanId?: string;
}

/** Change authoring facts without allowing a caller to overwrite lifecycle or execution evidence. */
export async function savePlanDefinition(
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
    if (precondition.expectedPlanId && !hasRetainedCheckoutSource(cwd))
        return await updatePackageWorkflowMetadata(
            { planId: precondition.expectedPlanId },
            changes,
            precondition.expectedRevision,
        );
    return await updatePlanFrontMatter(cwd, name, changes, {}, precondition);
}

/** A validation writer replaces only its checkpoint, under the Plan and controller preconditions it observed. */
export async function savePlanValidationCheckpoint(
    cwd: string,
    name: string,
    checkpoint: PlanFrontMatter["validationCheckpoint"],
    precondition: PlanWritePrecondition,
) {
    if (managedPlanStoreActive())
        return await saveManagedValidationCheckpoint(cwd, name, checkpoint, precondition.expectedRevision);
    return await updatePlanFrontMatter(cwd, name, { validationCheckpoint: checkpoint }, {}, precondition);
}

/** Retain an Epic review without changing its lifecycle or publication proof. */
export async function saveEpicIntegrationReview(
    cwd: string,
    name: string,
    review: PlanFrontMatter["epicIntegrationReview"],
    precondition: PlanWritePrecondition,
) {
    if (managedPlanStoreActive()) return await saveManagedEpicReview(cwd, name, review, precondition.expectedRevision);
    return await updatePlanFrontMatter(cwd, name, { epicIntegrationReview: review }, {}, precondition);
}

import { withPlanLock } from "@runwield/plans/checkout-locks";
import { checkoutPlanAccess } from "@runwield/plans/checkout-access";
import { appendPlanDeviation, type PlanDeviationProposal } from "@runwield/plans/format";
/** Persist a confirmed requirement replacement against the exact Plan that was shown for confirmation. */
export async function recordPlanDeviation(
    cwd: string,
    name: string,
    proposal: PlanDeviationProposal,
    expectedRevision: string,
) {
    if (managedPlanStoreActive()) return await recordManagedDeviation(cwd, name, proposal, expectedRevision);
    return await checkoutPlanAccess.withWorkflow(cwd, name, () =>
        withPlanLock(cwd, name, async () => {
            const plan = await checkoutPlanDocuments.open(cwd).load(name);
            if (!plan || plan.revision !== expectedRevision)
                throw new StalePlanWriteError(expectedRevision, plan?.revision || "missing");
            const appended = appendPlanDeviation(plan.attrs.planDeviations, proposal);
            await updatePlanFrontMatter(cwd, name, { planDeviations: appended.entries }, plan.attrs, {
                expectedRevision,
            });
            return appended;
        }),
    );
}

/** Record the Code Review outcome without exposing an arbitrary metadata transition. */
export async function recordPlanHumanReview(
    cwd: string,
    planName: string,
    metadata: PlanHumanReviewMetadata,
): Promise<void> {
    if (managedPlanStoreActive()) return await recordManagedHumanReview(cwd, planName, metadata);
    const { runPlanFrontMatterTransition } = await import("./transitions.ts");
    const result = await runPlanFrontMatterTransition({
        projectRoot: currentManagedRetainedExecution()?.attempt.path || cwd,
        planName,
        operation: "validation_human_review_metadata",
        updates: {
            humanReviewMode: metadata.humanReviewMode,
            humanReviewDecision: metadata.humanReviewDecision,
            humanReviewedAt: metadata.humanReviewedAt,
        },
    });
    if (result.status !== "committed") throw new Error(result.message || "Code Review outcome needs recovery.");
}
