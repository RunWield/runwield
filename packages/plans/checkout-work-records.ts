import type { NonGitDeliveryEvidence } from "./controller-state.ts";
import { checkoutPlanAccess } from "./checkout-access.ts";
import { checkoutPlanPublication } from "./checkout-publication.ts";
import { withOrderedTransitionResources } from "./checkout-locks.ts";
import { readPlanPackagePublicationForCheckout } from "./package-storage.ts";
import { settlePreparedRecord } from "./prepared-work-record.ts";
import type { DeliverySourceAttempt } from "./published-source-evidence.ts";
import { readPublishedDeliverySources } from "./published-sources.ts";
import {
    inspectPublishedWorkRecordSource,
    preparePublishedWorkRecordSource,
    retainPublishedWorkRecordSource,
} from "./published-recording-source.ts";
import type { ExecutionPublicationPolicy } from "./publication-copies.ts";
import { workRecordIndex } from "./work-record-index.ts";
import type { WorkRecordMnemotecaPort } from "./work-record-mnemoteca.ts";
import {
    listWorkRecords,
    readWorkRecordCreation,
    replaceWorkRecord,
    withLocalWorkRecordMutation,
} from "./work-record-store.ts";
import { documents } from "./work-records/documents.ts";
import { approveWorkRecord } from "./work-records/lifecycle.ts";
import { checkoutPlanDocuments } from "./checkout-plan-documents.ts";
import { isChildFeaturePlan, isProjectPlan, type PlanFrontMatter } from "./format.ts";
import { recordingAttemptKey } from "./work-records/sources.ts";
import {
    loadActiveSource,
    resolveTargetedWorkRecordSource,
    retainedInPlaceCheckout,
} from "./work-records/checkout-sources.ts";
import type { WorkRecordSource } from "./work-records.ts";
import { previewBackfill } from "./work-records/backfill.ts";
import { importWorkRecords } from "./work-records/import.ts";
import { recordWorkRecord } from "./work-records/recording.ts";
import { workRecordCollections } from "./project-store-collections.ts";

export type {
    WorkRecordBackfillDisposition,
    WorkRecordBackfillEligible,
    WorkRecordBackfillPreview,
    WorkRecordBackfillSkipped,
    WorkRecordBackfillSource,
    WorkRecordBackfillSourceKind,
} from "./work-records/backfill.ts";
export type {
    WorkRecordRecorder,
    WorkRecordRecorderResult,
    WorkRecordRecorderSource,
    WorkRecordRecorderTask,
    WorkRecordRecordingIntent,
    WorkRecordRecordingOptions,
    WorkRecordRecordingResult,
    WorkRecordRecordingStage,
    WorkRecordRecordingTarget,
} from "./work-records/recording.ts";
export type { WorkRecordImportResult } from "./work-records/import.ts";
export type { WorkRecordSkipReason } from "./work-records/eligibility.ts";

interface InPlaceWorkRecordOptions {
    expectedPlanId?: string;
    expectedAttemptId?: string;
    publicationPolicy?: ExecutionPublicationPolicy;
}

/** Capture the original Epic before an ordinary in-place delivery launches its Recorder. */
async function bindRetainedInPlaceSource(
    cwd: string,
    planName: string,
): Promise<NonGitDeliveryEvidence["workRecordSource"]> {
    if (!retainedInPlaceCheckout(cwd)) return undefined;
    const plan = await loadActiveSource(cwd, planName);
    if (!plan || !isChildFeaturePlan(plan) || !plan.attrs.parentPlan) return undefined;
    const parent = await loadActiveSource(cwd, plan.attrs.parentPlan);
    return parent?.planId && isProjectPlan(parent.attrs) ? { planId: parent.planId } : undefined;
}

async function retainedWorkRecordMatches(
    cwd: string,
    plan: PlanFrontMatter,
    owner: WorkRecordSource,
    recordId: string,
): Promise<boolean> {
    const evidence = plan.deliveryEvidence?.mode === "non_git_in_place" && plan.deliveryEvidence.workRecordSource;
    if (evidence) {
        if (evidence.planId !== owner.planId) return false;
        if (evidence.recordId) return evidence.recordId === recordId;
        // A post-verification Recorder reserves its identity after the delivery evidence has been written.
        return (
            Boolean(owner.recordingAttemptId) &&
            (await readWorkRecordCreation(cwd, recordingAttemptKey(owner))) === recordId
        );
    }
    return (
        !isChildFeaturePlan({ attrs: plan }) ||
        (plan.validationCheckpoint?.hostRecorder?.recordId ?? plan.workRecord?.recordId) === recordId
    );
}

async function settleInPlaceWorkRecord(
    cwd: string,
    planName: string,
    mnemotecaPort: WorkRecordMnemotecaPort,
    options: InPlaceWorkRecordOptions = {},
): Promise<PlanFrontMatter["workRecord"]> {
    const retained = retainedInPlaceCheckout(cwd);
    if (!retained && checkoutPlanAccess.requiresWorkflow(cwd))
        return await checkoutPlanAccess.withWorkflow(
            cwd,
            planName,
            () => settleInPlaceWorkRecord(cwd, planName, mnemotecaPort, options),
            options.expectedPlanId,
        );
    const plans = checkoutPlanDocuments.open(cwd);
    const plan = await plans.load(planName);
    const planId = plan?.attrs.planId;
    if (options.expectedPlanId && planId !== options.expectedPlanId)
        throw new Error("In-place Work Record settlement belongs to another Plan.");

    if (options.publicationPolicy) {
        if (!planId || !options.expectedPlanId) throw new Error("In-place delivery requires its selected Plan ID.");
        await settleOwnedInPlaceWorkRecord(cwd, planName, mnemotecaPort, {
            planId,
            attemptId: options.expectedAttemptId,
            policy: options.publicationPolicy,
        });
        return;
    }
    if (plan?.attrs.status !== "verified" || plan.attrs.deliveryEvidence?.mode !== "non_git_in_place") return undefined;
    if (!planId) throw new Error("In-place Work Record settlement requires an identified Plan.");
    if (!retained) {
        const reference = await checkoutPlanPublication.readReference(cwd, planName, planId);
        if (!reference) throw new Error("The in-place delivery has no matching current receipt.");
        if (options.expectedAttemptId && options.expectedAttemptId !== reference.attemptId)
            throw new Error("The recorded in-place attempt changed.");
        await settleOwnedInPlaceWorkRecord(cwd, planName, mnemotecaPort, {
            planId,
            attemptId: options.expectedAttemptId,
            receipt: reference,
        });
        const { workRecordOwner } = await readPublishedDeliverySources(cwd, {
            phase: "publication_verified",
            packageInput: reference,
            planName,
            planId,
        });
        if (workRecordOwner?.attrs.workRecord?.status === "failed" && workRecordOwner.reservedRecordId) {
            const prepared = await inspectPublishedWorkRecordSource(cwd, planName);
            const writable = prepared?.kind === "ready" ? prepared.source : undefined;
            const backlink = writable?.attrs.workRecord;
            if (
                writable?.planId === workRecordOwner.planId &&
                writable.recordingAttemptId === reference.attemptId &&
                backlink?.recordId === workRecordOwner.reservedRecordId
            )
                return backlink;
        }
        return workRecordOwner?.attrs.workRecord;
    }
    if (
        options.expectedAttemptId &&
        options.expectedAttemptId !== (plan.attrs.inPlaceAttemptId ?? plan.attrs.retainedReviewExecution?.attemptId)
    )
        throw new Error("The recorded in-place attempt changed.");

    const { source } = await resolveTargetedWorkRecordSource(cwd, planName);
    const backlink = source?.attrs.workRecord;
    const recordId = backlink?.recordId;
    if (!source || !recordId) {
        if (!isChildFeaturePlan({ attrs: plan.attrs })) return backlink;
        return plan.attrs.deliveryEvidence.workRecordSource?.planId === source?.planId && backlink?.status === "failed"
            ? backlink
            : undefined;
    }
    return await withOrderedTransitionResources(
        cwd,
        [{ kind: "catalog" }, { kind: "plan", id: planName }, { kind: "plan", id: source.name }],
        async () => {
            retainedInPlaceCheckout(cwd);
            const current = await plans.load(planName);
            const owner = (await resolveTargetedWorkRecordSource(cwd, planName)).source;
            if (
                current?.attrs.planId !== planId ||
                current?.attrs.status !== "verified" ||
                current.attrs.deliveryEvidence?.mode !== "non_git_in_place" ||
                (current.attrs.inPlaceAttemptId ?? current.attrs.retainedReviewExecution?.attemptId) !==
                    (plan.attrs.inPlaceAttemptId ?? plan.attrs.retainedReviewExecution?.attemptId) ||
                !owner?.planId ||
                owner.planId !== source.planId ||
                owner.attrs.workRecord?.recordId !== recordId
            )
                throw new Error("The in-place Work Record owner changed; reload the Plan before retrying.");
            return await withLocalWorkRecordMutation(cwd, async () => {
                if (!(await retainedWorkRecordMatches(cwd, current.attrs, owner, recordId))) return undefined;
                const matches = (await listWorkRecords(cwd, { createDir: false })).filter(
                    (record) => record.attrs.recordId.toLowerCase() === recordId.toLowerCase(),
                );
                const record = matches[0];
                if (!record) throw new Error("The prepared in-place Work Record is missing.");
                if (
                    matches.length !== 1 ||
                    record.attrs.origin !== "internal" ||
                    !record.attrs.provenance?.sourcePlans?.includes(owner.planId)
                )
                    throw new Error("The prepared in-place Work Record does not belong to this Plan.");
                if (record.attrs.archivedAt || record.attrs.supersededBy) return owner.attrs.workRecord;
                if (record.attrs.status !== "approved" && record.attrs.status !== "pending_verification")
                    return owner.attrs.workRecord;
                const approved =
                    record.attrs.status === "pending_verification"
                        ? await replaceWorkRecord(
                              cwd,
                              record,
                              documents.format(approveWorkRecord(record.attrs), record.body),
                          )
                        : record;
                await workRecordIndex.sync(cwd, approved, { mnemotecaPort });
                return owner.attrs.workRecord;
            });
        },
    );
}

async function settlePublishedWorkRecord(
    cwd: string,
    attempt: DeliverySourceAttempt,
    mnemotecaPort: WorkRecordMnemotecaPort,
): Promise<string | undefined> {
    if (!attempt.packageInput) return undefined;
    await retainPublishedWorkRecordSource(cwd, attempt);
    const manifest = await readPlanPackagePublicationForCheckout(cwd, attempt.packageInput);
    return await settlePreparedRecord(cwd, manifest, mnemotecaPort);
}

async function settleOwnedInPlaceWorkRecord(
    cwd: string,
    planName: string,
    mnemotecaPort: WorkRecordMnemotecaPort,
    claim: Parameters<typeof checkoutPlanPublication.settleInPlace>[2],
): Promise<void> {
    await checkoutPlanPublication.withScope(cwd, planName, async () => {
        const delivery = await checkoutPlanPublication.settleInPlace(cwd, planName, claim);
        if (!delivery) throw new Error("In-place delivery requires its local owner.");
        const warning = await settlePreparedRecord(delivery.root, delivery.manifest, mnemotecaPort);
        if (warning) throw new Error(warning);
        await retainPublishedWorkRecordSource(delivery.root, {
            phase: "publication_verified",
            packageInput: delivery.reference,
            planName,
            planId: delivery.manifest.planId,
        });
    });
}

/** Resolve a canonical backlink on this host and keep historical checkout links usable. */
async function resolveBacklinkPath(cwd: string, backlink: PlanFrontMatter["workRecord"]): Promise<string | undefined> {
    if (backlink?.status !== "generated") return undefined;
    const legacyPath = backlink.path?.startsWith("work-records/") ? undefined : backlink.path;
    const { recordId } = backlink;
    if (!recordId) return legacyPath;
    return await workRecordCollections.withReadScope(
        cwd,
        async () => {
            const record = await workRecordCollections.forCheckout(cwd).read(recordId);
            return record ? workRecordCollections.displayPath(cwd, record) : legacyPath;
        },
        () => legacyPath,
    );
}

/** Work Record operations and delivery source authority at a Plan checkout. */
export const checkoutWorkRecords = {
    /** Import one Markdown file or a directory of Markdown files into the admitted personal store. */
    import: importWorkRecords,
    /** Record a completed delivery through its admitted owner. */
    record: recordWorkRecord,
    /** Review completed Plan sources and link estimates through passive owner reads. */
    previewBackfill,
    /** Read the active Plan's recording evidence without redirecting a child to its Epic. */
    readActiveSource: loadActiveSource,
    /** Locate a record attachment at its canonical path on the current host. */
    resolveBacklinkPath,
    /** Resolve an active recording owner and assemble its current and archived child evidence. */
    resolveSource: resolveTargetedWorkRecordSource,
    /** Inspect retained publication evidence without recreating a missing checkout document. */
    inspectPublishedSource: inspectPublishedWorkRecordSource,
    /** Prepare the saved publication source and the current owner revision for a deliberate Recorder retry. */
    preparePublishedSource: preparePublishedWorkRecordSource,
    /** Retain the proven publication source for future recording retries. */
    retainPublishedSource: retainPublishedWorkRecordSource,
    /** Retain the proven package source before settling its canonical Work Record and retrying the index. */
    settlePublished: settlePublishedWorkRecord,
    /** Capture the original Epic identity before retained non-Git verification. */
    bindRetainedInPlaceSource,
    /** Settle the Work Record through the admitted delivery owner and retry its derived index write. */
    settleInPlace: settleInPlaceWorkRecord,
} as const;
