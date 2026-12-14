import { currentPackageProject, currentPackageSelection } from "@runwield/plans/project-workflow-scope";
import { projects, type ProjectStoreIdentity } from "@runwield/projects";
/**
 * Real-store fixture setup for legacy and interrupted states that authoring cannot create.
 * Consumer journeys use these only to arrange evidence; exercise behavior through plan-store/index.ts.
 * This module is an explicit test-only member of the Plan persistence boundary, never a production API.
 */
import { saveRestoredPlan, updatePlanFrontMatter } from "@runwield/plans/checkout-plan-writes";
import { recordPlanEvent as recordCheckoutPlanEvent } from "@runwield/plans/checkout-lifecycle-events";
import { readControllerRecord, writeControllerState } from "@runwield/plans/workflow-controller";

export async function recordPlanEvent(...args: Parameters<typeof recordCheckoutPlanEvent>) {
    return await recordCheckoutPlanEvent(...args);
}

export async function seedPlan(...args: Parameters<typeof saveRestoredPlan>) {
    return await saveRestoredPlan(...args);
}
/** Arrange a persisted lifecycle/checkpoint state without simulating the workflow that produced it. */
export async function seedPlanState(...args: Parameters<typeof updatePlanFrontMatter>) {
    return await updatePlanFrontMatter(...args);
}
/** Arrange a partial or interrupted controller write for recovery qualification. */
export async function seedPlanController(...args: Parameters<typeof writeControllerState>) {
    return await writeControllerState(...args);
}
/** Observe real durable controller evidence, including deliberately incomplete fixture states. */
export async function inspectPlanFixtureController(...args: Parameters<typeof readControllerRecord>) {
    return await readControllerRecord(...args);
}

import { getPlanDocumentRoot } from "@runwield/plans/checkout-plan-read";
import { getStoredPlanPath } from "@runwield/plans/testing/checkout-plan-mutations";
import { withPlanLock, withPlanCatalogLock } from "@runwield/plans/checkout-locks";
import { getTransitionJournalDir, getTransitionJournalPath } from "@runwield/plans/testing/checkout-transitions";
import { controllerRecordPath } from "@runwield/plans/workflow-controller";
/** Locate a deliberately retained legacy document for filesystem corruption/recovery fixtures. */
export function legacyPlanFixturePath(...args: Parameters<typeof getStoredPlanPath>) {
    return getStoredPlanPath(...args);
}
export function planFixtureDocumentRoot(...args: Parameters<typeof getPlanDocumentRoot>) {
    return getPlanDocumentRoot(...args);
}
export function planFixtureJournalDirectory(...args: Parameters<typeof getTransitionJournalDir>) {
    return getTransitionJournalDir(...args);
}
export function planFixtureJournalPath(...args: Parameters<typeof getTransitionJournalPath>) {
    return getTransitionJournalPath(...args);
}
export function planFixtureControllerPath(...args: Parameters<typeof controllerRecordPath>) {
    return controllerRecordPath(...args);
}
/** Hold the real locks to exercise contention and crash boundaries, never inject a replacement lock. */
export async function holdPlanFixtureLock<T>(cwd: string, name: string, action: () => Promise<T>): Promise<T> {
    return await withPlanLock(cwd, name, action);
}
export async function holdPlanFixtureCatalogLock<T>(cwd: string, action: () => Promise<T>): Promise<T> {
    return await withPlanCatalogLock(cwd, action);
}

import { checkoutPlanAccess } from "@runwield/plans/checkout-access";
import { selectedPackage } from "@runwield/plans/lifecycle-metadata";
import { projectPlanFiles, type PackagePlanTarget } from "@runwield/plans/project-plan-files";
import { updatePlanPackageMetadata, type FrozenExecutionPublicationPolicy } from "@runwield/plans/package-storage";
/** Arrange an already delivered attempt for read-only catalog/progress scenarios. */
export async function seedPlanAttemptReference(cwd: string, name: string, attemptId: string): Promise<void> {
    await checkoutPlanAccess.withWorkflow(cwd, name, async () => {
        const identity = currentPackageProject()!;
        const plan = await selectedPackage(name);
        const input = await capturePlanFixtureInput(name);
        await updatePlanPackageMetadata(identity, plan.metadata.planId, plan.metadata.revision, {
            workflow: {
                attempt: {
                    personalOwner: identity.personalOwner.identity,
                    repositoryId: identity.repositoryId,
                    repositoryRoot: projects.home.requireCheckout(identity).checkoutRoot,
                    attemptId,
                    input,
                },
            },
        });
    });
}

/** Arrange a private publication policy change without changing the reviewed documents or their public attributes. */
export async function seedPlanPublicationPolicy(
    cwd: string,
    name: string,
    publicationPolicy: FrozenExecutionPublicationPolicy,
): Promise<void> {
    await checkoutPlanAccess.withWorkflow(cwd, name, async () => {
        const owner = currentPackageProject()!;
        const { metadata } = await selectedPackage(name);
        await updatePlanPackageMetadata(owner, metadata.planId, metadata.revision, {
            workflow: { ...metadata.workflow, publicationPolicy },
        });
    });
}

import { inspectControllerView } from "@runwield/plans/workflow-controller";
import { createHash } from "node:crypto";
import { dirname, join } from "node:path";
import { readFile, writeFile } from "node:fs/promises";
import type { PlanPackageMetadata, readPlanPackageInput } from "@runwield/plans/package-storage";
import type { PackageWorkflowInput } from "@runwield/plans/store";
import { openNativeFileLock } from "@runwield/resources/fs";

/** Open existing canonical locks for real contention tests, outside package reentrancy scopes. */
export async function openPlanFixturePackageLocks(cwd: string, name: string) {
    const paths = await checkoutPlanAccess.withWorkflow(cwd, name, async () => {
        const identity = currentPackageProject()!;
        const plan = await selectedPackage(name);
        const directory = join(planFixturePackageRuntimeDirectory(identity), "locks");
        const key = createHash("sha256").update(plan.metadata.planId).digest("hex");
        return { plan: join(directory, `${key}.lock`), catalog: join(directory, "catalog.lock") };
    });
    return {
        plan: openNativeFileLock(paths.plan, false),
        catalog: openNativeFileLock(paths.catalog, false),
        planPath: paths.plan,
    };
}
/** Inspect private controller reconciliation evidence after exercising a public workflow. */
export async function inspectPlanFixtureView(...args: Parameters<typeof inspectControllerView>) {
    return await inspectControllerView(...args);
}
/** Capture or assert real retained review inputs while arranging compatibility fixtures. */
export async function capturePlanFixtureInput(target: PackagePlanTarget): Promise<PackageWorkflowInput> {
    const selection = currentPackageSelection()!;
    return await projectPlanFiles.forOwner(selection.identity).captureReviewInput(target, selection);
}
export async function assertPlanFixtureInput(target: PackagePlanTarget, input: PackageWorkflowInput): Promise<void> {
    const selection = currentPackageSelection()!;
    await projectPlanFiles.forOwner(selection.identity).assertReviewInput(target, selection, input);
}
/** Locate evidence for deliberate corruption and filesystem-observation qualification. */
export function planFixtureEvidenceDirectory(identity: ProjectStoreIdentity) {
    return join(planFixturePackageRuntimeDirectory(identity), "controller-evidence");
}

/** Identify the exact owner bookkeeping file for a Plan write audit. */
export function planFixtureReviewContinuityPath(identity: ProjectStoreIdentity, planId: string) {
    return join(planFixturePackageRuntimeDirectory(identity), "review-continuity", `${planId}.json`);
}

function planFixturePackageRuntimeDirectory(identity: ProjectStoreIdentity): string {
    return join(identity.executionAccountHome, ".wld", "projects", identity.projectId, "internal", "plan-packages");
}

/** Arrange a retained input as written before managed review evidence was stored. */
export async function seedHistoricalReviewInput(
    home: string,
    input: PackageWorkflowInput["inputs"][number],
): Promise<void> {
    const path = join(
        home,
        ".wld",
        "projects",
        input.projectId,
        "internal",
        "plan-packages",
        "inputs",
        input.inputId,
        "input.wld.json",
    );
    const manifest: Awaited<ReturnType<typeof readPlanPackageInput>>["manifest"] = JSON.parse(
        await readFile(path, "utf8"),
    );
    if (!manifest.managedReview) throw new Error("The fixture requires a managed review capture.");
    delete manifest.managedReview;
    await writeFile(path, JSON.stringify(manifest));
}

/** Rewrite only the order of definition fields in the saved package. */
export async function reorderPlanFixtureDefinition(planPath: string): Promise<void> {
    const path = join(dirname(planPath), "plan.wld.json");
    const { definition, ...metadata }: PlanPackageMetadata = JSON.parse(await readFile(path, "utf8"));
    await writeFile(
        path,
        JSON.stringify({ ...metadata, definition: Object.fromEntries(Object.entries(definition).reverse()) }),
    );
}
