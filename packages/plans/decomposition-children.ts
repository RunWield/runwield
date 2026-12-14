import { randomUUID } from "node:crypto";
import { readFile as fsReadFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { toolRegistry } from "@runwield/tools";
import type { PlanFrontMatter } from "./document.ts";
import type { ChildFeaturePlanDescriptor, ChildPlanWriteOptions } from "./authoring.ts";
import { checkoutPlanDocuments } from "./checkout-plan-documents.ts";
import { loadPlanStrict, PlanFileIssueError, storedCheckoutPlanLocation } from "./checkout-plan-read.ts";
import { inspectWritableCheckoutPlan, planIssueMessage, saveRetainedCheckoutPlan } from "./checkout-plan-writes.ts";
import { assertSharedPlanWriteAllowed } from "./collaboration-lock.ts";
import { pickControllerState } from "./controller-state.ts";
import { packageDocumentText } from "./file-snapshots.ts";
import {
    canonicalizeStoredPlanName,
    compareChildPlansByOrder,
    injectFrontMatter,
    isEpicPlan,
    isPlannedChangeClassification,
    isProjectPlan,
    normalizeTicketReferences,
    parsePlanFrontMatter,
    resolvePlanExecutionPolicy,
} from "./format.ts";
import { buildPlanEventUpdates } from "./lifecycle.ts";
import { defaultEpicBranchName, sameEpicTarget } from "./epic-branch.ts";
import { retainChildAuthoringResult, type SavedChildFeaturePlan } from "./operation-receipts.ts";
import {
    commitPlanPackageBatch,
    listPlanPackages,
    packageWorkflowRevision,
    readPlanPackageControllerState,
    withPlanPackageCatalogDiscovery,
    writePackageControllerEvidence,
    type PlanPackageBatchWrite,
} from "./package-storage.ts";
import { authoredPackageDefinition } from "./project-plan-authoring.ts";
import { listPlans } from "./project-plan-catalog.ts";
import { currentPackageProject } from "./project-workflow-scope.ts";
import type { ProjectStoreIdentity } from "@runwield/projects";
import { StalePlanWriteError } from "./store-errors.ts";
import {
    normalizeNonNegativeInteger,
    normalizeOptionalBoolean,
    normalizeStringList,
    slugifyPlanTitle,
} from "./store-format.ts";

interface ChildPlanWritePrecondition {
    action: "created" | "updated";
    expectedRevision?: string;
    planId?: string;
    beforeMarkdown?: string;
    workKind?: SavedChildFeaturePlan["metadata"]["workKind"];
    branchDefinition?: ChildBranchDefinition;
}

interface ValidatedChildPlan {
    name: string;
    filePath: string;
    child: ChildFeaturePlanDescriptor;
}

interface PackageChildAuthoring {
    childNames: string[];
    writeResults: SavedChildFeaturePlan[];
    alreadyReady: boolean;
}

interface RetainedChildWrite {
    result: SavedChildFeaturePlan;
    revision: string;
    beforeMarkdown?: string;
}

function validateChildFeaturePlanDescriptor(child: ChildFeaturePlanDescriptor): ChildFeaturePlanDescriptor {
    if (!child || typeof child !== "object") {
        throw new Error("Child plan descriptor must be an object");
    }

    const descriptor = child;
    if (typeof descriptor.title !== "string") throw new Error("Child plan title must be a string");
    if (typeof descriptor.summary !== "string") throw new Error("Child plan summary must be a string");
    if (!Array.isArray(descriptor.affectedPaths)) throw new Error("Child plan affectedPaths must be an array");
    if (!Array.isArray(descriptor.dependencies)) throw new Error("Child plan dependencies must be an array");
    if (typeof descriptor.content !== "string") throw new Error("Child plan content must be a string");

    const rawOrder = Object.hasOwn(descriptor, "order") ? descriptor.order : descriptor.sequence;
    const order = normalizeNonNegativeInteger(rawOrder);
    if (rawOrder !== undefined && order === undefined) {
        throw new Error(`Child plan order must be a non-negative integer: ${rawOrder}`);
    }
    descriptor.order = order;
    if (Object.hasOwn(descriptor, "tickets")) {
        descriptor.tickets = normalizeTicketReferences(descriptor.tickets) || [];
    }

    return descriptor;
}

/**
 * Resolve child names before writes so materialization and finalization lock the same files.
 * Exact descriptive names take precedence; unique legacy numbered names keep their identity.
 */
async function resolveChildPlanNames(
    cwd: string,
    epicPlanName: string,
    children: ChildFeaturePlanDescriptor[],
    authoritativeNames: readonly string[] = [],
): Promise<string[]> {
    const { name: parent, segments } = canonicalizeStoredPlanName(epicPlanName);
    if (segments.length !== 1) {
        throw new Error(`Parent Epic plan name must be a top-level plan: ${epicPlanName}`);
    }
    if (!Array.isArray(children)) throw new Error("Child plans must be an array");
    const existing = new Set([...(await listPlans(cwd)).map((plan) => plan.name), ...authoritativeNames]);
    const seen = new Set<string>();
    return children.map((rawChild) => {
        const child = validateChildFeaturePlanDescriptor(rawChild);
        const slug = slugifyPlanTitle(child.title);
        if (!slug) throw new Error(`Child plan title must produce a valid plan name: ${child.title}`);
        let name = `${parent}/${slug}`;
        if (!existing.has(name)) {
            const matches = [...existing].filter((name) => {
                const parts = name.split("/");
                return parts.length === 2 && parts[0] === parent && parts[1].replace(/^\d{2,}-/, "") === slug;
            });
            if (matches.length > 1) throw new Error(`Ambiguous legacy child plan name: ${name}`);
            if (matches.length === 1) name = matches[0];
        }
        if (seen.has(name)) throw new Error(`Duplicate child plan name: ${name}`);
        seen.add(name);
        return name;
    });
}

type ChildBranchDefinition = Pick<SavedChildFeaturePlan["metadata"], "targetBranch" | "inheritEpicTargetBranch">;

type ParentBranchDefinition = Pick<PlanFrontMatter, "classification" | "type" | "targetBranch">;

async function childBranchDefinition(
    cwd: string,
    parentName: string,
    parent: ParentBranchDefinition | undefined,
    child: ChildFeaturePlanDescriptor,
    existing?: ChildBranchDefinition,
): Promise<ChildBranchDefinition> {
    const inherited = parent?.targetBranch;
    const selected = child.targetBranch === undefined ? child.worktreeBaseBranch : child.targetBranch;
    if (selected === null) return { targetBranch: undefined, inheritEpicTargetBranch: false };
    const savedTarget = selected ?? existing?.targetBranch;
    if (existing?.inheritEpicTargetBranch === false) {
        return { targetBranch: savedTarget, inheritEpicTargetBranch: false };
    }
    if (savedTarget !== undefined) {
        const effectiveEpicTarget = inherited || (isEpicPlan(parent) ? defaultEpicBranchName(parentName) : undefined);
        const separate = effectiveEpicTarget
            ? !(await sameEpicTarget(cwd, savedTarget, effectiveEpicTarget))
            : selected !== undefined;
        return { targetBranch: savedTarget, inheritEpicTargetBranch: separate ? false : undefined };
    }
    return inherited ? { targetBranch: inherited } : {};
}

/** Allocate the whole family before resolving relations, then publish one recoverable generation. */
async function authorPackageChildren(
    cwd: string,
    parentName: string,
    children: ChildFeaturePlanDescriptor[],
    options: ChildPlanWriteOptions,
    finalize = false,
    expectedParentId?: string,
): Promise<PackageChildAuthoring> {
    const identity = currentPackageProject();
    if (!identity) throw new Error("Child authoring requires an admitted Plan Store.");
    return await withPlanPackageCatalogDiscovery(identity, () =>
        writePackageChildren(identity, cwd, parentName, children, options, finalize, expectedParentId),
    );
}

async function writePackageChildren(
    identity: ProjectStoreIdentity,
    cwd: string,
    parentName: string,
    children: ChildFeaturePlanDescriptor[],
    options: ChildPlanWriteOptions,
    finalize: boolean,
    expectedParentId?: string,
): Promise<PackageChildAuthoring> {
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
    if (expectedParentId && parent.metadata.planId !== expectedParentId) {
        throw new Error("The Epic identity changed. Reopen the original Epic before finalizing.");
    }
    assertSharedPlanWriteAllowed(parentView.attrs);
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
    const results: SavedChildFeaturePlan[] = [];
    for (const [index, child] of children.entries()) {
        const { name, planId } = allocated[index];
        if (/^---\s*(?:\r?\n|$)/.test(child.content))
            throw new Error("Child content must be Markdown prose without YAML metadata.");
        const existing = catalog.packages.find((plan) => plan.metadata.planId === planId);
        const expected = options.expectedRevisions?.[name] || options.expectedRevision;
        if (!existing && expected) throw new StalePlanWriteError(expected, "missing");
        if (existing) {
            if (
                existing.metadata.parentPlanId !== parent.metadata.planId ||
                !isPlannedChangeClassification(existing.metadata.definition.classification)
            )
                throw new Error(`Cannot regenerate child Plan ${name}: it does not belong to Epic ${parentName}.`);
            if (!activeIds.has(planId) || existing.metadata.definition.status !== "draft")
                throw new Error(`Cannot regenerate non-draft child plan: ${name}`);
            assertSharedPlanWriteAllowed(await readPlanPackageControllerState(identity, existing.metadata));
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
        const metadata: SavedChildFeaturePlan["metadata"] = {
            classification: "PLANNED_CHANGE",
            status: "draft",
            parentPlan: parentName,
            order: child.order ?? child.sequence,
            affectedPaths: child.affectedPaths,
            summary: child.summary,
            workKind:
                child.workKind ??
                toolRegistry.get("triage_report").normalizeWorkKind(existing?.metadata.definition.workKind),
            executionAgent: policy.policy.executionAgent,
            collaborationRecommendation: policy.policy.collaborationRecommendation,
            ...(await childBranchDefinition(cwd, parentName, parentView.attrs, child, existing?.metadata.definition)),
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
    const family = new Map(
        active.packages
            .filter(
                ({ metadata }) =>
                    metadata.parentPlanId === parent.metadata.planId &&
                    isPlannedChangeClassification(metadata.definition.classification),
            )
            .map(({ metadata }) => [
                metadata.planId,
                { name: metadata.name, attrs: { order: metadata.definition.order } },
            ]),
    );
    for (const { metadata } of writes) {
        family.set(metadata.planId, { name: metadata.name, attrs: { order: metadata.definition.order } });
    }
    const childNames = [...family.values()].sort(compareChildPlansByOrder).map(({ name }) => name);
    if (finalize) {
        if (!childNames.length)
            throw new Error("At least one child planned change plan is required to finalize decomposition.");
        if (parentView.attrs.status !== "ready_for_work") {
            const updates = buildPlanEventUpdates("decomposition_finalized", parentView.attrs.status, {
                triageMeta: parentView.attrs,
            });
            const state = {
                ...(await readPlanPackageControllerState(identity, parent.metadata)),
                ...pickControllerState(updates),
            };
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
    return { childNames, writeResults: results, alreadyReady: parentView.attrs.status === "ready_for_work" };
}

async function saveRetainedChildren(
    cwd: string,
    epicPlanName: string,
    children: ChildFeaturePlanDescriptor[],
    childNames: string[],
    options: ChildPlanWriteOptions,
    writes: RetainedChildWrite[],
    expectMissing?: ReadonlySet<string>,
    parent?: ParentBranchDefinition,
): Promise<void> {
    const { name: parentPlanName } = canonicalizeStoredPlanName(epicPlanName);

    const validatedChildren: ValidatedChildPlan[] = [];

    for (const [index, rawChild] of children.entries()) {
        const child = validateChildFeaturePlanDescriptor(rawChild);
        const childPlanName = childNames[index];
        const { name, path: filePath, segments } = storedCheckoutPlanLocation(cwd, childPlanName);
        if (segments.length !== 2 || segments[0] !== parentPlanName) {
            throw new Error(`Invalid child plan name: ${childPlanName}`);
        }
        const policy = resolvePlanExecutionPolicy({
            classification: "PLANNED_CHANGE",
            executionAgent: child.executionAgent,
            collaborationRecommendation: child.collaborationRecommendation,
            frontend: child.frontend,
        });
        if (!policy.ok) throw new Error(`Invalid child plan execution policy for ${child.title}: ${policy.error}`);
        validatedChildren.push({ child, name, filePath });
    }

    const writePreconditions: Map<string, ChildPlanWritePrecondition> = new Map();
    for (const { name, filePath } of validatedChildren) {
        let action: ChildPlanWritePrecondition["action"] = "created";
        let childExpectedRevision = options.expectedRevisions?.[name] || options.expectedRevision;
        const observed = await inspectWritableCheckoutPlan(filePath);
        const existingChild = observed.kind === "loaded" ? await loadPlanStrict(cwd, name) : observed;
        if (existingChild.kind === "loaded") {
            if (expectMissing?.has(name)) {
                throw new Error(`Child plan was created concurrently while finalizing decomposition: ${name}`);
            }
            if (
                existingChild.attrs.parentPlan !== parentPlanName ||
                !isPlannedChangeClassification(existingChild.attrs.classification)
            )
                throw new Error(`Cannot regenerate child Plan ${name}: it does not belong to Epic ${parentPlanName}.`);
            assertSharedPlanWriteAllowed(existingChild.attrs);
            if (existingChild.attrs.status !== "draft") {
                throw new Error(`Cannot regenerate non-draft child plan: ${name}`);
            }
            action = "updated";
            childExpectedRevision = childExpectedRevision || existingChild.revision;
            if (childExpectedRevision !== existingChild.revision) {
                throw new StalePlanWriteError(childExpectedRevision, existingChild.revision);
            }
        } else if (existingChild.kind === "malformed") {
            throw existingChild.error;
        } else if (existingChild.kind !== "not_found") {
            throw new PlanFileIssueError(
                filePath,
                existingChild.kind,
                planIssueMessage(existingChild) || `Plan is not writable: ${filePath}`,
            );
        }
        writePreconditions.set(name, {
            action,
            expectedRevision: childExpectedRevision,
            planId: existingChild.kind === "loaded" ? existingChild.attrs.planId : undefined,
            beforeMarkdown: existingChild.kind === "loaded" ? existingChild.markdown : undefined,
            workKind: existingChild.kind === "loaded" ? existingChild.attrs.workKind : undefined,
            branchDefinition: existingChild.kind === "loaded" ? existingChild.attrs : undefined,
        });
    }

    for (const { child, name, filePath } of validatedChildren) {
        const precondition = writePreconditions.get(name)!;
        const action = precondition.action;
        const childExpectedRevision = precondition.expectedRevision;

        const dependencies = normalizeStringList(child.dependencies) || [];
        const affectedPaths = normalizeStringList(child.affectedPaths) || [];
        const metadata: SavedChildFeaturePlan["metadata"] = {
            classification: "PLANNED_CHANGE",
            status: "draft",
            parentPlan: parentPlanName,
            order: child.order,
            affectedPaths,
        };
        if (precondition.planId) metadata.planId = precondition.planId;
        const workKind = toolRegistry.get("triage_report").normalizeWorkKind(child.workKind ?? precondition.workKind);
        if (workKind) metadata.workKind = workKind;
        const policyResult = resolvePlanExecutionPolicy({
            classification: "PLANNED_CHANGE",
            executionAgent: child.executionAgent,
            collaborationRecommendation: child.collaborationRecommendation,
            frontend: child.frontend,
        });
        if (!policyResult.ok) throw new Error(policyResult.error);
        const devServerCommand =
            typeof child.devServerCommand === "string"
                ? child.devServerCommand
                : child.devServerCommand === null
                  ? null
                  : undefined;
        const devServerUrl =
            typeof child.devServerUrl === "string"
                ? child.devServerUrl
                : child.devServerUrl === null
                  ? null
                  : undefined;
        const devServerHmr = child.devServerHmr === null ? null : normalizeOptionalBoolean(child.devServerHmr);
        metadata.executionAgent = policyResult.policy.executionAgent;
        if (policyResult.policy.executionAgent === "frontend-engineer") {
            metadata.collaborationRecommendation = policyResult.policy.collaborationRecommendation;
        }
        if (devServerCommand !== undefined) metadata.devServerCommand = devServerCommand;
        if (devServerUrl !== undefined) metadata.devServerUrl = devServerUrl;
        if (devServerHmr !== undefined) metadata.devServerHmr = devServerHmr;
        Object.assign(
            metadata,
            await childBranchDefinition(cwd, parentPlanName, parent, child, precondition.branchDefinition),
        );
        if (Object.hasOwn(child, "tickets")) {
            metadata.tickets = normalizeTicketReferences(child.tickets);
        } else if (action === "updated") {
            try {
                const existing = parsePlanFrontMatter(await fsReadFile(filePath, "utf8")).attrs;
                const tickets = normalizeTicketReferences(existing?.tickets);
                if (tickets) metadata.tickets = tickets;
            } catch {
                // The checked document save reports unreadable files.
            }
        }
        const { path, planId, revision } = await saveRetainedCheckoutPlan(
            cwd,
            name,
            child.content,
            {
                ...metadata,
                summary: child.summary,
                dependencies,
                origin: "internal",
            },
            { expectedRevision: childExpectedRevision },
        );
        if (planId) metadata.planId = planId;
        const result = { name, path, title: child.title, action, dependencies, metadata };
        writes.push({ result, revision, beforeMarkdown: precondition.beforeMarkdown });
    }
}

export const decompositionChildren = { authorPackageChildren, resolveChildPlanNames, saveRetainedChildren };
export type { RetainedChildWrite };
