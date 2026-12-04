import { dirname, resolve } from "node:path";
import { executionWorktreePathExists } from "@runwield/project-runtime/retained-worktrees";
import { projects, type ProjectId } from "@runwield/projects";
import { loadPlanStrict } from "./checkout-plan-read.ts";
import { inspectLocalHomeStore, readLocalHomeStore } from "./local-plan-owner.ts";
import { currentManagedPlanSelection, type ManagedPlanSelection } from "./managed-plan-scope.ts";
import {
    managedExecutionRoot,
    managedPersonalStoreActive,
    managedPlanStoreActive,
    managedRetainedExecutionActive,
    withManagedProjectConnection,
} from "./managed-project-connection.ts";
import { selectManagedPlan, withManagedPlan } from "./managed-plan-review.ts";
import {
    managedPlanClient,
    readManagedActivePlanById,
    readManagedExecution,
    readManagedRetainedExecution,
} from "./managed-plan-client.ts";
import {
    listPlanPackages,
    packageWorkflowRevision,
    readPlanImportEvidence,
    readPlanPackage,
} from "./package-storage.ts";
import { projectPlanFiles } from "./project-plan-files.ts";
import { sameProjectStoreBinding } from "./project-store-wire.ts";
import { checkoutPlanIdentity, PlanAccessMismatchError } from "./project-store-binding.ts";
import { lookupLocalPlanWorkflow, readSettledWorkflowCatalog, withPackageWorkflow } from "./project-workflow-access.ts";
import {
    currentPackageSelection,
    preparePackageWorkflow,
    samePackageWorkflowOwner,
    withPackageProject,
    withoutPackageProject,
    type PackageWorkflowSelection,
} from "./project-workflow-scope.ts";
import { packageWorkflowLocks, selectedPackage } from "./lifecycle-metadata.ts";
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
    const managed = currentManagedPlanSelection();
    if ((managedPlanStoreActive() || managedRetainedExecutionActive()) && managed)
        return retainManagedPlanAccess(managed);
    const selection = currentPackageSelection();
    return selection ? retainLocalPlanAccess(selection) : undefined;
}

/** Whether the admitted source uses canonical package publication rather than retained checkout documents. */
function hasCanonicalPlanAccess(): boolean {
    return !managedRetainedExecutionActive() && Boolean(capturePlanAccess());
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
    if (managedPlanStoreActive())
        return retainManagedPlanAccess(
            await selectManagedPlan(cwd, expectedPlanId || reference, Boolean(expectedPlanId)),
        );
    return await selectLocalPlanAccess(cwd, expectedPlanId || reference, Boolean(expectedPlanId));
}

/** Resolve only canonical identity; requested names and paths never discover checkout documents. */
async function selectLocalPlanWorkflow(
    cwd: string,
    reference: string,
    byId = false,
): Promise<PackageWorkflowSelection | undefined> {
    const store = inspectLocalHomeStore(cwd);
    if (store.kind === "managed-remote" || store.kind === "retained-checkout") return undefined;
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

/** Select a local binding for a host that has already decided how to route managed access. */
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
    const managed = decodeManagedPlanAccess(access);
    if (managed) {
        if (planName && managed.planName !== planName)
            throw new PlanAccessMismatchError("Managed Plan admission names another Plan.");
        return await withManagedPlan(cwd, managed, run);
    }
    return await withPackageWorkflow(cwd, decodePlanAccess(access), run, planName);
}

async function resumePlanAttempt<T>(
    cwd: string,
    access: PlanAccess,
    attemptId: string | undefined,
    run: () => Promise<T>,
    planName?: string,
): Promise<T> {
    if (!attemptId) throw new PlanAccessMismatchError("Saved execution continuation has no recorded attempt ID.");
    const managed = decodeManagedPlanAccess(access);
    if (managed) {
        return await withManagedProjectConnection(async () => {
            await assertSavedManagedOwner(cwd, managed);
            if (managed.retainedAttemptId) {
                const retained = await readManagedRetainedExecution(cwd, managed.planId, managed.retainedAttemptId);
                if (
                    managed.retainedAttemptId !== attemptId ||
                    !retained ||
                    retained.cleanupComplete ||
                    retained.abandonmentComplete
                )
                    throw new PlanAccessMismatchError("Retained execution attempt changed.");
                const current = await selectManagedPlan(cwd, managed.planId);
                if (current.retainedAttemptId !== attemptId)
                    throw new PlanAccessMismatchError("Retained execution attempt changed.");
                if (planName && current.planName !== planName)
                    throw new PlanAccessMismatchError("Retained continuation names another Plan.");
                return await withManagedPlan(cwd, current, run);
            }
            const current = await selectManagedPlan(cwd, managed.planId, true);
            const execution = await readManagedExecution(cwd, managed.planId);
            if (!execution || execution.attemptId !== attemptId)
                throw new PlanAccessMismatchError("Managed execution attempt changed.");
            if (planName && current.planName !== planName)
                throw new PlanAccessMismatchError("Managed continuation names another Plan.");
            return await withManagedPlan(cwd, current, run);
        });
    }
    if (managedPersonalStoreActive()) {
        return await withManagedProjectConnection(async () => {
            const historical = decodePlanAccess(access);
            const inspected = projects.checkout.inspect(cwd);
            if (inspected.kind === "invalid") throw inspected.cause ?? new Error(inspected.message);
            if (inspected.kind !== "existing") throw new Error("Original execution checkout is unavailable.");
            const selected = await selectManagedPlan(cwd, historical.planId);
            const retained = await readManagedRetainedExecution(cwd, historical.planId, attemptId);
            if (
                !retained ||
                retained.cleanupComplete ||
                retained.abandonmentComplete ||
                historical.identity.projectId !== inspected.identity.projectId ||
                historical.identity.repositoryId !== inspected.identity.repositoryId ||
                historical.identity.executionAccountHome !== inspected.identity.executionAccountHome ||
                !("checkoutId" in historical.identity) ||
                historical.identity.checkoutId !== retained.checkoutId ||
                !(
                    historical.identity.personalOwner.identity === inspected.identity.personalOwner.identity ||
                    (historical.identity.personalOwner.kind === "execution-account" &&
                        historical.identity.personalOwner.identity === inspected.identity.executionAccountHome)
                )
            )
                throw new PlanAccessMismatchError(
                    "Saved execution continuation does not match its adopted original owner.",
                );
            if (planName && planName !== retained.planName)
                throw new PlanAccessMismatchError("Saved execution continuation names another Plan.");
            return await withManagedPlan(cwd, selected, run);
        });
    }
    return await withRecordedPlanAttempt(cwd, decodePlanAccess(access), attemptId, run, planName);
}

function retainManagedPlanAccess(selection: ManagedPlanSelection): PlanAccess {
    return Object.assign(structuredClone(selection), { [planAccess]: true as const });
}
function decodeManagedPlanAccess(access: PlanAccess): ManagedPlanSelection | undefined {
    const selection = access as PlanAccess & Partial<ManagedPlanSelection>;
    return selection.kind === "managed-plan" ? (access as PlanAccess & ManagedPlanSelection) : undefined;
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
    if (current.metadata.workflow?.attempt?.attemptId !== attemptId)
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
    if (managedPlanStoreActive()) {
        return await withManagedProjectConnection(async () => {
            const selection = await selectManagedPlan(cwd, planId ?? name, planId !== undefined);
            if (planId !== undefined && selection.planName !== name)
                throw new PlanAccessMismatchError("Plan selection does not match the requested Plan name.");
            return await withManagedPlan(cwd, selection, run);
        });
    }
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
    return selection
        ? await withPackageWorkflow(cwd, selection, run, planId === undefined ? undefined : name)
        : await readLocalHomeStore(cwd, run, run);
}

/** Resume a missing retained checkout only through the imported attempt's recorded owner. */
async function continueMissingPlanExecution(
    cwd: string,
    reference: string,
    run: () => Promise<void>,
): Promise<boolean> {
    const owner = inspectLocalHomeStore(cwd);
    if (owner.kind !== "local") return false;
    const selection = await selectLocalPlanWorkflow(cwd, reference);
    const plan = await readPlanPackage(owner.identity, { planId: selection!.planId });
    if (plan.kind !== "loaded") throw new Error(plan.message);
    return await planPublicationRecovery.withMissingImportedExecution(
        projects.home.requireCheckout(owner.identity),
        plan,
        run,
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
            if (owner.kind === "existing" && owner.identity.personalOwner.kind === "execution-account")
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
        return await withPackageWorkflow(
            cwd,
            {
                ...admitted,
                identity: inspected.identity,
                expectedRevision: selected.metadata.revision,
            },
            run,
        );
    };
}

/** Read the reservation without entering the workflow, creating locks, or recovering attempts. */
async function readPlanExecutionAttemptId(cwd: string, planId: string): Promise<string | undefined> {
    if (managedPlanStoreActive()) return (await readManagedExecution(cwd, planId, "inspect"))?.attemptId;
    const store = inspectLocalHomeStore(cwd);
    if (store.kind !== "local") return undefined;
    const plan = await readPlanPackage(store.identity, { planId });
    if (plan.kind !== "loaded") throw new Error(plan.message);
    return plan.metadata.workflow?.attempt?.attemptId;
}

export interface PlanExecutionContext {
    packageSelection: PlanAccess;
    packageAttemptId: string;
    packageInput: PackageWorkflowInput;
}

/** Capture a reserved attempt as one coherent continuation value. */
async function capturePlanExecutionContext(planName: string): Promise<PlanExecutionContext | undefined> {
    if (managedPlanStoreActive()) {
        const { selection, execution } = await captureManagedExecution(planName);
        return {
            packageSelection: retainManagedPlanAccess(selection),
            packageAttemptId: execution.attemptId,
            packageInput: execution.input,
        };
    }
    const selection = currentPackageSelection();
    if (!selection) return undefined;
    return await packageWorkflowLocks([planName], async () => {
        const plan = await selectedPackage(planName);
        const attempt = plan.metadata.workflow?.attempt;
        if (!attempt) throw new Error("Execution attempt has not been reserved.");
        return {
            packageSelection: retainLocalPlanAccess({ ...selection, expectedRevision: plan.metadata.revision }),
            packageAttemptId: attempt.attemptId,
            packageInput: structuredClone(attempt.input),
        };
    });
}

async function captureManagedExecution(planName: string) {
    return await withManagedProjectConnection(async () => {
        const selected = currentManagedPlanSelection();
        if (!selected || selected.planName !== planName) throw new Error("Managed execution requires Plan admission.");
        const execution = await readManagedExecution(managedExecutionRoot(), selected.planId);
        if (!execution) throw new Error("Managed execution attempt has not been reserved.");
        return { selection: await selectManagedPlan(managedExecutionRoot(), selected.planId), execution };
    });
}

async function assertSavedManagedOwner(cwd: string, selection: ManagedPlanSelection): Promise<void> {
    const owner = await managedPlanClient(cwd);
    if (!owner) throw new Error("Managed Plan owner is unavailable.");
    if (!sameProjectStoreBinding(selection.binding, owner.binding))
        throw new PlanAccessMismatchError("Saved managed execution continuation belongs to a different owner.");
}

/** Read an admitted document without refreshing its revision or entering execution. */
async function readAdmittedDocument(cwd: string, access: PlanAccess, planName: string): Promise<string> {
    const managed = decodeManagedPlanAccess(access);
    if (managed) {
        return await withManagedProjectConnection(async () => {
            await assertSavedManagedOwner(cwd, managed);
            const current = await readManagedActivePlanById(cwd, managed.planId);
            if (
                managed.retainedAttemptId ||
                managed.planName !== planName ||
                current?.planName !== planName ||
                current.revision !== managed.revision
            )
                throw new Error("Managed Plan admission changed; reload the current Plan.");
            return current.markdown;
        });
    }
    const selection = decodePlanAccess(access);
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
    missingExecutionCheckout?: boolean;
}

/** Discover the selected document directory before the host asks to enter it. */
async function discoverDocumentRoot(projectRoot: string, planArg: string): Promise<PlanDocumentTarget | undefined> {
    if (managedPlanStoreActive()) {
        const retained = await readManagedRetainedExecution(projectRoot, planArg);
        if (retained && !retained.cleanupComplete)
            return {
                path: retained.attempt.path,
                missingExecutionCheckout: !(await executionWorktreePathExists(retained.attempt.path)),
            };
        return { path: projectRoot };
    }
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
        if (!known && planArg.endsWith(".md")) return { path: dirname(resolve(projectRoot, planArg)) };
        const selection = currentPackageSelection() || (await selectLocalPlanWorkflow(projectRoot, planArg));
        const plan = await readPlanPackage(store.identity, { planId: selection!.planId });
        if (plan.kind !== "loaded") throw new Error(plan.message);
        const reference = plan.metadata.references.legacyImport;
        if (reference && !plan.metadata.workflow?.legacySettlement) {
            const retained = await readPlanImportEvidence(store.identity, reference);
            const unfinished = retained.attempts.filter((entry) => !["validated", "abandoned"].includes(entry.status));
            if (unfinished.length > 1) throw new Error("Imported execution ownership is ambiguous.");
            const prior = unfinished[0] || retained.attempts.at(-1);
            if (prior)
                return {
                    path: prior.path,
                    missingExecutionCheckout: !(await executionWorktreePathExists(prior.path)),
                };
        }
        return { path: projectRoot };
    }
    if (currentPackageSelection()) return { path: projectRoot };
    return undefined;
}

/** Checkout-bound Plan admission, saved continuations, and passive reads. */
export const checkoutPlanAccess = {
    select: selectPlanAccess,
    capture: capturePlanAccess,
    withAccess: withPlanAccess,
    hasCanonicalAccess: hasCanonicalPlanAccess,
    withWorkflow: withLocalPlanWorkflow,
    requiresWorkflow: requiresPlanWorkflow,
    captureExecutionContext: capturePlanExecutionContext,
    readExecutionAttemptId: readPlanExecutionAttemptId,
    resumeAttempt: resumePlanAttempt,
    continueMissingExecution: continueMissingPlanExecution,
    withReadScope: withPlanReadScope,
    captureReadContext: capturePlanReadContext,
    readAdmittedDocument,
    readRetainedInPlaceDocument,
    discoverDocumentRoot,
} as const;
