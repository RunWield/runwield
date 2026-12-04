import type { NonGitDeliveryEvidence } from "./controller-state.ts";
import { projects } from "@runwield/projects";
import { checkoutPlanAccess } from "./checkout-access.ts";
import { validatedRetainedCheckoutSource } from "./retained-checkout.ts";
import { managedPlanStoreActive } from "./managed-project-connection.ts";
import { checkoutPlanPublication } from "./checkout-publication.ts";
import { withOrderedTransitionResources } from "./checkout-locks.ts";
import { settlePreparedRecord } from "./prepared-work-record.ts";
import { readPublishedDeliverySources } from "./published-sources.ts";
import {
    assertPublishedWorkRecordRetry,
    inspectPublishedWorkRecordSource,
    preparePublishedWorkRecordSource,
    retainPublishedWorkRecordSource,
} from "./published-recording-source.ts";
import type { ExecutionPublicationPolicy } from "./publication-copies.ts";
import { workRecordIndex } from "./work-record-index.ts";
import type { WorkRecordMnemotecaPort } from "./work-record-mnemoteca.ts";
import {
    listLocalWorkRecords,
    readWorkRecordCreation,
    replaceWorkRecord,
    withLocalWorkRecordMutation,
} from "./work-record-store.ts";
import { documents } from "./work-records/documents.ts";
import { approveWorkRecord } from "./work-records/lifecycle.ts";
import { checkoutPlanDocuments } from "./checkout-plan-documents.ts";
import { checkoutPlanLocations } from "./checkout-plan-locations.ts";
import { isChildFeaturePlan, isPlannedChangeClassification, isProjectPlan, type PlanFrontMatter } from "./format.ts";
import {
    attachEpicChildren,
    buildActiveWorkRecordSource,
    isTerminalWorkRecordParent,
    loadArchiveWorkRecordSource,
    recordingAttemptKey,
} from "./work-records/sources.ts";
import type { WorkRecordSource } from "./work-records.ts";
import { previewBackfill } from "./work-records/backfill.ts";

export type {
    WorkRecordBackfillDisposition,
    WorkRecordBackfillEligible,
    WorkRecordBackfillPreview,
    WorkRecordBackfillSkipped,
    WorkRecordBackfillSource,
    WorkRecordBackfillSourceKind,
} from "./work-records/backfill.ts";
export type { WorkRecordSkipReason } from "./work-records/eligibility.ts";

interface TargetedWorkRecordSource {
    source?: WorkRecordSource;
    skipReason?: string;
    targetPlanName?: string;
}

async function loadActiveSource(cwd: string, name: string): Promise<WorkRecordSource | null> {
    const { plan } = await checkoutPlanLocations.inspect(cwd, name);
    return plan ? buildActiveWorkRecordSource(name, plan) : null;
}

async function withEpicChildren(cwd: string, source: WorkRecordSource): Promise<WorkRecordSource> {
    if (!isProjectPlan(source.attrs)) return source;
    const children: WorkRecordSource[] = [];
    const plans = checkoutPlanDocuments.open(cwd);
    for (const child of await plans.children(source.name)) {
        const loaded = await loadActiveSource(cwd, child.name);
        if (loaded) children.push(loaded);
    }
    for (const child of await plans.archives()) {
        if (!isPlannedChangeClassification(child.attrs.classification) || child.attrs.parentPlan !== source.name) {
            continue;
        }
        const loaded = await loadArchiveWorkRecordSource(plans, child);
        if (loaded) children.push(loaded);
    }
    return attachEpicChildren([source, ...children])[0] || source;
}

/**
 * Resolve a targeted active Plan to the source eligible for automatic generation.
 * Child Plans resolve to their parent Epic and skip quietly until the parent is terminal.
 */
async function resolveTargetedWorkRecordSource(
    cwd: string,
    planName: string,
    pendingPublication = false,
): Promise<TargetedWorkRecordSource> {
    const source = await loadActiveSource(cwd, planName);
    if (!source) return { skipReason: "plan_not_found", targetPlanName: planName };

    if (isChildFeaturePlan(source)) {
        const parentName = source.attrs.parentPlan || "";
        const parent = parentName ? await loadActiveSource(cwd, parentName) : null;
        if (!parent) return { skipReason: "parent_not_found", targetPlanName: parentName || planName };
        const delivery = source.attrs.deliveryEvidence;
        const retainedNonGit =
            (source.attrs.executionMode === "non_git_in_place" || delivery?.mode === "non_git_in_place") &&
            Boolean(retainedInPlaceCheckout(cwd));
        const binding = retainedNonGit && delivery?.mode === "non_git_in_place" ? delivery.workRecordSource : undefined;
        if (binding && binding.planId !== parent.planId)
            return { skipReason: "parent_identity_changed", targetPlanName: parent.name };
        const linkedRecordId = parent.attrs.workRecord?.recordId;
        const legacyRecordId =
            source.attrs.validationCheckpoint?.hostRecorder?.recordId ?? source.attrs.workRecord?.recordId;
        if (
            retainedNonGit &&
            source.attrs.status === "verified" &&
            !binding &&
            (!legacyRecordId || legacyRecordId !== linkedRecordId)
        )
            return { skipReason: "recording_source_unproved", targetPlanName: parent.name };
        const retainedAttempt = retainedNonGit
            ? (source.attrs.inPlaceAttemptId ??
              source.attrs.retainedReviewExecution?.attemptId ??
              source.attrs.verifiedAt)
            : undefined;
        const recordingAttemptId = retainedAttempt ? `in-place:${source.planId}:${retainedAttempt}` : undefined;
        const deliveryCheckpoint = source.attrs.validationCheckpoint ?? null;
        const reservedRecordId =
            binding?.recordId ??
            (binding && linkedRecordId && recordingAttemptId
                ? await readWorkRecordCreation(
                      cwd,
                      recordingAttemptKey({ ...parent, recordingAttemptId, deliveryCheckpoint }),
                  )
                : undefined);
        if (binding && linkedRecordId && reservedRecordId !== linkedRecordId)
            return { skipReason: "record_identity_changed", targetPlanName: parent.name };
        const parentWithChildren = await withEpicChildren(cwd, parent);
        if (
            !isTerminalWorkRecordParent(parentWithChildren.attrs) &&
            !(
                pendingPublication &&
                parentWithChildren.attrs.status === "reviewed" &&
                parentWithChildren.attrs.epicCompletionMode === "done_enough"
            )
        ) {
            return { skipReason: "parent_not_terminal", targetPlanName: parent.name };
        }
        return {
            source: {
                ...parentWithChildren,
                deliveryCheckpoint,
                ...(recordingAttemptId && { recordingAttemptId }),
                ...(reservedRecordId && { reservedRecordId }),
            },
            targetPlanName: parentWithChildren.name,
        };
    }

    return { source: await withEpicChildren(cwd, source), targetPlanName: source.name };
}

function retainedInPlaceCheckout(cwd: string) {
    const retained = validatedRetainedCheckoutSource(cwd);
    if (!retained) return undefined;
    const checkout = projects.checkout.inspect(cwd, { context: retained });
    if (checkout.kind !== "existing" || checkout.identity.checkoutId !== retained.checkoutId)
        throw new Error("In-place delivery belongs to another retained checkout.");
    return retained;
}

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
                const matches = (await listLocalWorkRecords(cwd, { createDir: false })).filter(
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

async function settleOwnedInPlaceWorkRecord(
    cwd: string,
    planName: string,
    mnemotecaPort: WorkRecordMnemotecaPort,
    claim: Parameters<typeof checkoutPlanPublication.settleInPlace>[2],
): Promise<void> {
    if (managedPlanStoreActive()) {
        await checkoutPlanPublication.settleInPlace(cwd, planName, claim);
        return;
    }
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

/** Work Record delivery and source authority at a Plan checkout. */
export const checkoutWorkRecords = {
    /** Review completed Plan sources and link estimates through passive owner reads. */
    previewBackfill,
    /** Read the active Plan's recording evidence without redirecting a child to its Epic. */
    readActiveSource: loadActiveSource,
    /** Resolve an active recording owner and assemble its current and archived child evidence. */
    resolveSource: resolveTargetedWorkRecordSource,
    /** Inspect retained publication evidence without recreating a missing checkout document. */
    inspectPublishedSource: inspectPublishedWorkRecordSource,
    /** Prepare the saved publication source and the current owner revision for a deliberate Recorder retry. */
    preparePublishedSource: preparePublishedWorkRecordSource,
    /** Verify a canonical retry before its authenticated owner reserves or writes a record. */
    assertPublishedRetry: assertPublishedWorkRecordRetry,
    /** Retain the proven publication source for future recording retries. */
    retainPublishedSource: retainPublishedWorkRecordSource,
    /** Capture the original Epic identity before retained non-Git verification. */
    bindRetainedInPlaceSource,
    /** Settle the Work Record through the admitted delivery owner and retry its derived index write. */
    settleInPlace: settleInPlaceWorkRecord,
} as const;
