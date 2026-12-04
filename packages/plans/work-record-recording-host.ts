import { checkoutPlanAccess } from "./checkout-access.ts";
import { currentManagedPlanSelection } from "./managed-plan-scope.ts";
import { managedRetainedExecutionActive } from "./managed-retained-execution.ts";
import { checkoutPlanDocuments } from "./checkout-plan-documents.ts";
import {
    assertReviewedBackfillEligibility,
    withLegacyBackfillSource,
    type ReviewedBackfillSelection,
} from "./work-records/backfill.ts";
import { buildActiveWorkRecordSource } from "./work-records/sources.ts";
import {
    DEFAULT_CLOSURE_REASON,
    evaluateWorkRecordSource,
    findLinkableExistingRecord,
    recordsBySourcePlanId,
    retainedRecordingId,
} from "./work-records/eligibility.ts";
import { listWorkRecords, readWorkRecordCreation } from "./work-record-store.ts";
import type { WorkRecordSource } from "./work-records.ts";

async function reconcileExistingRecord(checkout: string, source: WorkRecordSource, attemptKey: string) {
    const retainedId = retainedRecordingId(source);
    const reservedId = source.preparation ? undefined : await readWorkRecordCreation(checkout, attemptKey);
    if (retainedId && reservedId && retainedId.toLowerCase() !== reservedId.toLowerCase())
        throw new Error("The Recorder checkpoint belongs to a different Work Record identity.");
    const records = recordsBySourcePlanId(await listWorkRecords(checkout));
    return {
        retainedId,
        record: findLinkableExistingRecord(source, records, retainedId ?? reservedId ?? undefined),
    };
}

async function withReviewedActiveSource<T>(
    checkout: string,
    selection: ReviewedBackfillSelection,
    record: () => Promise<T>,
): Promise<T> {
    const { planName, planId } = selection;
    if (!planId) throw new Error("Admitted Work Record retry requires its observed Plan identity.");
    const retained = managedRetainedExecutionActive();
    if (retained && currentManagedPlanSelection()?.planId !== planId)
        throw new Error("The reviewed Plan is not the admitted retained execution.");
    const access = retained
        ? checkoutPlanAccess.capture()
        : await checkoutPlanAccess.select(checkout, planName, planId);
    if (!access) throw new Error("The backfill Plan is no longer admitted.");
    return await checkoutPlanAccess.withAccess(
        checkout,
        access,
        async () => {
            const current = await checkoutPlanDocuments.open(checkout).load(planName);
            if (!current || current.attrs.planId !== planId)
                throw new Error("The reviewed backfill Plan changed. Review the current preview before recording.");
            assertReviewedBackfillEligibility(buildActiveWorkRecordSource(planName, current), selection);
            return await record();
        },
        planName,
    );
}

/** Transitional Plans operations for the existing Recorder writer while it moves into its owner. */
export const workRecordRecordingHost = {
    evaluate: evaluateWorkRecordSource,
    reconcileExistingRecord,
    withLegacyBackfillSource,
    withReviewedActiveSource,
    defaultClosureReason: DEFAULT_CLOSURE_REASON,
} as const;
