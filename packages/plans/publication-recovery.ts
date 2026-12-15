import { withMissingImportedExecutionRecovery } from "./imported-publication.ts";
import {
    packageRecordingReceipt,
    verifyPackageRecordingDelivery,
    withConfirmedPublication,
} from "./publication-retry.ts";
import { recordedPublicationClaim, verifyRecordedPublication } from "./recorded-publication.ts";

export type {
    PublicationPlanDocument,
    RecordedPublicationClaim,
    RecordedPublicationResult,
} from "./recorded-publication.ts";

/** Internal host operations for a retained Plan publication. */
export interface PlanPublicationRecovery {
    /** Read the publication claim carried by Plan front matter without contacting Git. */
    recordedClaim: typeof recordedPublicationClaim;
    /** Prove a recorded Plan completion with the applicable Git or legacy evidence. */
    inspectRecorded: typeof verifyRecordedPublication;
    /** Run an explicit recovery action in the scope of a missing original checkout. */
    withMissingImportedExecution: typeof withMissingImportedExecutionRecovery;
    /** Read a matching current or historical receipt for a retained recording source. */
    recordingReceipt: typeof packageRecordingReceipt;
    /** Confirm the retained delivery before an explicit recording retry. */
    verifyRecordingDelivery: typeof verifyPackageRecordingDelivery;
    /** Reuse verified execution-host evidence within one owner operation. */
    withConfirmedDelivery: typeof withConfirmedPublication;
}

export const planPublicationRecovery: PlanPublicationRecovery = {
    recordedClaim: recordedPublicationClaim,
    inspectRecorded: verifyRecordedPublication,
    withMissingImportedExecution: withMissingImportedExecutionRecovery,
    recordingReceipt: packageRecordingReceipt,
    verifyRecordingDelivery: verifyPackageRecordingDelivery,
    withConfirmedDelivery: withConfirmedPublication,
};
