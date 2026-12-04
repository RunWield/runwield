import { randomUUID } from "node:crypto";
import { managedLocator, managedPlanClient, mutateManagedPlan, readManagedPlan } from "./managed-plan-client.ts";
import { managedExecutionRoot, withManagedProjectConnection } from "./managed-project-connection.ts";
import type { ProjectStoreClient } from "./project-store-wire.ts";
import type { PackagePublicationReference } from "./publication-copies.ts";
import type { PlanRecordingContext, PublishedDeliverySources, WorkRecordSource } from "./work-records.ts";

export async function readManagedPublication(cwd: string, reference: PackagePublicationReference) {
    return await readPublication(await managedPlanClient(cwd, true), reference);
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
