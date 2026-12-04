import { checkoutPlanDocuments } from "@runwield/plans/checkout-plan-documents";
import { withLocalProjectAction } from "@runwield/plans/local-plan-owner";
import { managedPlanStoreActive } from "@runwield/plans/managed-project-connection";
import type { ChildFeaturePlanDescriptor } from "@runwield/plans/authoring";
import { currentPackageProject } from "@runwield/plans/project-workflow-scope";
import { StalePlanWriteError } from "@runwield/plans/store";
import { packageDocumentText } from "@runwield/plans/file-snapshots";
import { authorManagedChildren } from "./managed.ts";
import {
    retainChildAuthoringResult,
    type SavedChildFeaturePlan as SavedChildPlan,
} from "@runwield/plans/operation-receipts";
import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import {
    resolvePlanExecutionPolicy,
    parsePlanFrontMatter,
    injectFrontMatter,
    isEpicPlan,
    isProjectPlan,
} from "@runwield/plans/format";
import { resolveChildPlanNames, type PlanWriteOptions } from "../plan-store.ts";
import { authoredPackageDefinition } from "@runwield/plans/project-plan-authoring";
import { assertSharedPlanWriteAllowed } from "@runwield/plans/collaboration-lock";
import {
    packageWorkflowRevision,
    commitPlanPackageBatch,
    listPlanPackages,
    writePackageControllerEvidence,
    type PlanPackageBatchWrite,
} from "@runwield/plans/package-storage";
import { packageController } from "./workflows.ts";
import { buildPlanEventUpdates } from "@runwield/plans/lifecycle";
import { pickControllerState } from "@runwield/plans/controller-state";

/** Allocate the whole family before resolving relations, then publish one recoverable generation. */
export async function authorPackageChildren(
    cwd: string,
    parentName: string,
    children: ChildFeaturePlanDescriptor[],
    options: PlanWriteOptions = {},
    finalize = false,
): Promise<SavedChildPlan[]> {
    if (managedPlanStoreActive()) return await authorManagedChildren(cwd, parentName, children, options, finalize);
    if (!currentPackageProject())
        return await withLocalProjectAction(cwd, () =>
            authorPackageChildren(cwd, parentName, children, options, finalize),
        );
    const identity = currentPackageProject()!;
    const names = await resolveChildPlanNames(cwd, parentName, children);
    const catalog = await listPlanPackages(identity, true);
    if (catalog.issues.length) throw new Error(catalog.issues[0].message);
    const active = await listPlanPackages(identity);
    if (active.issues.length) throw new Error(active.issues[0].message);
    const activeIds = new Set(active.packages.map((plan) => plan.metadata.planId));
    const parent = active.packages.find((plan) => plan.metadata.name === parentName);
    const parentView = await checkoutPlanDocuments.open(cwd).load(parentName);
    if (!parent || !parentView || !isProjectPlan(parentView.attrs) || (finalize && !isEpicPlan(parentView.attrs)))
        throw new Error(`Plan is not a PROJECT Epic: ${parentName}`);
    assertSharedPlanWriteAllowed(parentView.attrs, options);
    const allocated = names.map((name) => ({
        name,
        planId: catalog.packages.find((plan) => plan.metadata.name === name)?.metadata.planId || randomUUID(),
    }));
    const resolve = (reference: string) => {
        const found = [...allocated, ...active.packages.map((plan) => plan.metadata)].find(
            (plan) =>
                plan.name === reference || plan.planId === reference || plan.name === `${parentName}/${reference}`,
        );
        if (!found) throw new Error(`No canonical Plan named ${reference}; import or create it first.`);
        return found.planId;
    };
    const writes: PlanPackageBatchWrite[] = [];
    const results: SavedChildPlan[] = [];
    for (const [index, child] of children.entries()) {
        const { name, planId } = allocated[index];
        if (/^---\s*(?:\r?\n|$)/.test(child.content))
            throw new Error("Child content must be Markdown prose without YAML metadata.");
        const existing = catalog.packages.find((plan) => plan.metadata.planId === planId);
        if (existing) {
            if (!activeIds.has(planId) || existing.metadata.definition.status !== "draft")
                throw new Error(`Cannot regenerate non-draft child plan: ${name}`);
            assertSharedPlanWriteAllowed(await packageController(existing), options);
            const expected = options.expectedRevisions?.[name] || options.expectedRevision;
            if (expected && expected !== packageWorkflowRevision(existing))
                throw new StalePlanWriteError(expected, packageWorkflowRevision(existing));
        }
        const policy = resolvePlanExecutionPolicy({
            classification: "PLANNED_CHANGE",
            executionAgent: child.executionAgent,
            collaborationRecommendation: child.collaborationRecommendation,
            frontend: child.frontend,
        });
        if (!policy.ok) throw new Error(policy.error);
        const metadata: SavedChildPlan["metadata"] = {
            classification: "PLANNED_CHANGE",
            status: "draft",
            parentPlan: parentName,
            order: child.order ?? child.sequence,
            affectedPaths: child.affectedPaths,
            summary: child.summary,
            workKind: child.workKind,
            executionAgent: policy.policy.executionAgent,
            collaborationRecommendation: policy.policy.collaborationRecommendation,
            targetBranch: child.targetBranch ?? child.worktreeBaseBranch ?? parentView.attrs.targetBranch,
            devServerCommand: child.devServerCommand,
            devServerUrl: child.devServerUrl,
            devServerHmr: child.devServerHmr,
            tickets: child.tickets ?? existing?.metadata.definition.tickets,
            origin: "internal",
        };
        const attrs = parsePlanFrontMatter(injectFrontMatter(child.content, metadata)).attrs;
        const before = existing
            ? { metadata: existing.metadata, documents: packageDocumentText(existing.documents) }
            : null;
        writes.push({
            before,
            metadata: {
                ...(existing?.metadata || {
                    version: 1,
                    createdAt: new Date().toISOString(),
                    controller: {},
                    references: { sessionIds: [] },
                    archive: null,
                }),
                planId,
                name,
                revision: (existing?.metadata.revision || 0) + 1,
                parentPlanId: parent.metadata.planId,
                dependencyPlanIds: child.dependencies.map(resolve),
                definition: authoredPackageDefinition(attrs, "draft"),
            },
            documents: {
                ...(before?.documents || {
                    "validation.md": "# Validation\n\nSee the Verification Plan in [context.md](context.md).\n",
                }),
                "context.md": child.content,
            },
        });
        results.push({
            name,
            path: join(dirname(parent.path), name, "context.md"),
            title: child.title,
            action: existing ? "updated" : "created",
            dependencies: child.dependencies,
            metadata,
        });
    }
    if (finalize) {
        const total = new Set([
            ...active.packages
                .filter((plan) => plan.metadata.parentPlanId === parent.metadata.planId)
                .map((plan) => plan.metadata.planId),
            ...allocated.map((plan) => plan.planId),
        ]);
        if (!total.size)
            throw new Error("At least one child planned change plan is required to finalize decomposition.");
        if (parentView.attrs.status !== "ready_for_work") {
            const updates = buildPlanEventUpdates("decomposition_finalized", parentView.attrs.status, {
                triageMeta: parentView.attrs,
            });
            const state = { ...(await packageController(parent)), ...pickControllerState(updates) };
            const controller = await writePackageControllerEvidence(identity, parent.metadata.planId, state);
            writes.push({
                before: { metadata: parent.metadata, documents: packageDocumentText(parent.documents) },
                documents: packageDocumentText(parent.documents),
                metadata: {
                    ...parent.metadata,
                    revision: parent.metadata.revision + 1,
                    definition: authoredPackageDefinition({ ...parentView.attrs, ...updates }),
                    controller: {},
                    workflow: { ...parent.metadata.workflow, controller },
                },
            });
        } else if (writes.length) {
            writes.push({
                before: { metadata: parent.metadata, documents: packageDocumentText(parent.documents) },
                documents: packageDocumentText(parent.documents),
                metadata: { ...parent.metadata, revision: parent.metadata.revision + 1 },
            });
        }
    }
    if (writes.length && !writes.some((write) => write.metadata.planId === parent.metadata.planId)) {
        writes.push({
            before: { metadata: parent.metadata, documents: packageDocumentText(parent.documents) },
            documents: packageDocumentText(parent.documents),
            metadata: { ...parent.metadata, revision: parent.metadata.revision + 1 },
        });
    }
    retainChildAuthoringResult(results);
    await commitPlanPackageBatch(identity, writes);
    for (const result of results) await options.onChildPlanWritten?.(result);
    return results;
}

export async function saveChildFeaturePlans(
    cwd: string,
    parentName: string,
    children: ChildFeaturePlanDescriptor[],
    options: PlanWriteOptions = {},
): Promise<SavedChildPlan[]> {
    return managedPlanStoreActive()
        ? await authorManagedChildren(cwd, parentName, children, options, false)
        : await (await import("../plan-store.ts")).saveChildFeaturePlans(cwd, parentName, children, options);
}

/** The result of writing one draft child through the supported Plan authoring operation. */
export type SavedChildFeaturePlan = Awaited<ReturnType<typeof saveChildFeaturePlans>>[number];
