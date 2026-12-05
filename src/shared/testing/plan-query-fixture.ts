import { checkoutPlanStore } from "@runwield/plans/checkout-plan-store";
import { checkoutPlanArchive, type BulkArchiveOptions } from "@runwield/plans/checkout-archive";
import { plans } from "@runwield/plans";

export async function archivePlansByStatus(cwd: string, status: string, options: BulkArchiveOptions = {}) {
    return await (await checkoutPlanArchive.prepareBulk(cwd, status)).archive(options);
}

export {
    applyPlanReviewForExecution,
    applySharedPlanReviewDecision,
    type SharedPlanReviewActionOptions,
} from "../../plan-store/review.ts";
// The interruption and managed-owner process drivers still exercise the underlying transaction.
export { applySequenceReviewDecision, type SequenceDocumentDecision } from "../../plan-store/sequence-review.ts";

export { applySequencePlanReviewForWorkflow } from "../../plan-store/project-lifecycle.ts";

function fixturePlanStore(cwd: string) {
    const store = checkoutPlanStore.open(cwd);
    if (!store) throw new Error("Plan history requires an admitted Plan.");
    return store;
}

export async function listFixturePlanHistory(cwd: string, reference: string) {
    const store = fixturePlanStore(cwd);
    return await store.history.list(await store.resolveHistoryPlan(reference));
}

export async function readFixtureMilestone(cwd: string, reference: string, version: string) {
    const store = fixturePlanStore(cwd);
    return await store.history.read(await store.resolveHistoryPlan(reference), version);
}

export async function restoreFixtureMilestone(cwd: string, planId: string, version: string, expectedRevision: string) {
    if (!plans.identity.isValid(planId)) throw new Error("Plan history requires an admitted Plan.");
    const store = fixturePlanStore(cwd);
    return await store.history.restore(planId, version, expectedRevision);
}
