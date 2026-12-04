import { checkoutPlanDocuments } from "@runwield/plans/checkout-plan-documents";
import { workRecordIndex } from "@runwield/plans/work-record-index";
import { workRecords } from "@runwield/plans/work-records";
/** Approve a prepared record after Core establishes non-Git in-place completion. */

import { findWorkRecordById, replaceWorkRecord } from "./store.js";
import { approveWorkRecord } from "./lifecycle.ts";
import type { WorkRecordMnemotecaPort } from "@runwield/plans/work-record-mnemoteca";

export async function completeInPlaceWorkRecord(
    cwd: string,
    planName: string,
    mnemotecaPort: WorkRecordMnemotecaPort,
): Promise<void> {
    const plan = await checkoutPlanDocuments.open(cwd).load(planName);
    if (plan?.attrs.status !== "verified" || plan.attrs.deliveryEvidence?.mode !== "non_git_in_place") return;
    const id = plan.attrs.workRecord?.recordId;
    if (!id) return;
    let record = await findWorkRecordById(cwd, id);
    if (!record) throw new Error("The prepared in-place Work Record is missing.");
    if (record.attrs.status === "pending_verification") {
        record = await replaceWorkRecord(
            cwd,
            record,
            workRecords.documents.format(approveWorkRecord(record.attrs), record.body),
        );
    }
    await workRecordIndex.sync(cwd, record, { mnemotecaPort });
}
