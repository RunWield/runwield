import type { PlanResource } from "@runwield/plans/project-plan-catalog";
import { currentManagedRetainedExecution } from "@runwield/plans/managed-retained-execution";
import { currentPackageProject } from "@runwield/plans/project-workflow-scope";
import { PlanNotFoundError, StalePlanBodyError, StalePlanWriteError } from "@runwield/plans/store";
import { projectPlanDocuments } from "./checkout-documents.ts";
import { projectPlanArtifacts } from "./artifacts.ts";

import { currentRetainedCheckoutSource, hasRetainedCheckoutSource } from "@runwield/plans/retained-checkout";
import { plans, type PlanId } from "@runwield/plans";
import type {
    EditProjectPlanBody,
    ProjectPlanCatalog,
    ProjectPlanDocument,
    ProjectPlanStore,
    ProjectPlanStoreOptions,
    PlanAuthoringInput,
    ReviseProjectPlan,
} from "@runwield/plans/store";
import type { ProjectId } from "@runwield/projects";
import { requestWorkspaceSearchRefresh } from "@runwield/resources/workspace-search-refresh";
import { requireOwnedWorkRecordFiles } from "@runwield/plans/work-record-files";
import { projectWorkRecordReads } from "./project-work-records.ts";
import { bindProjectPlanStore, checkoutPlanIdentity } from "@runwield/plans/project-store-binding";
import { readPlanPackagePublicationForCheckout } from "@runwield/plans/package-storage";
import {
    projectPlanCatalogFields,
    projectPlanDocumentFields,
    projectPlanFiles,
} from "@runwield/plans/project-plan-files";
import { editBoundLocalPlanBody } from "../plan-store.ts";
export { editBoundLocalPlanBody } from "../plan-store.ts";
import { createSavedPlan, reviseSavedPlan, withLocalProjectAction, withLocalPlanWorkflow } from "./access.ts";
import { canonicalizeStoredPlanName, hashPlanBody, planArtifactReference } from "@runwield/plans/format";
import {
    listLocalPlanHistory,
    readLocalPlanMilestone,
    resolveLocalHistoryPlan,
    restoreLocalPlanMilestone,
} from "./history.ts";
import { managedPersonalStoreActive, managedRetainedExecutionActive } from "@runwield/plans/managed-project-connection";
import {
    admitManagedPlanCheckout,
    createManagedPlanDocument,
    createManagedProjectWorkRecord,
    managedPlanStoreActive,
    readManagedActivePlanDocument,
    readManagedPlanHistory,
    readManagedPublication,
    readManagedPlanMilestone,
    resolveManagedHistoryPlan,
    restoreManagedPlanMilestone,
    reviseManagedPlan,
} from "./managed.ts";
import {
    findPlanById,
    listPlanDocuments,
    loadArchivedPlan,
    loadPlanBodyById,
    readPlanResourceCatalog,
    savePlanBodyById,
} from "./queries.ts";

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

/** Resolve an agent-facing name within the admitted Project's active catalog. */
async function resolveProjectPlan(
    store: ProjectPlanStore,
    reference: string,
    expectedPlanId?: string,
): Promise<ProjectPlanDocument | undefined> {
    const { name } = canonicalizeStoredPlanName(reference);
    if (expectedPlanId !== undefined) {
        const plan = await store.read(requirePlanId(expectedPlanId));
        if (plan.name !== name) throw new Error("The bound Plan identity changed.");
        return plan;
    }
    const catalog = await store.list();
    const entry = catalog.resources.find((plan) => plan.name === name);
    if (!entry?.planId) return undefined;
    return { ...entry, planId: entry.planId };
}

/** Select the observed identity before passing authoring to the owner's guarded write. */
async function authorProjectPlan(
    store: ProjectPlanStore,
    input: PlanAuthoringInput,
    expectedPlanId?: string,
): Promise<ProjectPlanDocument> {
    const { planName: reference, expectedRevision, ...draft } = input;
    if (expectedRevision === undefined && expectedPlanId === undefined) {
        return await store.create({ ...draft, planName: canonicalizeStoredPlanName(reference).name });
    }
    const current = await resolveProjectPlan(store, reference, expectedPlanId);
    if (!current) throw new StalePlanWriteError(expectedRevision || "required", "missing");
    if (!expectedRevision) throw new StalePlanWriteError("required", current.revision);
    return await store.revise(current.planId, { ...draft, expectedRevision });
}

/** Open without admitting a fresh Project or exposing an owner locator. */
export function openProjectPlanStore(projectId: ProjectId, options: ProjectPlanStoreOptions = {}): ProjectPlanStore {
    return projectPlanStore(projectId, bindProjectPlanStore(projectId, options));
}

function projectPlanStore(projectId: ProjectId, run: ReturnType<typeof bindProjectPlanStore>): ProjectPlanStore {
    return {
        projectId,
        artifacts: projectPlanArtifacts(run),
        history: {
            list: (id) =>
                run((cwd) => {
                    const planId = requirePlanId(id);
                    return managedPersonalStoreActive()
                        ? readManagedPlanHistory(cwd, planId)
                        : listLocalPlanHistory(cwd, planId);
                }, "retained"),
            read: (id, version) =>
                run((cwd) => {
                    const planId = requirePlanId(id);
                    return managedPersonalStoreActive()
                        ? readManagedPlanMilestone(cwd, planId, version)
                        : readLocalPlanMilestone(cwd, planId, version);
                }, "retained"),
            restore: (id, version, expectedRevision) =>
                run((cwd) => {
                    const planId = requirePlanId(id);
                    requireRevision(expectedRevision);
                    return managedPersonalStoreActive()
                        ? restoreManagedPlanMilestone(cwd, planId, version, expectedRevision)
                        : restoreLocalPlanMilestone(cwd, planId, version, expectedRevision);
                }, "retained"),
        },
        publicationCopies: {
            read: (reference) =>
                run(async (cwd) => {
                    if (reference.projectId !== projectId)
                        throw new Error("Publication reference belongs to another Project.");
                    const manifest = managedPlanStoreActive()
                        ? await readManagedPublication(cwd, reference)
                        : await readPlanPackagePublicationForCheckout(cwd, reference);
                    return manifest.copies;
                }, "workflow-read"),
        },
        workRecords: {
            create: (input) =>
                run(async (cwd) => {
                    if (managedPlanStoreActive()) return await createManagedProjectWorkRecord(cwd, input);
                    const record = await requireOwnedWorkRecordFiles().workRecords.create(input);
                    await requestWorkspaceSearchRefresh(cwd);
                    return record;
                }),
            list: () => run((cwd) => projectWorkRecordReads(cwd).list(), "read"),
            read: (id) => run((cwd) => projectWorkRecordReads(cwd).read(id), "read"),
        },
        list: () => run(readProjectPlanDisplayCatalog, "read"),
        read: (planId) => run((cwd) => readActiveProjectPlan(cwd, requirePlanId(planId)), "read"),
        readArchived: (planId) => run((cwd) => readArchivedProjectPlan(cwd, requirePlanId(planId)), "read"),
        create: (input) =>
            run(async (cwd) => {
                if (managedPlanStoreActive()) return await createManagedPlanDocument(cwd, input);
                const planId = requirePlanId(await createSavedPlan(cwd, input));
                return await readActiveProjectPlan(cwd, planId);
            }),
        revise: (id, input: ReviseProjectPlan) =>
            run(async (cwd) => {
                const planId = requirePlanId(id);
                requireRevision(input.expectedRevision);
                if (managedPlanStoreActive()) {
                    await reviseManagedPlan(cwd, planId, input);
                    return await readActiveProjectPlan(cwd, planId);
                }
                const current = await readActiveProjectPlan(cwd, planId);
                checkRevision(input.expectedRevision, current.revision);
                await reviseSavedPlan(cwd, planId, { ...input, planName: current.name });
                return await readActiveProjectPlan(cwd, planId);
            }),
        editBody: (id, { body, expectedRevision }) =>
            run(async (cwd) => {
                const planId = requirePlanId(id);
                requireRevision(expectedRevision);
                const owner = currentPackageProject();
                if (owner && !managedPlanStoreActive())
                    return (await editBoundLocalPlanBody(owner, planId, { body, expectedRevision })).plan;
                await readActiveProjectPlan(cwd, planId);
                const current = await loadPlanBodyById(cwd, planId);
                checkRevision(expectedRevision, current.revision);
                const saved = await savePlanBodyById(cwd, planId, body, current.bodyHash, {
                    expectedRevision,
                });
                return document(saved, planId);
            }),
    };
}

/** Resolve a host checkout without creating a Project during a passive read. */
export function openPlanStoreForCheckout(cwd: string): CoreProjectPlanStore | undefined {
    const identity = checkoutPlanIdentity(cwd);
    if (!identity) return undefined;
    const run = bindProjectPlanStore(identity.projectId, { admitted: identity });
    const store = projectPlanStore(identity.projectId, run);
    return {
        ...store,
        editBodyWithHash: (id, input, expectedBodyHash) =>
            run(async (cwd) => {
                const owner = currentPackageProject();
                if (owner && !managedPlanStoreActive())
                    return (await editBoundLocalPlanBody(owner, id, input, expectedBodyHash)).plan;
                const current = await readActiveProjectPlan(cwd, id);
                checkRevision(input.expectedRevision, current.revision);
                const actual = await hashPlanBody(current.body);
                if (actual !== expectedBodyHash) throw new StalePlanBodyError(expectedBodyHash, actual);
                return await store.editBody(id, input);
            }),
        resolveHistoryPlan: (reference) =>
            run(
                (cwd) =>
                    managedPersonalStoreActive()
                        ? resolveManagedHistoryPlan(cwd, reference)
                        : resolveLocalHistoryPlan(cwd, reference),
                "retained",
            ),
        author: (input, id) => authorProjectPlan(store, input, id),
        resolveAuthoredPlan: (reference, id) => resolveProjectPlan(store, reference, id),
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
