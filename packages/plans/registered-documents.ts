import { checkoutPlanLocations } from "@runwield/plans/checkout-plan-locations";
import { checkoutPlanDocuments } from "@runwield/plans/checkout-plan-documents";
import { parseProjectId, type ProjectRegistry } from "@runwield/projects";
import { currentPackageProject } from "@runwield/plans/project-workflow-scope";
import { loadPlanActionEvidence } from "@runwield/plans/workflow-observations";
import { readPlanRecordingContinuation } from "./checkout-plan-continuation.ts";
import { checkoutPlanUpdates } from "@runwield/plans/checkout-plan-updates";
import { bindProjectPlanStore, planStorePreconditions } from "@runwield/plans/project-store-binding";

import { projectPlanDocuments } from "@runwield/plans/project-plan-documents";

interface RegisteredDocumentEdit {
    expectedRevision: string;
    expectedBodyHash?: string;
    body: string;
}

async function saveRegisteredDocument(planId: string, name: string, edit: RegisteredDocumentEdit) {
    const owner = currentPackageProject();
    if (owner && name === "context.md") {
        const id = planStorePreconditions.requireId(planId);
        return (await projectPlanDocuments.forOwner(owner).editBody(id, edit, edit.expectedBodyHash)).document;
    }
    return await checkoutPlanUpdates.savePackageDocument(planId, name, edit.expectedRevision, edit.body);
}

/** Core's registered document operations for consumers that need richer Plan evidence. */
export function openRegisteredPlanDocuments(reference: string, registry: ProjectRegistry) {
    const projectId = parseProjectId(reference);
    if (!projectId) throw new Error("Project not found.");
    const run = bindProjectPlanStore(projectId, { registry });
    return {
        byId: (planId: string) => run((cwd) => checkoutPlanDocuments.open(cwd).byId(planId), "read"),
        evidenceById: (planId: string) => run((cwd) => checkoutPlanDocuments.open(cwd).evidenceById(planId), "read"),
        actionEvidence: (planId: string) => run((cwd) => loadPlanActionEvidence(cwd, planId), "read"),
        unidentifiedDocument: (name: string) =>
            run(async (cwd) => {
                const resource = (await checkoutPlanDocuments.open(cwd).resources()).find(
                    (candidate) => !candidate.planId && candidate.planName === name,
                );
                if (!resource) throw new Error("Plan document not found.");
                await checkoutPlanDocuments.assertReadableResource(cwd, resource);
                return resource;
            }, "read"),
        detail: (planId: string, reviewOnly = false) =>
            run(
                async (cwd) => ({
                    ...(await checkoutPlanDocuments.readDetail(cwd, planId, reviewOnly)),
                    resources: reviewOnly ? [] : await checkoutPlanDocuments.open(cwd).resources(),
                }),
                "read",
            ),
        document: (planId: string, name: string) =>
            run(() => checkoutPlanDocuments.readEditorDocument(planId, name), "read"),
        documentLink: (planId: string, target: string, expectedRevision?: string) =>
            run(() => checkoutPlanDocuments.readLink(planId, target, { context: "editor", expectedRevision }), "read"),
        saveDocument: (planId: string, name: string, edit: RegisteredDocumentEdit) =>
            run(() => saveRegisteredDocument(planId, name, edit)),
        recordingContinuation: (planId: string) => run((cwd) => readPlanRecordingContinuation(cwd, planId), "read"),
        workflowContinuation: (planId: string) =>
            run(async (cwd) => {
                const primary = await checkoutPlanDocuments.open(cwd).evidenceById(planId);
                const { plan } = await checkoutPlanLocations.inspect(cwd, primary.planName);
                if (!plan || plan.attrs.planId !== primary.planId)
                    throw new Error("Plan evidence is unavailable. Refresh and try again.");
                return {
                    planId: primary.planId,
                    planName: primary.planName,
                    attrs: plan.attrs,
                    body: plan.markdown || plan.body,
                };
            }, "read"),
        searchResources: () =>
            run(async (cwd) => {
                const resources = (await checkoutPlanDocuments.open(cwd).resources()).filter((plan) => plan.planId);
                for (const plan of resources) {
                    if (plan.readAvailability?.kind === "pending") throw new Error(plan.readAvailability.message);
                    await checkoutPlanDocuments.assertReadableResource(cwd, plan);
                }
                return resources;
            }, "read"),
        openSearchCatalog: async () => {
            const catalog = await run((cwd) => checkoutPlanDocuments.open(cwd).catalog(), "read");
            return {
                hasDiagnostics: catalog.diagnostics.length > 0,
                read: (planId: string) =>
                    run(async (cwd) => {
                        const plan = catalog.resources.find((candidate) => candidate.planId === planId);
                        if (plan?.readAvailability?.kind === "pending") throw new Error(plan.readAvailability.message);
                        if (plan) await checkoutPlanDocuments.assertReadableResource(cwd, plan);
                        return plan;
                    }, "read"),
            };
        },
    };
}
