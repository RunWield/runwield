import { randomUUID } from "node:crypto";
import { hashPlanBody } from "./format.ts";
import {
    managedPlanClient,
    mutateManagedPlan,
    readManagedPlan,
    readManagedPlanResource,
} from "./managed-plan-client.ts";
import { managedExecutionRoot, withManagedProjectConnection } from "./managed-project-connection.ts";
import type { PlanDocumentView, PreparedPlanDocumentEdit } from "./project-plan-documents.ts";
import { StalePlanBodyError, StalePlanWriteError } from "./store-errors.ts";

export async function readManagedDocument(
    planId: string,
    resource: string,
    cwd = managedExecutionRoot(),
    access: "read" | "admit" = "admit",
): Promise<PlanDocumentView> {
    if (!cwd) throw new Error("Managed Plan owner is unavailable.");
    const owner = access === "read" ? await managedPlanClient(cwd) : await managedPlanClient(cwd, true);
    if (!owner) throw new Error("Managed Plan owner is unavailable.");
    const result = (await owner.execute({ kind: "read-documents", planId, resource })).result;
    if (!("documentView" in result)) throw new Error("Managed Plan document is unavailable.");
    return result.documentView;
}
export async function saveManagedDocumentBatch(cwd: string, edits: PreparedPlanDocumentEdit[]) {
    const first = edits[0];
    if (!first) throw new Error("Document batch is empty.");
    await mutateManagedPlan(cwd, {
        kind: "edit-documents",
        operationId: randomUUID(),
        planId: first.planId,
        expectedRevision: first.expectedRevision,
        edits,
    });
}
export async function saveManagedDocument(
    planId: string,
    resource: string,
    expectedRevision: string,
    body: string,
): Promise<PlanDocumentView> {
    return await withManagedProjectConnection(async () => {
        await mutateManagedPlan(managedExecutionRoot(), {
            kind: "save-document",
            operationId: randomUUID(),
            planId,
            resource,
            expectedRevision,
            body,
        });
        return await readManagedDocument(planId, resource);
    });
}
export async function saveManagedProse(
    cwd: string,
    name: string,
    body: string,
    expectedRevision: string,
): Promise<string> {
    return await withManagedProjectConnection(async () => {
        const plan = await readManagedPlan(cwd, name);
        if (!plan?.attrs.planId) throw new Error("Managed Plan is unavailable.");
        const result = await mutateManagedPlan(cwd, {
            kind: "save-prose",
            operationId: randomUUID(),
            planId: plan.attrs.planId,
            expectedRevision,
            body,
        });
        if (!result.revision) throw new Error("Managed prose write has no retained revision.");
        return result.revision;
    });
}

export async function readManagedPlanBody(cwd: string, planId: string) {
    const resource = await readManagedPlanResource(cwd, planId);
    return { ...resource, body: resource.markdown, bodyHash: await hashPlanBody(resource.markdown) };
}

export async function saveManagedPlanBody(
    cwd: string,
    planId: string,
    body: string,
    expectedBodyHash: string,
    expectedRevision?: string,
) {
    const current = await readManagedPlanBody(cwd, planId);
    if (current.bodyHash !== expectedBodyHash) throw new StalePlanBodyError(expectedBodyHash, current.bodyHash);
    if (expectedRevision !== current.revision)
        throw new StalePlanWriteError(expectedRevision || "required", current.revision);
    await saveManagedDocument(planId, "context.md", current.revision, body);
    return await readManagedPlanBody(cwd, planId);
}
