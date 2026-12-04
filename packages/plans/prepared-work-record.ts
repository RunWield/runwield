import { join } from "node:path";
import { projects, type ProjectStoreIdentity } from "@runwield/projects";
import { workRecordIndex } from "./work-record-index.ts";
import type { HostRecorderState } from "./validation-checkpoint.ts";
import { normalizeRecorderOutput, workRecords } from "./work-records.ts";
import {
    currentWorkRecordOwner,
    requireOwnedWorkRecordFiles,
    withWorkRecordMutation,
    workRecordFiles,
    type RecordingPreparation,
} from "./work-record-files.ts";
import {
    findWorkRecordById,
    replaceWorkRecord,
    retainWorkRecordLocation,
    workRecordDigest,
} from "./work-record-store.ts";
import { approveWorkRecord } from "./work-records/lifecycle.ts";
import { applyWorkRecordSupersession } from "./work-record-supersession.ts";
import type { PackagePublicationManifest } from "./store.ts";
import type { WorkRecordMnemotecaPort } from "./work-record-mnemoteca.ts";

export async function readPreparedPackageRecord(attemptId: string): Promise<RecordingPreparation | null> {
    const state = await requireOwnedWorkRecordFiles().readPreparation(attemptId);
    if (state?.sections !== undefined) normalizeRecorderOutput(state.sections);
    return state;
}

/** Return an attempt's durable record identity after its delivery owner has been verified. */
export async function readReservedPackageRecordId(owner: ProjectStoreIdentity, attemptId: string) {
    return (await workRecordFiles.forOwner(owner).readPreparation(attemptId))?.recordId;
}

export async function inspectPreparedPackageRecord(attemptId: string) {
    const state = await readPreparedPackageRecord(attemptId);
    return state
        ? { recordId: state.recordId, accepted: Boolean(state.sections), retained: Boolean(state.record) }
        : null;
}

export async function reservePreparedPackageRecord(
    attemptId: string,
    checkpoint?: HostRecorderState,
): Promise<RecordingPreparation> {
    const files = requireOwnedWorkRecordFiles();
    const prepared = checkpoint
        ? await files.restorePreparationCheckpoint(attemptId, checkpoint)
        : await files.reservePreparation(attemptId);
    if (prepared.sections !== undefined) normalizeRecorderOutput(prepared.sections);
    return prepared;
}

/** Invoked after a matching durable delivery receipt; no Git mutation is part of record settlement. */
export type PreparedRecordDelivery = Pick<
    PackagePublicationManifest,
    "attemptId" | "preparedRecord" | "copies" | "repositoryId"
>;
export async function settlePreparedRecord(
    cwd: string,
    manifest: PreparedRecordDelivery,
    mnemotecaPort: WorkRecordMnemotecaPort,
    executionRepositoryRoot?: string,
): Promise<string | undefined> {
    const copy = manifest.preparedRecord;
    if (!copy) return undefined;
    const frozen = workRecords.documents.parse(copy.text, { path: copy.path, relativePath: copy.path });
    return await withWorkRecordMutation(async () => {
        const recordId = frozen.attrs.recordId;
        const current = await findWorkRecordById(cwd, recordId);
        if (!current) throw new Error("Prepared canonical Work Record is missing; delivery remains confirmed.");
        const files = requireOwnedWorkRecordFiles();
        const preparation = await readPreparedPackageRecord(manifest.attemptId);
        if (!preparation || preparation.recordId !== recordId || preparation.record?.text !== copy.text)
            throw new Error("Retained recording preparation does not match delivery.");
        if (!preparation.settled) {
            const owner = currentWorkRecordOwner()!;
            if (
                manifest.copies.some(
                    (item) => item.kind === "work-record" && item.path === copy.path && item.text === copy.text,
                )
            )
                await retainWorkRecordLocation(recordId, {
                    kind: "copy",
                    sourcePath: join(
                        executionRepositoryRoot ?? projects.home.requireCheckout(owner).checkoutRoot,
                        copy.path,
                    ),
                    repositoryId: manifest.repositoryId,
                    repositoryPath: copy.path,
                    digest: workRecordDigest(copy.text),
                });
            // Preserve later archive, supersession, or editor changes during replay.
            if (
                (current.attrs.status === "approved" || current.attrs.status === "pending_verification") &&
                !current.attrs.archivedAt &&
                !current.attrs.supersededBy &&
                current.body === frozen.body &&
                (current.attrs.status !== "pending_verification" || current.markdown === copy.text)
            ) {
                const declared = frozen.attrs.supersedes;
                const predecessors: string[] = [];
                for (const id of Array.isArray(declared) ? declared : declared ? [declared] : []) {
                    const predecessor = await findWorkRecordById(cwd, id);
                    if (predecessor && (!predecessor.attrs.supersededBy || predecessor.attrs.supersededBy === recordId))
                        predecessors.push(id);
                }
                if (predecessors.length) {
                    const result = await applyWorkRecordSupersession(cwd, {
                        successorRecordId: recordId,
                        predecessorRecordIds: predecessors,
                        mnemotecaPort,
                    });
                    if (result.indexWarning) return result.indexWarning;
                }
                const settled = await findWorkRecordById(cwd, recordId);
                if (!settled) throw new Error("Prepared canonical Work Record is missing.");
                // Approval follows retained locations and all declared relationships.
                if (settled.attrs.status === "pending_verification" && settled.markdown === copy.text)
                    await replaceWorkRecord(
                        cwd,
                        settled,
                        workRecords.documents.format(approveWorkRecord(settled.attrs), settled.body),
                    );
            }
            await files.writePreparation({ ...preparation, settled: true });
        }

        const record = await findWorkRecordById(cwd, recordId);
        if (!record) throw new Error("Prepared canonical Work Record is missing.");
        try {
            await workRecordIndex.sync(cwd, record, { mnemotecaPort });
        } catch (error) {
            return `Delivery is confirmed. Work Record index synchronization can retry: ${error instanceof Error ? error.message : String(error)}`;
        }
        return undefined;
    });
}

/** An accepted preparation can outlive the selected package or the execution checkout. */
export async function unfinishedRecordingPins() {
    const records = new Set<string>();
    const plans = new Set<string>();
    const attempts = new Set<string>();
    if (!currentWorkRecordOwner()) return { records, plans, attempts };
    for (const attemptId of await requireOwnedWorkRecordFiles().listPreparationAttempts()) {
        const state = await readPreparedPackageRecord(attemptId);
        if (!state) throw new Error("Cannot verify Recorder pins for a missing preparation.");
        if (state.settled) continue;
        attempts.add(state.attemptId);
        records.add(state.recordId.toLowerCase());
        for (const proposal of state.sections?.supersessionProposals || [])
            records.add(proposal.recordId.toLowerCase());
        if (state.record) {
            const { attrs } = workRecords.documents.parse(state.record.text);
            for (const id of attrs.provenance?.sourcePlans || []) plans.add(id);
            for (const id of [attrs.supersedes || []].flat()) records.add(id.toLowerCase());
        }
    }
    return { records, plans, attempts };
}
