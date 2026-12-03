import { inspectLocalHomeStore } from "@runwield/plans/local-plan-owner";
import {
    currentPackageProject,
    withPackageProject,
    currentPackageSelection,
    type PackageWorkflowSelection,
} from "@runwield/plans/project-workflow-scope";
import {
    managedPersonalStoreActive,
    managedPlanStoreActive,
    withManagedProjectConnection,
} from "@runwield/plans/managed-project-connection";
import { bindProjectPlanStore, PlanAccessMismatchError } from "@runwield/plans/project-store-binding";
import { projects, type ProjectStoreIdentity as ProjectIdentity } from "@runwield/projects";
import { selectManagedPlan, withManagedPlan } from "@runwield/plans/managed-plan-review";
import { withMissingImportedExecutionRecovery } from "./legacy.ts";

/** Whether this request still needs an admitted Plan workflow, without exposing storage selection. */
export function requiresPlanWorkflow(cwd: string): boolean {
    return !currentPackageSelection() && inspectLocalHomeStore(cwd).kind === "local";
}

/** Local passive reads have exactly one authority. A missing home never enables checkout discovery. */
export async function readLocalHomeStore<T>(
    cwd: string,
    read: () => Promise<T>,
    empty: () => T | Promise<T>,
): Promise<T> {
    const current = currentPackageProject();
    const store = inspectLocalHomeStore(cwd);
    if (current) {
        if (
            store.kind !== "local" ||
            store.identity.projectId !== current.projectId ||
            store.identity.personalOwner.identity !== current.personalOwner.identity ||
            store.identity.executionAccountHome !== current.executionAccountHome
        )
            throw new PlanAccessMismatchError("Plan read belongs to a different Project or personal owner.");
        if (store.identity.repositoryId !== current.repositoryId) {
            if (currentPackageSelection())
                throw new PlanAccessMismatchError("Selected Plan read belongs to a different repository.");
            return await withPackageProject(cwd, store.identity, read);
        }
        return await read();
    }
    if (store.kind === "empty") return empty();
    if (store.kind === "managed-remote" && managedPersonalStoreActive())
        return await withManagedProjectConnection(read);
    if (store.kind !== "local") return await read();
    return await bindProjectPlanStore(store.identity.projectId, { admitted: store.identity })(read, "read");
}

export function missingHomePlan(path: string) {
    return { kind: "not_found" as const, path };
}

import { join } from "node:path";
import { listPlanPackages, readPlanPackage } from "@runwield/plans/package-storage";
import { PlanPackageError } from "@runwield/plans/file-snapshots";
import { canonicalizeStoredPlanName } from "@runwield/plans/format";
import { getStoredPlanPath } from "../plan-store.ts";

/** A diagnostic/edit reference follows the selected storage owner even when loading the document failed. */
export async function planDocumentReference(cwd: string, reference: string): Promise<string> {
    const { name } = canonicalizeStoredPlanName(reference);
    const owner = inspectLocalHomeStore(cwd);
    if (owner.kind === "empty") return name;
    if (owner.kind !== "local") return getStoredPlanPath(cwd, name);
    const catalog = await listPlanPackages(owner.identity, true);
    const plan = catalog.packages.find((entry) => entry.metadata.name === name || entry.metadata.planId === reference);
    return plan
        ? join(plan.path, "context.md")
        : join(
              owner.identity.executionAccountHome,
              ".wld",
              "projects",
              owner.identity.projectId,
              "plans",
              name,
              "context.md",
          );
}

import { readSettledWorkflowCatalog, withPackageWorkflow } from "./workflows.ts";

/** Resolve only canonical identity; requested names and paths never discover checkout documents. */
export async function selectLocalPlanWorkflow(
    cwd: string,
    reference: string,
    byId = false,
): Promise<PackageWorkflowSelection | undefined> {
    const store = inspectLocalHomeStore(cwd);
    if (store.kind === "managed-remote" || store.kind === "retained-checkout") return undefined;
    if (store.kind === "empty") throw new Error("No saved Plans. Use wld plans import <file-or-folder> first.");
    return await readSettledWorkflowCatalog(store.identity, () =>
        lookupLocalPlanWorkflow(store.identity, reference, byId),
    );
}

/** Resolve the canonical binding within the caller's workflow observation. */
export async function lookupLocalPlanWorkflow(
    identity: ProjectIdentity,
    reference: string,
    byId = false,
): Promise<PackageWorkflowSelection> {
    const catalog = await listPlanPackages(identity, true);
    const issue = catalog.issues[0];
    if (issue) throw new PlanPackageError(issue.kind, issue.message);
    const plan = catalog.packages.find(
        (entry) =>
            entry.metadata.planId === reference ||
            (!byId && (entry.metadata.name === reference || join(entry.path, "context.md") === reference)),
    );
    if (!plan) throw new Error(`No canonical Plan named ${reference}. Import external Markdown explicitly.`);
    return { identity, planId: plan.metadata.planId, expectedRevision: plan.metadata.revision };
}

export async function withLocalPlanWorkflow<T>(
    cwd: string,
    name: string,
    run: () => Promise<T>,
    planId?: string,
): Promise<T> {
    if (managedPlanStoreActive()) {
        return await withManagedProjectConnection(async () => {
            const selection = await selectManagedPlan(cwd, planId ?? name, planId !== undefined);
            if (planId !== undefined && selection.planName !== name)
                throw new Error("Plan selection does not match the requested Plan name.");
            return await withManagedPlan(cwd, selection, run);
        });
    }
    const selection = await selectLocalPlanWorkflow(cwd, planId ?? name, planId !== undefined);
    if (planId !== undefined && !selection) throw new Error("Plan workflow requires its canonical owner.");
    const current = currentPackageSelection();
    if (selection?.planId === current?.planId && (planId === undefined || current?.expectedName === name))
        return await run();
    return selection
        ? await withPackageWorkflow(cwd, selection, run, planId === undefined ? undefined : name)
        : await run();
}

/** Resume a missing retained checkout only through the imported attempt's recorded owner. */
export async function continueMissingPlanExecution(
    cwd: string,
    reference: string,
    run: () => Promise<void>,
): Promise<boolean> {
    const owner = inspectLocalHomeStore(cwd);
    if (owner.kind !== "local") return false;
    const selection = await selectLocalPlanWorkflow(cwd, reference);
    const plan = await readPlanPackage(owner.identity, { planId: selection!.planId });
    if (plan.kind !== "loaded") throw new Error(plan.message);
    return await withMissingImportedExecutionRecovery(projects.home.requireCheckout(owner.identity), plan, run);
}

import { resolve } from "node:path";
import { stat, realpath } from "node:fs/promises";
import { importPlanPackages } from "./import-packages.ts";

/** A pathname is an explicit import request; a name never searches the checkout. */
export async function importLocalPlanReference(cwd: string, reference: string) {
    const store = inspectLocalHomeStore(cwd);
    if (store.kind !== "local") return undefined;
    let catalog = await listPlanPackages(store.identity, true);
    if (catalog.issues.length) throw new Error(catalog.issues[0].message);
    let plan = catalog.packages.find(
        (entry) =>
            entry.metadata.name === reference ||
            entry.metadata.planId === reference ||
            join(entry.path, "context.md") === resolve(cwd, reference),
    );
    if (!plan && reference.endsWith(".md")) {
        const canonicalReference = await realpath(resolve(cwd, reference)).catch(() => undefined);
        if (canonicalReference) {
            for (const entry of catalog.packages) {
                if ((await realpath(join(entry.path, "context.md"))) === canonicalReference) {
                    plan = entry;
                    break;
                }
            }
        }
    }
    if (!plan && reference.endsWith(".md")) {
        const path = resolve(cwd, reference);
        const info = await stat(path).catch((error) => {
            if (error instanceof Error && "code" in error && error.code === "ENOENT") return null;
            throw error;
        });
        if (info?.isFile()) {
            const imported = await importPlanPackages(store.identity, path);
            if ("message" in imported) throw new Error(imported.message);
            if (imported.planIds.length !== 1) throw new Error("Load one Plan document at a time.");
            catalog = await listPlanPackages(store.identity, true);
            plan = catalog.packages.find((entry) => entry.metadata.planId === imported.planIds[0]);
        }
    }
    if (!plan) throw new Error(`No canonical Plan named ${reference}. Import external Markdown explicitly.`);
    return {
        name: plan.metadata.name,
        selection: { identity: store.identity, planId: plan.metadata.planId, expectedRevision: plan.metadata.revision },
    };
}

/** Passive request context. Empty Projects remain empty and require no registration. */
export async function withPlanReadScope<T>(cwd: string, run: () => Promise<T>): Promise<T> {
    return await readLocalHomeStore(cwd, run, run);
}
