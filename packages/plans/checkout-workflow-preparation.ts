import { realpath } from "node:fs/promises";
import { readExactRetainedPlanMarkdown } from "./checkout-markdown.ts";
import { enterProjectRuntime } from "@runwield/project-runtime/layout";
import {
    executionWorktreePathExists,
    readLegacyActiveCheckoutWorktree,
} from "@runwield/project-runtime/retained-worktrees";
import { projects, type ProjectStoreIdentity } from "@runwield/projects";
import { effectiveDeliveryBranch } from "@runwield/workflow-publication-format";
import { checkoutPlanAccess, type PlanAccess } from "./checkout-access.ts";
import { checkoutPlanDocuments, type PlanDependencyInput } from "./checkout-plan-documents.ts";
import { checkoutEpicBranches } from "./checkout-epic-branches.ts";
import { writePlanMarkdownWithRevisionLocked } from "./checkout-plan-writes.ts";
import { ensurePlanIdentity } from "./checkout-plan-identity.ts";
import { checkoutPlanLocations, type CheckoutPlanLocation } from "./checkout-plan-locations.ts";
import { checkoutPlanPublication } from "./checkout-publication.ts";
import { prepareWorktreeRegistry } from "./checkout-worktree-registry.ts";
import { isAdmittedSequenceExecutionInput } from "./sequence-review.ts";
import type { FrozenPlanExecutionDocuments, PlanExecutionReservation } from "./execution.ts";
import { readImportedExecutionPlan, type ImportedValidationInput } from "./imported-publication.ts";
import { isProjectPlan, isSequencePlan, mergeFrontMatterText, parsePlanFrontMatter } from "./format.ts";
import {
    loadPackageWorkflowPlan,
    packageWorkflowLocks,
    selectedPackage,
    updatePackageWorkflowMetadata,
} from "./lifecycle-metadata.ts";
import {
    packageWorkflowRevision,
    readPlanPackageInput,
    updatePlanPackageMetadata,
    type PackageAttemptReference,
} from "./package-storage.ts";
import { findTargetBranchPlan } from "./project-plan-catalog.ts";
import type { LoadedPlan } from "./project-plan-catalog.ts";
import { projectPlanFiles } from "./project-plan-files.ts";
import {
    currentPackageProject,
    currentPackageSelection,
    withPackageExecutionJournal,
} from "./project-workflow-scope.ts";
import { planPublicationRecovery } from "./publication-recovery.ts";
import { isRetainedOriginalDocument, withoutRetainedCheckoutSource } from "./retained-checkout.ts";
import type { PackageWorkflowInput } from "./store.ts";
import { transitionRecovery } from "./transition-recovery.ts";
import {
    assertControllerDocumentAvailable,
    listControllerDocumentWorktrees,
    prepareControllerView,
    readControllerRecord,
    writeControllerState,
} from "./workflow-controller.ts";

/** Prepare legacy controller state from the document, never from its read projection. */
async function prepareDocument(cwd: string, planName: string, prepareIdentity = false) {
    const plan = await checkoutPlanDocuments.open(cwd).load(planName);
    if (!plan) return;
    if (prepareIdentity && !plan.attrs.planId && plan.hasFrontMatter) await ensurePlanIdentity(cwd, planName);
    const attrs = parsePlanFrontMatter(
        (await checkoutPlanDocuments.open(cwd).load(planName))?.markdown || plan.markdown,
    ).attrs;
    await prepareControllerView(cwd, { planId: attrs.planId, planName }, attrs);
}

async function preparePlanController(projectRoot: string, planName: string): Promise<string> {
    if (checkoutPlanAccess.requiresWorkflow(projectRoot))
        return await checkoutPlanAccess.withWorkflow(projectRoot, planName, () =>
            preparePlanController(projectRoot, planName),
        );
    if (currentPackageSelection()) {
        await loadPackageWorkflowPlan(planName);
        return projectRoot;
    }
    // Registry preparation enters the runtime before taking its own lock.
    await prepareWorktreeRegistry(projectRoot);
    const registered = (await listControllerDocumentWorktrees(projectRoot)).find(
        (entry) => entry.planName === planName,
    );
    const registeredExists = registered && (await executionWorktreePathExists(registered.path));
    if (registeredExists) assertControllerDocumentAvailable(registered);
    const documentRoot = registeredExists ? registered.path : projectRoot;
    await prepareDocument(documentRoot, planName);
    return documentRoot;
}

async function preparePlanWorkflow(
    projectRoot: string,
    planName: string,
    access?: PlanAccess,
): Promise<CheckoutPlanLocation> {
    if (!access && !currentPackageSelection()) access = await checkoutPlanAccess.select(projectRoot, planName);
    return access
        ? await checkoutPlanAccess.withAccess(
              projectRoot,
              access,
              () => preparePlanWorkflowInScope(projectRoot, planName),
              planName,
          )
        : await preparePlanWorkflowInScope(projectRoot, planName);
}
async function preparePlanWorkflowInScope(projectRoot: string, planName: string) {
    if (currentPackageSelection()) {
        await enterProjectRuntime(projectRoot);
        const recovery = await packageWorkflowLocks([planName], () =>
            transitionRecovery.reconcile(projectRoot, { planName }),
        );
        const pending = recovery.remaining[0];
        if (pending) throw new Error(`Package transition needs current evidence: ${pending.reason}`);
        await releaseSettledPackageAttempt(planName);
        return await checkoutPlanLocations.inspect(projectRoot, planName);
    }
    await preparePlanController(projectRoot, planName);
    let location = await checkoutPlanLocations.inspect(projectRoot, planName);
    if (
        location.plan &&
        !location.publishedSnapshot &&
        !location.missingExecutionCheckout &&
        !location.planningNotStarted
    ) {
        await prepareDocument(
            location.documentRoot,
            planName,
            !checkoutPlanLocations.needsSessionPlanningWorktree(location.plan.attrs),
        );
        // Identity preparation can rewrite the document. Publication proof must
        // update that identity, not the obsolete name-only controller record.
        location = await checkoutPlanLocations.inspect(projectRoot, planName);
    }
    if (location.plan) {
        await preparePlanPublication(projectRoot, planName, location.plan);
        const branch = effectiveDeliveryBranch(location.plan.attrs);
        const target =
            branch &&
            location.plan.attrs.inheritEpicTargetBranch !== false &&
            (location.planningNotStarted || location.publishedSnapshot)
                ? await findTargetBranchPlan(projectRoot, branch, planName)
                : null;
        if (target) await preparePlanPublication(projectRoot, planName, target);
    }
    return await checkoutPlanLocations.inspect(projectRoot, planName);
}

/** Fresh publication proof belongs to actions, including target-only documents. */
async function preparePlanPublication(projectRoot: string, planName: string, plan: LoadedPlan) {
    const raw = parsePlanFrontMatter(plan.markdown).attrs;
    if (raw.status !== "validated" || plan.attrs.verifiedAt || plan.attrs.worktreeId) return;
    if (isProjectPlan(plan.attrs) && plan.attrs.targetBranch) return;
    if (await readLegacyActiveCheckoutWorktree(projectRoot, planName)) return;
    const identity = { planId: raw.planId, planName };
    const before = await readControllerRecord(projectRoot, identity);
    if ((before?.revision ?? 0) !== plan.controllerRevision) return;
    const parent = raw.parentPlan && (await checkoutPlanLocations.inspect(projectRoot, raw.parentPlan)).plan;
    const published =
        raw.parentPlan && parent && isProjectPlan(parent.attrs) && !isSequencePlan(parent.attrs)
            ? await checkoutEpicBranches
                  .isRetainedChildPublished(projectRoot, planName, raw.parentPlan, plan)
                  .catch(() => false)
            : (
                  await planPublicationRecovery
                      .inspectRecorded(
                          projectRoot,
                          { ...raw, ...plan.attrs, status: raw.status },
                          { planName, markdown: plan.markdown },
                      )
                      .catch(() => ({ published: false }))
              ).published;
    if (!published) return;
    await writeControllerState(
        projectRoot,
        identity,
        { verifiedAt: new Date().toISOString() },
        {
            expectedRevision: before?.revision || 0,
        },
    );
}

async function preparePlanDependencies(projectRoot: string, parentPlan: string) {
    for (const child of await checkoutPlanDocuments.open(projectRoot).children(parentPlan)) {
        await preparePlanWorkflow(projectRoot, child.name);
    }
}

interface ChildDependencySource {
    path: string;
    planId: string | undefined;
}

async function prepareSelectedPlanDependencies(
    projectRoot: string,
    parentPlan: string,
    dependencies: PlanDependencyInput,
    child?: ChildDependencySource,
) {
    if (child && isRetainedOriginalDocument(child.path, child.planId)) {
        return await withoutRetainedCheckoutSource(() =>
            checkoutPlanDocuments.open(projectRoot).siblingDependencies(parentPlan, dependencies),
        );
    }
    const documents = checkoutPlanDocuments.open(projectRoot);
    const observed = await documents.siblingDependencies(parentPlan, dependencies);
    const pendingNames = new Set(
        observed.flatMap((dependency) =>
            dependency.state === "unverified" && dependency.planName ? [dependency.planName] : [],
        ),
    );
    if (pendingNames.size === 0) return observed;
    for (const name of pendingNames) {
        await preparePlanWorkflow(projectRoot, name);
    }
    return await documents.siblingDependencies(parentPlan, dependencies);
}

function executionRepositoryRoot(identity: ProjectStoreIdentity): string {
    return projects.checkout.primaryRoot(projects.home.requireCheckout(identity).checkoutRoot);
}

/** Only positive settlement evidence releases the personal owner's attempt guard. */
async function releaseSettledPackageAttempt(planName: string): Promise<void> {
    await packageWorkflowLocks([planName], async () => {
        await loadPackageWorkflowPlan(planName);
        const plan = await selectedPackage(planName);
        const binding = plan.metadata.workflow?.attempt;
        const entry = await projectPlanFiles.forOwner(currentPackageProject()!).observeAttempt(plan, binding);
        if (entry?.status === "abandoned")
            await updatePackageWorkflowMetadata(planName, {}, undefined, {
                ...plan.metadata.workflow,
                attempt: undefined,
            });
    });
}

/** A reserved execution attempt must continue in its recorded repository. */
export class PackageExecutionContinuation extends Error {
    constructor(
        /** The recorded owner, repository, attempt ID, and frozen input. */
        readonly binding: PackageAttemptReference,
    ) {
        super(`Continue attempt ${binding.attemptId} in its recorded repository.`);
        this.name = "PackageExecutionContinuation";
    }
}

async function reservePlanExecution(planName: string, request: PlanExecutionReservation): Promise<string> {
    if (!currentPackageSelection())
        return (
            request.suggestedAttemptId || `${request.executionMode ? "non-git-" : ""}${crypto.randomUUID().slice(0, 8)}`
        );
    return await packageWorkflowLocks([planName], async () => {
        if (
            request.expectedRevision &&
            packageWorkflowRevision(await selectedPackage(planName)) !== request.expectedRevision
        )
            throw new Error("Plan revision changed after approval. Open the saved Plan before starting execution.");
        const plan = await selectedPackage(planName);
        if (plan.metadata.workflow?.legacyContinuation?.attemptId && !plan.metadata.workflow.legacySettlement)
            throw new Error(
                "Continue the imported execution in its recorded attempt; a new execution cannot replace it.",
            );
        const attemptId =
            plan.metadata.workflow?.attempt?.attemptId ||
            request.suggestedAttemptId ||
            `${request.executionMode ? "non-git-" : ""}${crypto.randomUUID().slice(0, 8)}`;
        await reservePackageExecution(planName, attemptId, request.executionMode, request.targetBranch);
        return attemptId;
    });
}

async function readFrozenPlanExecutionDocuments(
    planName: string,
    input: PackageWorkflowInput | undefined,
): Promise<FrozenPlanExecutionDocuments | undefined> {
    const selection = currentPackageSelection();
    if (!selection) return undefined;
    const selected = await selectedPackage(planName);
    if (
        !input &&
        selected.metadata.workflow?.legacyContinuation?.attemptId &&
        !selected.metadata.workflow.legacySettlement
    )
        throw new Error("The imported attempt has no retained execution document for this action.");
    if (!input) throw new Error("Execution retained input is missing.");
    const reserved = selected.metadata.workflow?.attempt?.input;
    if (!reserved || JSON.stringify(reserved) !== JSON.stringify(input))
        throw new Error("Execution retained input does not match the recorded attempt.");
    const ownIndex = input.inputs.findIndex((ref) => ref.planId === selected.metadata.planId);
    if (ownIndex < 0) throw new Error("Execution retained input belongs to a different Plan.");
    const retained = await Promise.all(input.inputs.map((ref) => readPlanPackageInput(selection.identity, ref)));
    const context = retained[ownIndex].documents.find((doc) => doc.name === "context.md");
    if (!context) throw new Error("Execution retained Plan context is missing.");
    return {
        planBody: retained
            .map((bundle, index) =>
                bundle.documents
                    .map(
                        (doc) =>
                            `# ${input.inputs[index].planId}/${doc.name}\n\n${new TextDecoder().decode(doc.bytes)}`,
                    )
                    .join("\n\n"),
            )
            .join("\n\n"),
        approvedMarkdown: new TextDecoder().decode(context.bytes),
    };
}

async function reservePackageExecution(
    planName: string,
    attemptId: string,
    executionMode?: "non_git_in_place",
    targetBranch?: string,
): Promise<void> {
    const selection = currentPackageSelection()!;
    const files = projectPlanFiles.forOwner(selection.identity);
    const plan = await selectedPackage(planName);
    const existing = plan.metadata.workflow?.attempt;
    if (existing) {
        if (existing.personalOwner !== selection.identity.personalOwner.identity)
            throw new Error("Execution belongs to another personal owner.");
        if (existing.repositoryId !== selection.identity.repositoryId) throw new PackageExecutionContinuation(existing);
        if (existing.repositoryRoot !== executionRepositoryRoot(selection.identity) || existing.attemptId !== attemptId)
            throw new Error("Execution attempt binding changed.");
        const entry = projects.home.isOwner(selection.identity) ? null : await files.observeAttempt(plan, existing);
        if (
            (!projects.home.isOwner(selection.identity) &&
                !entry &&
                !existing.executionMode &&
                plan.metadata.definition.status !== "ready_for_work") ||
            (entry && entry.planId !== plan.metadata.planId)
        )
            throw new Error("Recorded package execution attempt is missing or replaced.");
        if (plan.metadata.definition.targetBranch || !targetBranch) {
            await files.assertReviewInput(planName, selection, plan.metadata.workflow?.readiness || existing.input);
            return;
        }
    }
    const workflow = { ...plan.metadata.workflow };
    const approved = workflow.readiness;
    if (!approved) throw new Error("Execution requires retained package readiness input.");
    const refresh = !existing && isAdmittedSequenceExecutionInput(plan.metadata.planId, attemptId);
    const input = refresh ? await files.captureSequenceExecutionInput(planName, selection, approved) : approved;
    if (!refresh) await files.assertReviewInput(planName, selection, input);
    const resolvedTargetBranch = plan.metadata.definition.targetBranch ? undefined : targetBranch;
    const reservedInput = resolvedTargetBranch
        ? await files.bindReviewInputTarget(plan, input, resolvedTargetBranch)
        : input;
    await updatePlanPackageMetadata(selection.identity, plan.metadata.planId, plan.metadata.revision, {
        ...(resolvedTargetBranch && {
            definition: { ...plan.metadata.definition, targetBranch: resolvedTargetBranch },
        }),
        workflow: {
            ...workflow,
            ...(reservedInput !== approved && { review: reservedInput, readiness: reservedInput }),
            ...(!existing && { generatedArtifact: undefined }),
            attempt: existing
                ? { ...existing, input: reservedInput }
                : {
                      ...(executionMode ? { executionMode } : {}),
                      personalOwner: selection.identity.personalOwner.identity,
                      repositoryId: selection.identity.repositoryId,
                      repositoryRoot: executionRepositoryRoot(selection.identity),
                      attemptId,
                      input: reservedInput,
                  },
        },
    });
}

async function withPlanExecutionAdmission<T>(cwd: string, planName: string, run: () => Promise<T>): Promise<T> {
    if (!currentPackageSelection()) return await run();
    await prepareWorktreeRegistry(cwd);
    return await withPackageExecutionJournal(() =>
        packageWorkflowLocks([planName], async () => {
            await releaseSettledPackageAttempt(planName);
            const binding = (await selectedPackage(planName)).metadata.workflow?.attempt;
            if (binding && binding.repositoryId !== currentPackageSelection()!.identity.repositoryId)
                throw new PackageExecutionContinuation(binding);
            return await run();
        }),
    );
}

async function readImportedValidationInput(planName: string): Promise<ImportedValidationInput> {
    const selection = currentPackageSelection();
    if (!selection) return { kind: "other" };
    const plan = await selectedPackage(planName);
    const workflow = plan.metadata.workflow;
    if (workflow?.attempt || workflow?.legacySettlement || !plan.metadata.references.legacyImport)
        return { kind: "other" };
    if (projects.home.isOwner(selection.identity)) return { kind: "missing" };
    return await readImportedExecutionPlan(selection.identity, plan);
}

async function preparePlanValidationInput(cwd: string, planName: string): Promise<ImportedValidationInput> {
    const selection = currentPackageSelection();
    if (!selection) return { kind: "other" };
    return await packageWorkflowLocks([planName], async () => {
        const plan = await selectedPackage(planName);
        const binding = plan.metadata.workflow?.attempt;
        if (binding && binding.repositoryRoot !== (await realpath(projects.checkout.primaryRoot(cwd))))
            throw new Error("Continue package validation in its recorded repository.");
        if (
            binding &&
            !plan.metadata.workflow?.publication &&
            !(await checkoutPlanPublication.recoverRecordingPreparation(planName))
        )
            await projectPlanFiles.forOwner(selection.identity).assertReviewInput(planName, selection, binding.input);
        return await readImportedValidationInput(planName);
    });
}

interface RepairDraftPreparation {
    location: CheckoutPlanLocation;
    /** Copy the observed draft to the same Plan's prepared checkout at its observed revision. */
    preserve(writable: CheckoutPlanLocation): Promise<CheckoutPlanLocation>;
}

/** Observe the repair draft before Workflow deliberately prepares its checkout. */
async function observeRepairDraft(projectRoot: string, planName: string): Promise<RepairDraftPreparation> {
    const location = await checkoutPlanLocations.inspect(projectRoot, planName);
    const observed = location.planningNotStarted && !location.publishedSnapshot ? location.plan : null;
    const source = observed && { markdown: observed.markdown, planId: observed.attrs.planId, path: observed.path };
    return {
        location,
        async preserve(writable) {
            if (!source || !writable.plan) return writable;
            const original = await readExactRetainedPlanMarkdown(source.path);
            if (original.kind !== "read" || original.markdown !== source.markdown) {
                throw new Error("The repair draft changed while preparing its checkout.");
            }
            const current = await checkoutPlanLocations.inspect(projectRoot, planName);
            const planId = current.plan?.attrs.planId;
            if (
                !current.plan ||
                !planId ||
                planId !== writable.plan.attrs.planId ||
                current.documentRoot !== writable.documentRoot ||
                current.plan.path !== writable.plan.path ||
                (source.planId && planId !== source.planId)
            )
                throw new Error("The prepared checkout no longer owns this repair draft.");
            const markdown = source.planId ? source.markdown : mergeFrontMatterText(source.markdown, { planId });
            await writePlanMarkdownWithRevisionLocked(
                current.documentRoot,
                planName,
                current.plan.path,
                markdown,
                writable.plan.revision,
            );
            return { ...writable, plan: await checkoutPlanDocuments.open(current.documentRoot).load(planName) };
        },
    };
}

/** Deliberate Plan action preparation and the admitted execution's retained inputs. */
export const checkoutWorkflowPreparation = {
    /** Prepare controller authority and return the checked document checkout. */
    prepareController: preparePlanController,
    /** Admit the selected Plan, reconcile its saved workflow state, and return the current document location. */
    prepareWorkflow: preparePlanWorkflow,
    observeRepairDraft,
    /** Prepare each child's workflow state before the host checks sibling dependencies. */
    prepareDependencies: preparePlanDependencies,
    prepareSelectedDependencies: prepareSelectedPlanDependencies,
    /** Run execution preparation under the admitted package locks and execution journal scope. */
    withExecutionAdmission: withPlanExecutionAdmission,
    /** Bind the resolved target and reviewed input under the Plan owner's locks and return the attempt ID. */
    reserveExecution: reservePlanExecution,
    /** Read the recorded attempt's frozen documents. Returns undefined for retained checkout execution. */
    readFrozenExecutionDocuments: readFrozenPlanExecutionDocuments,
    /** Read the original imported review input without changing checkpoint state. */
    readImportedValidationInput,
    /** Check the recorded attempt and recover interrupted recording preparation before validation. */
    prepareValidationInput: preparePlanValidationInput,
} as const;
