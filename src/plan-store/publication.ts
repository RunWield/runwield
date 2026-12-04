import { checkoutPlanAccess } from "@runwield/plans/checkout-access";
import { checkoutPlanPublication } from "@runwield/plans/checkout-publication";
import { readPlanPackagePublicationForCheckout } from "@runwield/plans/package-storage";
import { settleManagedPublication } from "@runwield/plans/managed-publication";
import { retainPublishedWorkRecordSource } from "@runwield/plans/published-recording-source";
import { managedPlanStoreActive } from "@runwield/plans/managed-project-connection";
import type { WorkRecordMnemotecaPort } from "@runwield/plans/work-record-mnemoteca";
import type { PublicationAttempt } from "@runwield/workflow/publication";
import { getExecutionPublicationPolicy } from "../shared/settings.ts";
import { settlePreparedPackageRecord } from "../shared/work-records/package-recording.ts";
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
): Promise<void> {
    const delivery = await checkoutPlanPublication.settleInPlace(
        planName,
        getExecutionPublicationPolicy(planRecordingSourceRoot(root)),
    );
    if (!delivery) return;
    const { manifest, reference, root: ownerRoot } = delivery;
    const warning = await settlePreparedPackageRecord(ownerRoot, manifest, mnemotecaPort);
    if (warning) throw new Error(warning);
    await retainPublishedWorkRecordSource(ownerRoot, {
        phase: "publication_verified",
        packageInput: reference,
        planName,
        planId: manifest.planId,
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
    await retainPublishedWorkRecordSource(root, attempt);
    return await settlePreparedPackageRecord(
        root,
        await readPlanPackagePublicationForCheckout(root, attempt.packageInput),
        mnemotecaPort,
    );
}
