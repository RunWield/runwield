import { dirname } from "node:path";
import { projects, type ProjectStoreIdentity } from "@runwield/projects";
import {
    inspectProjectRuntimeReadAccess,
    ProjectRuntimeReadPendingError,
    withProjectRuntimeReadScope,
} from "@runwield/project-runtime/layout";
import type { WorktreeRegistryEntry } from "@runwield/project-runtime/registry-inspection";
import { readCheckoutWorktreeForPlan } from "@runwield/project-runtime/retained-worktrees";
import { findExactPlanResourceById, listLocalPlanDocuments, listPlans } from "./active-plan-catalog.ts";
import { loadPlan as loadCheckoutPlan } from "./checkout-plan-read.ts";
import type { PlanFrontMatter } from "./document.ts";
import type { PlanWorkflowAttempt } from "./execution.ts";
import { PlanPackageError } from "./file-snapshots.ts";
import { isSequencePlan, type PlanId } from "./format.ts";
import { type RetainedManagedExecution } from "./managed-retained-execution.ts";
import { readRetainedManagedExecutionBatch } from "./managed-retained-execution-files.ts";
import { listPlanPackageHeaders, type PlanPackageMetadata } from "./package-storage.ts";
import { inspectPackageAttemptOwner, projectPlanFiles } from "./project-plan-files.ts";
import { bindCheckoutPlanRead } from "./project-plan-read-access.ts";
import { currentPackageProject } from "./project-workflow-scope.ts";
import type { PackagePublicationReference } from "./publication-copies.ts";
import { validatedRetainedCheckoutSource } from "./retained-checkout.ts";
import { resolveRetainedPlanLocation } from "./retained-plan-location.ts";
import type { ProjectPlanReadAvailability } from "./store.ts";
import { PlanAccessMismatchError, PlanNotFoundError } from "./store-errors.ts";
import { assertControllerDocumentAvailable, listControllerDocumentWorktrees } from "./workflow-controller.ts";

/** The Plan owner’s saved facts for Workflow inspection and recovery. */
export interface WorkflowPlanEvidence {
    name: string;
    attrs?: PlanFrontMatter;
    executionRoot?: string;
    attemptId?: string;
    localReservationId?: string;
    deliveredInput?: PackagePublicationReference;
    readAvailability?: ProjectPlanReadAvailability;
    retainedAttempt?: WorktreeRegistryEntry;
}

/** Inspect the saved Plan and execution reservation without preparing the Project or Plan. */
export async function readWorkflowPlanEvidence(cwd: string, planId: PlanId): Promise<WorkflowPlanEvidence | undefined> {
    if (validatedRetainedCheckoutSource(cwd))
        return await withProjectRuntimeReadScope(() => readRetainedCheckoutEvidence(cwd, planId));

    const owner = currentPackageProject();
    if (!owner) throw new Error("Workflow requires a Project Plan owner.");
    const generation = await projectPlanFiles
        .forOwner(owner)
        .readWorkflowGeneration({ planId })
        .catch((error) => {
            if (error instanceof PlanPackageError && error.kind === "missing") return undefined;
            throw error;
        });
    if (!generation || generation.loaded.attrs.archivedAt) return;
    const { loaded, selected } = generation;
    const workflow = selected.metadata.workflow;
    const attempt = ownedReservation(owner, selected.metadata);
    return {
        name: selected.metadata.name,
        attrs: loaded.attrs,
        readAvailability: loaded.readAvailability,
        executionRoot: projects.home.isOwner(owner) ? undefined : (attempt?.repositoryRoot ?? owner.checkoutRoot),
        attemptId: attempt?.attemptId ?? loaded.attrs.worktreeId ?? undefined,
        localReservationId: attempt?.attemptId,
        deliveredInput: workflow?.delivery?.source,
    };
}

/** Group Plans by saved execution checkout before Workflow snapshots their registries. */
export type WorkflowActivitySource =
    | { kind: "reserved"; planId: PlanId; attemptId: string }
    | { kind: "retained"; planId: PlanId }
    | { kind: "unreserved"; planId: PlanId };

async function workflowPlanHeaders(owner: ProjectStoreIdentity, planIds: readonly PlanId[]) {
    if (!planIds.length) return new Map<string, PlanPackageMetadata>();
    const catalog = await listPlanPackageHeaders(owner);
    const byId = new Map(catalog.packages.map(({ metadata }) => [metadata.planId, metadata]));
    const unavailable = catalog.issues[0];
    if (unavailable && planIds.some((id) => !byId.has(id)))
        throw new PlanPackageError(unavailable.kind, unavailable.message);
    return byId;
}

function ownedReservation(owner: ProjectStoreIdentity, metadata: PlanPackageMetadata) {
    const attempt = metadata.workflow?.attempt;
    if (attempt) inspectPackageAttemptOwner(owner, metadata.planId, attempt);
    return attempt;
}

export async function readOwnerWorkflowAttempts(
    owner: ProjectStoreIdentity,
    planIds: readonly PlanId[],
): Promise<PlanWorkflowAttempt[]> {
    const ids = [...new Set(planIds)];
    if (!ids.length) return [];
    const retained = projects.home.isOwner(owner)
        ? await readRetainedManagedExecutionBatch(owner, ids)
        : new Map<string, RetainedManagedExecution>();
    const plans = await workflowPlanHeaders(
        owner,
        ids.filter((planId) => !retained.has(planId)),
    );
    const result: PlanWorkflowAttempt[] = [];
    for (const planId of ids) {
        const original = retained.get(planId);
        if (original) {
            result.push({ planId, attemptId: original.attempt.id, retainedCheckoutId: original.checkoutId });
            continue;
        }
        const plan = plans.get(planId);
        if (!plan || (plan.archive && !plan.archive.restoredAt)) continue;
        const attempt = ownedReservation(owner, plan);
        result.push({
            planId,
            attemptId: attempt?.attemptId,
            repositoryRoot: attempt?.repositoryRoot,
            deliveredInput: plan.workflow?.delivery?.source,
        });
    }
    return result;
}

export async function workflowActivityRoots(
    cwd: string,
    planIds: readonly PlanId[],
): Promise<ReadonlyMap<string, WorkflowActivitySource[]>> {
    const ids = [...new Set(planIds)];
    if (!ids.length) return new Map();

    if (validatedRetainedCheckoutSource(cwd))
        return new Map([[projects.checkout.primaryRoot(cwd), ids.map((planId) => ({ kind: "retained", planId }))]]);

    const owner = currentPackageProject();
    if (!owner || projects.home.isOwner(owner)) return new Map();
    const plans = await workflowPlanHeaders(owner, ids);
    const scopes = new Map<string, WorkflowActivitySource[]>();
    for (const planId of ids) {
        const plan = plans.get(planId);
        if (!plan || (plan.archive && !plan.archive.restoredAt)) continue;
        const attempt = ownedReservation(owner, plan);
        const root = attempt?.repositoryRoot ?? owner.checkoutRoot;
        const source: WorkflowActivitySource = attempt
            ? { kind: "reserved", planId, attemptId: attempt.attemptId }
            : { kind: plan.references.legacyImport ? "retained" : "unreserved", planId };
        const group = scopes.get(root);
        if (group) group.push(source);
        else scopes.set(root, [source]);
    }
    return scopes;
}

async function readRetainedCheckoutEvidence(cwd: string, planId: PlanId): Promise<WorkflowPlanEvidence | undefined> {
    const executionRoot = projects.checkout.primaryRoot(cwd);
    const entry = await readCheckoutWorktreeForPlan(executionRoot, planId);
    if (entry) {
        const plan = await bindCheckoutPlanRead(entry.path)((source) => loadCheckoutPlan(source, entry.planName));
        if (plan?.attrs.planId && plan.attrs.planId !== planId)
            throw new PlanAccessMismatchError("Workflow belongs to a different Plan.");
        return {
            name: entry.planName,
            attrs: plan?.attrs,
            readAvailability: plan?.readAvailability,
            executionRoot,
            attemptId: entry.id,
        };
    }
    const listed = await findExactPlanResourceById(cwd, planId).catch((error) => {
        if (error instanceof PlanNotFoundError) return undefined;
        throw error;
    });
    const name = listed?.name ?? (await findRetainedSequenceChild(executionRoot, planId));
    if (!name) {
        const access = await inspectProjectRuntimeReadAccess(cwd);
        if (access.kind === "pending") throw new ProjectRuntimeReadPendingError();
        const pending = (await listPlans(cwd)).find((plan) => plan.readAvailability?.kind === "pending");
        if (pending) throw new Error(pending.readAvailability?.message ?? new ProjectRuntimeReadPendingError().message);
        return;
    }
    const { plan } = await resolveRetainedPlanLocation(cwd, name, { readOnly: true });
    if (!plan || plan.attrs.archivedAt) return;
    if (plan.attrs.planId !== planId) {
        const detail = "Workflow belongs to a different Plan.";
        if (!plan.attrs.planId) throw new Error(detail);
        throw new PlanAccessMismatchError(detail);
    }
    return {
        name,
        attrs: plan.attrs,
        readAvailability: plan.readAvailability ?? listed?.readAvailability,
        executionRoot,
        attemptId: plan.attrs.worktreeId ?? undefined,
    };
}

/** A registered Sequence worktree can own its children's drafts before they have individual attempts. */
async function findRetainedSequenceChild(executionRoot: string, planId: PlanId): Promise<string | undefined> {
    let name: string | undefined;
    for (const entry of await listControllerDocumentWorktrees(executionRoot)) {
        assertControllerDocumentAvailable(entry);
        const parent = await bindCheckoutPlanRead(entry.path)((source) => loadCheckoutPlan(source, entry.planName));
        if (!parent || (entry.planId && parent.attrs.planId !== entry.planId))
            throw new Error(`Registered Plan ${entry.planName} is missing or has a different identity.`);
        if (!isSequencePlan(parent.attrs)) continue;
        for (const child of await listLocalPlanDocuments(entry.path)) {
            if (
                child.attrs.planId !== planId ||
                child.attrs.parentPlan !== entry.planName ||
                dirname(child.name) !== entry.planName
            )
                continue;
            if (name) throw new Error(`Duplicate Plan ID ${planId} in registered Sequence worktrees.`);
            name = child.name;
        }
    }
    return name;
}

export {
    loadPlanActionEvidence,
    observePlanAction,
    planActionAttemptExpectation,
    planActionEvidenceMismatch,
    planActionStatus,
    readPlanActionCandidate,
    sanitizePlanActionMessage,
    type ExpectedPlanActionEvidence,
    type PlanActionEvidence,
    type PlanActionEvidenceMismatch,
    type PlanActionRecovery,
} from "./workflow-action-observations.ts";
