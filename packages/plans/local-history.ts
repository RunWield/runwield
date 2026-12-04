import { projects, type ProjectStoreIdentity } from "@runwield/projects";
import { assertSharedPlanWriteAllowed } from "./collaboration-lock.ts";
import { COLLABORATION_STATE_REMOTE_CANONICAL } from "./format.ts";
import { planHistoryFiles } from "./history-files.ts";
import {
    readManagedPlanHistory,
    readManagedPlanMilestone,
    resolveManagedHistoryPlan,
    restoreManagedPlanMilestone,
} from "./managed-plan-history.ts";
import { managedPersonalStoreActive } from "./managed-project-connection.ts";
import type { PackageDocuments, PlanHistory } from "./history.ts";
import { isPlanId, type PlanId } from "@runwield/plan-storage-format";
import { packageDocumentText, PlanPackageError } from "./package-data.ts";
import {
    commitPlanPackageBatch,
    listPlanPackages,
    packageWorkflowRevision,
    readPlanPackage,
    withPlanPackageCatalogDiscovery,
    withPlanPackageCatalogRead,
    withPlanPackageLocks,
    type LoadedPlanPackage,
} from "./package-storage.ts";
import { projectPlanFiles } from "./project-plan-files.ts";
import type { bindProjectPlanStore } from "./project-store-binding.ts";
import { currentPackageProject } from "./project-workflow-scope.ts";
import { StalePlanWriteError } from "./store-errors.ts";
import type { ProjectPlanStore } from "./store.ts";
import { interruptedSequenceApprovals, settleInterruptedSequenceApprovals } from "./transition-journal.ts";

function missingPlan(): never {
    throw new Error("Plan history requires an admitted Plan.");
}

async function historyCatalog(owner: ProjectStoreIdentity): Promise<LoadedPlanPackage[]> {
    const catalog = await listPlanPackages(owner, true);
    const problem = catalog.issues[0];
    if (problem) throw new PlanPackageError(problem.kind, problem.message);
    return catalog.packages;
}

async function resolve(owner: ProjectStoreIdentity, reference: string): Promise<PlanId> {
    const catalog = await historyCatalog(owner);
    const plan =
        catalog.find(({ metadata }) => metadata.planId === reference) ??
        catalog.find(({ metadata }) => metadata.name === reference);
    const id = plan?.metadata.planId;
    if (!isPlanId(id)) missingPlan();
    return id;
}

async function select(owner: ProjectStoreIdentity, planId: PlanId): Promise<LoadedPlanPackage> {
    const catalog = await historyCatalog(owner);
    const plan = catalog.find(({ metadata }) => metadata.planId === planId);
    if (!plan) missingPlan();
    return plan;
}

function list(planId: PlanId, plan: LoadedPlanPackage): PlanHistory {
    return { planId, revision: packageWorkflowRevision(plan), milestones: plan.metadata.history ?? [] };
}

async function read(owner: ProjectStoreIdentity, plan: LoadedPlanPackage, version: string): Promise<PackageDocuments> {
    return await planHistoryFiles.forOwner(owner).read(plan.metadata, version);
}

/** Restore documents and any reopened review together while the caller holds the Plan lock. */
async function restore(
    owner: ProjectStoreIdentity,
    plan: LoadedPlanPackage,
    version: string,
    expectedRevision: string,
): Promise<string> {
    const revision = packageWorkflowRevision(plan);
    if (expectedRevision !== revision) throw new StalePlanWriteError(expectedRevision, revision);
    const documents = await read(owner, plan, version);
    const before = packageDocumentText(plan.documents);
    const review = await projectPlanFiles.forOwner(owner).prepareReviewInvalidation(plan, {
        kind: "restore",
        before,
        documents,
    });
    const { metadata } = plan;
    if (metadata.archive && !metadata.archive.restoredAt)
        throw new Error("Restore the archived Plan before editing its documents.");
    if (metadata.controller.collaborationState === COLLABORATION_STATE_REMOTE_CANONICAL)
        throw new Error("This shared Plan is remote-canonical and cannot be changed by history restore.");
    await commitPlanPackageBatch(owner, [
        {
            before: { metadata, documents: before },
            documents,
            metadata: {
                ...metadata,
                revision: metadata.revision + 1,
                definition: review?.definition ?? metadata.definition,
                controller: review?.controller ?? metadata.controller,
                workflow: review?.workflow ?? metadata.workflow,
            },
        },
    ]);
    const saved = await readPlanPackage(owner, { planId: metadata.planId });
    if (saved.kind !== "loaded") throw new PlanPackageError(saved.kind, saved.message);
    return packageWorkflowRevision(saved);
}

type HistoryRead<Result> =
    | { kind: "reference"; read: () => Promise<Result> }
    | { kind: "plan"; planId: PlanId; read: (plan: LoadedPlanPackage) => Result | Promise<Result> };

/** Inspect committed milestones and restore documents under the canonical Plan owner. */
function forOwner(owner: ProjectStoreIdentity, cwd = projects.home.storeLocation(owner)) {
    const files = projectPlanFiles.forOwner(owner);

    async function selectedHistory<Result>(operation: HistoryRead<Result>): Promise<Result> {
        const snapshot = await withPlanPackageCatalogRead(owner, async () => {
            try {
                if (operation.kind === "reference") return { kind: "read", value: await operation.read() } as const;
                const plan = await select(owner, operation.planId);
                if ((await interruptedSequenceApprovals(owner, plan.metadata)).length)
                    return { kind: "interrupted" } as const;
                return { kind: "read", value: await operation.read(plan) } as const;
            } catch (error) {
                if (error instanceof PlanPackageError && error.kind === "pending_recovery")
                    return { kind: "interrupted" } as const;
                throw error;
            }
        });
        if (snapshot.kind === "read") return snapshot.value;
        return await withPlanPackageCatalogDiscovery(
            owner,
            async () => {
                if (operation.kind === "reference") return await operation.read();
                const plan = await select(owner, operation.planId);
                await settleInterruptedSequenceApprovals(owner, cwd, plan.metadata);
                return await operation.read(await select(owner, operation.planId));
            },
            missingPlan,
        );
    }

    return {
        resolve: (reference: string) => selectedHistory({ kind: "reference", read: () => resolve(owner, reference) }),
        list: (planId: PlanId) => selectedHistory({ kind: "plan", planId, read: (plan) => list(planId, plan) }),
        read: (planId: PlanId, version: string) =>
            selectedHistory({ kind: "plan", planId, read: (plan) => read(owner, plan, version) }),
        restore: (planId: PlanId, version: string, expectedRevision: string) =>
            withPlanPackageCatalogDiscovery(
                owner,
                async () => {
                    const { metadata } = await select(owner, planId);
                    await settleInterruptedSequenceApprovals(owner, cwd, metadata);
                    return await withPlanPackageLocks(owner, [planId], async () => {
                        const plan = await select(owner, planId);
                        if (plan.metadata.archive && !plan.metadata.archive.restoredAt)
                            throw new Error("Restore the archived Plan before editing its documents.");
                        assertSharedPlanWriteAllowed(await files.readController(plan));
                        return await restore(owner, plan, version, expectedRevision);
                    });
                },
                missingPlan,
            ),
    };
}

export const localPlanHistory = { forOwner };

type ProjectStoreRun = ReturnType<typeof bindProjectPlanStore>;

/** Route history through the same Project binding as the rest of the store. */
export function bindProjectPlanHistory(run: ProjectStoreRun) {
    function requirePlanId(id: string): PlanId {
        if (!isPlanId(id)) throw new Error("Plan access requires a durable Plan ID.");
        return id;
    }

    function localHistory(cwd: string) {
        return forOwner(currentPackageProject() ?? missingPlan(), cwd);
    }

    const history: ProjectPlanStore["history"] = {
        list: (id) =>
            run((cwd) => {
                const planId = requirePlanId(id);
                return managedPersonalStoreActive()
                    ? readManagedPlanHistory(cwd, planId)
                    : localHistory(cwd).list(planId);
            }, "retained"),
        read: (id, version) =>
            run((cwd) => {
                const planId = requirePlanId(id);
                return managedPersonalStoreActive()
                    ? readManagedPlanMilestone(cwd, planId, version)
                    : localHistory(cwd).read(planId, version);
            }, "retained"),
        restore: (id, version, expectedRevision) =>
            run((cwd) => {
                const planId = requirePlanId(id);
                if (!expectedRevision) throw new Error("Plan mutation requires an expected revision.");
                return managedPersonalStoreActive()
                    ? restoreManagedPlanMilestone(cwd, planId, version, expectedRevision)
                    : localHistory(cwd).restore(planId, version, expectedRevision);
            }, "retained"),
    };
    const resolveHistoryPlan = (reference: string): Promise<PlanId> =>
        run(
            (cwd) =>
                managedPersonalStoreActive()
                    ? resolveManagedHistoryPlan(cwd, reference)
                    : localHistory(cwd).resolve(reference),
            "retained",
        );
    return { history, resolveHistoryPlan };
}
