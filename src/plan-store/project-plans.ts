import type { PlanResource } from "@runwield/plans/project-plan-catalog";
import { currentManagedRetainedExecution } from "@runwield/plans/managed-retained-execution";
import { currentPackageProject } from "@runwield/plans/project-workflow-scope";
import { PlanNotFoundError, StalePlanWriteError } from "@runwield/plans/store";
import { projectPlanDocuments } from "./checkout-documents.ts";
import { checkoutPlanArtifacts } from "./checkout-artifacts.ts";

import { currentRetainedCheckoutSource, hasRetainedCheckoutSource } from "@runwield/plans/retained-checkout";
import { plans, type PlanId } from "@runwield/plans";
import type {
    EditProjectPlanBody,
    ProjectPlanCatalog,
    ProjectPlanDocument,
    ProjectPlanStore,
    ProjectPlanStoreOptions,
    PlanAuthoringInput,
} from "@runwield/plans/store";
import type { ProjectId } from "@runwield/projects";
import { bindProjectPlanStore, checkoutPlanIdentity } from "@runwield/plans/project-store-binding";
import {
    projectPlanCatalogFields,
    projectPlanDocumentFields,
    projectPlanFiles,
} from "@runwield/plans/project-plan-files";
import { withLocalPlanWorkflow } from "./access.ts";
import { withLocalProjectAction } from "@runwield/plans/local-plan-owner";
import { planArtifactReference } from "@runwield/plans/format";
import { managedPlanStoreActive, managedRetainedExecutionActive } from "@runwield/plans/managed-project-connection";
import { bindProjectPlanStoreOperations } from "@runwield/plans/project-plan-authoring";
import { readManagedActivePlanDocument } from "@runwield/plans/managed-plan-client";
import { admitManagedPlanCheckout } from "./managed.ts";
import { findPlanById, listPlanDocuments, loadArchivedPlan, readPlanResourceCatalog } from "./queries.ts";

export function requirePlanId(planId: string): PlanId {
    if (!plans.identity.isValid(planId)) throw new Error("Plan access requires a durable Plan ID.");
    return planId;
}

export function requireRevision(revision: string): void {
    if (!revision) throw new Error("Plan mutation requires an expected revision.");
}

export function checkRevision(expected: string, actual: string): void {
    if (expected !== actual) throw new StalePlanWriteError(expected, actual);
}

export async function readProjectPlanDisplayCatalog(cwd: string): Promise<ProjectPlanCatalog> {
    const identity = currentPackageProject();
    if (identity && !managedPlanStoreActive()) return await projectPlanFiles.forOwner(identity).list();
    return projectPlanCatalogFields(await readPlanResourceCatalog(cwd), cwd);
}

function document(resource: PlanResource, planId: PlanId): ProjectPlanDocument {
    if (resource.planId !== planId) throw new PlanNotFoundError(planId);
    return { ...projectPlanDocumentFields(resource), planId };
}

export async function readActiveProjectPlan(cwd: string, planId: PlanId): Promise<ProjectPlanDocument> {
    if (managedPlanStoreActive()) return await readManagedActivePlanDocument(cwd, planId);
    const identity = currentPackageProject();
    if (identity) return await projectPlanFiles.forOwner(identity).read(planId);
    return document(await findPlanById(cwd, planId), planId);
}

export async function readArchivedProjectPlan(cwd: string, planId: PlanId): Promise<ProjectPlanDocument> {
    const identity = currentPackageProject();
    if (identity && !managedPlanStoreActive()) return await projectPlanFiles.forOwner(identity).readArchived(planId);
    const resource = await loadArchivedPlan(cwd, planId, true);
    if (!resource || resource.attrs.planId !== planId) throw new PlanNotFoundError(planId);
    return { ...projectPlanDocumentFields({ ...resource, relativePath: planArtifactReference(planId) }), planId };
}

/** Internal review entry point for workflows that still use operational Plan evidence. */
interface CoreProjectPlanStore extends ProjectPlanStore {
    /** Keep the checkout client's body hash and revision together through the canonical write. */
    editBodyWithHash(
        planId: PlanId,
        input: EditProjectPlanBody,
        expectedBodyHash: string,
    ): Promise<ProjectPlanDocument>;
    resolveHistoryPlan(reference: string): Promise<PlanId>;
    resolveAuthoredPlan(reference: string, expectedPlanId?: string): Promise<ProjectPlanDocument | undefined>;
    author(input: PlanAuthoringInput, expectedPlanId?: string): Promise<ProjectPlanDocument>;
    withWorkflow<Result>(planId: PlanId, name: string, run: (cwd: string) => Promise<Result>): Promise<Result>;
}

/** Open without admitting a fresh Project or exposing an owner locator. */
export function openProjectPlanStore(projectId: ProjectId, options: ProjectPlanStoreOptions = {}): ProjectPlanStore {
    return projectPlanStore(bindProjectPlanStoreOperations(projectId, options));
}

function projectPlanStore({
    projectId,
    run,
    workRecords,
    history,
    publicationCopies,
    create,
    revise,
    editBody,
}: ReturnType<typeof bindProjectPlanStoreOperations>): ProjectPlanStore {
    return {
        projectId,
        artifacts: checkoutPlanArtifacts(run),
        history,
        publicationCopies,
        workRecords,
        list: () => run(readProjectPlanDisplayCatalog, "read"),
        read: (planId) => run((cwd) => readActiveProjectPlan(cwd, requirePlanId(planId)), "read"),
        readArchived: (planId) => run((cwd) => readArchivedProjectPlan(cwd, requirePlanId(planId)), "read"),
        create,
        revise,
        editBody,
    };
}

/** Resolve a host checkout without creating a Project during a passive read. */
export function openPlanStoreForCheckout(cwd: string): CoreProjectPlanStore | undefined {
    const identity = checkoutPlanIdentity(cwd);
    if (!identity) return undefined;
    const binding = bindProjectPlanStoreOperations(identity.projectId, { admitted: identity });
    const { run, author, resolveAuthoredPlan, editBodyWithHash } = binding;
    const store = projectPlanStore(binding);
    return {
        ...store,
        editBodyWithHash,
        resolveHistoryPlan: binding.resolveHistoryPlan,
        author,
        resolveAuthoredPlan,
        withWorkflow: (id, name, operation) =>
            run(async (cwd) => {
                const planId = requirePlanId(id);
                const current = await readActiveProjectPlan(cwd, planId);
                if (current.name !== name) throw new Error("The bound Plan identity changed.");
                return await withLocalPlanWorkflow(cwd, name, () => operation(cwd), planId);
            }),
    };
}

/** A write may admit a fresh checkout using the ordinary Project entry rules. */
export async function admitPlanStoreForCheckout(cwd: string) {
    if (managedPlanStoreActive()) await admitManagedPlanCheckout(cwd);
    return await withLocalProjectAction(cwd, () => {
        const store = openPlanStoreForCheckout(cwd);
        if (!store) throw new Error("Plan authoring requires an admitted Project.");
        return Promise.resolve(store);
    });
}

/** Picker reads are passive. Retained executions expose only their own checkout documents. */
export async function listSelectablePlanDocuments(cwd: string, scope: "all" | "canonical" = "all") {
    const retained = managedRetainedExecutionActive() || hasRetainedCheckoutSource(cwd);
    if (retained && scope === "canonical") return [];
    const projectId = retained ? undefined : checkoutPlanIdentity(cwd)?.projectId;
    if (!retained && !projectId) return [];
    return (await listPlanDocuments(cwd)).map(({ name, path, attrs }) => ({
        name,
        path,
        attrs,
        planId: attrs.planId,
        projectId,
    }));
}

/** Capture the read source once. Queries reject if a retained attempt or the admitted Project changes. */
function checkoutDocumentAccess(cwd: string): Parameters<typeof projectPlanDocuments>[0] {
    const retained = currentRetainedCheckoutSource();
    const managedAttempt = currentManagedRetainedExecution();
    const identity = retained ? undefined : checkoutPlanIdentity(cwd);
    const run = identity && bindProjectPlanStore(identity.projectId, { admitted: identity });
    return async (query) => {
        if (currentRetainedCheckoutSource() !== retained || currentManagedRetainedExecution() !== managedAttempt)
            throw new Error("Plan read authority changed. Reopen the Project.");
        if (run) return await run(query, "workflow-read");
        if (!hasRetainedCheckoutSource(cwd) && checkoutPlanIdentity(cwd))
            throw new Error("Plan read authority changed. Reopen the Project.");
        return await query(cwd);
    };
}

/** Keep admission failures on the same asynchronous error path as storage failures. */
export function planDocumentsForCheckout(cwd: string) {
    try {
        return projectPlanDocuments(checkoutDocumentAccess(cwd));
    } catch (error) {
        return projectPlanDocuments(() => Promise.reject(error));
    }
}
