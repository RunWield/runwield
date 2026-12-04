import type { RetainedRecordingContext } from "@runwield/plans/managed-retained-execution";
import type { RetainedManagedExecution } from "@runwield/plans/managed-retained-execution";
/** Recording for an admitted original execution never imports its repository Plan into the catalog. */
import { workRecords, type GeneratedWorkRecordSections } from "@runwield/plans/work-records";
import { type HomeProjectOwner } from "@runwield/projects";
import { AsyncLocalStorage } from "node:async_hooks";
import { join } from "node:path";
import type { ManagedProjectStoreLaunch } from "../shared/remote/project-store-launch.ts";
import { readManagedRetainedRecordingProof } from "../shared/remote/project-store-launch.ts";
import {
    readRetainedManagedAttempt,
    readRetainedManagedExecution,
    readRetainedRecordingFiles,
    saveRetainedRecordingIdentity,
    saveRetainedRecordingLink,
    type RetainedRecordingIdentity,
} from "@runwield/plans/managed-retained-execution-files";
import { operationHash } from "@runwield/plans/operation-receipts";
import { withWorkRecordMutation } from "@runwield/plans/work-record-files";
import {
    readPreparedPackageRecord,
    reservePreparedPackageRecord,
    settlePreparedRecord,
} from "@runwield/plans/prepared-work-record";
import { generatePreparedPackageRecord } from "../shared/work-records/package-recording.ts";
import { SYSTEM_WORK_RECORD_MNEMOTECA_PORT } from "@runwield/plans/work-record-mnemoteca";
interface RetainedRecordingOwner {
    owner: HomeProjectOwner;
    execution: RetainedManagedExecution;
    source: RetainedRecordingIdentity;
}
const recordingOwners = new AsyncLocalStorage<RetainedRecordingOwner>();
export async function readRetainedRecordingContext(
    owner: HomeProjectOwner,
    launch: ManagedProjectStoreLaunch,
    reference: string,
    pendingPublication: boolean,
    attemptId?: string,
    signal?: AbortSignal,
): Promise<RetainedRecordingContext | undefined> {
    const execution =
        attemptId === undefined
            ? await readRetainedManagedExecution(owner, reference)
            : await readRetainedManagedAttempt(owner, reference, attemptId);
    if (!execution) return undefined;
    const { previous, recordingIdentity, workRecord } = await readRetainedRecordingFiles(
        owner,
        execution.planId,
        execution.attempt.id,
    );
    const { proof, sources, recordCopy } = await readManagedRetainedRecordingProof(
        launch,
        execution,
        previous,
        pendingPublication,
        signal,
    );
    if (
        recordingIdentity &&
        (!sources.workRecordOwner ||
            recordingIdentity.planId !== sources.workRecordOwner.planId ||
            recordingIdentity.name !== sources.workRecordOwner.name)
    )
        throw new Error("Retained recording owner changed after preparation.");
    const source = sources.workRecordOwner
        ? {
              ...sources.workRecordOwner,
              recordingAttemptId: execution.attempt.id,
              deliveryCheckpoint: execution.controller.state.validationCheckpoint ?? null,
              pendingPublication,
              attrs: {
                  ...sources.workRecordOwner.attrs,
                  ...(sources.workRecordOwner.planId === execution.planId ? execution.controller.state : {}),
                  workRecord,
              },
          }
        : undefined;
    return {
        execution,
        proof,
        source,
        recordCopy: recordCopy ?? undefined,
        preparation: (await readPreparedPackageRecord(execution.attempt.id)) ?? undefined,
    };
}
/** The canonical generator records provenance bookkeeping with the same owner as the retained controller. */
export async function recordRetainedRecordingBacklink(
    source: import("./recording.ts").PlanRecordingSource,
    workRecord: import("@runwield/plans").PlanFrontMatter["workRecord"],
): Promise<boolean> {
    const context = recordingOwners.getStore();
    if (!context) return false;
    if (
        source.planId !== context.source.planId ||
        source.name !== context.source.name ||
        source.recordingAttemptId !== context.execution.attempt.id
    )
        throw new Error("Recording backlink changed retained ownership.");
    await withWorkRecordMutation(() =>
        saveRetainedRecordingLink(
            context.owner,
            context.execution.planId,
            context.execution.attempt.id,
            context.source,
            workRecord,
        ),
    );
    return true;
}
export async function prepareRetainedRecord(
    owner: HomeProjectOwner,
    launch: ManagedProjectStoreLaunch,
    planId: string,
    attemptId: string,
    expectedRevision: string,
    pendingPublication: boolean,
    sections: GeneratedWorkRecordSections | null,
    signal?: AbortSignal,
) {
    return await withWorkRecordMutation(async () => {
        const context = await readRetainedRecordingContext(
            owner,
            launch,
            planId,
            pendingPublication,
            attemptId,
            signal,
        );
        if (!context?.source) throw new Error("Retained recording source is unavailable or changed.");
        const source = context.source;
        if (operationHash(JSON.stringify(context.execution.controller)) !== expectedRevision)
            throw new Error("Retained recording controller changed before preparation.");
        const sourceIdentity = { planId: source.planId, name: source.name };
        await saveRetainedRecordingIdentity(
            owner,
            context.execution.planId,
            context.execution.attempt.id,
            sourceIdentity,
        );
        const prepared = await reservePreparedPackageRecord(
            attemptId,
            context.execution.controller.state.validationCheckpoint?.hostRecorder,
        );
        if (sections) {
            const outcome = await recordingOwners.run(
                { owner, execution: context.execution, source: sourceIdentity },
                () =>
                    generatePreparedPackageRecord(
                        owner.executionAccountHome,
                        { ...source, preparation: { attemptId: prepared.attemptId, recordId: prepared.recordId } },
                        attemptId,
                        {
                            mnemotecaPort: SYSTEM_WORK_RECORD_MNEMOTECA_PORT,
                            runRecorderStep: () => Promise.resolve(sections),
                        },
                    ),
            );
            if (outcome.status !== "generated" && outcome.status !== "linked")
                throw new Error("Retained canonical recording remains pending.");
        }
        return { revision: operationHash(JSON.stringify(context.execution.controller)), recordId: prepared.recordId };
    });
}
export async function settleRetainedRecord(
    owner: HomeProjectOwner,
    launch: ManagedProjectStoreLaunch,
    planId: string,
    attemptId: string,
    signal?: AbortSignal,
): Promise<string | undefined> {
    return await withWorkRecordMutation(async () => {
        const context = await readRetainedRecordingContext(owner, launch, planId, false, attemptId, signal);
        if (!context) throw new Error("Retained recording attempt changed.");
        if (!context.preparation?.record) return undefined;
        if (context.proof.retainedPublicationPolicy?.workRecords) {
            const frozen = context.preparation.record;
            const { approveWorkRecord } = await import("@runwield/plans/work-records");
            const parsed = workRecords.documents.parse(frozen.text);
            const expected = workRecords.documents.format(approveWorkRecord(parsed.attrs), parsed.body);
            if (!context.recordCopy || context.recordCopy.path !== frozen.path || context.recordCopy.text !== expected)
                throw new Error("Retained delivered record differs from its canonical preparation.");
            const { retainWorkRecordLocation, workRecordDigest } = await import("@runwield/plans/work-record-store");
            await retainWorkRecordLocation(parsed.attrs.recordId, {
                kind: "copy",
                sourcePath: join(launch.cwd, context.recordCopy.path),
                repositoryId: owner.repositoryId,
                repositoryPath: context.recordCopy.path,
                digest: workRecordDigest(context.recordCopy.text),
            });
        }
        return await settlePreparedRecord(
            owner.executionAccountHome,
            {
                attemptId: context.execution.attempt.id,
                repositoryId: owner.repositoryId,
                preparedRecord: context.preparation.record,
                copies: [],
            },
            SYSTEM_WORK_RECORD_MNEMOTECA_PORT,
        );
    });
}
