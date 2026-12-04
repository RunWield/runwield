import { AsyncLocalStorage } from "node:async_hooks";
import { inspectTargetCommit } from "@runwield/project-runtime/publication-git";
import { projects, type ProjectStoreIdentity } from "@runwield/projects";
import type { PublicationAttempt } from "@runwield/workflow-publication-format";
import {
    readPlanPackage,
    readPlanPackagePublication,
    type PackageDeliveryReceipt,
    type PackagePublicationManifest,
} from "./package-storage.ts";
import { samePackagePublicationReference, type PackagePublicationReference } from "./publication-copies.ts";
import { currentPackageProject } from "./project-workflow-scope.ts";

const confirmedDeliveries = new AsyncLocalStorage<PublicationAttempt>();
/** Owner-private scope established only after the trusted execution runtime proves current Git. */
export async function withConfirmedPublication<T>(attempt: PublicationAttempt, run: () => Promise<T>): Promise<T> {
    return await confirmedDeliveries.run(attempt, run);
}

/** Match retained receipts, including a prior delivery preserved by a newer attempt. */
export async function packageRecordingReceipt(
    root: string,
    reference: PackagePublicationReference,
): Promise<PackageDeliveryReceipt | undefined> {
    const inspected = currentPackageProject()
        ? { kind: "existing" as const, identity: currentPackageProject()! }
        : projects.checkout.inspect(root);
    if (inspected.kind !== "existing") throw new Error("Recording owner is unavailable.");
    const manifest = await readPlanPackagePublication(inspected.identity, reference);
    return await packageRecordingReceiptForOwner(inspected.identity, reference, manifest);
}

export async function packageRecordingReceiptForOwner(
    owner: ProjectStoreIdentity,
    reference: PackagePublicationReference,
    manifest: PackagePublicationManifest,
): Promise<PackageDeliveryReceipt | undefined> {
    const current = await readPlanPackage(owner, { planId: reference.planId });
    if (current.kind !== "loaded") throw new Error(current.message);
    let receipt = current.metadata.workflow?.delivery;
    const visited = new Set<string>();
    while (receipt && !samePackagePublicationReference(receipt.source, reference)) {
        if (visited.has(receipt.source.inputId)) throw new Error("Publication receipt history contains a cycle.");
        visited.add(receipt.source.inputId);
        const prior = await readPlanPackagePublication(owner, receipt.source);
        if (receipt.validatedCommit !== prior.validatedCommit || receipt.targetBranch !== prior.targetBranch)
            throw new Error("Publication receipt history does not match its retained input.");
        receipt = prior.members.find((member) => member.metadata.planId === reference.planId)?.metadata.workflow
            ?.delivery;
    }
    const proved =
        current.metadata.workflow?.attempt?.attemptId !== reference.attemptId &&
        samePackagePublicationReference(receipt?.source, reference) &&
        receipt &&
        receipt.validatedCommit === manifest.validatedCommit &&
        receipt.targetBranch === manifest.targetBranch;
    return proved ? receipt : undefined;
}

/** Deliberate retry rechecks the publication authority before changing canonical confidence. */
export async function verifyPackageRecordingDelivery(
    root: string,
    reference: PackagePublicationReference,
): Promise<void> {
    const receipt = await packageRecordingReceipt(root, reference);
    if (!receipt) throw new Error("Retained source has no matching delivery receipt.");
    const confirmed = confirmedDeliveries.getStore();
    if (
        confirmed &&
        samePackagePublicationReference(confirmed.packageInput, reference) &&
        confirmed.publishedCommit === receipt.publishedCommit &&
        confirmed.verifiedAt &&
        confirmed.publicationMode === receipt.mode
    )
        return;
    if (receipt.mode === "non_git_in_place") return;
    const target = await inspectTargetCommit(root, receipt.targetBranch, receipt.publishedCommit);
    if (target.kind === "unavailable") throw new Error(target.reason);
    if (target.kind !== "contained")
        throw new Error("The retained recording delivery is not confirmed by the publication target.");
}
