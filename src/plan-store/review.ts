import { checkoutPlanLocations } from "@runwield/plans/checkout-plan-locations";
import { checkoutPlanDocuments } from "@runwield/plans/checkout-plan-documents";
import { managedPlanStoreActive } from "@runwield/plans/managed-project-connection";
import { currentPackageSelection } from "@runwield/plans/project-workflow-scope";
import { applyIndividualReview, type IndividualReviewDecisionOptions } from "@runwield/plans/individual-review";
import { applyManagedReview } from "@runwield/plans/managed-plan-review";
import { withOrderedTransitionResources } from "@runwield/plans/checkout-locks";
import { checkoutPlanAccess, type PlanAccess } from "@runwield/plans/checkout-access";
import { preparePlanWorkflow } from "./index.ts";

import { recordPlanEvent } from "./events.ts";
import { recordReviewTransitionOutcome } from "./transitions.ts";
import type { SharedPlanReviewActionResult } from "@runwield/plans/operation-receipts";
import { loadPlanActionEvidence } from "@runwield/plans/workflow-observations";

export interface SharedPlanReviewActionOptions extends IndividualReviewDecisionOptions {
    packageSelection?: PlanAccess;
    retainedReplay?: { required: boolean; refreshed: boolean };
}

const checkoutReviewObservation = {
    async admitCheckout(cwd: string, planName: string) {
        await preparePlanWorkflow(cwd, planName);
        const location = await checkoutPlanLocations.resolve(cwd, planName);
        return { documentRoot: location.documentRoot, planPath: location.plan?.path };
    },
    async readCheckoutLocation(cwd: string, planName: string) {
        const location = await checkoutPlanLocations.inspect(cwd, planName);
        return { documentRoot: location.documentRoot, planPath: location.plan?.path };
    },
    observeActionEvidence: loadPlanActionEvidence,
};

export async function applySharedPlanReviewDecision(
    options: SharedPlanReviewActionOptions,
): Promise<SharedPlanReviewActionResult> {
    if (managedPlanStoreActive()) return await applyManagedReview(options);
    if (!options.packageSelection && !currentPackageSelection()) {
        const selection = await checkoutPlanAccess.select(options.cwd, options.planName);
        if (selection) return await applySharedPlanReviewDecision({ ...options, packageSelection: selection });
    }
    if (options.packageSelection)
        return await checkoutPlanAccess.withAccess(
            options.cwd,
            options.packageSelection,
            () => applySharedPlanReviewDecisionInScope(options),
            options.planName,
        );
    return await applySharedPlanReviewDecisionInScope(options);
}
async function applySharedPlanReviewDecisionInScope(
    options: SharedPlanReviewActionOptions,
): Promise<SharedPlanReviewActionResult> {
    const { result, commit } = await applyIndividualReview(options, checkoutReviewObservation, options.retainedReplay);
    if (commit) await recordReviewTransitionOutcome(commit.projectRoot, options.planName, commit, commit.attemptId);
    return result;
}

/** Bind approval, readiness and the returned revision under the same owner locks. */
export async function applyPlanReviewForExecution(options: SharedPlanReviewActionOptions) {
    if (managedPlanStoreActive()) {
        const applied = await applyManagedReview(options, "prepare_execution");
        if (!applied.approved) return { ...applied, approvalControllerRevision: undefined };
        await recordPlanEvent({
            cwd: options.cwd,
            planName: options.planName,
            event: "readiness_passed",
            expectedRevision: applied.revision,
        });
        return {
            ...applied,
            approvalControllerRevision: (await checkoutPlanDocuments.open(options.cwd).load(options.planName))
                ?.controllerRevision,
        };
    }
    return await withOrderedTransitionResources(
        options.cwd,
        [{ kind: "catalog" }, { kind: "plan", id: options.planName }],
        async () => {
            const applied = await applySharedPlanReviewDecision(options);
            if (applied.cancellationReason || applied.recoveryRequired)
                throw new Error(applied.feedback || "The Plan changed. Reload this review.");
            if (!applied.approved) return { ...applied, approvalControllerRevision: undefined };
            await recordPlanEvent({
                cwd: options.cwd,
                planName: options.planName,
                event: "readiness_passed",
                currentStatus: "approved",
                expectedRevision: applied.revision,
            });
            const ready = await checkoutPlanDocuments.open(options.cwd).load(options.planName);
            if (!ready) throw new Error(`Plan not found: ${options.planName}`);
            return { ...applied, approvalControllerRevision: ready.controllerRevision };
        },
    );
}
