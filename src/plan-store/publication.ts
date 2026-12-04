import { settleManagedPublication } from "@runwield/plans/managed-publication";
import { readPublishedDeliverySources } from "@runwield/plans/published-sources";
import { retainPublishedWorkRecordSource } from "@runwield/plans/published-recording-source";
import type { PublicationOwnerClaim } from "@runwield/plans/publication-copies";
import { currentPackageSelection } from "@runwield/plans/project-workflow-scope";
import type { PackagePublicationManifest } from "@runwield/plans/store";
import { decodePackageMarkdown } from "@runwield/plans/format";
import { projects } from "@runwield/projects";
import { managedPlanStoreActive, managedExecutionRoot } from "@runwield/plans/managed-project-connection";
import {
    freezeManagedPublicationPolicy,
    sealManagedPublication,
    assertManagedPublicationOwner,
    settleManagedInPlace,
    loadManagedWorkflowPlan,
} from "./managed.ts";
import { readManagedExecution } from "@runwield/plans/managed-plan-client";
import type { WorkRecordMnemotecaPort } from "../shared/work-records/mnemoteca-port.ts";
import { getDeliveryCopyPolicy, shouldAutoGenerateWorkRecordsOnPlanCompletion } from "../shared/settings.ts";
import { preparedPackageRecordCopy, settlePreparedPackageRecord } from "../shared/work-records/package-recording.ts";
/** Package input and settlement at the existing publication state-machine boundary. */

import { planPublicationRecovery } from "@runwield/plans/publication-recovery";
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
} from "@runwield/plans/package-storage";
import {
    selectedPackage,
    packageWorkflowLocks,
    updatePackageWorkflowMetadata,
} from "@runwield/plans/lifecycle-metadata";
import { assertPackageWorkflowInput, packageController } from "./workflows.ts";
import type { PublicationAttempt } from "@runwield/workflow/publication";
import {
    samePackagePublicationReference,
    type DeliveryCopy,
    type ExecutionPublicationPolicy,
} from "@runwield/plans/publication-copies";

/** Retain execution repository settings before sealing documents or preparing a Work Record. */
export async function freezePlanPublicationPolicy(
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

export async function sealPackagePublication(
    planName: string,
    attemptId: string,
    validatedCommit: string,
    targetBranch: string,
    preparation = false,
) {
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
                    const controller = await packageController(current);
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
            const controller = await packageController(current);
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
                const record = await preparedPackageRecordCopy(frozen.attemptId);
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
            await assertPackageWorkflowInput(planName, binding.input);
            const members = [];
            for (const member of family) {
                const fresh = await readPlanPackage(selection.identity, { planId: member.metadata.planId });
                if (fresh.kind !== "loaded") throw new Error(fresh.message);
                const input =
                    binding.input.inputs.find((ref) => ref.planId === fresh.metadata.planId) ||
                    (await capturePlanPackageInput(selection.identity, fresh.metadata.planId));
                members.push({ metadata: fresh.metadata, controller: await packageController(fresh), input });
            }
            const frozenPolicy = workflow?.publicationPolicy;
            if (projects.home.isOwner(selection.identity) && frozenPolicy?.attemptId !== attemptId)
                throw new Error("Execution publication settings must be frozen before sealing a home-owned Plan.");
            const policy =
                frozenPolicy?.attemptId === attemptId
                    ? frozenPolicy
                    : getDeliveryCopyPolicy(projects.home.storeLocation(selection.identity));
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
                          autoGenerateRecords:
                              frozenPolicy?.attemptId === attemptId
                                  ? frozenPolicy.autoGenerateRecords
                                  : shouldAutoGenerateWorkRecordsOnPlanCompletion(
                                        projects.home.storeLocation(selection.identity),
                                    ),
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
export async function settlePackagePublication(root: string, attempt: PublicationAttempt): Promise<void> {
    if (managedPlanStoreActive()) {
        if (!attempt.packageInput) throw new Error("Publication requires its frozen owner input.");
        return await settleManagedPublication(root, attempt.packageInput);
    }
    const selection = currentPackageSelection();
    if (
        !selection ||
        selection.planId !== attempt.planId ||
        !attempt.packageInput ||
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

export async function settlePackageInPlace(planName: string, mnemotecaPort: WorkRecordMnemotecaPort): Promise<void> {
    if (managedPlanStoreActive()) return await settleManagedInPlace(planName);
    const selected = await selectedPackage(planName);
    const attemptId = selected.metadata.workflow?.attempt?.attemptId;
    const completed = selected.metadata.workflow?.delivery;
    if (!attemptId && completed?.mode !== "non_git_in_place")
        throw new Error("In-place completion requires its bound execution attempt.");
    const source = attemptId ? await sealPackagePublication(planName, attemptId, "", "") : completed!.source;
    const plan = await selectedPackage(planName);
    const controller = await packageController(plan);
    if (controller.deliveryEvidence?.mode !== "non_git_in_place" || controller.executionMode !== "non_git_in_place")
        throw new Error("In-place completion requires explicit non-Git evidence.");
    const verifiedAt =
        completed?.source.attemptId === source.attemptId ? completed.verifiedAt : new Date().toISOString();
    if (!attemptId)
        await planPublicationRecovery.verifyRecordingDelivery(
            projects.home.storeLocation(currentPackageSelection()!.identity),
            source,
        );
    await settlePackageParent(
        await readPlanPackagePublication(currentPackageSelection()!.identity, source),
        verifiedAt,
    );
    if (attemptId)
        await updatePackageWorkflowMetadata(
            planName,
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
    const warning = await settlePreparedPackageRecord(
        projects.home.storeLocation(currentPackageSelection()!.identity),
        await readPlanPackagePublication(currentPackageSelection()!.identity, source),
        mnemotecaPort,
    );
    if (warning) throw new Error(warning);
    await retainPublishedWorkRecordSource(projects.home.storeLocation(currentPackageSelection()!.identity), {
        phase: "publication_verified",
        packageInput: source,
        planName,
        planId: plan.metadata.planId,
    });
}

/** Refuse an inapplicable package reference before publication can change Git. */
export async function assertPackagePublicationOwner(attempt: PublicationOwnerClaim): Promise<void> {
    if (!attempt.packageInput) return;
    if (managedPlanStoreActive()) return await assertManagedPublicationOwner(attempt);
    const selected = await selectedPackage(attempt.planName);
    const workflow = selected.metadata.workflow;
    const binding = workflow?.attempt;
    if (!samePackagePublicationReference(workflow?.publication, attempt.packageInput))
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
export async function recoverPackageRecordingPreparation(planName: string): Promise<boolean> {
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
    const controller = await packageController(plan);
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
export async function preparePlanInPlacePublication(planName: string): Promise<boolean> {
    if (managedPlanStoreActive()) {
        const root = managedExecutionRoot();
        const plan = await loadManagedWorkflowPlan(planName);
        const execution = await readManagedExecution(root, plan.attrs.planId!);
        if (!execution || plan.attrs.executionMode !== "non_git_in_place")
            throw new Error("In-place preparation requires its reserved non-Git execution.");
        await freezePlanPublicationPolicy(planName, execution.attemptId, {
            ...getDeliveryCopyPolicy(root),
            autoGenerateRecords: shouldAutoGenerateWorkRecordsOnPlanCompletion(root),
        });
        await sealPackagePublication(planName, execution.attemptId, "", "", true);
        return true;
    }
    if (!currentPackageSelection()) return false;
    const plan = await selectedPackage(planName);
    const attempt = plan.metadata.workflow?.attempt;
    if (!attempt) throw new Error("In-place publication requires a recorded execution attempt.");
    if (!projects.home.isOwner(currentPackageSelection()!.identity)) {
        const root = projects.home.storeLocation(currentPackageSelection()!.identity);
        await freezePlanPublicationPolicy(planName, attempt.attemptId, {
            ...getDeliveryCopyPolicy(root),
            autoGenerateRecords: shouldAutoGenerateWorkRecordsOnPlanCompletion(root),
        });
    }
    await sealPackagePublication(planName, attempt.attemptId, "", "", true);
    return true;
}

/** Settle recording through the same personal owner that retains the published Plan. */
export async function settlePlanPublicationRecording(
    root: string,
    attempt: PublicationAttempt,
    mnemotecaPort: WorkRecordMnemotecaPort,
): Promise<string | undefined> {
    if (!attempt.packageInput) return undefined;
    if (managedPlanStoreActive()) {
        await settleManagedPublication(root, attempt.packageInput);
        return undefined;
    }
    await retainPublishedWorkRecordSource(root, attempt);
    return await settlePreparedPackageRecord(
        root,
        await readPlanPackagePublicationForCheckout(root, attempt.packageInput),
        mnemotecaPort,
    );
}

/** The admitted Plan workflow supplies the local or managed attempt authority. */
export const selectedPublicationCopies = {
    freezePolicy: freezePlanPublicationPolicy,
    seal: sealPackagePublication,
    assertOwner: assertPackagePublicationOwner,
} as const;
