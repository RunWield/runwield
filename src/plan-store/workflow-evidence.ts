import { managedPlanStoreActive } from "@runwield/plans/managed-project-connection";
import type { PlanWorkflowAttempt } from "@runwield/plans/execution";
import {
    currentManagedRetainedExecution,
    type RetainedManagedExecution,
} from "@runwield/plans/managed-retained-execution";
import { currentPackageProject } from "@runwield/plans/project-workflow-scope";
import type { PlanFrontMatter, PlanId } from "@runwield/plans";
import { isSequencePlan } from "@runwield/plans/format";
import { projectPlanFiles } from "@runwield/plans/project-plan-files";
import { PlanPackageError } from "@runwield/plans/file-snapshots";
import { listPlanPackageHeaders, type PlanPackageMetadata } from "@runwield/plans/package-storage";
import { projects, type ProjectStoreIdentity } from "@runwield/projects";
import type { WorktreeRegistryEntry } from "@runwield/project-runtime/registry-inspection";
import type { PackagePublicationReference } from "@runwield/plans/publication-copies";
import { validatedRetainedCheckoutSource, withRetainedCheckoutSource } from "@runwield/plans/retained-checkout";
import { PlanNotFoundError, type ProjectPlanReadAvailability } from "@runwield/plans/store";
import { readRetainedManagedExecutionBatch } from "@runwield/plans/managed-retained-execution-files";
import { readManagedActivePlanDocument } from "@runwield/plans/managed-plan-client";
import { inspectManagedWorkflowAttempts } from "./managed.ts";
import { readManagedRetainedExecution } from "@runwield/plans/managed-plan-client";
import { readCheckoutWorktreeForPlan } from "@runwield/project-runtime/retained-worktrees";
import { findPlanById, listPlanDocuments } from "./queries.ts";
import { planDocumentsForCheckout } from "./project-plans.ts";
import { loadPlan as loadCheckoutPlan } from "../plan-store.ts";
import { listControllerDocumentWorktrees } from "@runwield/plans/workflow-controller";
import { resolveWorkflowPlanLocation } from "./location.ts";
import { dirname } from "node:path";

/** The Plan owner’s saved facts for Workflow inspection and recovery. */
export interface WorkflowPlanEvidence {
    name: string;
    attrs?: PlanFrontMatter;
    executionRoot?: string;
    attemptId?: string;
    deliveredInput?: PackagePublicationReference;
    readAvailability?: ProjectPlanReadAvailability;
    retainedAttempt?: WorktreeRegistryEntry;
}

/** Inspect the saved Plan and execution reservation without preparing the Project or Plan. */
export async function readWorkflowPlanEvidence(cwd: string, planId: PlanId): Promise<WorkflowPlanEvidence | undefined> {
    if (managedPlanStoreActive()) {
        const [evidence] = await inspectManagedWorkflowAttempts(cwd, [planId]);
        if (!evidence) return;
        if (evidence.retainedCheckoutId) {
            const retained = await readManagedRetainedExecution(cwd, planId, evidence.attemptId);
            if (retained?.planId !== planId || retained.cleanupComplete || retained.abandonmentComplete)
                throw new Error("The retained execution changed during Workflow inspection.");
            return await readRetainedManagedEvidence(cwd, planId, retained);
        }

        const plan = await readManagedActivePlanDocument(cwd, planId).catch((error) => {
            if (error instanceof PlanNotFoundError) return undefined;
            throw error;
        });
        if (!plan) return;
        const root = projects.checkout.primaryRoot(cwd);
        return {
            name: plan.name,
            attrs: plan.attrs,
            readAvailability: plan.readAvailability,
            executionRoot: evidence.repositoryRoot && evidence.repositoryRoot !== root ? undefined : root,
            attemptId: evidence.attemptId,
            deliveredInput: evidence.deliveredInput,
        };
    }

    const retained = currentManagedRetainedExecution();
    if (retained?.planId === planId) return await readRetainedManagedEvidence(cwd, planId, retained);
    if (validatedRetainedCheckoutSource(cwd)) return await readRetainedCheckoutEvidence(cwd, planId);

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
    const attempt = workflow?.attempt;
    return {
        name: selected.metadata.name,
        attrs: loaded.attrs,
        readAvailability: loaded.readAvailability,
        executionRoot: projects.home.isOwner(owner) ? undefined : (attempt?.repositoryRoot ?? owner.checkoutRoot),
        attemptId: attempt?.attemptId ?? loaded.attrs.worktreeId ?? undefined,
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
    if (
        attempt &&
        (attempt.personalOwner !== owner.personalOwner.identity ||
            !attempt.input.inputs.some(
                (input) => input.planId === metadata.planId && input.projectId === owner.projectId,
            ))
    )
        throw new Error("Package attempt belongs to another Project or personal owner.");
    return attempt;
}

export async function readOwnerWorkflowAttempts(
    owner: ProjectStoreIdentity,
    planIds: readonly PlanId[],
): Promise<PlanWorkflowAttempt[]> {
    if (!planIds.length) return [];
    const retained = projects.home.isOwner(owner)
        ? await readRetainedManagedExecutionBatch(owner, planIds)
        : new Map<string, RetainedManagedExecution>();
    const plans = await workflowPlanHeaders(
        owner,
        planIds.filter((planId) => !retained.has(planId)),
    );
    const result: PlanWorkflowAttempt[] = [];
    for (const planId of planIds) {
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
    if (managedPlanStoreActive()) {
        const checkout = projects.checkout.inspect(cwd);
        if (checkout.kind !== "existing") throw new Error("Managed Workflow execution checkout is unavailable.");
        const { checkoutId } = checkout.identity;
        const repositoryRoot = projects.checkout.primaryRoot(cwd);
        const sources: WorkflowActivitySource[] = [];
        for (const attempt of await inspectManagedWorkflowAttempts(cwd, ids)) {
            if (
                (attempt.repositoryRoot && attempt.repositoryRoot !== repositoryRoot) ||
                (attempt.retainedCheckoutId && attempt.retainedCheckoutId !== checkoutId)
            )
                continue;
            sources.push(
                attempt.attemptId
                    ? { kind: "reserved", planId: attempt.planId, attemptId: attempt.attemptId }
                    : { kind: "unreserved", planId: attempt.planId },
            );
        }
        return sources.length ? new Map([[repositoryRoot, sources]]) : new Map();
    }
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
        if (attempt) {
            const checkout = projects.checkout.inspect(root, { context: owner });
            if (
                checkout.kind !== "existing" ||
                checkout.identity.projectId !== owner.projectId ||
                checkout.identity.repositoryId !== attempt.repositoryId ||
                checkout.identity.personalOwner.identity !== attempt.personalOwner
            )
                throw new Error("Package attempt repository or personal owner changed.");
        }
        const source: WorkflowActivitySource = attempt
            ? { kind: "reserved", planId, attemptId: attempt.attemptId }
            : { kind: plan.references.legacyImport ? "retained" : "unreserved", planId };
        const group = scopes.get(root);
        if (group) group.push(source);
        else scopes.set(root, [source]);
    }
    return scopes;
}

async function readRetainedManagedEvidence(
    cwd: string,
    planId: PlanId,
    retained: RetainedManagedExecution,
): Promise<WorkflowPlanEvidence> {
    const checkout = projects.checkout.inspect(cwd);
    if (
        checkout.kind !== "existing" ||
        checkout.identity.projectId !== retained.projectId ||
        checkout.identity.repositoryId !== retained.repositoryId ||
        checkout.identity.personalOwner.identity !== retained.personalOwner ||
        checkout.identity.checkoutId !== retained.checkoutId
    )
        throw new Error("Retained workflow belongs to a different execution checkout.");
    const { attempt, planName } = retained;
    const plan = await withRetainedCheckoutSource(checkout.identity, () => loadCheckoutPlan(attempt.path, planName));
    if (plan?.attrs.planId && plan.attrs.planId !== planId) throw new Error("Workflow belongs to a different Plan.");
    return {
        name: planName,
        attrs: plan ? { ...plan.attrs, ...retained.controller.state, planId } : undefined,
        readAvailability: plan?.readAvailability,
        executionRoot: checkout.identity.checkoutRoot,
        attemptId: attempt.id,
        retainedAttempt: attempt,
    };
}

async function readRetainedCheckoutEvidence(cwd: string, planId: PlanId): Promise<WorkflowPlanEvidence | undefined> {
    const executionRoot = projects.checkout.primaryRoot(cwd);
    const entry = await readCheckoutWorktreeForPlan(executionRoot, planId);
    if (entry) {
        const plan = await planDocumentsForCheckout(entry.path).load(entry.planName);
        if (plan?.attrs.planId && plan.attrs.planId !== planId)
            throw new Error("Workflow belongs to a different Plan.");
        return {
            name: entry.planName,
            attrs: plan?.attrs,
            readAvailability: plan?.readAvailability,
            executionRoot,
            attemptId: entry.id,
        };
    }
    const listed = await findPlanById(cwd, planId).catch((error) => {
        if (error instanceof PlanNotFoundError) return undefined;
        throw error;
    });
    if (listed && listed.planId !== planId) throw new Error("Workflow belongs to a different Plan.");
    const name = listed?.name ?? (await findRetainedSequenceChild(executionRoot, planId));
    if (!name) return;
    const { plan } = await resolveWorkflowPlanLocation(cwd, name, { readOnly: true });
    if (!plan || plan.attrs.archivedAt) return;
    if (plan.attrs.planId !== planId) throw new Error("Workflow belongs to a different Plan.");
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
        if (entry.documentUnavailable) continue;
        const parent = await planDocumentsForCheckout(entry.path).load(entry.planName);
        if (!parent || !isSequencePlan(parent.attrs) || (entry.planId && parent.attrs.planId !== entry.planId))
            continue;
        for (const child of await listPlanDocuments(entry.path)) {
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
