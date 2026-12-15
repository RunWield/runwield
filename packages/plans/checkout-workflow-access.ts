import { dirname, resolve } from "node:path";
import { projects, type ProjectId } from "@runwield/projects";
import { readPublicationRegistryEntry } from "@runwield/project-runtime/publication-registry";
import type { WorktreeRegistryEntry } from "@runwield/project-runtime/registry-inspection";
import { isPlanId } from "@runwield/plan-storage-format";
import { loadPlanStrict } from "./checkout-plan-read.ts";
import { inspectLocalHomeStore, readLocalHomeStore } from "./local-plan-owner.ts";
import {
    listPlanPackages,
    packageWorkflowRevision,
    readPlanImportEvidence,
    readPlanPackage,
} from "./package-storage.ts";
import { projectPlanFiles } from "./project-plan-files.ts";
import { operationHash } from "./operation-receipts.ts";
import { checkoutPlanIdentity, PlanAccessMismatchError } from "./project-store-binding.ts";
import { lookupLocalPlanWorkflow, readSettledWorkflowCatalog, withPackageWorkflow } from "./project-workflow-access.ts";
import {
    currentPackageProject,
    currentPackageSelection,
    preparePackageWorkflow,
    samePackageWorkflowOwner,
    withPackageProject,
    withoutPackageProject,
    type PackageWorkflowSelection,
} from "./project-workflow-scope.ts";
import { packageWorkflowLocks, selectedPackage } from "./lifecycle-metadata.ts";
import { assertImportedPublicationAttempt, readImportedAttempt } from "./imported-publication.ts";
import { planPublicationRecovery } from "./publication-recovery.ts";
import type { PackageWorkflowInput } from "./store.ts";

export { PlanAccessMismatchError } from "./project-store-binding.ts";

const planAccess = Symbol("Plan access");
/** An opaque continuation whose JSON representation remains compatible with saved admissions. */
export interface PlanAccess {
    readonly [planAccess]: true;
}

/** Keep an observed local binding for the import and recovery adapters. Admission rechecks its owner. */
export function retainLocalPlanAccess(selection: PackageWorkflowSelection): PlanAccess {
    return Object.assign(structuredClone(selection), { [planAccess]: true as const });
}

/** Old saved selections have the same representation and are subject to the same authoritative checks. */
function decodePlanAccess(access: PlanAccess): PackageWorkflowSelection {
    return access as PlanAccess & PackageWorkflowSelection;
}

function capturePlanAccess(): PlanAccess | undefined {
    const selection = currentPackageSelection();
    return selection ? retainLocalPlanAccess(selection) : undefined;
}

/** Whether a versioned Plan package is selected. */
function hasCanonicalPlanAccess(): boolean {
    return Boolean(capturePlanAccess());
}

async function selectPlanAccess(
    cwd: string,
    reference: string,
    expectedPlanId?: string,
    expectedProjectId?: ProjectId,
): Promise<PlanAccess | undefined> {
    if (expectedProjectId) {
        const owner = checkoutPlanIdentity(cwd);
        if (!owner) throw new Error("The Plan checkout is unavailable.");
        if (owner.projectId !== expectedProjectId)
            throw new PlanAccessMismatchError("The selected Plan belongs to another Project.");
    }
    return await selectLocalPlanAccess(cwd, expectedPlanId || reference, Boolean(expectedPlanId));
}

/** Resolve only canonical identity; requested names and paths never discover checkout documents. */
async function selectLocalPlanWorkflow(
    cwd: string,
    reference: string,
    byId = false,
): Promise<PackageWorkflowSelection | undefined> {
    const store = inspectLocalHomeStore(cwd);
    if (store.kind === "retained-checkout") return undefined;
    if (store.kind === "empty") throw new Error("No saved Plans. Use wld plans import <file-or-folder> first.");
    let owner = store.identity;
    if (!projects.home.isOwner(owner)) {
        const primaryRoot = projects.checkout.primaryRoot(owner.checkoutRoot);
        if (primaryRoot !== owner.checkoutRoot) {
            const primary = projects.checkout.inspect(primaryRoot);
            if (primary.kind !== "existing" || !samePackageWorkflowOwner(primary.identity, owner))
                throw new PlanAccessMismatchError("The execution checkout no longer belongs to the Project owner.");
            owner = primary.identity;
        }
    }
    // A workflow can remove its own execution checkout during publication.
    return await readSettledWorkflowCatalog(owner, () => lookupLocalPlanWorkflow(owner, reference, byId));
}

/** Select a Plan by its canonical identity. */
export async function selectLocalPlanAccess(
    cwd: string,
    reference: string,
    byId = false,
): Promise<PlanAccess | undefined> {
    const selection = await selectLocalPlanWorkflow(cwd, reference, byId);
    return selection ? retainLocalPlanAccess(selection) : undefined;
}

async function withPlanAccess<T>(
    cwd: string,
    access: PlanAccess,
    run: () => Promise<T>,
    planName?: string,
): Promise<T> {
    const selection = await resolveSavedPlanAccess(cwd, access, planName);
    const { runSelected } = await preparePackageWorkflow(cwd, selection, planName);
    return await runSelected(run);
}

/** Enter execution only after resolving the saved Plan. */
async function withPlanExecution<T>(cwd: string, name: string, run: () => Promise<T>, planId?: string): Promise<T> {
    const current = currentPackageSelection();
    const selection = await selectLocalPlanWorkflow(
        cwd,
        planId ?? current?.planId ?? name,
        Boolean(planId ?? current?.planId),
    );
    if (!selection) return await readLocalHomeStore(cwd, run, run);
    if (current?.planId === selection.planId && samePackageWorkflowOwner(current.identity, selection.identity)) {
        const plan = await readPlanPackage(selection.identity, { planId: selection.planId });
        if (plan.kind !== "loaded") throw new Error(plan.message);
        if (
            !plan.metadata.references.legacyImport ||
            plan.metadata.workflow?.legacySettlement ||
            plan.metadata.workflow?.attempt
        )
            return await run();
        return await withPackageWorkflow(cwd, { ...current, expectedRevision: plan.metadata.revision }, run, name);
    }
    return await withPackageWorkflow(cwd, selection, run, name);
}

async function resumePlanAttempt<T>(
    cwd: string,
    access: PlanAccess,
    attemptId: string | undefined,
    run: () => Promise<T>,
    planName?: string,
): Promise<T> {
    if (!attemptId) throw new PlanAccessMismatchError("Saved execution continuation has no recorded attempt ID.");
    const selection = await resolveSavedPlanAccess(cwd, access, planName, attemptId);
    const historical = historicalPlanAccess(access);
    if (historical?.retainedAttemptId) return await withPackageWorkflow(cwd, selection, run, planName);
    return await withRecordedPlanAttempt(cwd, selection, attemptId, run, planName);
}

interface HistoricalRemotePlanAccess {
    kind: "managed-plan";
    binding: { projectId: string; repositoryId: string; ownerId: string };
    planId: string;
    planName: string;
    revision: string;
    retainedAttemptId?: string;
}

function historicalPlanAccess(access: PlanAccess): HistoricalRemotePlanAccess | undefined {
    const saved = access as PlanAccess & Partial<HistoricalRemotePlanAccess>;
    return saved.kind === "managed-plan" ? (access as PlanAccess & HistoricalRemotePlanAccess) : undefined;
}

/** Convert an older SSH Session's saved selector using current checkout and on-disk evidence. */
async function resolveSavedPlanAccess(
    cwd: string,
    access: PlanAccess,
    planName?: string,
    attemptId?: string,
): Promise<PackageWorkflowSelection> {
    const historical = historicalPlanAccess(access);
    if (!historical) return decodePlanAccess(access);
    const selection = await selectLocalPlanWorkflow(cwd, historical.planId, true);
    const owner = selection?.identity;
    const mismatch = "Saved Plan continuation does not match this Project, repository, or owner.";
    if (
        !selection ||
        !owner ||
        projects.home.isOwner(owner) ||
        owner.personalOwner.kind !== "managed-remote" ||
        owner.projectId !== historical.binding?.projectId ||
        owner.repositoryId !== historical.binding?.repositoryId ||
        operationHash(owner.personalOwner.identity) !== historical.binding?.ownerId ||
        (planName !== undefined && planName !== historical.planName)
    )
        throw new PlanAccessMismatchError(mismatch);
    const loaded = await readPlanPackage(owner, { planId: selection.planId });
    if (loaded.kind !== "loaded") throw new Error(loaded.message);
    if (
        loaded.metadata.name !== historical.planName ||
        (loaded.metadata.archive && !loaded.metadata.archive.restoredAt)
    )
        throw new PlanAccessMismatchError("Saved Plan continuation names a different Plan.");
    if (historical.retainedAttemptId) {
        const reference = loaded.metadata.references.legacyImport;
        if (!reference || attemptId !== historical.retainedAttemptId || loaded.metadata.workflow?.legacySettlement)
            throw new PlanAccessMismatchError("Saved Plan continuation has no matching retained execution.");
        const planId = selection.planId;
        if (!isPlanId(planId)) throw new PlanAccessMismatchError("Saved Plan identity is invalid.");
        const evidence = await readPlanImportEvidence(owner, reference, planId);
        const retained = evidence.attempts.filter((entry) => !["validated", "abandoned"].includes(entry.status));
        if (
            evidence.repositoryId !== owner.repositoryId ||
            retained.length !== 1 ||
            retained[0].id !== attemptId ||
            retained[0].planName !== historical.planName
        )
            throw new PlanAccessMismatchError("Saved Plan continuation has no matching retained execution.");
    } else if (attemptId) {
        const current = loaded.metadata.workflow?.attempt;
        if (current?.attemptId !== attemptId || current.repositoryRoot !== owner.checkoutRoot)
            throw new PlanAccessMismatchError("Saved Plan continuation does not match this execution checkout.");
    } else if (packageWorkflowRevision(loaded) !== historical.revision) {
        throw new PlanAccessMismatchError("Saved Plan revision changed; reload the current Plan.");
    }
    return { ...selection, expectedRevision: loaded.metadata.revision };
}

/** Re-enter a recorded execution only after its current Plan identity and attempt are checked together. */
async function withRecordedPlanAttempt<T>(
    cwd: string,
    selection: PackageWorkflowSelection,
    attemptId: string,
    run: () => Promise<T>,
    planName?: string,
): Promise<T> {
    const current = await readPlanPackage(selection.identity, { planId: selection.planId });
    if (current.kind !== "loaded") throw new Error(current.message);
    const native = current.metadata.workflow?.attempt;
    if (!native) {
        const reference = current.metadata.references.legacyImport;
        const planId = current.metadata.planId;
        if (!reference || current.metadata.workflow?.legacySettlement || !isPlanId(planId))
            throw new PlanAccessMismatchError("Recorded Plan execution attempt binding changed.");
        const evidence = await readPlanImportEvidence(selection.identity, reference, planId);
        if (
            evidence.repositoryId !== selection.identity.repositoryId ||
            !evidence.attempts.some(
                (entry) =>
                    entry.planId === planId &&
                    entry.id === attemptId &&
                    !["abandoned", "validated"].includes(entry.status),
            )
        )
            throw new PlanAccessMismatchError("Recorded Plan execution attempt binding changed.");
        return await withPackageWorkflow(
            cwd,
            { ...selection, expectedRevision: current.metadata.revision },
            run,
            planName,
        );
    }
    if (native.attemptId !== attemptId)
        throw new PlanAccessMismatchError("Recorded Plan execution attempt binding changed.");
    return await withPackageWorkflow(
        cwd,
        { ...selection, expectedRevision: current.metadata.revision },
        run,
        planName,
        attemptId,
    );
}

/** Whether this request still needs an admitted Plan workflow, without exposing storage selection. */
function requiresPlanWorkflow(cwd: string): boolean {
    return !currentPackageSelection() && inspectLocalHomeStore(cwd).kind === "local";
}

async function withLocalPlanWorkflow<T>(cwd: string, name: string, run: () => Promise<T>, planId?: string): Promise<T> {
    const selection = await selectLocalPlanWorkflow(cwd, planId ?? name, planId !== undefined);
    if (planId !== undefined && !selection) throw new Error("Plan workflow requires its canonical owner.");
    const current = currentPackageSelection();
    if (
        selection &&
        current &&
        selection.planId === current.planId &&
        samePackageWorkflowOwner(selection.identity, current.identity) &&
        (planId === undefined || current.expectedName === name)
    )
        return await run();
    if (!selection) return await readLocalHomeStore(cwd, run, run);
    const { runSelected } = await preparePackageWorkflow(cwd, selection, planId === undefined ? undefined : name);
    return await runSelected(run);
}

/** Resume a missing retained checkout only through the imported attempt's recorded owner. */
async function continueMissingPlanExecution(
    cwd: string,
    planId: string,
    confirm: (attempt: WorktreeRegistryEntry) => Promise<boolean>,
): Promise<boolean> {
    const owner = inspectLocalHomeStore(cwd);
    if (owner.kind !== "local") return false;
    const selection = await selectLocalPlanWorkflow(cwd, planId, true);
    if (!selection) return false;
    const plan = await readPlanPackage(owner.identity, { planId: selection.planId });
    if (plan.kind !== "loaded") throw new Error(plan.message);
    return await planPublicationRecovery.withMissingImportedExecution(
        projects.home.requireCheckout(owner.identity),
        plan,
        confirm,
    );
}

/** Passive request context. Empty Projects remain empty and require no registration. */
async function withPlanReadScope<T>(cwd: string, run: () => Promise<T>): Promise<T> {
    return await readLocalHomeStore(cwd, run, run);
}

/** Retain an explicit admission across requests; resolve fresh revisions under its verified owner. */
function capturePlanReadContext({ preserveSelection = true } = {}) {
    const admitted = preserveSelection ? currentPackageSelection() : undefined;
    return async function access<T>(cwd: string | undefined, run: () => Promise<T>): Promise<T> {
        if (!cwd) return await withoutPackageProject(run);
        if (!admitted) {
            const owner = projects.checkout.inspect(cwd);
            if (owner.kind === "invalid") throw new Error(owner.message);
            if (owner.kind === "existing" && projects.home.canAccessPersonalFiles(owner.identity))
                return await withPackageProject(cwd, owner.identity, run);
            return await withoutPackageProject(run);
        }
        const inspected = projects.checkout.inspect(cwd);
        if (inspected.kind !== "existing" || inspected.identity.projectId !== admitted.identity.projectId)
            return await withoutPackageProject(run);
        if (!samePackageWorkflowOwner(inspected.identity, admitted.identity))
            throw new PlanAccessMismatchError(
                "Selected Plan read belongs to a different repository or personal owner.",
            );
        const selected = await readPlanPackage(inspected.identity, { planId: admitted.planId });
        if (selected.kind !== "loaded") throw new Error(selected.message);
        const { runSelected } = await preparePackageWorkflow(cwd, {
            ...admitted,
            identity: inspected.identity,
            expectedRevision: selected.metadata.revision,
        });
        return await runSelected(run);
    };
}

/** Return the admitted original attempt to execution consumers, never to document readers. */
async function readImportedExecutionAttempt(planName: string) {
    const selection = currentPackageSelection();
    if (!selection || projects.home.isOwner(selection.identity)) return null;
    const plan = await selectedPackage(planName);
    if (!plan.metadata.workflow?.legacyContinuation?.controllerTransferred) return null;
    return await readImportedAttempt(selection.identity, plan);
}

async function readRecoveryAttempt(projectRoot: string, planId: string | undefined) {
    const store = inspectLocalHomeStore(projectRoot);
    if (store.kind === "retained-checkout") return undefined;
    if (store.kind !== "local") return null;
    if (!planId) return null;
    const owner = store.identity;
    const saved = await readPlanPackage(owner, { planId });
    if (saved.kind !== "loaded") throw new Error(saved.message);
    const workflow = saved.metadata.workflow;
    if (workflow?.attempt) {
        if (workflow.attempt.executionMode === "non_git_in_place") return null;
        if (workflow.attempt.repositoryId !== owner.repositoryId)
            throw new Error("Recovery requires the recorded execution repository.");
        return await projectPlanFiles.forOwner(owner).observeAttempt(saved, workflow.attempt);
    }
    if (projects.home.isOwner(owner)) return null;
    const settlement = workflow?.legacySettlement;
    const delivery = workflow?.delivery?.source;
    const cleanupAttempt =
        settlement?.outcome === "published"
            ? settlement.attemptId
            : delivery?.repositoryId === owner.repositoryId
              ? delivery.attemptId
              : undefined;
    if (cleanupAttempt) {
        const entry = await readPublicationRegistryEntry(owner.checkoutRoot, cleanupAttempt);
        if (!entry) return null;
        if (entry.planId !== planId) throw new Error("The publication attempt belongs to a different Plan.");
        if (settlement?.outcome === "published")
            await assertImportedPublicationAttempt(owner, saved, cleanupAttempt, true);
        return entry;
    }
    return await readImportedAttempt(owner, saved);
}

/** Read the reservation without entering the workflow, creating locks, or recovering attempts. */
async function readPlanExecutionAttemptId(cwd: string, planId: string): Promise<string | undefined> {
    const store = inspectLocalHomeStore(cwd);
    if (store.kind !== "local") return undefined;
    const plan = await readPlanPackage(store.identity, { planId });
    if (plan.kind !== "loaded") throw new Error(plan.message);
    return (
        plan.metadata.workflow?.attempt?.attemptId ??
        (!plan.metadata.workflow?.legacySettlement ? plan.metadata.workflow?.legacyContinuation?.attemptId : undefined)
    );
}

export interface PlanExecutionContext {
    packageSelection: PlanAccess;
    packageAttemptId: string;
    packageInput?: PackageWorkflowInput;
}

/** Capture a reserved attempt as one coherent continuation value. */
async function capturePlanExecutionContext(planName: string): Promise<PlanExecutionContext | undefined> {
    const selection = currentPackageSelection();
    if (!selection) return undefined;
    return await packageWorkflowLocks([planName], async () => {
        const plan = await selectedPackage(planName);
        const attempt = plan.metadata.workflow?.attempt;
        const legacy = plan.metadata.workflow?.legacySettlement
            ? undefined
            : plan.metadata.workflow?.legacyContinuation?.attemptId;
        const attemptId = attempt?.attemptId ?? legacy;
        if (!attemptId) throw new Error("Execution attempt has not been reserved.");
        return {
            packageSelection: retainLocalPlanAccess({ ...selection, expectedRevision: plan.metadata.revision }),
            packageAttemptId: attemptId,
            ...(attempt && { packageInput: structuredClone(attempt.input) }),
        };
    });
}

/** Open immutable execution input under its saved Plan owner without preparing code. */
async function withSavedExecutionInput<T>(
    cwd: string,
    access: PlanAccess,
    attemptId: string,
    run: () => Promise<T>,
    planName: string,
): Promise<T> {
    const selection = await resolveSavedPlanAccess(cwd, access, planName, attemptId);
    const plan = await readPlanPackage(selection.identity, { planId: selection.planId });
    if (plan.kind !== "loaded") throw new Error(plan.message);
    if (plan.metadata.workflow?.attempt?.attemptId !== attemptId)
        throw new PlanAccessMismatchError("Saved execution has no matching frozen input.");
    const { runSelected } = await preparePackageWorkflow(
        cwd,
        { ...selection, expectedRevision: plan.metadata.revision },
        planName,
        attemptId,
    );
    return await runSelected(run);
}

/** Read an admitted document without refreshing its revision or entering execution. */
async function readAdmittedDocument(cwd: string, access: PlanAccess, planName: string): Promise<string> {
    const selection = await resolveSavedPlanAccess(cwd, access, planName);
    const { selected } = await preparePackageWorkflow(cwd, selection, planName);
    const current = await projectPlanFiles
        .forOwner(selection.identity)
        .readResource({ planId: selection.planId }, selection, true);
    if (current.name !== planName || current.revision !== packageWorkflowRevision(selected))
        throw new Error("Package selection changed; reload its current metadata.");
    return current.markdown;
}

/** Read a still-current, unbound retained in-place Plan before its Engineer reports completion. */
async function readRetainedInPlaceDocument(
    cwd: string,
    projectRoot: string,
    planName: string,
    planId: string,
    expectedRevision?: string,
): Promise<string | undefined> {
    if (inspectLocalHomeStore(cwd).kind !== "retained-checkout") return;
    const recorded = projects.checkout.inspect(projectRoot);
    const current = projects.checkout.inspect(cwd);
    if (
        recorded.kind !== "existing" ||
        current.kind !== "existing" ||
        !samePackageWorkflowOwner(recorded.identity, current.identity)
    )
        return;
    const plan = await loadPlanStrict(cwd, planName);
    if (
        plan.kind !== "loaded" ||
        plan.attrs.planId !== planId ||
        plan.attrs.status !== "in_progress" ||
        plan.attrs.executionMode !== "non_git_in_place" ||
        plan.attrs.inPlaceAttemptId ||
        plan.attrs.retainedReviewExecution ||
        (expectedRevision && plan.revision !== expectedRevision)
    )
        return;
    return plan.markdown;
}

export interface PlanDocumentTarget {
    path: string;
}

/** Discover the selected document directory before the host asks to enter it. */
async function discoverDocumentRoot(projectRoot: string, planArg: string): Promise<PlanDocumentTarget | undefined> {
    const store = inspectLocalHomeStore(projectRoot);
    if (store.kind === "local") {
        const catalog = await listPlanPackages(store.identity, true);
        if (catalog.issues.length) throw new Error(catalog.issues[0].message);
        const known = catalog.packages.find(
            (entry) =>
                entry.metadata.name === planArg ||
                entry.metadata.planId === planArg ||
                resolve(entry.path, "context.md") === resolve(projectRoot, planArg),
        );
        if (known) return { path: known.path };
        if (planArg.endsWith(".md")) return { path: dirname(resolve(projectRoot, planArg)) };
        return { path: projectRoot };
    }
    return undefined;
}

/** Check whether the admitted Workflow selects this durable Plan ID. */
function selectsPlan(planId: string | undefined): boolean {
    return Boolean(planId && currentPackageSelection()?.planId === planId);
}

/** Choose the controller root that survives cleanup of an admitted execution checkout. */
function controllerRoot(fallback: string): string {
    const owner = currentPackageProject();
    return owner ? projects.home.storeLocation(owner) : fallback;
}

/** Checkout-bound Plan admission, saved continuations, and passive reads. */
export const checkoutPlanAccess = {
    select: selectPlanAccess,
    capture: capturePlanAccess,
    withAccess: withPlanAccess,
    hasCanonicalAccess: hasCanonicalPlanAccess,
    selectsPlan,
    controllerRoot,
    withWorkflow: withLocalPlanWorkflow,
    withExecution: withPlanExecution,
    requiresWorkflow: requiresPlanWorkflow,
    captureExecutionContext: capturePlanExecutionContext,
    readExecutionAttemptId: readPlanExecutionAttemptId,
    readRecoveryAttempt,
    readImportedExecutionAttempt,
    resumeAttempt: resumePlanAttempt,
    continueMissingExecution: continueMissingPlanExecution,
    withReadScope: withPlanReadScope,
    captureReadContext: capturePlanReadContext,
    readAdmittedDocument,
    withSavedExecutionInput,
    readRetainedInPlaceDocument,
    discoverDocumentRoot,
} as const;
