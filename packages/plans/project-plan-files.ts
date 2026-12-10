import { projects, type ProjectStoreIdentity } from "@runwield/projects";
import { PlanPackageError } from "@runwield/plan-storage-format";
import { checkedProjectRuntimeLayout, withProjectRuntimeReadScope } from "@runwield/project-runtime/layout";
import { readWorktreeRegistryAtPath } from "@runwield/project-runtime/registry-inspection";
import { join } from "node:path";
import type { PendingControllerRepair } from "./checkout-controller.ts";
import { CONTROLLER_STATE_FIELDS, pickControllerState, type WorkflowControllerState } from "./controller-state.ts";
import type { PlanFrontMatter } from "./document.ts";
import { packageDocumentText } from "./package-data.ts";
import type { PackageInputReference } from "./file-snapshots.ts";
import { operationDigest } from "./operation-receipts.ts";
import { sameReviewedMarkdown } from "./review-markdown.ts";
import {
    buildPlanEventUpdates,
    reopensReviewOnEdit,
    type PlanEvent,
    type PlanWorktreeExpectation,
} from "./lifecycle.ts";
import {
    assertReviewedDefinition,
    assertReviewedDocuments,
    changesReviewedInput,
    definitionHash,
    reviewInputWithDefinition,
    reviewPackageDocumentsEvidence,
    type PackageReviewChange,
    type ReviewDocumentEquivalence,
    type ReviewInputComparison,
} from "./review-input.ts";
import { comparePlansForList, isPlanId, planArtifactReference, type PlanId, type PlanTextLoaded } from "./format.ts";
import {
    capturePlanPackageInput,
    listPlanPackages,
    packageControllerEnums,
    packageControllerNumbers,
    packageControllerStrings,
    packageDefinitionStrings,
    planPackageFamilyIds,
    resolvePlanPackageReference,
    writePackageControllerEvidence,
    withPlanPackageLocks,
    packageDocumentRevision,
    packageWorkflowRevision,
    preservePlanDefinitionOrder,
    provesPlanReviewContinuity,
    readPlanPackageControllerState,
    reviewInputDocumentsRevision,
    reviewPackageMetadataDigest,
    readPlanPackage,
    readPlanPackageInput,
    readPlanPackagePublication,
    type LoadedPlanPackage,
    type PackageAttemptReference,
    type PackageControllerState,
    type PackageDefinition,
    type PackageWorkflowEvidence,
    type PackageWorkflowInput,
} from "./package-storage.ts";
import {
    projectRetainedExecutionPlan,
    readRetainedExecutionPlan,
    RetainedExecutionUnavailableError,
    type RetainedExecutionRead,
} from "./retained-execution.ts";
import {
    PlanAccessMismatchError,
    PlanNotFoundError,
    ProjectStorePreconditionError,
    StalePlanWriteError,
} from "./store-errors.ts";
import type {
    ProjectPlanCatalog,
    ProjectPlanCatalogEntry,
    ProjectPlanDocument,
    ProjectPlanDiagnostic,
    ProjectPlanReadAvailability,
} from "./store.ts";

export type { ReviewDocumentEquivalence } from "./review-input.ts";

interface PackagePlanIdentity {
    planId: string;
    expectedName?: string;
}
export type PackagePlanTarget = string | PackagePlanIdentity;

export interface PackageReadSelection {
    planId: string;
    expectedName?: string;
}

interface PackagePlanText extends PlanTextLoaded {
    projectRevision?: string;
    readAvailability?: ProjectPlanReadAvailability;
    pendingControllerRepairs?: PendingControllerRepair[];
}

interface PackageGenerationOptions {
    activeOnly?: boolean;
    requireSettledRelations?: boolean;
}

interface ManagedReviewSource {
    revision: string;
    controllerRevision: number | null;
    status: PlanFrontMatter["status"];
    markdown: string;
    input: PackageWorkflowInput;
    sourceWorktree?: PlanWorktreeExpectation;
    currentWorktree: PlanWorktreeExpectation;
}
interface ManagedReviewCapture {
    revision: string;
    worktree: PlanWorktreeExpectation;
}

function reviewFamilyMetadataRevision(digests: readonly string[]): string {
    return operationDigest(JSON.stringify(digests));
}

async function selectPackage(
    identity: ProjectStoreIdentity,
    target: PackagePlanTarget,
    selection?: PackageReadSelection,
    requireFound = false,
): Promise<LoadedPlanPackage> {
    // Known identities never pass through the admitted publication's frozen-name alias.
    if (typeof target !== "string") {
        const plan = await readPlanPackage(identity, target);
        if (requireFound && plan.kind === "missing") throw new PlanNotFoundError(target.planId);
        if (plan.kind !== "loaded") throw new PlanPackageError(plan.kind, plan.message);
        if (target.expectedName !== undefined && (plan.metadata.name !== target.expectedName || isArchived(plan)))
            throw new PlanAccessMismatchError("The bound Plan identity or name changed.");
        return plan;
    }
    const planName = target;
    const catalog = await listPlanPackages(identity, true);
    const issue = catalog.issues[0];
    if (issue) throw new PlanPackageError(issue.kind, issue.message);
    const admitted = catalog.packages.find((p) => p.metadata.planId === selection?.planId);
    if (admitted?.metadata.name === planName) return admitted;
    if (selection?.expectedName === planName) throw new PlanAccessMismatchError("The bound Plan identity changed.");
    const reference = admitted?.metadata.workflow?.publication;
    if (reference) {
        const retained = await readPlanPackagePublication(identity, reference);
        if (
            retained.members.some(
                (member) => member.metadata.planId === selection?.planId && member.metadata.name === planName,
            )
        )
            return admitted;
    }
    const selected = catalog.packages.find((p) => p.metadata.name === planName);
    if (!selected) throw new Error(`No canonical package named ${planName}.`);
    return selected;
}

/** Check a reservation before exposing its identity or reading its checkout registry. */
export function inspectPackageAttemptOwner(
    identity: ProjectStoreIdentity,
    planId: string,
    binding: PackageAttemptReference,
) {
    const inputMatches = binding.input.inputs.some(
        (input) => input.planId === planId && input.projectId === identity.projectId,
    );
    if (projects.home.isOwner(identity)) {
        if (
            binding.personalOwner !== identity.personalOwner.identity ||
            binding.repositoryId !== identity.repositoryId ||
            !inputMatches
        )
            throw new PlanAccessMismatchError("Package attempt belongs to a different admitted owner or repository.");
        return;
    }
    if (binding.personalOwner !== identity.personalOwner.identity)
        throw new PlanAccessMismatchError("Package attempt repository or personal owner changed.");
    const boundOwner = projects.checkout.inspect(binding.repositoryRoot, { context: identity });
    if (boundOwner.kind === "invalid") throw boundOwner.cause ?? new Error(boundOwner.message);
    if (boundOwner.kind !== "existing") throw new Error("Package attempt checkout is unavailable.");
    if (
        boundOwner.identity.repositoryId !== binding.repositoryId ||
        boundOwner.identity.projectId !== identity.projectId ||
        boundOwner.identity.personalOwner.identity !== binding.personalOwner
    )
        throw new PlanAccessMismatchError("Package attempt repository or personal owner changed.");
    if (!inputMatches) throw new PlanAccessMismatchError("Package attempt input belongs to a different Plan.");
    return boundOwner.identity;
}

async function observeAttempt(
    identity: ProjectStoreIdentity,
    plan: LoadedPlanPackage,
    binding: PackageAttemptReference | undefined,
) {
    if (!binding) return null;
    const checkout = inspectPackageAttemptOwner(identity, plan.metadata.planId, binding);
    if (!checkout) return null;

    const attempt = await projects.launch.withContext(checkout, () =>
        withProjectRuntimeReadScope(async () => {
            const layout = await checkedProjectRuntimeLayout(checkout.checkoutRoot);
            const entries = await readWorktreeRegistryAtPath(layout.primary.worktreeRegistryPath);
            return entries.find((entry) => entry.id === binding.attemptId) ?? null;
        }),
    );
    if (attempt && attempt.planId !== plan.metadata.planId)
        throw new PlanAccessMismatchError("Package attempt evidence belongs to a different Plan.");
    return attempt;
}

async function prepareWorkflowUpdate(
    identity: ProjectStoreIdentity,
    current: LoadedPlanPackage,
    attrs: PlanFrontMatter,
    updates: Partial<PlanFrontMatter>,
    workflowUpdate?: PackageWorkflowEvidence,
) {
    const scalarFields = [
        ...packageControllerStrings,
        ...packageControllerNumbers,
        ...Object.keys(packageControllerEnums),
    ];
    const definitionFields = [
        "classification",
        "status",
        "affectedPaths",
        "order",
        "frontend",
        "devServerHmr",
        "inheritEpicTargetBranch",
        "tickets",
        "supersedes",
        "planDeviations",
        ...packageDefinitionStrings,
    ];
    const workflow = { ...current.metadata.workflow, ...workflowUpdate };
    if (Object.hasOwn(updates, "workRecord")) workflow.workRecord = updates.workRecord;
    const entry = await observeAttempt(identity, current, workflow.attempt);
    if (entry?.status === "abandoned") workflow.attempt = undefined;
    const catalog = await listPlanPackages(identity, true);
    if (catalog.issues.length) throw new Error(catalog.issues[0].message);
    const related = (reference: string) => resolvePlanPackageReference(catalog.packages, reference, attrs.parentPlan);
    const relations = {
        parentPlanId: Object.hasOwn(updates, "parentPlan")
            ? updates.parentPlan
                ? related(updates.parentPlan)
                : null
            : current.metadata.parentPlanId,
        dependencyPlanIds: Object.hasOwn(updates, "dependencies")
            ? (updates.dependencies || []).map(related)
            : current.metadata.dependencyPlanIds,
    };
    const definition: PackageDefinition = { ...current.metadata.definition };
    const controller: PackageControllerState = { ...current.metadata.controller };
    const state = {
        ...(await readPlanPackageControllerState(identity, current.metadata)),
        ...pickControllerState(updates),
    };
    for (const [key, value] of Object.entries(updates)) {
        if (definitionFields.includes(key)) Object.assign(definition, { [key]: value ?? undefined });
        if (scalarFields.includes(key)) Object.assign(controller, { [key]: value });
    }
    const evidence: WorkflowControllerState = {};
    for (const key of CONTROLLER_STATE_FIELDS) {
        if (!scalarFields.includes(key) && state[key] !== undefined) Object.assign(evidence, { [key]: state[key] });
    }
    const ref = await writePackageControllerEvidence(identity, current.metadata.planId, evidence);
    return {
        ...relations,
        definition: preservePlanDefinitionOrder(current.metadata.definition, definition),
        controller,
        workflow: { ...workflow, controller: ref },
    };
}

async function projectPackage(
    identity: ProjectStoreIdentity,
    plan: LoadedPlanPackage,
    requireSettledRelations = false,
): Promise<PackagePlanText> {
    const { parentPlanId, dependencyPlanIds } = plan.metadata;
    const references = parentPlanId ? [parentPlanId, ...dependencyPlanIds] : dependencyPlanIds;
    const family = references.length ? await listPlanPackages(identity, true) : undefined;
    const names = new Map(family?.packages.map(({ metadata }) => [metadata.planId, metadata.name]));
    if (requireSettledRelations && references.some((id) => !names.has(id))) {
        const pending = family?.issues.find(({ kind }) => kind === "pending_recovery");
        if (pending) throw new PlanPackageError(pending.kind, pending.message);
    }
    const name = (id: string) => names.get(id) || id;
    const markdown = new TextDecoder().decode(plan.documents.find((doc) => doc.name === "context.md")!.bytes);
    const attempt = await observeAttempt(identity, plan, plan.metadata.workflow?.attempt);
    const attrs = {
        ...plan.metadata.definition,
        ...(await readPlanPackageControllerState(identity, plan.metadata)),
        workRecord: plan.metadata.workflow?.workRecord,
        planId: plan.metadata.planId,
        createdAt: plan.metadata.createdAt,
        ...(plan.metadata.archive && !plan.metadata.archive.restoredAt
            ? {
                  archivedAt: plan.metadata.archive.archivedAt,
                  archiveReason: plan.metadata.archive.reason,
                  archivedFromStatus: plan.metadata.archive.fromStatus,
              }
            : {}),
        ...(plan.metadata.archive?.restoredAt
            ? { restoredAt: plan.metadata.archive.restoredAt, restoredFromPath: plan.metadata.archive.restoredFromPath }
            : {}),
        parentPlan: parentPlanId ? name(parentPlanId) : undefined,
        dependencies: dependencyPlanIds.map(name),
        ...(attempt
            ? {
                  worktreeId: attempt.id,
                  worktreePath: attempt.path,
                  worktreeBranch: attempt.branch,
                  worktreeBaseBranch: attempt.baseBranch,
                  worktreeBaseCommit: attempt.baseCommit,
                  worktreeStatus: attempt.status,
                  executionBaselineTree: attempt.executionBaselineTree,
              }
            : {}),
    } as PlanFrontMatter;
    return {
        kind: "loaded" as const,
        path: join(plan.path, "context.md"),
        markdown,
        body: markdown,
        attrs,
        controllerRevision: plan.metadata.revision,
        revision: packageWorkflowRevision(plan),
        hasFrontMatter: false,
        frontMatterRevision: undefined,
        readAvailability: undefined,
    };
}

async function selectWorkflowRead(
    identity: ProjectStoreIdentity,
    target: PackagePlanTarget,
    selection: PackageReadSelection | undefined,
    activeOnly: boolean,
): Promise<RetainedExecutionRead> {
    const checkout = projects.home.isOwner(identity) ? undefined : identity;
    if (checkout && typeof target !== "string" && isPlanId(target.planId))
        return await readRetainedExecutionPlan(checkout, target.planId);
    const selected = await selectPackage(identity, target, selection, activeOnly);
    if (checkout && selected.metadata.references.legacyImport)
        return await projectRetainedExecutionPlan(checkout, selected);
    return { selected };
}

type PlanDocumentFields = Pick<
    ProjectPlanDocument,
    "name" | "relativePath" | "body" | "revision" | "readAvailability"
> & {
    attrs: PlanFrontMatter;
    projectRevision?: string;
};

interface PlanCatalogResource extends PlanDocumentFields {
    planId: string;
}

interface PlanCatalogDiagnostic extends Omit<ProjectPlanDiagnostic, "planId"> {
    path: string;
    planId?: string;
}

interface PlanResourceCatalog {
    resources: PlanCatalogResource[];
    diagnostics: PlanCatalogDiagnostic[];
}

/** Publish the logical resource fields without private filesystem locations. */
export function projectPlanDocumentFields(resource: PlanDocumentFields): Omit<ProjectPlanDocument, "planId"> {
    const {
        worktreePath: _worktree,
        archivedFromPath: _archived,
        restoredFromPath: _restored,
        ...attrs
    } = resource.attrs;
    return {
        name: resource.name,
        relativePath: resource.relativePath,
        attrs,
        body: resource.body,
        revision: resource.projectRevision ?? resource.revision,
        readAvailability: resource.readAvailability,
    };
}

/** Publish catalog resources and diagnostics without private filesystem locations. */
export function projectPlanCatalogFields(catalog: PlanResourceCatalog, cwd: string): ProjectPlanCatalog {
    return {
        resources: catalog.resources.map((resource): ProjectPlanCatalogEntry => {
            const document = projectPlanDocumentFields(resource);
            const { planId } = resource;
            if (!planId) return { ...document, planId: "" };
            if (!isPlanId(planId)) throw new Error("Plan access requires a durable Plan ID.");
            return { ...document, planId };
        }),
        diagnostics: catalog.diagnostics.map(({ name, kind, message, path, planId }) => {
            let sanitized = message;
            for (const locator of [cwd, path].filter(Boolean))
                sanitized = sanitized.split(locator).join("[workspace path]");
            return {
                name,
                kind,
                message: sanitized.replace(/(?:[A-Za-z]:)?[\\/][^\s"'\`<>)]*/g, "[workspace path]"),
                ...(isPlanId(planId) ? { planId } : {}),
            };
        }),
    };
}

function isArchived(plan: LoadedPlanPackage): boolean {
    return !!plan.metadata.archive && !plan.metadata.archive.restoredAt;
}

function resourceFields(loaded: PackagePlanText, { name, planId }: LoadedPlanPackage["metadata"]) {
    return { ...loaded, name, planName: name, planId, relativePath: planArtifactReference(planId) };
}

function forOwner(identity: ProjectStoreIdentity) {
    const select = (target: PackagePlanTarget, selection?: PackageReadSelection, requireFound = false) =>
        selectPackage(identity, target, selection, requireFound);

    async function requiredReviewPackages(plan: LoadedPlanPackage): Promise<LoadedPlanPackage[]> {
        if (!plan.metadata.parentPlanId) return [plan];
        const parent = await readPlanPackage(identity, { planId: plan.metadata.parentPlanId });
        if (parent.kind !== "loaded") throw new Error(parent.message);
        return [plan, parent];
    }

    async function reviewWorkflowRevision(target: PackagePlanTarget, selection: PackageReadSelection): Promise<string> {
        const packages = await requiredReviewPackages(await select(target, selection));
        return reviewFamilyMetadataRevision(
            await Promise.all(packages.map((plan) => reviewPackageMetadataDigest(identity, plan.metadata))),
        );
    }

    async function assertInput(
        target: PackagePlanTarget,
        selection: PackageReadSelection,
        input: PackageWorkflowInput,
        comparison?: ReviewInputComparison,
    ): Promise<void> {
        const packages = await requiredReviewPackages(await select(target, selection));
        assertReviewedDefinition(packages, input);
        const owner = await select(target, selection);
        await assertReviewedDocuments(identity, packages, owner, input, comparison);
    }

    /** Freeze the selected Plan and its parent, permitting only the exact reviewed context replacement. */
    async function captureReviewInput(
        target: PackagePlanTarget,
        selection: PackageReadSelection,
        nextDefinition?: PackageDefinition,
        reviewedContext?: string,
        managed?: ManagedReviewCapture,
    ): Promise<PackageWorkflowInput> {
        const packages = await requiredReviewPackages(await select(target, selection));
        return await withPlanPackageLocks(
            identity,
            packages.map(({ metadata }) => metadata.planId),
            async () => {
                const reviewedSource = packages[0];
                const inputs: PackageInputReference[] = [];
                let workflowRevision: string | undefined;
                if (managed) {
                    const current = await select(target, selection);
                    const currentRevision = packageWorkflowRevision(current);
                    if (currentRevision !== managed.revision)
                        throw new StalePlanWriteError(managed.revision, currentRevision);
                    const family = await requiredReviewPackages(current);
                    const [, parent] = family;
                    const [metadataDigest, parentMetadataDigest] = await Promise.all(
                        family.map((plan) => reviewPackageMetadataDigest(identity, plan.metadata)),
                    );
                    const parentInput =
                        parent &&
                        (await capturePlanPackageInput(identity, parent.metadata.planId, undefined, {
                            metadataDigest: parentMetadataDigest,
                        }));
                    inputs.push(
                        await capturePlanPackageInput(identity, current.metadata.planId, undefined, {
                            metadataDigest,
                            parentInput,
                            worktree: managed.worktree,
                        }),
                    );
                    if (parentInput) inputs.push(parentInput);
                    workflowRevision = reviewFamilyMetadataRevision(
                        parent ? [metadataDigest, parentMetadataDigest] : [metadataDigest],
                    );
                } else {
                    for (const plan of packages) {
                        inputs.push(
                            await capturePlanPackageInput(
                                identity,
                                plan.metadata.planId,
                                plan === reviewedSource ? reviewedContext : undefined,
                            ),
                        );
                    }
                }
                const current = await requiredReviewPackages(await select(target, selection));
                const digest = definitionHash(current);
                if (digest !== definitionHash(packages))
                    throw new Error("Required Plan definition changed during capture.");
                const input = {
                    inputs,
                    definitionHash: digest,
                    ...(workflowRevision && { reviewWorkflowRevision: workflowRevision }),
                };
                await assertInput(
                    target,
                    selection,
                    input,
                    reviewedContext === undefined
                        ? undefined
                        : {
                              kind: "captured-context",
                              planId: reviewedSource.metadata.planId,
                              retained: reviewedContext,
                              live: packageDocumentText(reviewedSource.documents)["context.md"],
                          },
                );
                return nextDefinition ? reviewInputWithDefinition(input, current, nextDefinition) : input;
            },
        );
    }

    async function withFamilyLocks<T>(
        targets: PackagePlanTarget[],
        run: () => Promise<T>,
        selection?: PackageReadSelection,
    ) {
        const plans = await Promise.all(targets.map((target) => select(target, selection)));
        return await withPlanPackageLocks(identity, await planPackageFamilyIds(identity, plans), run);
    }

    /** Capture one coherent review document and its required family input under the owner lock. */
    async function captureReviewDocument(selection: PackageReadSelection, expectedRevision?: string) {
        const target = { planId: selection.planId };
        return await withFamilyLocks(
            [target],
            async () => {
                const { loaded: document } = await readGeneration(target, selection);
                if (expectedRevision && document.revision !== expectedRevision)
                    throw new StalePlanWriteError(expectedRevision, document.revision);
                const packageInput = await captureReviewInput(target, selection);
                await assertInput(target, selection, packageInput);
                const { loaded: current } = await readGeneration(target, selection);
                if (document.revision !== current.revision)
                    throw new StalePlanWriteError(document.revision, current.revision);
                const [reviewDocumentsRevision, workflowRevision] = await Promise.all([
                    reviewInputDocumentsRevision(identity, packageInput),
                    reviewWorkflowRevision(target, selection),
                ]);
                return {
                    document,
                    packageInput: {
                        ...packageInput,
                        reviewDocumentsRevision,
                        reviewWorkflowRevision: workflowRevision,
                    },
                };
            },
            selection,
        );
    }

    /** Authenticate the displayed generation and compare it to the live packages under their write locks. */
    async function assertManagedReviewSource(
        target: PackagePlanTarget,
        selection: PackageReadSelection,
        source: ManagedReviewSource,
        documents: "exact" | "markdown" = "markdown",
    ): Promise<void> {
        const stale = () => new ProjectStorePreconditionError("Plan changed after review opened.");
        try {
            const packages = await requiredReviewPackages(await select(target, selection));
            if (
                packages[0].metadata.definition.status !== source.status ||
                packages.length !== source.input.inputs.length
            )
                throw stale();
            const retained = await Promise.all(
                source.input.inputs.map((reference) => readPlanPackageInput(identity, reference)),
            );
            const [before, beforeParent] = retained;
            if (
                packageDocumentRevision(before.manifest.metadataRevision, before.documents) !== source.revision ||
                (source.controllerRevision !== null &&
                    before.manifest.metadataRevision !== source.controllerRevision) ||
                !sameReviewedMarkdown(packageDocumentText(before.documents)["context.md"], source.markdown)
            )
                throw stale();
            const managedReview = before.manifest.managedReview;
            if (managedReview && managedReview.parentInput?.inputId !== beforeParent?.manifest.inputId) throw stale();
            const currentWorktree = operationDigest(JSON.stringify(source.currentWorktree));
            const originalWorktree = managedReview?.worktree ?? source.sourceWorktree ?? { kind: "none" };
            if (
                currentWorktree !== operationDigest(JSON.stringify(originalWorktree)) ||
                (source.sourceWorktree !== undefined &&
                    currentWorktree !== operationDigest(JSON.stringify(source.sourceWorktree)))
            )
                throw stale();
            for (let index = 0; index < packages.length; index++) {
                const current = packages[index];
                const historical = retained[index].manifest;
                if (historical.planId !== current.metadata.planId) throw stale();
                if (
                    documents === "exact" &&
                    (historical.documents.length !== current.documents.length ||
                        historical.documents.some(
                            ({ name, hash }, index) =>
                                name !== current.documents[index].name || hash !== current.documents[index].hash,
                        ))
                )
                    throw stale();
                if (historical.managedReview) {
                    if (
                        historical.managedReview.metadataDigest !==
                        (await reviewPackageMetadataDigest(identity, current.metadata))
                    )
                        throw stale();
                } else if (!(await provesPlanReviewContinuity(identity, current, historical.metadataRevision))) {
                    // An older capture can cross only owner-proven bookkeeping generations.
                    throw stale();
                }
            }
            await assertInput(target, selection, source.input, { kind: "markdown" });
        } catch (error) {
            if (error instanceof ProjectStorePreconditionError) throw error;
            throw stale();
        }
    }

    async function readGeneration(
        target: PackagePlanTarget,
        selection?: PackageReadSelection,
        { activeOnly = false, requireSettledRelations = false }: PackageGenerationOptions = {},
    ) {
        const { selected, retained, editTarget } = await selectWorkflowRead(identity, target, selection, activeOnly);
        if (activeOnly && isArchived(selected)) throw new PlanNotFoundError(selected.metadata.planId);
        return {
            selected,
            retained,
            editTarget,
            loaded: retained ?? (await projectPackage(identity, selected, requireSettledRelations)),
        };
    }

    /**
     * List a Plan whose original execution is gone from its package, so one lost
     * execution cannot hide every other Plan. Reading that Plan still reports the loss.
     */
    async function readListedPlan(target: PackagePlanTarget, selection?: PackageReadSelection) {
        try {
            return (await readGeneration(target, selection)).loaded;
        } catch (error) {
            if (!(error instanceof RetainedExecutionUnavailableError)) throw error;
            return await projectPackage(identity, await selectPackage(identity, target, selection));
        }
    }

    /** Check and retain the package inputs owned by the lifecycle event. */
    async function prepareLifecycleEvidence(
        target: PackagePlanTarget,
        selection: PackageReadSelection | undefined,
        event: PlanEvent,
    ) {
        const selected = await select(target, selection);
        const source = { planId: selected.metadata.planId };
        const scope = selection ?? source;
        const workflow = { ...selected.metadata.workflow };
        if (event === "readiness_passed" || event === "execution_started") {
            const input = event === "readiness_passed" ? workflow.review : workflow.readiness;
            if (!input) throw new Error("Current package review/readiness evidence is required.");
            await assertInput(source, scope, input);
        }
        if (event === "hold_reset_to_draft") {
            workflow.review = undefined;
            workflow.readiness = undefined;
        }
        if (event === "implementation_finished" && workflow.attempt)
            await assertInput(source, scope, workflow.readiness || workflow.attempt.input);
        if (event === "epic_integration_passed") workflow.integration = await captureReviewInput(source, scope);
        if (event === "epic_integration_stale" || event === "epic_integration_failed") workflow.integration = undefined;
        if (event === "review_approved") workflow.review = await captureReviewInput(source, scope);
        if (event === "readiness_passed") workflow.readiness = await captureReviewInput(source, scope);
        return workflow;
    }

    /** Prepare the reopened state for the caller to commit with the Plan edit. */
    async function prepareReviewInvalidation(plan: LoadedPlanPackage, change: PackageReviewChange) {
        const status = plan.metadata.definition.status;
        if (!changesReviewedInput(plan, change) || !reopensReviewOnEdit(status)) return;
        const { loaded } = await readGeneration({ planId: plan.metadata.planId });
        const updates = buildPlanEventUpdates("review_reopened", status, { triageMeta: loaded.attrs });
        return await prepareWorkflowUpdate(identity, plan, loaded.attrs, updates, {
            review: undefined,
            readiness: undefined,
        });
    }

    /** A write without an explicit workflow outcome or lifecycle transition may invalidate approval. */
    async function prepareWorkflowMetadataUpdate(
        plan: LoadedPlanPackage,
        attrs: PlanFrontMatter,
        updates: Partial<PlanFrontMatter>,
        workflow?: PackageWorkflowEvidence,
        recordsMilestone = false,
    ) {
        const prepared = await prepareWorkflowUpdate(identity, plan, attrs, updates, workflow);
        if (workflow || recordsMilestone || updates.status !== undefined) return prepared;
        const reopened = await prepareReviewInvalidation(plan, { kind: "edit", definition: prepared });
        if (!reopened) return prepared;
        return {
            ...prepared,
            definition: { ...prepared.definition, status: reopened.definition.status },
            controller: reopened.controller,
            workflow: reopened.workflow,
        };
    }

    async function readResource(target: PackagePlanTarget, selection?: PackageReadSelection, activeOnly = false) {
        const { selected, loaded } = await readGeneration(target, selection, { activeOnly });
        return resourceFields(loaded, selected.metadata);
    }

    async function readActionSource(planId: string) {
        const selected = await select({ planId }, undefined, true);
        const attempt = selected.metadata.workflow?.attempt;
        const checkout = attempt && !isArchived(selected) && inspectPackageAttemptOwner(identity, planId, attempt);
        const reservation =
            checkout && attempt && attempt.executionMode !== "non_git_in_place"
                ? { checkout, attemptId: attempt.attemptId }
                : undefined;
        try {
            const retained =
                !projects.home.isOwner(identity) && selected.metadata.references.legacyImport
                    ? (await projectRetainedExecutionPlan(identity, selected)).retained
                    : undefined;
            const loaded = retained ?? (await projectPackage(identity, selected));
            return { plan: resourceFields(loaded, selected.metadata), reservation };
        } catch (cause) {
            if (!reservation) throw cause;
            return { reservation, error: cause instanceof Error ? cause : new Error(String(cause)) };
        }
    }

    async function readEditorResource(planId: PlanId, activeOnly = true) {
        const { selected, retained, loaded, editTarget } = await readGeneration({ planId }, undefined, { activeOnly });
        return { selected, retained, editTarget, resource: resourceFields(loaded, selected.metadata) };
    }

    async function readActiveWorkflowByName(name: string) {
        const plan = await readPlanPackage(identity, { name });
        if (plan.kind === "missing" || (plan.kind === "loaded" && isArchived(plan)))
            return { kind: "not_found" as const, path: plan.path };
        if (plan.kind !== "loaded") throw new Error(plan.message);
        return (await readGeneration({ planId: plan.metadata.planId })).loaded;
    }

    async function readResourceCatalog() {
        const catalog = await listPlanPackages(identity);
        const resources = await Promise.all(
            catalog.packages.map(async (entry) =>
                resourceFields(await readListedPlan({ planId: entry.metadata.planId }), entry.metadata),
            ),
        );
        return {
            resources: resources.sort(comparePlansForList),
            diagnostics: catalog.issues.map((issue) => ({
                name: "Plan package",
                path: issue.path,
                kind: "malformed" as const,
                message: issue.message,
            })),
        };
    }

    async function archivedPackages() {
        const catalog = await listPlanPackages(identity, true);
        if (catalog.issues.length) throw new Error(catalog.issues[0].message);
        return catalog.packages.filter(isArchived);
    }

    async function readArchivedResource(target: PackagePlanTarget) {
        const selected = (await archivedPackages()).find(({ metadata }) =>
            typeof target === "string"
                ? metadata.planId === target || metadata.name === target.replace(/^archived\//, "")
                : metadata.planId === target.planId,
        );
        if (!selected) return null;
        const { loaded } = await readGeneration({ planId: selected.metadata.planId });
        return { ...loaded, name: selected.metadata.name };
    }

    return {
        async list(): Promise<ProjectPlanCatalog> {
            return projectPlanCatalogFields(await readResourceCatalog(), projects.home.storeLocation(identity));
        },
        readResourceCatalog,
        async listWorkflowPlans(selection?: PackageReadSelection) {
            const catalog = await listPlanPackages(identity);
            if (catalog.issues.length) throw new Error(catalog.issues[0].message);
            const plans = await Promise.all(
                catalog.packages.map(async ({ metadata: { name } }) => ({
                    name,
                    ...(await readListedPlan(name, selection)),
                })),
            );
            return plans.sort(comparePlansForList);
        },
        async listArchived() {
            const plans = await Promise.all(
                (await archivedPackages()).map(async ({ metadata: { name, planId } }) => {
                    const { loaded } = await readGeneration({ planId });
                    const { path, attrs } = loaded;
                    return {
                        name,
                        planName: name,
                        path,
                        attrs,
                        status: attrs.status,
                        summary: attrs.summary || "",
                        planId,
                    };
                }),
            );
            return plans.sort((a, b) => a.name.localeCompare(b.name));
        },
        readArchivedResource,
        async readArchived(planId: PlanId): Promise<ProjectPlanDocument> {
            const resource = await readArchivedResource({ planId });
            if (!resource || resource.attrs.planId !== planId) throw new PlanNotFoundError(planId);
            return {
                ...projectPlanDocumentFields({ ...resource, relativePath: planArtifactReference(planId) }),
                planId,
            };
        },
        readEditorResource,
        async read(planId: PlanId): Promise<ProjectPlanDocument> {
            const { resource } = await readEditorResource(planId);
            return { ...projectPlanDocumentFields(resource), planId };
        },
        async projectAuthoredDocument(plan: LoadedPlanPackage): Promise<ProjectPlanDocument> {
            const { planId } = plan.metadata;
            if (!isPlanId(planId)) throw new Error("Authored package has no Plan identity.");
            const resource = resourceFields(await projectPackage(identity, plan), plan.metadata);
            return { ...projectPlanDocumentFields(resource), planId };
        },
        readResource,
        readActionSource,
        readActiveWorkflowByName,
        async readDocumentWriteSource(target: PackagePlanTarget, selection?: PackageReadSelection) {
            const { selected, retained, loaded } = await readGeneration(target, selection);
            return {
                loaded,
                planId: selected.metadata.planId,
                canonicalRevision: retained ? packageWorkflowRevision(selected) : loaded.revision,
                retained: Boolean(retained),
            };
        },
        async readWorkflow(target: PackagePlanTarget, selection?: PackageReadSelection): Promise<PackagePlanText> {
            return (await readGeneration(target, selection)).loaded;
        },
        async readWorkflowGeneration(target: PackagePlanTarget, selection?: PackageReadSelection) {
            const { selected, loaded } = await readGeneration(target, selection, { requireSettledRelations: true });
            return { selected, loaded };
        },
        select,
        selectLifecycleSource(planId: PlanId) {
            return selectWorkflowRead(identity, { planId }, undefined, true);
        },
        async archiveWorktreeStatus(plan: LoadedPlanPackage) {
            return (await observeAttempt(identity, plan, plan.metadata.workflow?.attempt))?.status;
        },
        withFamilyLocks,
        captureReviewInput,
        captureReviewDocument,
        async legacyReviewInputStillMatches(
            target: PackagePlanTarget,
            selection: PackageReadSelection,
            input: PackageWorkflowInput,
        ): Promise<boolean> {
            const packages = await requiredReviewPackages(await select(target, selection));
            for (const plan of packages) {
                const source = input.inputs.find(({ planId }) => planId === plan.metadata.planId);
                if (!source) return false;
                const { manifest } = await readPlanPackageInput(identity, source);
                if (!(await provesPlanReviewContinuity(identity, plan, manifest.metadataRevision))) return false;
            }
            return true;
        },
        reviewInputDocumentsRevision: (input: PackageWorkflowInput) => reviewInputDocumentsRevision(identity, input),
        reviewWorkflowRevision,
        async observeReviewDocuments(target: PackagePlanTarget, selection: PackageReadSelection) {
            return reviewPackageDocumentsEvidence(await requiredReviewPackages(await select(target, selection)));
        },
        /** Freeze the current exact bytes for a Sequence whose approved meaning still matches. */
        async captureSequenceExecutionInput(
            target: PackagePlanTarget,
            selection: PackageReadSelection,
            approved: PackageWorkflowInput,
        ): Promise<PackageWorkflowInput> {
            await assertInput(target, selection, approved, { kind: "markdown" });
            const live = reviewPackageDocumentsEvidence(await requiredReviewPackages(await select(target, selection)));
            const retained = await reviewInputDocumentsRevision(identity, approved);
            return live.exact === retained ? approved : await captureReviewInput(target, selection);
        },
        captureManagedReviewInput: (
            target: PackagePlanTarget,
            selection: PackageReadSelection,
            source: ManagedReviewCapture,
        ) => captureReviewInput(target, selection, undefined, undefined, source),
        assertManagedReviewSource,
        async assertReviewInput(
            target: PackagePlanTarget,
            selection: PackageReadSelection,
            input: PackageWorkflowInput,
            equivalence?: ReviewDocumentEquivalence,
        ): Promise<void> {
            await assertInput(target, selection, input, equivalence);
        },
        async bindReviewInputTarget(plan: LoadedPlanPackage, input: PackageWorkflowInput, targetBranch: string) {
            return reviewInputWithDefinition(input, await requiredReviewPackages(plan), {
                ...plan.metadata.definition,
                targetBranch,
            });
        },
        async retainedReviewWrites(plan: LoadedPlanPackage, input: PackageWorkflowInput) {
            const required = await requiredReviewPackages(plan);
            return input.inputs.map((reference) => {
                const member = required.find(({ metadata }) => metadata.planId === reference.planId);
                if (!member) throw new Error("Reviewed Plan membership changed.");
                return { name: member.metadata.name, reference };
            });
        },
        prepareReviewInvalidation,
        prepareLifecycleEvidence,
        readController: (plan: LoadedPlanPackage) => readPlanPackageControllerState(identity, plan.metadata),
        prepareWorkflowMetadataUpdate,
        prepareWorkflowUpdate: (
            plan: LoadedPlanPackage,
            attrs: PlanFrontMatter,
            updates: Partial<PlanFrontMatter>,
            workflow?: PackageWorkflowEvidence,
        ) => prepareWorkflowUpdate(identity, plan, attrs, updates, workflow),
        observeAttempt: (plan: LoadedPlanPackage, binding: PackageAttemptReference | undefined) =>
            observeAttempt(identity, plan, binding),
    };
}

/** Read canonical Plan packages and prepare workflow metadata for an admitted personal Project owner. */
export const projectPlanFiles = { forOwner };
