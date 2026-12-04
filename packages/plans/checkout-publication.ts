import { resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { assertExecutionPublicationPolicy } from "@runwield/plan-storage-format";
import { projects, type ProjectIdentity, type ProjectStoreIdentity } from "@runwield/projects";
import {
    findReusableCheckoutWorktree,
    readCheckoutWorktrees,
    readLegacyActiveCheckoutWorktree,
} from "@runwield/project-runtime/retained-worktrees";
import {
    getBranchHead,
    inspectEntryGit,
    isCommitAncestorOfBranch,
    resolveTargetBranchName,
} from "@runwield/project-runtime/retained-worktree-git";
import { isNonterminalWorktreeStatus, readWorktreeRegistryAtPath } from "@runwield/project-runtime/registry-inspection";
import { assertNoTrackedOrIndexedRuntimePaths, gitStatusPaths } from "@runwield/project-runtime/git-runtime-safety";
import { isRunWieldOwnedGitPath } from "@runwield/project-runtime/owned-paths";
import {
    candidateIdentity,
    diffTrees,
    isReviewedWorktreeTree,
    resolveWorktreeReviewBaseTree,
} from "@runwield/project-runtime/git-snapshot";
import {
    checkedProjectRuntimeLayout,
    ProjectRuntimeReadPendingError,
    withProjectRuntimeReadScope,
} from "@runwield/project-runtime/layout";
import type { PublicationAttempt } from "@runwield/workflow-publication-format";
import { checkoutPlanDocuments } from "./checkout-plan-documents.ts";
import type { WorktreeDeliveryEvidence } from "./document-format/document.ts";
import { updatePlanFrontMatter } from "./checkout-plan-writes.ts";
import { withOrderedTransitionResources, withPlanLock, type TransitionResource } from "./checkout-locks.ts";
import { buildPlanEventUpdates, type ManagedPublicationCandidateRequest } from "./lifecycle.ts";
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
import { readPublicationInput } from "./publication-input.ts";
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
    inspectPlanPackagePublications,
    type LoadedPlanPackage,
    type PackageAttemptReference,
    type PackageWorkflowEvidence,
} from "./package-storage.ts";
import {
    selectedPackage,
    commitPackageWorkflowMetadata,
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
                return (await currentPackageDelivery(identity, selected))?.source;
            });
        },
        () => undefined,
    );
}

async function currentPackageDelivery(identity: ProjectStoreIdentity, plan: LoadedPlanPackage) {
    const workflow = plan.metadata.workflow;
    const delivery = workflow?.delivery;
    if (
        plan.metadata.definition.status !== "verified" ||
        workflow?.attempt ||
        !delivery ||
        !samePackagePublicationReference(workflow?.publication, delivery.source)
    )
        return undefined;

    const controller = await projectPlanFiles.forOwner(identity).readController(plan);
    if (controller.verifiedAt !== delivery.verifiedAt) return undefined;
    if (delivery.mode === "non_git_in_place")
        return controller.deliveryEvidence?.mode === "non_git_in_place" ? delivery : undefined;

    const receipt = controller.publicationReceipt;
    return receipt?.validatedCommit === delivery.validatedCommit &&
        receipt.publishedCommit === delivery.publishedCommit &&
        receipt.targetBranch === delivery.targetBranch
        ? delivery
        : undefined;
}

interface ImmutablePublicationInput {
    reference: PackagePublicationReference;
    manifest: PackagePublicationManifest;
}

interface PublicationSourceRequest {
    validatedCommit: string;
    targetBranch: string;
}

type AttemptPublicationSource =
    | { kind: "settled"; final: ImmutablePublicationInput }
    | {
          kind: "active";
          binding: PackageAttemptReference;
          policy?: ExecutionPublicationPolicy;
          final?: ImmutablePublicationInput;
          exactFinal?: ImmutablePublicationInput;
          recording?: ImmutablePublicationInput;
      };

function assertPublicationBinding(manifest: PackagePublicationManifest, binding: PackageAttemptReference): void {
    if (
        binding.input.inputs.some((input) => !manifest.members.some((member) => isDeepStrictEqual(member.input, input)))
    )
        throw new Error("Retained publication input does not match this execution attempt.");
}

function assertMatchingPublicationOrigins(first: PackagePublicationManifest, next: PackagePublicationManifest): void {
    const familyInputs = ({ members }: PackagePublicationManifest) =>
        members.map(({ input }) => input).sort((left, right) => left.planId.localeCompare(right.planId));
    const recording = first.stage === "recording" ? first : next;
    const final = first.stage === "recording" ? next : first;
    const matchingPayload =
        first.stage === next.stage
            ? isDeepStrictEqual(first.copies, next.copies) &&
              isDeepStrictEqual(first.preparedRecord, next.preparedRecord) &&
              isDeepStrictEqual(first.recordingOutcome, next.recordingOutcome)
            : isDeepStrictEqual(final.copies, recording.copies) ||
              (final.workRecordCopies &&
                  final.preparedRecord &&
                  isDeepStrictEqual(final.copies, [...recording.copies, final.preparedRecord]));
    // A legacy direct final can predate the optional recording policy. Once present, decisions must agree.
    const matchingSetting = (left: boolean | undefined, right: boolean | undefined) =>
        left === right || (first.stage !== next.stage && (left === undefined || right === undefined));
    if (
        first.targetBranch !== next.targetBranch ||
        first.planCopies !== next.planCopies ||
        !matchingSetting(first.workRecordCopies, next.workRecordCopies) ||
        !matchingSetting(first.autoGenerateRecords, next.autoGenerateRecords) ||
        !isDeepStrictEqual(familyInputs(first), familyInputs(next)) ||
        !matchingPayload
    )
        throw new Error("Conflicting immutable publication inputs claim this execution attempt.");
}

/** Resolve immutable publication inputs while the owning Plan is locked. */
async function resolveAttemptPublicationSource(
    identity: ProjectStoreIdentity,
    plan: LoadedPlanPackage,
    attemptId: string,
    candidate?: PublicationSourceRequest,
): Promise<AttemptPublicationSource> {
    const { planId, workflow } = plan.metadata;
    const binding = workflow?.attempt;
    if (!binding && workflow?.delivery?.source.attemptId === attemptId) {
        const receipt = await currentPackageDelivery(identity, plan);
        if (!receipt) throw new Error("Retained publication does not match the verified delivery.");
        const reference = receipt.source;
        const manifest = await readPlanPackagePublication(identity, reference);
        if (
            manifest.planId !== planId ||
            manifest.stage ||
            manifest.validatedCommit !== receipt.validatedCommit ||
            manifest.targetBranch !== receipt.targetBranch
        )
            throw new Error("Retained publication does not match the verified delivery.");
        if (
            candidate &&
            (candidate.validatedCommit !== manifest.validatedCommit || candidate.targetBranch !== manifest.targetBranch)
        )
            throw new Error("Sealed publication does not match this candidate.");
        return { kind: "settled", final: { reference, manifest } };
    }
    if (
        !binding ||
        binding.attemptId !== attemptId ||
        binding.repositoryId !== identity.repositoryId ||
        binding.personalOwner !== identity.personalOwner.identity
    )
        throw new Error("Publication belongs to a different execution attempt.");

    const policy = workflow?.publicationPolicy?.attemptId === attemptId ? workflow.publicationPolicy : undefined;
    const inputs = new Map<string, ImmutablePublicationInput>();
    // Check acknowledged digests before considering any candidate discovered on disk.
    for (const [reference, stage] of [
        [workflow?.publication, undefined],
        [workflow?.recordingPreparation, "recording"],
    ] as const) {
        if (reference?.attemptId !== attemptId) continue;
        const manifest = await readPlanPackagePublication(identity, reference);
        if (manifest.planId !== planId || manifest.stage !== stage)
            throw new Error("Retained publication input does not match this execution attempt.");
        inputs.set(reference.inputId, { reference, manifest });
    }
    for await (const input of inspectPlanPackagePublications(identity, planId, attemptId)) {
        const acknowledged = inputs.get(input.reference.inputId);
        if (acknowledged && !samePackagePublicationReference(acknowledged.reference, input.reference))
            throw new Error("Retained publication input is missing or changed.");
        if (!acknowledged) inputs.set(input.reference.inputId, input);
    }

    let final: ImmutablePublicationInput | undefined;
    let exactFinal: ImmutablePublicationInput | undefined;
    let recording: ImmutablePublicationInput | undefined;
    for (const input of inputs.values()) {
        const { manifest } = input;
        assertPublicationBinding(manifest, binding);
        if (
            policy &&
            ((manifest.workRecordCopies !== undefined && manifest.workRecordCopies !== policy.workRecords) ||
                (manifest.autoGenerateRecords !== undefined &&
                    manifest.autoGenerateRecords !== policy.autoGenerateRecords))
        )
            throw new Error("Conflicting immutable publication inputs claim this execution attempt.");

        if (manifest.stage === "recording") {
            if (recording) throw new Error("Multiple recording inputs claim this attempt.");
            recording = input;
        } else {
            if (final) assertMatchingPublicationOrigins(final.manifest, manifest);
            final ??= input;
            if (manifest.validatedCommit === candidate?.validatedCommit) exactFinal = input;
        }
    }
    if (final && recording) assertMatchingPublicationOrigins(recording.manifest, final.manifest);
    const original = final ?? recording;
    if (original && candidate && original.manifest.targetBranch !== candidate.targetBranch) {
        if (final && exactFinal) throw new Error("Durable publication input does not match this attempt.");
        if (final) throw new Error("Sealed publication does not match this candidate.");
        throw new Error("Recording preparation belongs to another delivery attempt.");
    }
    return { kind: "active", binding, policy, final, exactFinal, recording };
}

/** Observe the exact candidate checkpoint in the attached execution checkout. */
async function observeReviewedCandidate(
    cwd: string,
    request: ManagedPublicationCandidateRequest,
): Promise<WorktreeDeliveryEvidence> {
    const owner = projects.checkout.inspect(cwd);
    if (
        owner.kind !== "existing" ||
        owner.identity.projectId !== request.projectId ||
        owner.identity.repositoryId !== request.repositoryId ||
        owner.identity.personalOwner.identity !== request.personalOwner
    )
        throw new Error("Publication candidate belongs to another execution owner.");
    const entry = (await readCheckoutWorktrees(cwd)).find(({ id }) => id === request.attemptId);
    if (
        !entry ||
        entry.planId !== request.planId ||
        !isNonterminalWorktreeStatus(entry.status) ||
        entry.status === "planning"
    )
        throw new Error("The reviewed execution has no matching worktree.");
    const targetBranch = await resolveTargetBranchName(cwd, request.targetBranch ?? entry.baseBranch);
    const targetHead = await getBranchHead(cwd, targetBranch);
    const git = await inspectEntryGit(cwd, entry);
    if (
        git.kind !== "attached" ||
        (git.dirty && (await gitStatusPaths(git.path)).some((path) => !isRunWieldOwnedGitPath(path)))
    )
        throw new Error("The reviewed candidate requires its attached, clean Git checkout.");
    await assertNoTrackedOrIndexedRuntimePaths(git.path);
    const key = `candidate:${request.generation}`;
    const checkpointReceipts = Object.entries(entry.checkpoints ?? {}).flatMap(([storedKey, receipt]) =>
        (storedKey === key || storedKey.startsWith(`${key}:`)) &&
        receipt.commit === git.headCommit &&
        receipt.tree === git.headTree &&
        receipt.targetCommit &&
        (receipt.targetBranch ?? entry.baseBranch) === targetBranch
            ? [{ ...receipt, targetCommit: receipt.targetCommit }]
            : [],
    );
    const receipts = [];
    for (const receipt of checkpointReceipts) {
        if (
            receipt.targetBranch ||
            receipt.targetCommit === targetHead ||
            (await isCommitAncestorOfBranch(cwd, receipt.targetCommit, targetBranch))
        )
            receipts.push(receipt);
    }
    const targetCommits = new Set(receipts.map(({ targetCommit }) => targetCommit));
    const targetCommit = targetCommits.has(targetHead)
        ? targetHead
        : targetCommits.size === 1
          ? [...targetCommits][0]
          : undefined;
    if (!targetCommit) throw new Error("Git does not match a reviewed candidate checkpoint for the authorized target.");
    if (request.reviewedIdentity) {
        const baseRef = targetBranch === entry.baseBranch ? entry.baseRef : undefined;
        const baseTree = await resolveWorktreeReviewBaseTree(git.path, targetBranch, baseRef, git.headCommit);
        const identify = async (tree: string) =>
            candidateIdentity(await diffTrees(git.path, baseTree, tree), entry.planName);
        if ((await identify(git.headTree)) !== request.reviewedIdentity) {
            let matched = false;
            for (const { before, inputTree, targetCommit: receiptTarget } of receipts) {
                if (
                    receiptTarget === targetCommit &&
                    inputTree &&
                    (await identify(inputTree)) === request.reviewedIdentity &&
                    (await isReviewedWorktreeTree(git.path, inputTree, git.headTree, before))
                ) {
                    matched = true;
                    break;
                }
            }
            if (!matched) throw new Error("The sealed Git candidate differs from the approved review.");
        }
    }
    return {
        version: 1,
        mode: "worktree_merge",
        executionCommit: git.headCommit,
        targetBranch,
        targetHeadBeforeMerge: targetCommit,
    };
}
/** Persist the trusted execution launcher's observation under the same lock as the Plan's retained inputs. */
async function stageReviewedCandidate(
    planId: string,
    attemptId: string,
    expectedRevision: string,
    evidence: WorktreeDeliveryEvidence,
): Promise<string> {
    const target = { planId };
    return await packageWorkflowLocks([target], async () => {
        const selection = currentPackageSelection();
        if (!selection || !projects.home.isOwner(selection.identity))
            throw new Error("Managed candidate staging requires its personal owner.");
        const plan = await selectedPackage(target);
        const original = await resolveAttemptPublicationSource(selection.identity, plan, attemptId, {
            validatedCommit: evidence.executionCommit,
            targetBranch: evidence.targetBranch,
        });
        const files = projectPlanFiles.forOwner(selection.identity);
        const controller = await files.readController(plan);
        if (
            original.kind !== "active" ||
            original.binding.executionMode === "non_git_in_place" ||
            plan.metadata.definition.status !== "reviewed" ||
            controller.validationPhase !== "delivery"
        )
            throw new Error("Managed candidate staging requires its active reviewed Git attempt.");
        const retained = original.final ?? original.recording;
        if (!original.exactFinal && retained && retained.manifest.validatedCommit !== evidence.executionCommit) {
            const review = controller.validationCheckpoint;
            if (review?.attemptId !== attemptId || review.nextPhase !== "delivery" || !review.candidateIdentity)
                throw new Error("A changed candidate requires its own reviewed validation checkpoint.");
        }
        await files.assertReviewInput(target, selection, original.binding.input);
        if (isDeepStrictEqual(controller.deliveryEvidence, evidence)) return expectedRevision;
        return await commitPackageWorkflowMetadata(target, { deliveryEvidence: evidence }, expectedRevision);
    });
}

function withPackagePublicationPolicy(
    workflow: PackageWorkflowEvidence | undefined,
    attemptId: string,
    policy: ExecutionPublicationPolicy,
): PackageWorkflowEvidence {
    assertExecutionPublicationPolicy(policy);
    return { ...workflow, publicationPolicy: { ...policy, attemptId } };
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
        const source = await resolveAttemptPublicationSource(selection.identity, plan, attemptId);
        if (source.kind === "settled" || source.final || source.recording || source.policy) return;
        await updatePackageWorkflowMetadata(
            { planId: plan.metadata.planId },
            {},
            undefined,
            withPackagePublicationPolicy(plan.metadata.workflow, attemptId, policy),
        );
    });
}

async function sealPackagePublication(
    planName: string,
    attemptId: string,
    validatedCommit: string,
    targetBranch: string,
    preparation = false,
    legacyPolicy?: ExecutionPublicationPolicy,
    publicationPolicy?: ExecutionPublicationPolicy,
): Promise<PackagePublicationReference> {
    if (managedPlanStoreActive())
        return await sealManagedPublication(
            planName,
            attemptId,
            validatedCommit,
            targetBranch,
            preparation,
            publicationPolicy,
        );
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
            const target = { planId: plan.metadata.planId };
            const current = await selectedPackage(target);
            let workflow = current.metadata.workflow;
            const original = await resolveAttemptPublicationSource(selection.identity, current, attemptId, {
                validatedCommit,
                targetBranch,
            });
            if (original.kind === "settled") return original.final.reference;
            const { binding, exactFinal, final, recording } = original;
            if (exactFinal && samePackagePublicationReference(workflow?.publication, exactFinal.reference))
                return exactFinal.reference;

            const files = projectPlanFiles.forOwner(selection.identity);
            const controller = await files.readController(current);
            const delivery = controller.deliveryEvidence;
            const retained = final ?? recording;
            const changedCandidate = !exactFinal && retained && retained.manifest.validatedCommit !== validatedCommit;
            const exactRecording = recording?.manifest.validatedCommit === validatedCommit;
            const needsManagedGitProof =
                projects.home.isOwner(selection.identity) &&
                binding.executionMode !== "non_git_in_place" &&
                !exactFinal &&
                !exactRecording;
            const matchesReviewedCandidate =
                delivery?.mode === "worktree_merge" &&
                delivery.executionCommit === validatedCommit &&
                delivery.targetBranch === targetBranch;
            if (
                current.metadata.definition.status !== "reviewed" ||
                controller.validationPhase !== "delivery" ||
                ((changedCandidate || needsManagedGitProof || delivery?.mode === "worktree_merge") &&
                    !matchesReviewedCandidate)
            )
                throw new Error(
                    changedCandidate
                        ? "The changed candidate requires validation and review."
                        : "Package publication requires this attempt's validation and review evidence.",
                );

            if (final) {
                // A final input has already decided recording. Preserve its payload if review advanced the commit.
                const publication =
                    exactFinal?.reference ??
                    (await retainPlanPackagePublication(selection.identity, { ...final.manifest, validatedCommit }));
                await updatePackageWorkflowMetadata(target, {}, undefined, { ...workflow, publication });
                return publication;
            }
            if (recording) {
                const { reference, manifest: frozen } = recording;
                if (preparation) {
                    if (!samePackagePublicationReference(workflow?.recordingPreparation, reference))
                        await updatePackageWorkflowMetadata(target, {}, undefined, {
                            ...workflow,
                            recordingPreparation: reference,
                        });
                    return reference;
                }
                const prepared = await workRecordFiles.forOwner(selection.identity).readPreparation(frozen.attemptId);
                if (prepared?.sections !== undefined) normalizeRecorderOutput(prepared.sections);
                const record = prepared?.record;
                const recordingOwnerId =
                    frozen.members.find(({ input }) => input.planId === frozen.planId)?.metadata.parentPlanId ||
                    frozen.planId;
                const recordingOwner = await readPlanPackage(selection.identity, { planId: recordingOwnerId });
                if (recordingOwner.kind !== "loaded") throw new Error(recordingOwner.message);
                const publication = await retainPlanPackagePublication(selection.identity, {
                    ...frozen,
                    stage: undefined,
                    validatedCommit,
                    preparedRecord: record,
                    recordingOutcome: recordingOwner.metadata.workflow?.workRecord,
                    copies: [
                        ...frozen.copies,
                        ...(record &&
                        frozen.workRecordCopies &&
                        targetBranch &&
                        !frozen.copies.some((copy) => isDeepStrictEqual(copy, record))
                            ? [record]
                            : []),
                    ],
                });
                await updatePackageWorkflowMetadata(target, {}, undefined, {
                    ...workflow,
                    recordingPreparation: reference,
                    publication,
                });
                return publication;
            }
            await files.assertReviewInput(target, selection, binding.input);
            if (publicationPolicy && !original.policy)
                workflow = withPackagePublicationPolicy(workflow, attemptId, publicationPolicy);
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
                ...(preparation ? { stage: "recording" as const } : {}),
                ...(preparation || frozenPolicy?.attemptId === attemptId
                    ? { workRecordCopies: policy.workRecords, autoGenerateRecords: policy.autoGenerateRecords }
                    : {}),
                members,
                copies,
            });
            await updatePackageWorkflowMetadata(target, {}, undefined, {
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
            validationCheckpoint: null,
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
    const source = await resolveAttemptPublicationSource(selection.identity, plan, binding.attemptId);
    if (source.kind !== "active" || (!source.recording && !source.final)) return false;
    const controller = await projectPlanFiles.forOwner(selection.identity).readController(plan);
    // A changed implementation returns to CI and review while retaining the original Plan input.
    if (plan.metadata.definition.status !== "reviewed" || controller.validationPhase !== "delivery") return false;
    const reference = source.recording?.reference;
    if (
        !source.final &&
        reference &&
        !samePackagePublicationReference(plan.metadata.workflow?.recordingPreparation, reference)
    )
        await updatePackageWorkflowMetadata({ planId: plan.metadata.planId }, {}, undefined, {
            recordingPreparation: reference,
        });
    return true;
}

/** Prepare the original recording input. A finished seal already owns recording decisions. */
async function preparePlanPublicationRecording(
    planName: string,
    attemptId: string,
    validatedCommit: string,
    targetBranch: string,
    policy: ExecutionPublicationPolicy,
): Promise<boolean> {
    const reference = await sealPackagePublication(
        planName,
        attemptId,
        validatedCommit,
        targetBranch,
        true,
        undefined,
        policy,
    );
    const manifest = managedPlanStoreActive()
        ? await readPublicationInput(managedExecutionRoot(), reference)
        : await readPlanPackagePublication(currentPackageSelection()!.identity, reference);
    return manifest.stage === "recording";
}

/** Seal the final publication after consulting any original durable input. */
async function sealPlanPublicationWithPolicy(
    planName: string,
    attemptId: string,
    validatedCommit: string,
    targetBranch: string,
    policy: ExecutionPublicationPolicy,
): Promise<PackagePublicationReference> {
    return await sealPackagePublication(planName, attemptId, validatedCommit, targetBranch, false, undefined, policy);
}

/** Reserve recording evidence for an in-place completion without exposing its attempt metadata. */
async function preparePlanInPlacePublication(
    planName: string,
    policy: ExecutionPublicationPolicy,
): Promise<{ recordingPending: boolean } | undefined> {
    if (managedPlanStoreActive()) {
        const root = managedExecutionRoot();
        const plan = await loadPackageWorkflowPlan(planName);
        if (plan.attrs.executionMode !== "non_git_in_place")
            throw new Error("In-place preparation requires its reserved non-Git execution.");
        const execution = await readManagedExecution(root, plan.attrs.planId!);
        if (execution)
            return {
                recordingPending: await preparePlanPublicationRecording(planName, execution.attemptId, "", "", policy),
            };
        const reference = await readManagedPublicationReference(root, planName, plan.attrs.planId);
        if (!reference) throw new Error("In-place publication requires a recorded execution attempt.");
        const manifest = await readPublicationInput(root, reference);
        if (manifest.stage || manifest.targetBranch || manifest.validatedCommit)
            throw new Error("Retained publication does not match the verified in-place delivery.");
        return { recordingPending: false };
    }
    const selection = currentPackageSelection();
    if (!selection) return undefined;
    const plan = await selectedPackage(planName);
    const attemptId = plan.metadata.workflow?.attempt?.attemptId ?? plan.metadata.workflow?.delivery?.source.attemptId;
    if (!attemptId) throw new Error("In-place publication requires a recorded execution attempt.");
    return { recordingPending: await preparePlanPublicationRecording(planName, attemptId, "", "", policy) };
}

/** Admitted Plan operations for a checkout host's publication workflow. */
export const checkoutPlanPublication = {
    withScope: withPlanPublication,
    withReviewedCandidate,
    readReference: readPlanPublicationReference,
    recoverRecordingPreparation: recoverPackageRecordingPreparation,
    prepareGeneratedArtifacts: preparePlanGeneratedArtifacts,
    restartValidation: restartPlanValidation,
    observeReviewedCandidate,
    stageReviewedCandidate,
    freezePolicy: freezePlanPublicationPolicy,
    seal: sealPackagePublication,
    sealWithPolicy: sealPlanPublicationWithPolicy,
    assertOwner: assertPackagePublicationOwner,
    settle: settlePackagePublication,
    prepareRecording: preparePlanPublicationRecording,
    prepareInPlace: preparePlanInPlacePublication,
    settleInPlace: settlePackageInPlace,
} as const;
