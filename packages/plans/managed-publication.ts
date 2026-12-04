import { randomUUID } from "node:crypto";
import {
    managedLocator,
    managedPlanClient,
    mutateManagedExecutionCheckpoint,
    mutateManagedPlan,
    readManagedExecution,
    readManagedPlan,
} from "./managed-plan-client.ts";
import { managedExecutionRoot, withManagedProjectConnection } from "./managed-project-connection.ts";
import type { ProjectStoreClient } from "./project-store-wire.ts";
import { projects } from "@runwield/projects";
import { loadPackageWorkflowPlan } from "./lifecycle-metadata.ts";
import {
    samePackagePublicationReference,
    type ExecutionPublicationPolicy,
    type PackagePublicationReference,
    type PublicationOwnerClaim,
} from "./publication-copies.ts";
import type { PlanRecordingContext, PublishedDeliverySources, WorkRecordSource } from "./work-records.ts";

export async function readManagedPublication(cwd: string, reference: PackagePublicationReference) {
    return await readPublication(await managedPlanClient(cwd, true), reference);
}

/** Read the selected Plan's delivery receipt through the authenticated owner. */
export async function readManagedPublicationReference(cwd: string, planName: string, expectedPlanId?: string) {
    const owner = await managedPlanClient(cwd);
    if (!owner) return undefined;
    const planId = expectedPlanId ?? (await readManagedPlan(cwd, planName))?.attrs.planId;
    if (!planId) return undefined;
    const { result } = await owner.execute({ kind: "read-publication-reference", planId, planName });
    if (!("publicationReference" in result)) throw new Error("Managed publication reference is unavailable.");
    return result.publicationReference ?? undefined;
}

async function readPublication(owner: ProjectStoreClient, reference: PackagePublicationReference) {
    const { result } = await owner.execute({ kind: "read-publication", planId: reference.planId, reference });
    if (!("manifest" in result)) throw new Error("Managed publication input is unavailable.");
    return result.manifest;
}

export async function settleManagedPublication(root: string, reference: PackagePublicationReference) {
    return await withManagedProjectConnection(async () => {
        const plan = await readManagedPlan(root, reference.planId);
        if (!plan) throw new Error("Publication Plan is unavailable.");
        await mutateManagedPlan(root, {
            kind: "settle-publication",
            operationId: randomUUID(),
            planId: reference.planId,
            expectedRevision: plan.revision,
            reference,
        });
    });
}

export async function readManagedRecordingContext(
    planName: string,
    automatic: boolean,
    pendingPublication = false,
): Promise<PlanRecordingContext | undefined> {
    return await withManagedProjectConnection(async () => {
        const cwd = managedExecutionRoot();
        const plan = await readManagedPlan(cwd, planName);
        if (!plan?.attrs.planId) throw new Error("Recording Plan is unavailable.");
        const owner = await managedPlanClient(cwd);
        if (!owner) throw new Error("Recording Plan is unavailable.");
        const { result } = await owner.execute({
            kind: "read-recording-context",
            planId: plan.attrs.planId,
            automatic,
            pendingPublication,
        });
        if (!("recording" in result)) throw new Error("Recording context is unavailable.");
        return result.recording ?? undefined;
    });
}
function mountedRecordingSource(cwd: string, source: WorkRecordSource): WorkRecordSource {
    return {
        ...source,
        path: managedLocator(cwd, source.path),
        children: source.children?.map((child) => mountedRecordingSource(cwd, child)),
    };
}
export async function readManagedDeliverySources(
    cwd: string,
    reference: PackagePublicationReference,
    confirmed: boolean,
): Promise<PublishedDeliverySources> {
    const owner = await managedPlanClient(cwd);
    if (!owner) throw new Error("Recording owner is unavailable.");
    const sources = await readDeliverySources(owner, reference, confirmed);
    return {
        delivered: mountedRecordingSource(cwd, sources.delivered),
        workRecordOwner: sources.workRecordOwner ? mountedRecordingSource(cwd, sources.workRecordOwner) : undefined,
    };
}

/** A record copy is available only with the same retained proof as delivered Plan sources. */
export async function readManagedDeliveredPublication(cwd: string, reference: PackagePublicationReference) {
    const owner = await managedPlanClient(cwd);
    if (!owner) throw new Error("Recording owner is unavailable.");
    await readDeliverySources(owner, reference, true);
    return await readPublication(owner, reference);
}

async function readDeliverySources(
    owner: ProjectStoreClient,
    reference: PackagePublicationReference,
    confirmed: boolean,
) {
    const { result } = await owner.execute({
        kind: "read-delivery-sources",
        planId: reference.planId,
        reference,
        confirmed,
    });
    if (!("sources" in result)) throw new Error("Recording sources are unavailable.");
    return result.sources;
}

export async function freezeManagedPublicationPolicy(
    planName: string,
    attemptId: string,
    policy: ExecutionPublicationPolicy,
) {
    return await withManagedProjectConnection(async () => {
        const plan = await loadPackageWorkflowPlan(planName);
        await mutateManagedPlan(managedExecutionRoot(), {
            kind: "freeze-publication-policy",
            operationId: randomUUID(),
            planId: plan.attrs.planId!,
            expectedRevision: plan.revision,
            attemptId,
            policy,
        });
    });
}
export async function sealManagedPublication(
    planName: string,
    attemptId: string,
    validatedCommit: string,
    targetBranch: string,
    preparation: boolean,
    publicationPolicy?: ExecutionPublicationPolicy,
): Promise<PackagePublicationReference> {
    return await withManagedProjectConnection(async () => {
        const plan = await loadPackageWorkflowPlan(planName);
        const owner = await managedPlanClient(managedExecutionRoot(), true);
        const result = await mutateManagedPlan(managedExecutionRoot(), {
            kind: "seal-publication",
            operationId: randomUUID(),
            planId: plan.attrs.planId!,
            expectedRevision: plan.revision,
            attemptId,
            validatedCommit,
            targetBranch,
            preparation,
            ...(publicationPolicy ? { publicationPolicy } : {}),
        });
        const inspected = projects.checkout.inspect(managedExecutionRoot());
        if (inspected.kind !== "existing" || !result.snapshotId || !result.snapshotDigest)
            throw new Error("Managed publication was not sealed.");
        return {
            kind: "package",
            projectId: owner.binding.projectId,
            repositoryId: owner.binding.repositoryId,
            personalOwner: inspected.identity.personalOwner.identity,
            planId: plan.attrs.planId!,
            attemptId,
            inputId: result.snapshotId,
            digest: result.snapshotDigest,
        };
    });
}

export async function settleManagedInPlace(
    cwd: string,
    planName: string,
    planId: string,
    expectedAttemptId?: string,
    receipt?: PackagePublicationReference,
): Promise<void> {
    return await withManagedProjectConnection(async () => {
        const plan = await readManagedPlan(cwd, planName);
        if (plan?.attrs.planId !== planId) throw new Error("In-place delivery belongs to another Plan.");
        if (
            receipt &&
            !samePackagePublicationReference(await readManagedPublicationReference(cwd, planName, planId), receipt)
        )
            throw new Error("The recorded in-place delivery changed.");
        const attemptId = receipt?.attemptId ?? (await readManagedExecution(cwd, planId))?.attemptId;
        if (!attemptId || (expectedAttemptId && attemptId !== expectedAttemptId))
            throw new Error("In-place completion requires its reserved execution.");
        await mutateManagedPlan(cwd, {
            kind: "settle-in-place",
            operationId: randomUUID(),
            planId,
            expectedRevision: plan.revision,
            attemptId,
        });
    });
}

export async function assertManagedPublicationOwner(claim: PublicationOwnerClaim) {
    await (
        await managedPlanClient(managedExecutionRoot(), true)
    ).execute({
        kind: "check-publication-owner",
        planId: claim.planId,
        claim: {
            planName: claim.planName,
            planId: claim.planId,
            attemptId: claim.attemptId,
            packageInput: claim.packageInput,
            validatedCommit: claim.validatedCommit,
            publishedCommit: claim.publishedCommit,
            targetBranch: claim.targetBranch,
        },
    });
}

export async function restartManagedPublicationValidation(
    cwd: string,
    name: string,
    attemptId: string,
    planId?: string,
): Promise<void> {
    await withManagedProjectConnection(async () => {
        const plan = await readManagedPlan(cwd, name);
        if (!planId || plan?.attrs.planId !== planId) throw new Error("Publication Plan identity changed.");
        await mutateManagedExecutionCheckpoint(
            cwd,
            {
                kind: "execution-checkpoint",
                operationId: randomUUID(),
                planId,
                expectedRevision: plan.revision,
                checkpoint: { event: "validation_invalidated", details: {} },
            },
            attemptId,
        );
    });
}
