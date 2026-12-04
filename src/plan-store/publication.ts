import { checkoutWorkRecords } from "@runwield/plans/checkout-work-records";
import { checkoutPlanAccess } from "@runwield/plans/checkout-access";
import { checkoutPlanPublication } from "@runwield/plans/checkout-publication";
import { readPlanPackagePublicationForCheckout } from "@runwield/plans/package-storage";
import { settleManagedPublication } from "@runwield/plans/managed-publication";
import { managedPlanStoreActive } from "@runwield/plans/managed-project-connection";
import type { WorkRecordMnemotecaPort } from "@runwield/plans/work-record-mnemoteca";
import type { PublicationAttempt } from "@runwield/workflow/publication";
import { getExecutionPublicationPolicy } from "../shared/settings.ts";
import { settlePreparedRecord } from "@runwield/plans/prepared-work-record";
import { planRecordingSourceRoot } from "./recording.ts";

/** Settings are resolved at the execution host and retained by Plans before Recorder work. */
export async function preparePlanInPlacePublication(root: string, planName: string): Promise<boolean> {
    if (!checkoutPlanAccess.hasCanonicalAccess()) return false;
    return await checkoutPlanPublication.prepareInPlace(
        planName,
        getExecutionPublicationPolicy(planRecordingSourceRoot(root)),
    );
}

/** Complete Recorder persistence once the Plan owner has recorded in-place delivery. */
export async function settlePackageInPlace(
    root: string,
    planName: string,
    mnemotecaPort: WorkRecordMnemotecaPort,
    expectedPlanId: string,
    expectedAttemptId?: string,
): Promise<void> {
    await checkoutWorkRecords.settleInPlace(root, planName, mnemotecaPort, {
        expectedPlanId,
        expectedAttemptId,
        publicationPolicy: getExecutionPublicationPolicy(planRecordingSourceRoot(root)),
    });
}

/** Settle recording through the same personal owner that retains the published Plan. */
export async function settlePlanPublicationRecording(
    root: string,
    attempt: PublicationAttempt,
    mnemotecaPort: WorkRecordMnemotecaPort,
): Promise<string | undefined> {
    if (!attempt.packageInput) return undefined;
    if (managedPlanStoreActive()) {
        await settleManagedPublication(root, attempt.packageInput);
        return undefined;
    }
    await checkoutWorkRecords.retainPublishedSource(root, attempt);
    return await settlePreparedRecord(
        root,
        await readPlanPackagePublicationForCheckout(root, attempt.packageInput),
        mnemotecaPort,
    );
}
