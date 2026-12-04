import { saveRestoredPlan } from "./checkout-plan-writes.ts";
import { effectiveDeliveryBranch } from "@runwield/workflow-publication-format";
import { loadPlan } from "./checkout-plan-read.ts";
import { isChildFeaturePlan, isProjectPlan, type PlanFrontMatter } from "./format.ts";
import { loadPackageWorkflowPlan, selectedPackage, updatePackageWorkflowMetadata } from "./lifecycle-metadata.ts";
import { readManagedPlan } from "./managed-plan-client.ts";
import { managedPlanStoreActive } from "./managed-project-connection.ts";
import {
    readManagedDeliverySources,
    readManagedRecordingContext,
    settleManagedPublication,
} from "./managed-publication.ts";
import { readPlanPackage } from "./package-storage.ts";
import type { LoadedPlan } from "./project-plan-catalog.ts";
import { currentPackageSelection } from "./project-workflow-scope.ts";
import { samePackagePublicationReference } from "./publication-copies.ts";
import {
    confirmedPublication,
    git,
    publicationReference,
    readSource,
    type DeliverySourceAttempt,
} from "./published-source-evidence.ts";
import { readOwnerDeliverySources, readPublishedDeliverySources } from "./published-sources.ts";
import { attachEpicChildren } from "./work-records/sources.ts";
import type { WorkRecordSource } from "./work-records.ts";
import { findRecordingControllerByName, inspectControllerView, writeControllerState } from "./workflow-controller.ts";

interface CheckoutRecordingRepair {
    source: WorkRecordSource;
    commit: string;
}

type PublishedWorkRecordSource =
    | { kind: "ready"; source: WorkRecordSource }
    | { kind: "conflicting-record" }
    | ({ kind: "restore-checkout" } & CheckoutRecordingRepair);

function conflictsWithPublishedRetry(source: WorkRecordSource, workRecord: PlanFrontMatter["workRecord"]): boolean {
    return Boolean(
        source.attrs.workRecord?.status === "failed" &&
        workRecord &&
        (workRecord.status !== "failed" || workRecord.recordId) &&
        (!source.reservedRecordId || workRecord.recordId !== source.reservedRecordId),
    );
}

function withCanonicalBacklink(
    source: WorkRecordSource,
    workRecord: PlanFrontMatter["workRecord"],
    documentRevision: WorkRecordSource["documentRevision"],
): PublishedWorkRecordSource {
    if (conflictsWithPublishedRetry(source, workRecord)) return { kind: "conflicting-record" };
    return { kind: "ready", source: { ...source, documentRevision, attrs: { ...source.attrs, workRecord } } };
}

const conflictingRetryMessage =
    "The recording owner already links a different Work Record. This delivery’s record was not changed.";

/** Recheck the admitted writing owner before reserving or generating for a published attempt. */
export function assertPublishedWorkRecordRetry(source: WorkRecordSource, workRecord: PlanFrontMatter["workRecord"]) {
    if (conflictsWithPublishedRetry(source, workRecord)) throw new Error(conflictingRetryMessage);
}

/** Inspect source and backlink evidence without recreating a missing checkout Plan. */
export async function inspectPublishedWorkRecordSource(
    root: string,
    planName: string,
): Promise<PublishedWorkRecordSource | null> {
    if (managedPlanStoreActive()) {
        const reference = (await readManagedRecordingContext(planName, false))?.publishedReference;
        if (!reference) return null;
        const source = (await readManagedDeliverySources(root, reference, true)).workRecordOwner;
        if (!source) return null;
        const current = await readManagedPlan(root, source.planId);
        if (!current) throw new Error("Recording owner is unavailable.");
        return withCanonicalBacklink(source, current.attrs.workRecord, current.revision);
    }
    const selection = currentPackageSelection();
    if (selection) {
        const selected = await selectedPackage(planName);
        const recordingSource = selected.metadata.workflow?.recordingSource;
        const reference = recordingSource || selected.metadata.workflow?.delivery?.source;
        if (!reference) return null;
        const sources = await readOwnerDeliverySources(selection.identity, reference, true);
        const source = sources.workRecordOwner;
        if (recordingSource && source?.planId !== selected.metadata.planId)
            throw new Error("Retained recording source belongs to another recording owner.");
        if (!source) return null;
        const owner = await readPlanPackage(selection.identity, { planId: source.planId });
        if (owner.kind !== "loaded") throw new Error(owner.message);
        const writable = await loadPackageWorkflowPlan({ planId: source.planId });
        return withCanonicalBacklink(
            { ...source, name: owner.metadata.name },
            writable.attrs.workRecord,
            writable.revision,
        );
    }
    const local = await loadPlan(root, planName);
    const view = await inspectControllerView(root, { planName, planId: local?.attrs.planId }, {});
    const published = view.state.publicationReceipt;
    const completedSource =
        local?.attrs.deliveryBranch && published && effectiveDeliveryBranch(local.attrs) === published.targetBranch
            ? { commit: published.publishedCommit, planName, planId: local.attrs.planId || "" }
            : undefined;
    const receipt =
        view.state.recordingSource ||
        completedSource ||
        (!local ? (await findRecordingControllerByName(root, planName))?.state.recordingSource : undefined);
    if (!receipt) return null;
    const source = await readSource(root, receipt.commit, receipt.planName);
    if (["reviewed", "validated"].includes(source.attrs.status)) source.attrs.status = "verified";
    if (source.planId !== receipt.planId) throw new Error("The saved recording source identity does not match.");
    const current = await loadPlan(root, source.name);
    if (current && current.attrs.planId !== source.planId) {
        throw new Error("A different Plan now uses the delivered Plan's path. Its record was not changed.");
    }
    if (!current) return { kind: "restore-checkout", source, commit: receipt.commit };
    return { kind: "ready", source: await checkoutRecordingSource(root, receipt.commit, source, current) };
}

/** Prepare the exact published input and restore a missing historical checkout Plan when needed. */
export async function preparePublishedWorkRecordSource(
    root: string,
    planName: string,
): Promise<WorkRecordSource | null> {
    const published = await inspectPublishedWorkRecordSource(root, planName);
    if (!published) return null;
    if (published.kind === "ready") return published.source;
    if (published.kind === "conflicting-record") throw new Error(conflictingRetryMessage);

    const { source, commit } = published;
    await saveRestoredPlan(root, source.name, source.body, source.attrs);
    const writable = await loadPlan(root, source.name);
    if (!writable) throw new Error("The delivered Plan could not be prepared for its Work Record backlink.");
    if (writable.attrs.planId !== source.planId)
        throw new Error("A different Plan now uses the delivered Plan's path. Its record was not changed.");
    return await checkoutRecordingSource(root, commit, source, writable);
}

async function checkoutRecordingSource(
    root: string,
    commit: string,
    source: WorkRecordSource,
    writable: LoadedPlan,
): Promise<WorkRecordSource> {
    source.documentRevision = writable.revision;
    // A previous successful retry is authoritative for the backlink, not for source prose.
    if (writable.attrs.workRecord && writable.attrs.workRecord.status !== "failed") {
        source.attrs = { ...source.attrs, workRecord: writable.attrs.workRecord };
    }
    if (!isProjectPlan(source.attrs)) return source;
    const paths = (await git(root, ["ls-tree", "-r", "--name-only", commit, "--", "docs/plans/"]))
        .trim()
        .split("\n")
        .filter((path) => path.endsWith(".md"));
    const children: WorkRecordSource[] = [];
    for (const path of paths) {
        const name = path.slice("docs/plans/".length, -3);
        if (name === source.name) continue;
        const child = await readSource(root, commit, name);
        if (child.attrs.parentPlan === source.name) children.push(child);
    }
    return attachEpicChildren([source, ...children])[0];
}

/** Called only after publication proof, before reporting completed delivery. */
export async function retainPublishedWorkRecordSource(root: string, attempt: DeliverySourceAttempt): Promise<void> {
    if (!confirmedPublication(attempt.phase)) {
        throw new Error("Recording source requires confirmed publication.");
    }
    const reference = publicationReference(attempt);
    if (managedPlanStoreActive() && reference) return await settleManagedPublication(root, reference);
    if (reference) {
        const { workRecordOwner } = await readPublishedDeliverySources(root, attempt);
        if (!workRecordOwner) return;
        const selection = currentPackageSelection();
        if (!selection) throw new Error("Recording source retention requires admitted package ownership.");
        const owner = await readPlanPackage(selection.identity, { planId: workRecordOwner.planId });
        if (owner.kind !== "loaded") throw new Error(owner.message);
        const newerAttempt = owner.metadata.workflow?.attempt;
        const newerSource = owner.metadata.workflow?.recordingSource;
        if (
            (newerAttempt && newerAttempt.attemptId !== reference.attemptId) ||
            (newerSource &&
                newerSource.attemptId !== reference.attemptId &&
                !samePackagePublicationReference(owner.metadata.workflow?.delivery?.source, reference))
        )
            return;
        if (!samePackagePublicationReference(owner.metadata.workflow?.recordingSource, reference))
            await updatePackageWorkflowMetadata({ planId: workRecordOwner.planId }, {}, undefined, {
                recordingSource: reference,
            });
        return;
    }
    if (!attempt.artifactCommit) throw new Error("The delivered recording source has no artifact commit.");
    const delivered = await readSource(root, attempt.artifactCommit, attempt.planName);
    if (delivered.planId !== attempt.planId) throw new Error("The delivered Plan identity changed.");
    const owner = isChildFeaturePlan(delivered)
        ? await readSource(root, attempt.artifactCommit, delivered.attrs.parentPlan || "")
        : delivered;
    if (!owner.planId) throw new Error("The Work Record source Plan has no identity.");
    const recordingSource = { commit: attempt.artifactCommit, planName: owner.name, planId: owner.planId };
    // A private ref keeps the sealed input readable after branch cleanup and Git GC.
    await git(root, [
        "update-ref",
        `refs/runwield/record-sources/${encodeURIComponent(owner.planId)}`,
        attempt.artifactCommit,
    ]);
    await writeControllerState(root, { planId: attempt.planId, planName: attempt.planName }, { recordingSource });
    if (owner.planId !== attempt.planId) {
        await writeControllerState(root, { planId: owner.planId, planName: owner.name }, { recordingSource });
    }
}
