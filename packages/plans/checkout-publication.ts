import { resolve } from "node:path";
import { projects, type ProjectIdentity } from "@runwield/projects";
import {
    findReusableCheckoutWorktree,
    readCheckoutWorktrees,
    readLegacyActiveCheckoutWorktree,
} from "@runwield/project-runtime/retained-worktrees";
import { isNonterminalWorktreeStatus, readWorktreeRegistryAtPath } from "@runwield/project-runtime/registry-inspection";
import {
    checkedProjectRuntimeLayout,
    ProjectRuntimeReadPendingError,
    withProjectRuntimeReadScope,
} from "@runwield/project-runtime/layout";
import type { PublicationAttempt } from "@runwield/workflow-publication-format";
import { checkoutPlanDocuments } from "./checkout-plan-documents.ts";
import { updatePlanFrontMatter } from "./checkout-plan-writes.ts";
import { withOrderedTransitionResources, withPlanLock, type TransitionResource } from "./checkout-locks.ts";
import { buildPlanEventUpdates } from "./lifecycle.ts";
import { hasRetainedCheckoutSource } from "./retained-checkout.ts";
import { recoverGeneratedManualQaArtifact } from "./artifact-files.ts";
import {
    assertManagedPublicationOwner,
    freezeManagedPublicationPolicy,
    readManagedPublicationReference,
    restartManagedPublicationValidation,
    sealManagedPublication,
    settleManagedInPlace,
    settleManagedPublication,
} from "./managed-publication.ts";
import { readPublishedDeliverySources } from "./published-sources.ts";
import { currentPackageProject, currentPackageSelection, samePackageWorkflowOwner } from "./project-workflow-scope.ts";
import { readLocalHomeStore } from "./local-plan-owner.ts";
import { lookupLocalPlanWorkflow, readSettledWorkflowCatalog } from "./project-workflow-access.ts";
import type { PackagePublicationManifest } from "./store.ts";
import { decodePackageMarkdown } from "./format.ts";
import { managedPlanStoreActive, managedExecutionRoot } from "./managed-project-connection.ts";
import { managedPlanClientAccess, readManagedExecution, readManagedPlan } from "./managed-plan-client.ts";
import { currentManagedPlanSelection } from "./managed-plan-scope.ts";
import { sameProjectStoreBinding } from "./project-store-wire.ts";
import { planPublicationRecovery } from "./publication-recovery.ts";
import { workRecordFiles } from "./work-record-files.ts";
import { normalizeRecorderOutput } from "./work-records/recorder-output.ts";
import { inspectPackageAttemptOwner, projectPlanFiles } from "./project-plan-files.ts";
import { PlanAccessMismatchError } from "./store-errors.ts";
import { VALIDATION_CHECKPOINT_VERSION } from "./validation-checkpoint.ts";
import {
    capturePlanPackageInput,
    listPlanPackages,
    readPlanPackageInput,
    readPlanPackagePublication,
    readPlanPackagePublicationForCheckout,
    retainPlanPackagePublication,
    readPlanPackage,
    withPlanPackageLocks,
    findPlanPackagePublication,
    findPlanPackageRecordingPreparation,
} from "./package-storage.ts";
import {
    selectedPackage,
    loadPackageWorkflowPlan,
    packageWorkflowLocks,
    updatePackageWorkflowMetadata,
} from "./lifecycle-metadata.ts";
import {
    samePackagePublicationReference,
    type DeliveryCopy,
    type ExecutionPublicationPolicy,
    type PackagePublicationReference,
    type PublicationOwnerClaim,
} from "./publication-copies.ts";

type PublicationExecution = Awaited<ReturnType<typeof readCheckoutWorktrees>>[number] | null;

async function readBoundPublicationExecution(checkout: ProjectIdentity, attemptId: string) {
    return await projects.launch.withContext(checkout, () =>
        withProjectRuntimeReadScope(async () => {
            const layout = await checkedProjectRuntimeLayout(checkout.checkoutRoot);
            const entries = await readWorktreeRegistryAtPath(layout.primary.worktreeRegistryPath);
            return entries.find((entry) => entry.id === attemptId);
        }),
    );
}

function requireExecutionRepository(cwd: string, expected: ProjectIdentity): ProjectIdentity {
    const caller = projects.checkout.inspect(cwd, { context: expected });
    if (caller.kind === "invalid") throw caller.cause ?? new Error(caller.message);
    if (
        caller.kind !== "existing" ||
        caller.identity.projectId !== expected.projectId ||
        caller.identity.repositoryId !== expected.repositoryId ||
        caller.identity.personalOwner.kind !== expected.personalOwner.kind ||
        caller.identity.personalOwner.identity !== expected.personalOwner.identity ||
        caller.identity.executionAccountHome !== expected.executionAccountHome
    )
        throw new PlanAccessMismatchError("Publication requires the recorded execution repository.");
    return caller.identity;
}

async function readPublicationExecution(cwd: string, name: string): Promise<PublicationExecution> {
    const selection = currentPackageSelection();
    const managed = managedPlanStoreActive() ? currentManagedPlanSelection() : undefined;
    if (!selection && !managed) return await readLegacyActiveCheckoutWorktree(cwd, name);
    const planId = selection?.planId ?? managed!.planId;
    let entry;
    if (selection) {
        const plan = await selectedPackage(name);
        if (plan.metadata.planId !== planId)
            throw new PlanAccessMismatchError("Publication scope belongs to another Plan.");
        const attempt = plan.metadata.workflow?.attempt;
        if (!attempt) return null;
        const checkout = inspectPackageAttemptOwner(selection.identity, planId, attempt);
        if (!checkout) return null;
        requireExecutionRepository(cwd, checkout);
        if (attempt.executionMode === "non_git_in_place") return null;
        entry = await readBoundPublicationExecution(checkout, attempt.attemptId);
    } else {
        if (managed?.planName !== name) throw new PlanAccessMismatchError("Publication scope belongs to another Plan.");
        const caller = await managedPlanClientAccess(cwd, false);
        const root = managedExecutionRoot();
        const admitted = await managedPlanClientAccess(root, false);
        if (!admitted || !caller || !sameProjectStoreBinding(managed.binding, admitted.owner.binding))
            throw new PlanAccessMismatchError("Publication requires the recorded managed owner.");
        const { result } = await admitted.owner.execute({ kind: "read-execution", planId });
        if (!("execution" in result)) throw new Error("Managed execution context is unavailable.");
        if (result.execution && result.execution.executionMode !== "non_git_in_place")
            entry = await readBoundPublicationExecution(admitted.checkout, result.execution.attemptId);
        if (!entry) {
            const plan = await readManagedPlan(root, name);
            if (plan?.attrs.planId !== planId)
                throw new PlanAccessMismatchError("Publication scope belongs to another Plan.");
            if (!result.execution || result.execution.executionMode === "non_git_in_place") return null;
        }
    }
    if (!entry) throw new Error("The recorded publication attempt is unavailable.");
    if (entry.planId !== planId || entry.planName !== name)
        throw new PlanAccessMismatchError("Publication registry belongs to another Plan.");
    if (entry.status === "planning" || !isNonterminalWorktreeStatus(entry.status)) return null;
    return entry;
}

/** Hold one canonical family lock or the ordered primary and execution checkout locks during external effects. */
async function withPlanPublication<T>(
    cwd: string,
    name: string,
    publish: (execution: PublicationExecution) => Promise<T>,
    options: { lockEpicFamily?: boolean } = {},
): Promise<T> {
    if (currentPackageSelection())
        return await packageWorkflowLocks([name], async () => publish(await readPublicationExecution(cwd, name)));
    const attempt = await readPublicationExecution(cwd, name);
    const roots = [...new Set([cwd, ...(attempt ? [attempt.path] : [])])];
    const includeParents = options.lockEpicFamily && hasRetainedCheckoutSource(cwd);
    const parentAt = async (root: string) =>
        includeParents ? (await checkoutPlanDocuments.open(root).load(name))?.attrs.parentPlan?.trim() : undefined;
    const parents = await Promise.all(roots.map(parentAt));
    const resources = roots.flatMap<TransitionResource>((root, index) => [
        { kind: "plan", root, id: name },
        ...(parents[index] ? [{ kind: "plan" as const, root, id: parents[index] }] : []),
    ]);
    return await withOrderedTransitionResources(cwd, resources, async () => {
        const current = await readPublicationExecution(cwd, name);
        const liveParents = await Promise.all(roots.map(parentAt));
        if (
            current?.id !== attempt?.id ||
            current?.planId !== attempt?.planId ||
            current?.path !== attempt?.path ||
            liveParents.some((parent, index) => parent !== parents[index])
        )
            throw new ProjectRuntimeReadPendingError();
        return await publish(current);
    });
}

type ReviewedCandidateExecution = Pick<
    NonNullable<PublicationExecution>,
    "id" | "planId" | "path" | "branch" | "baseBranch" | "baseRef"
>;

/** A reviewed checkpoint can identify a validation source before a publication reservation exists. */
async function withReviewedCandidate<T>(
    cwd: string,
    name: string,
    validate: (execution: ReviewedCandidateExecution | null) => Promise<T>,
): Promise<T> {
    return await withPlanPublication(cwd, name, async (execution) => {
        if (execution) return await validate(execution.publication ? null : execution);

        const selection = currentPackageSelection();
        if (!selection) return await validate(null);
        const selected = await selectedPackage(name);
        if (selected.metadata.definition.status !== "reviewed") return await validate(null);
        const { validationCheckpoint } = await projectPlanFiles.forOwner(selection.identity).readController(selected);
        if (!validationCheckpoint?.candidateIdentity) return await validate(null);
        if (selected.metadata.workflow?.attempt || projects.home.isOwner(selection.identity))
            throw new PlanAccessMismatchError("Cannot verify the execution checkout for the reviewed candidate.");

        // The checkpoint can invalidate review. Only the reservation can authorize publication.
        const checkout = requireExecutionRepository(cwd, selection.identity);
        const candidate = await projects.launch.withContext(checkout, () =>
            findReusableCheckoutWorktree({
                projectRoot: checkout.checkoutRoot,
                planId: selected.metadata.planId,
                planName: name,
                worktreeId: validationCheckpoint.attemptId,
            }),
        );
        if (!candidate || candidate.id !== validationCheckpoint.attemptId || candidate.publication)
            throw new PlanAccessMismatchError("Cannot verify the execution checkout for the reviewed candidate.");
        return await validate(candidate);
    });
}

/** Invalidate stale validation evidence while preserving the active supervisor's ownership. */
async function restartPlanValidation(cwd: string, name: string, attemptId: string, planId?: string): Promise<void> {
    if (managedPlanStoreActive()) {
        await restartManagedPublicationValidation(cwd, name, attemptId, planId);
        return;
    }
    await withPlanLock(cwd, name, async () => {
        const plan = await checkoutPlanDocuments.open(cwd).load(name);
        if (!plan || plan.attrs.planId !== planId) throw new Error("Publication Plan identity changed.");
        const checkpoint = plan.attrs.validationCheckpoint;
        const updates = buildPlanEventUpdates("validation_invalidated", plan.attrs.status);
        await updatePlanFrontMatter(
            cwd,
            name,
            {
                ...updates,
                validationCheckpoint:
                    checkpoint?.state === "running"
                        ? {
                              version: VALIDATION_CHECKPOINT_VERSION,
                              attemptId,
                              generation: checkpoint.generation,
                              expectedStatus: "implemented",
                              nextPhase: "mechanical",
                              state: "running",
                              ...(checkpoint.ownerPid !== undefined ? { ownerPid: checkpoint.ownerPid } : {}),
                              ...(checkpoint.ownerHostname !== undefined
                                  ? { ownerHostname: checkpoint.ownerHostname }
                                  : {}),
                              ...(checkpoint.ownerIdentity !== undefined
                                  ? { ownerIdentity: checkpoint.ownerIdentity }
                                  : {}),
                              ...(checkpoint.lastSettledOperationId !== undefined
                                  ? { lastSettledOperationId: checkpoint.lastSettledOperationId }
                                  : {}),
                              updatedAt: new Date().toISOString(),
                          }
                        : null,
            },
            {},
            { expectedRevision: plan.revision, expectedControllerRevision: plan.controllerRevision },
        );
    });
}

async function preparePlanGeneratedArtifacts(name: string): Promise<void> {
    if (!currentPackageSelection()) return;
    await packageWorkflowLocks([name], () => recoverGeneratedManualQaArtifact(name));
}

async function readPlanPublicationReference(
    cwd: string,
    planName: string,
    expectedPlanId?: string,
): Promise<PackagePublicationReference | undefined> {
    if (managedPlanStoreActive()) return await readManagedPublicationReference(cwd, planName, expectedPlanId);
    return await readLocalHomeStore(
        cwd,
        async () => {
            const identity = currentPackageProject();
            if (!identity) return undefined;
            return await readSettledWorkflowCatalog(identity, async () => {
                const planId = expectedPlanId ?? (await lookupLocalPlanWorkflow(identity, planName)).planId;
                const selected = await selectedPackage({ planId, expectedName: planName });
                const workflow = selected.metadata.workflow;
                const delivery = workflow?.delivery;
                if (
                    selected.metadata.definition.status !== "verified" ||
                    workflow?.attempt ||
                    !delivery ||
                    !samePackagePublicationReference(workflow?.publication, delivery.source)
                )
                    return undefined;

                const controller = await projectPlanFiles.forOwner(identity).readController(selected);
                if (controller.verifiedAt !== delivery.verifiedAt) return undefined;
                if (delivery.mode === "non_git_in_place") {
                    return controller.deliveryEvidence?.mode === "non_git_in_place" ? delivery.source : undefined;
                }
                const receipt = controller.publicationReceipt;
                return receipt?.validatedCommit === delivery.validatedCommit &&
                    receipt.publishedCommit === delivery.publishedCommit &&
                    receipt.targetBranch === delivery.targetBranch
                    ? delivery.source
                    : undefined;
            });
        },
        () => undefined,
    );
}

/** Retain execution repository settings before sealing documents or preparing a Work Record. */
async function freezePlanPublicationPolicy(
    planName: string,
    attemptId: string,
    policy: ExecutionPublicationPolicy,
): Promise<void> {
    if (managedPlanStoreActive()) return await freezeManagedPublicationPolicy(planName, attemptId, policy);
    await packageWorkflowLocks([planName], async () => {
        const selection = currentPackageSelection();
        if (!selection) throw new Error("Publication policy requires explicit Plan admission.");
        const plan = await selectedPackage(planName);
        const attempt = plan.metadata.workflow?.attempt;
        if (
            !attempt ||
            attempt.attemptId !== attemptId ||
            attempt.repositoryId !== selection.identity.repositoryId ||
            attempt.personalOwner !== selection.identity.personalOwner.identity
        )
            throw new Error("Publication policy belongs to a different execution attempt.");
        const retained = plan.metadata.workflow?.publicationPolicy;
        if (retained?.attemptId === attemptId) return;
        if (
            plan.metadata.workflow?.publication?.attemptId === attemptId ||
            plan.metadata.workflow?.recordingPreparation?.attemptId === attemptId
        )
            throw new Error("Publication input was already sealed without this execution policy.");
        if ([policy.plans, policy.workRecords, policy.autoGenerateRecords].some((value) => typeof value !== "boolean"))
            throw new Error("Publication policy requires explicit execution settings.");
        await updatePackageWorkflowMetadata(planName, {}, undefined, {
            ...plan.metadata.workflow,
            publicationPolicy: {
                attemptId,
                plans: policy.plans,
                workRecords: policy.workRecords,
                autoGenerateRecords: policy.autoGenerateRecords,
            },
        });
    });
}

async function sealPackagePublication(
    planName: string,
    attemptId: string,
    validatedCommit: string,
    targetBranch: string,
    preparation = false,
    legacyPolicy?: ExecutionPublicationPolicy,
): Promise<PackagePublicationReference> {
    if (managedPlanStoreActive())
        return await sealManagedPublication(planName, attemptId, validatedCommit, targetBranch, preparation);
    const selection = currentPackageSelection();
    if (!selection) throw new Error("Package publication requires explicit admission.");
    const catalog = await listPlanPackages(selection.identity, true);
    if (catalog.issues.length) throw new Error(catalog.issues[0].message);
    const plan = await selectedPackage(planName);
    const ownerId = plan.metadata.parentPlanId || plan.metadata.planId;
    const family = catalog.packages.filter(
        (p) =>
            p.metadata.planId === ownerId ||
            p.metadata.planId === plan.metadata.planId ||
            p.metadata.parentPlanId === ownerId,
    );
    return await withPlanPackageLocks(
        selection.identity,
        family.map((p) => p.metadata.planId),
        async () => {
            const current = await selectedPackage(planName);
            const workflow = current.metadata.workflow;
            const priorReference = preparation ? workflow?.recordingPreparation : workflow?.publication;
            if (priorReference) {
                const prior = await readPlanPackagePublication(selection.identity, priorReference);
                if (prior.attemptId === attemptId && prior.targetBranch === targetBranch) {
                    if (preparation || prior.validatedCommit === validatedCommit) return priorReference;
                    const controller = await projectPlanFiles.forOwner(selection.identity).readController(current);
                    if (current.metadata.definition.status !== "reviewed" || controller.validationPhase !== "delivery")
                        throw new Error("The changed candidate requires validation and review.");
                    const source = await retainPlanPackagePublication(selection.identity, {
                        ...prior,
                        validatedCommit,
                    });
                    await updatePackageWorkflowMetadata(planName, {}, undefined, { ...workflow, publication: source });
                    return source;
                }
            }
            const controller = await projectPlanFiles.forOwner(selection.identity).readController(current);
            const binding = workflow?.attempt;
            if (
                !binding ||
                binding.attemptId !== attemptId ||
                binding.repositoryId !== selection.identity.repositoryId ||
                binding.personalOwner !== selection.identity.personalOwner.identity ||
                current.metadata.definition.status !== "reviewed" ||
                controller.validationPhase !== "delivery"
            )
                throw new Error("Package publication requires this attempt's validation and review evidence.");
            const durable = await findPlanPackagePublication(
                selection.identity,
                current.metadata.planId,
                attemptId,
                validatedCommit,
                preparation ? "recording" : undefined,
            );
            if (durable) {
                const retained = await readPlanPackagePublication(selection.identity, durable);
                if (
                    retained.targetBranch !== targetBranch ||
                    binding.input.inputs.some(
                        (ref) =>
                            !retained.members.some(
                                (member) => member.input.planId === ref.planId && member.input.inputId === ref.inputId,
                            ),
                    )
                )
                    throw new Error("Durable publication input does not match this attempt.");
                await updatePackageWorkflowMetadata(planName, {}, undefined, {
                    ...workflow,
                    [preparation ? "recordingPreparation" : "publication"]: durable,
                });
                return durable;
            }
            if (!preparation && workflow?.recordingPreparation) {
                const frozen = await readPlanPackagePublication(selection.identity, workflow.recordingPreparation);
                if (frozen.attemptId !== attemptId || frozen.targetBranch !== targetBranch)
                    throw new Error("Recording preparation belongs to another delivery attempt.");
                const prepared = await workRecordFiles.forOwner(selection.identity).readPreparation(frozen.attemptId);
                if (prepared?.sections !== undefined) normalizeRecorderOutput(prepared.sections);
                const record = prepared?.record;
                const recordingOwner = await readPlanPackage(selection.identity, { planId: ownerId });
                if (recordingOwner.kind !== "loaded") throw new Error(recordingOwner.message);
                const source = await retainPlanPackagePublication(selection.identity, {
                    ...frozen,
                    stage: undefined,
                    validatedCommit,
                    preparedRecord: record,
                    recordingOutcome: recordingOwner.metadata.workflow?.workRecord,
                    copies: [...frozen.copies, ...(record && frozen.workRecordCopies && targetBranch ? [record] : [])],
                });
                await updatePackageWorkflowMetadata(planName, {}, undefined, { ...workflow, publication: source });
                return source;
            }
            await projectPlanFiles.forOwner(selection.identity).assertReviewInput(planName, selection, binding.input);
            const members = [];
            for (const member of family) {
                const fresh = await readPlanPackage(selection.identity, { planId: member.metadata.planId });
                if (fresh.kind !== "loaded") throw new Error(fresh.message);
                const input =
                    binding.input.inputs.find((ref) => ref.planId === fresh.metadata.planId) ||
                    (await capturePlanPackageInput(selection.identity, fresh.metadata.planId));
                members.push({
                    metadata: fresh.metadata,
                    controller: await projectPlanFiles.forOwner(selection.identity).readController(fresh),
                    input,
                });
            }
            const frozenPolicy = workflow?.publicationPolicy;
            if (projects.home.isOwner(selection.identity) && frozenPolicy?.attemptId !== attemptId)
                throw new Error("Execution publication settings must be frozen before sealing a home-owned Plan.");
            const policy = frozenPolicy?.attemptId === attemptId ? frozenPolicy : legacyPolicy;
            if (!policy) throw new Error("Execution publication settings are unavailable.");
            const planCopies = Boolean(targetBranch) && (selection.deliveryCopies?.plans ?? policy.plans);
            const copies: DeliveryCopy[] = [...(selection.deliveryCopies?.workRecords || [])];
            if (copies.some((copy) => copy.kind !== "work-record"))
                throw new Error("Prepared Work Record payload has another document kind.");
            if (planCopies) {
                const retained = await readPlanPackageInput(
                    selection.identity,
                    binding.input.inputs.find((ref) => ref.planId === current.metadata.planId)!,
                );
                copies.push(
                    ...retained.documents.map((doc) => ({
                        kind: "plan" as const,
                        path: `docs/plans/${current.metadata.name}/${doc.name}`,
                        text: decodePackageMarkdown(doc.bytes),
                    })),
                );
            }
            const source = await retainPlanPackagePublication(selection.identity, {
                planId: current.metadata.planId,
                attemptId,
                validatedCommit,
                targetBranch,
                planCopies,
                ...(preparation
                    ? {
                          stage: "recording" as const,
                          workRecordCopies: policy.workRecords,
                          autoGenerateRecords: policy.autoGenerateRecords,
                      }
                    : {}),
                members,
                copies,
            });
            await updatePackageWorkflowMetadata(planName, {}, undefined, {
                ...workflow,
                [preparation ? "recordingPreparation" : "publication"]: source,
            });
            return source;
        },
    );
}

async function settlePackageParent(manifest: PackagePublicationManifest, verifiedAt: string): Promise<void> {
    const selection = currentPackageSelection()!;
    const child = manifest.members.find((member) => member.metadata.planId === manifest.planId);
    const parent = manifest.members.find((member) => member.metadata.planId === child?.metadata.parentPlanId);
    if (
        parent?.metadata.definition.type !== "sequence" ||
        parent.metadata.definition.status !== "reviewed" ||
        parent.metadata.definition.epicCompletionMode !== "done_enough"
    )
        return;
    const liveParent = await readPlanPackage(selection.identity, { planId: parent.metadata.planId });
    if (liveParent.kind !== "loaded") throw new Error(liveParent.message);
    await packageWorkflowLocks([{ planId: liveParent.metadata.planId }], async () => {
        const current = await readPlanPackage(selection.identity, { planId: parent.metadata.planId });
        if (current.kind !== "loaded") throw new Error(current.message);
        // An old child delivery cannot finish a reopened or newly executing parent.
        if (
            current.metadata.workflow?.attempt ||
            JSON.stringify(current.metadata.definition) !== JSON.stringify(parent.metadata.definition)
        )
            return;
        await updatePackageWorkflowMetadata(
            { planId: current.metadata.planId },
            {
                status: "verified",
                verifiedAt,
            },
            undefined,
            undefined,
            { delivered: parent.input },
        );
    });
}

/** Called only by publication reconciliation after fresh target proof, before registry pruning. */
async function settlePackagePublication(root: string, attempt: PublicationAttempt): Promise<void> {
    if (
        !attempt.packageInput ||
        attempt.packageInput.planId !== attempt.planId ||
        attempt.packageInput.attemptId !== attempt.attemptId
    )
        throw new Error("Publication requires its frozen owner input.");
    if (managedPlanStoreActive()) return await settleManagedPublication(root, attempt.packageInput);
    const selection = currentPackageSelection();
    if (
        !selection ||
        selection.planId !== attempt.planId ||
        !attempt.verifiedAt ||
        !attempt.publishedCommit ||
        !attempt.publicationMode
    )
        throw new Error("Package settlement requires admitted ownership and confirmed publication.");
    const manifest = await readPlanPackagePublicationForCheckout(root, attempt.packageInput);
    const plan = await selectedPackage(attempt.planName);
    const prior = plan.metadata.workflow?.delivery;
    const binding = plan.metadata.workflow?.attempt;
    if (
        samePackagePublicationReference(prior?.source, attempt.packageInput) &&
        prior?.publishedCommit === attempt.publishedCommit &&
        prior.validatedCommit === attempt.validatedCommit &&
        prior.targetBranch === attempt.targetBranch &&
        prior.mode === attempt.publicationMode &&
        plan.metadata.definition.status === "verified" &&
        samePackagePublicationReference(plan.metadata.workflow?.publication, attempt.packageInput) &&
        !binding
    ) {
        await settlePackageParent(manifest, attempt.verifiedAt);
        return;
    }
    if (prior && (plan.metadata.definition.status !== "reviewed" || binding?.attemptId !== attempt.attemptId)) {
        // Historical receipt proof can settle records, but cannot mutate a reopened/newer Plan attempt.
        await readPublishedDeliverySources(root, { ...attempt, phase: "publication_verified" });
        return;
    }
    if (
        plan.metadata.definition.status !== "reviewed" ||
        !binding ||
        binding.attemptId !== attempt.attemptId ||
        binding.repositoryId !== attempt.packageInput.repositoryId ||
        binding.personalOwner !== attempt.packageInput.personalOwner ||
        !samePackagePublicationReference(plan.metadata.workflow?.publication, attempt.packageInput)
    )
        throw new Error("Publication proof does not apply to the current package attempt.");
    await updatePackageWorkflowMetadata(
        plan.metadata.name,
        {
            status: "verified",
            verifiedAt: attempt.verifiedAt,
            publicationReceipt: {
                validatedCommit: attempt.validatedCommit,
                publishedCommit: attempt.publishedCommit,
                targetBranch: attempt.targetBranch,
            },
        },
        undefined,
        {
            ...plan.metadata.workflow,
            delivery: {
                source: attempt.packageInput,
                validatedCommit: attempt.validatedCommit,
                publishedCommit: attempt.publishedCommit,
                targetBranch: attempt.targetBranch,
                mode: attempt.publicationMode,
                verifiedAt: attempt.verifiedAt,
            },
            attempt: undefined,
        },
    );
    await settlePackageParent(manifest, attempt.verifiedAt);
}

interface LocalInPlaceDelivery {
    root: string;
    reference: PackagePublicationReference;
    manifest: PackagePublicationManifest;
}

/** Recheck the caller against the admitted non-Git checkout before changing delivery or recording. */
async function assertInPlaceCheckout(cwd: string, planName: string, planId: string): Promise<void> {
    if (managedPlanStoreActive()) {
        const selection = currentManagedPlanSelection();
        const live = await managedPlanClientAccess(cwd, false);
        const admitted = await managedPlanClientAccess(managedExecutionRoot(), false);
        if (
            !live ||
            !admitted ||
            live.checkout.checkoutId !== admitted.checkout.checkoutId ||
            (selection &&
                (selection.planId !== planId ||
                    selection.planName !== planName ||
                    !sameProjectStoreBinding(selection.binding, live.owner.binding)))
        )
            throw new PlanAccessMismatchError("In-place delivery belongs to another managed checkout or Plan.");
        return;
    }
    const selection = currentPackageSelection();
    if (!selection || selection.planId !== planId)
        throw new PlanAccessMismatchError("In-place delivery requires its admitted Plan.");
    if (projects.home.isOwner(selection.identity)) {
        projects.home.assertStoreIdentity(selection.identity);
        if (resolve(cwd) !== resolve(projects.home.storeLocation(selection.identity)))
            throw new PlanAccessMismatchError("In-place delivery belongs to another personal store.");
        return;
    }
    const caller = projects.checkout.inspect(cwd, { context: selection.identity });
    if (caller.kind === "invalid") throw caller.cause ?? new Error(caller.message);
    if (
        caller.kind !== "existing" ||
        !samePackageWorkflowOwner(selection.identity, caller.identity) ||
        caller.identity.checkoutId !== selection.identity.checkoutId
    )
        throw new PlanAccessMismatchError("In-place delivery belongs to another checkout.");
}

interface InPlacePackageClaim {
    planId: string;
    attemptId?: string;
    policy?: ExecutionPublicationPolicy;
    receipt?: PackagePublicationReference;
}

async function settlePackageInPlace(
    cwd: string,
    planName: string,
    claim: InPlacePackageClaim,
): Promise<LocalInPlaceDelivery | undefined> {
    await assertInPlaceCheckout(cwd, planName, claim.planId);
    if (managedPlanStoreActive()) {
        await settleManagedInPlace(cwd, planName, claim.planId, claim.attemptId, claim.receipt);
        return undefined;
    }
    const selection = currentPackageSelection()!;
    const root = projects.home.storeLocation(selection.identity);
    const target = { planId: claim.planId, expectedName: planName };
    return await packageWorkflowLocks([target], async () => {
        const selected = await selectedPackage(target);
        const attempt = selected.metadata.workflow?.attempt;
        const completed = selected.metadata.workflow?.delivery;
        const controller = await projectPlanFiles.forOwner(selection.identity).readController(selected);
        if (controller.deliveryEvidence?.mode !== "non_git_in_place" || controller.executionMode !== "non_git_in_place")
            throw new Error("In-place completion requires explicit non-Git evidence.");
        if (claim.receipt && (attempt || !samePackagePublicationReference(completed?.source, claim.receipt)))
            throw new PlanAccessMismatchError("The recorded in-place delivery changed.");
        if (claim.attemptId && claim.attemptId !== (attempt?.attemptId ?? completed?.source.attemptId))
            throw new PlanAccessMismatchError("The recorded in-place attempt changed.");
        if (attempt) {
            if (attempt.executionMode !== "non_git_in_place")
                throw new PlanAccessMismatchError("The Plan is bound to a different execution mode.");
            const original = inspectPackageAttemptOwner(selection.identity, claim.planId, attempt);
            if (original && original.checkoutId !== projects.home.requireCheckout(selection.identity).checkoutId)
                throw new PlanAccessMismatchError("In-place delivery belongs to another execution checkout.");
        } else if (
            completed?.mode !== "non_git_in_place" ||
            selected.metadata.definition.status !== "verified" ||
            controller.verifiedAt !== completed.verifiedAt ||
            !samePackagePublicationReference(selected.metadata.workflow?.publication, completed.source)
        ) {
            throw new Error("The in-place delivery has no matching current receipt.");
        }
        const source = attempt
            ? await sealPackagePublication(planName, attempt.attemptId, "", "", false, claim.policy)
            : completed!.source;
        const verifiedAt = attempt ? new Date().toISOString() : completed!.verifiedAt;
        if (!attempt) await planPublicationRecovery.verifyRecordingDelivery(root, source);
        const manifest = await readPlanPackagePublication(selection.identity, source);
        await settlePackageParent(manifest, verifiedAt);
        if (attempt) {
            const plan = await selectedPackage(target);
            await updatePackageWorkflowMetadata(
                target,
                { status: "verified", verifiedAt, validationCheckpoint: null },
                undefined,
                {
                    ...plan.metadata.workflow,
                    publication: source,
                    attempt: undefined,
                    delivery: {
                        source,
                        validatedCommit: "",
                        publishedCommit: "",
                        targetBranch: "",
                        mode: "non_git_in_place",
                        verifiedAt,
                    },
                },
            );
        }
        return { root, reference: source, manifest };
    });
}

/** Refuse an inapplicable package reference before publication can change Git. */
async function assertPackagePublicationOwner(attempt: PublicationOwnerClaim): Promise<void> {
    if (!attempt.packageInput) return;
    if (managedPlanStoreActive()) return await assertManagedPublicationOwner(attempt);
    const selected = await selectedPackage(attempt.planName);
    const workflow = selected.metadata.workflow;
    const binding = workflow?.attempt;
    if (
        selected.metadata.planId !== attempt.planId ||
        attempt.packageInput.attemptId !== attempt.attemptId ||
        !samePackagePublicationReference(workflow?.publication, attempt.packageInput)
    )
        throw new Error("Package publication reference no longer matches the active attempt.");
    if (
        binding &&
        binding.attemptId === attempt.attemptId &&
        binding.repositoryId === attempt.packageInput.repositoryId &&
        binding.personalOwner === attempt.packageInput.personalOwner &&
        selected.metadata.definition.status === "reviewed"
    )
        return;
    const receipt = workflow?.delivery;
    if (
        !binding &&
        selected.metadata.definition.status === "verified" &&
        samePackagePublicationReference(receipt?.source, attempt.packageInput) &&
        receipt?.validatedCommit === attempt.validatedCommit &&
        receipt.publishedCommit === attempt.publishedCommit &&
        receipt.targetBranch === attempt.targetBranch
    )
        return;
    throw new Error("Package publication no longer owns this execution.");
}

/** A durable recording snapshot already owns source selection during delivery resumption. */
async function recoverPackageRecordingPreparation(planName: string): Promise<boolean> {
    const selection = currentPackageSelection();
    if (!selection) return false;
    const plan = await selectedPackage(planName);
    const binding = plan.metadata.workflow?.attempt;
    if (!binding) return false;
    const reference =
        plan.metadata.workflow?.recordingPreparation ||
        (await findPlanPackageRecordingPreparation(selection.identity, plan.metadata.planId, binding.attemptId));
    if (!reference) return false;
    const manifest = await readPlanPackagePublication(selection.identity, reference);
    const controller = await projectPlanFiles.forOwner(selection.identity).readController(plan);
    if (
        manifest.stage !== "recording" ||
        manifest.attemptId !== binding.attemptId ||
        binding.repositoryId !== manifest.repositoryId ||
        binding.personalOwner !== manifest.personalOwner ||
        binding.input.inputs.some(
            (input) =>
                !manifest.members.some(
                    (member) => member.input.planId === input.planId && member.input.inputId === input.inputId,
                ),
        )
    )
        throw new Error("Retained recording input does not apply to this delivery attempt.");
    // A changed implementation returns to CI and review while retaining the original Plan input.
    if (plan.metadata.definition.status !== "reviewed" || controller.validationPhase !== "delivery") return false;
    if (!plan.metadata.workflow?.recordingPreparation)
        await updatePackageWorkflowMetadata(planName, {}, undefined, { recordingPreparation: reference });
    return true;
}

/** Reserve recording evidence for an in-place completion without exposing its attempt metadata. */
async function preparePlanInPlacePublication(planName: string, policy: ExecutionPublicationPolicy): Promise<boolean> {
    if (managedPlanStoreActive()) {
        const root = managedExecutionRoot();
        const plan = await loadPackageWorkflowPlan(planName);
        const execution = await readManagedExecution(root, plan.attrs.planId!);
        if (!execution || plan.attrs.executionMode !== "non_git_in_place")
            throw new Error("In-place preparation requires its reserved non-Git execution.");
        await freezePlanPublicationPolicy(planName, execution.attemptId, policy);
        await sealPackagePublication(planName, execution.attemptId, "", "", true);
        return true;
    }
    const selection = currentPackageSelection();
    if (!selection) return false;
    const plan = await selectedPackage(planName);
    const attempt = plan.metadata.workflow?.attempt;
    if (!attempt) throw new Error("In-place publication requires a recorded execution attempt.");
    if (!projects.home.isOwner(selection.identity))
        await freezePlanPublicationPolicy(planName, attempt.attemptId, policy);
    await sealPackagePublication(planName, attempt.attemptId, "", "", true);
    return true;
}

/** Admitted Plan operations for a checkout host's publication workflow. */
export const checkoutPlanPublication = {
    withScope: withPlanPublication,
    withReviewedCandidate,
    readReference: readPlanPublicationReference,
    recoverRecordingPreparation: recoverPackageRecordingPreparation,
    prepareGeneratedArtifacts: preparePlanGeneratedArtifacts,
    restartValidation: restartPlanValidation,
    freezePolicy: freezePlanPublicationPolicy,
    seal: sealPackagePublication,
    assertOwner: assertPackagePublicationOwner,
    settle: settlePackagePublication,
    prepareInPlace: preparePlanInPlacePublication,
    settleInPlace: settlePackageInPlace,
} as const;
