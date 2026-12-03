import { projects, type ProjectStoreIdentity as ProjectIdentity } from "@runwield/projects";
import { projectPlanFiles, type PackagePlanTarget } from "./project-plan-files.ts";
import type { LoadedPlanPackage } from "./package-storage.ts";
import { AsyncLocalStorage } from "node:async_hooks";
import { readPlanPackage, withPlanPackageCatalogRead } from "./package-storage.ts";
import type { DeliveryCopy } from "./publication-copies.ts";
import { currentRetainedCheckoutSource } from "./retained-checkout.ts";
import { withWorkRecordOwner, withoutWorkRecordOwner } from "./work-record-files.ts";

interface PackageDeliveryCopyPolicy {
    plans: boolean;
    workRecords?: DeliveryCopy[];
}

export interface PackageWorkflowSelection {
    identity: ProjectIdentity;
    planId: string;
    expectedRevision: number;
    expectedName?: string;
    deliveryCopies?: PackageDeliveryCopyPolicy;
}

interface PackageWorkflowScope {
    identity: ProjectIdentity;
    selection?: PackageWorkflowSelection;
    executionJournals?: boolean;
}

const sources = new AsyncLocalStorage<PackageWorkflowScope>();

export function packageExecutionJournalOwner(): string | undefined {
    const scope = sources.getStore();
    return scope?.executionJournals && !projects.home.isOwner(scope.identity) ? scope.identity.checkoutRoot : undefined;
}
export async function withPackageExecutionJournal<T>(run: () => Promise<T>): Promise<T> {
    const scope = sources.getStore();
    return scope ? await sources.run({ ...scope, executionJournals: true }, run) : await run();
}

export function currentPackageSelection(): PackageWorkflowSelection | undefined {
    const selected = currentRetainedCheckoutSource() ? undefined : sources.getStore()?.selection;
    return selected ? structuredClone(selected) : undefined;
}

/** Project authority does not require a selected Plan, including in an empty store. */
export function currentPackageProject(): ProjectIdentity | undefined {
    const identity = currentRetainedCheckoutSource() ? undefined : sources.getStore()?.identity;
    return identity ? structuredClone(identity) : undefined;
}

/** Revalidate the account and repository at each request boundary; inspection performs no writes. */
export async function withPackageProject<T>(cwd: string, identity: ProjectIdentity, run: () => Promise<T>): Promise<T> {
    const owner = projects.home.isOwner(identity)
        ? (projects.home.assertStoreIdentity(identity), { kind: "existing" as const, identity })
        : projects.checkout.inspect(cwd);
    if (
        identity.personalOwner.kind !== "execution-account" ||
        owner.kind !== "existing" ||
        owner.identity.projectId !== identity.projectId ||
        owner.identity.repositoryId !== identity.repositoryId ||
        owner.identity.personalOwner.identity !== identity.personalOwner.identity ||
        owner.identity.executionAccountHome !== identity.executionAccountHome
    )
        throw new Error("Package Project does not belong to this launch owner and repository.");
    return await withWorkRecordOwner(cwd, identity, () => sources.run({ identity }, run));
}

/** A registered legacy Project must not inherit another Project's Plan or Work Record authority. */
export function withoutPackageProject<T>(run: () => Promise<T>): Promise<T> {
    return sources.exit(() => withoutWorkRecordOwner(run));
}

/** Check the selected Plan and recheck it after the caller resolves its recorded execution owner. */
export async function preparePackageWorkflow(cwd: string, selection: PackageWorkflowSelection, planName?: string) {
    const owner = projects.home.isOwner(selection.identity)
        ? (projects.home.assertStoreIdentity(selection.identity),
          { kind: "existing" as const, identity: selection.identity })
        : projects.checkout.inspect(cwd);
    if (
        owner.kind !== "existing" ||
        owner.identity.projectId !== selection.identity.projectId ||
        owner.identity.repositoryId !== selection.identity.repositoryId ||
        owner.identity.personalOwner.kind !== selection.identity.personalOwner.kind ||
        owner.identity.personalOwner.identity !== selection.identity.personalOwner.identity ||
        owner.identity.executionAccountHome !== selection.identity.executionAccountHome
    )
        throw new Error("Package selection does not belong to this launch owner and repository.");
    const readSelected = () =>
        withPlanPackageCatalogRead(selection.identity, () =>
            readPlanPackage(selection.identity, { planId: selection.planId }),
        );
    const selected = await readSelected();
    if (selected.kind !== "loaded") throw new Error(selected.message);
    if (planName !== undefined && selected.metadata.name !== planName)
        throw new Error("Package selection does not match the requested Plan name.");
    if (selected.metadata.revision !== selection.expectedRevision)
        throw new Error("Package selection changed; reload its current metadata.");
    if (selected.metadata.archive && !selected.metadata.archive.restoredAt)
        throw new Error("This Plan package is archived.");
    const runSelected = async <T>(run: () => Promise<T>, expectedRevision = selection.expectedRevision): Promise<T> => {
        const current = await readSelected();
        if (current.kind !== "loaded") throw new Error(current.message);
        if (
            current.metadata.name !== selected.metadata.name ||
            current.metadata.revision !== expectedRevision ||
            (current.metadata.archive && !current.metadata.archive.restoredAt)
        ) {
            throw new Error("Package selection changed; reload its current metadata.");
        }
        const admitted = { ...selection, expectedRevision, ...(planName ? { expectedName: planName } : {}) };
        return await withWorkRecordOwner(cwd, selection.identity, () =>
            sources.run({ identity: selection.identity, selection: admitted }, run),
        );
    };
    return { selected, runSelected };
}

export async function selectedPackage(target: PackagePlanTarget): Promise<LoadedPlanPackage> {
    const identity = currentPackageProject();
    if (!identity) throw new Error("Package authority requires explicit admission.");
    return await projectPlanFiles.forOwner(identity).select(target, currentPackageSelection());
}

export async function packageWorkflowLocks<T>(planNames: PackagePlanTarget[], run: () => Promise<T>): Promise<T> {
    const identity = currentPackageProject();
    if (!identity) return await run();
    return await projectPlanFiles.forOwner(identity).withFamilyLocks(planNames, run, currentPackageSelection());
}
