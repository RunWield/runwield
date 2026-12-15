import { mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { enterProjectRuntime } from "@runwield/project-runtime/layout";
import { inspectLocalBranch, inspectTargetCommits } from "@runwield/project-runtime/publication-git";
import { readPublicationRegistryEntry, withWorktreeRegistryLock } from "@runwield/project-runtime/publication-registry";
import { executionWorktreePathExists, recoverRecordedCheckout } from "@runwield/project-runtime/retained-worktrees";
import { inspectEntryGit, listGitWorktreeLocations } from "@runwield/project-runtime/retained-worktree-git";
import type { WorktreeRegistryEntry } from "@runwield/project-runtime/registry-inspection";
import { projects, type ProjectIdentity, type ProjectStoreIdentity } from "@runwield/projects";
import { openNativeFileLock } from "@runwield/resources/fs";
import { canonicalPlanStatus, parsePlanFrontMatter } from "./format.ts";
import { LEGACY_PLAN_VALIDATION_DOCUMENT, packageResourceRoles } from "./package-data.ts";
import { packageFileDigest, stageRetainedPlanInput, type PackageInputReference } from "./file-snapshots.ts";
import { isPlanId } from "@runwield/plan-storage-format";
import {
    hasApplicablePublicationReceipt,
    isPublicationAttemptCleanupComplete,
    isPublicationCleanupPending,
} from "@runwield/workflow-publication-format";
import { readControllerRecordAtPath } from "./checkout-controller.ts";
import { withCheckoutPlanLock } from "./checkout-locks.ts";
import { readExecutionBaselinePlan } from "./execution-git-snapshot.ts";
import {
    readPlanImportEvidence,
    readPlanPackage,
    readPlanPackageControllerState,
    storePackageControllerGeneration,
    updatePlanPackageMetadata,
    withPlanPackageLocks,
    type LoadedPlanPackage,
} from "./package-storage.ts";

async function readImportedExecution(identity: ProjectIdentity, selected: LoadedPlanPackage, includeSettled = false) {
    const { planId, references, workflow } = selected.metadata;
    const reference = references.legacyImport;
    if (!reference || (!includeSettled && workflow?.legacySettlement)) return;
    if (!isPlanId(planId)) throw new Error("Imported execution Plan identity changed.");
    const evidence = await readPlanImportEvidence(identity, reference, planId);
    if (evidence.repositoryId && evidence.repositoryId !== identity.repositoryId)
        throw new Error("Imported execution belongs to another repository.");
    const unfinished = evidence.attempts.filter(({ status }) => !["validated", "abandoned"].includes(status));
    if (unfinished.length > 1)
        throw new Error("Imported execution ownership is ambiguous; preserve all attempts for recovery.");
    const prior = unfinished[0] ?? evidence.attempts.at(-1);
    if (prior && prior.planId !== planId) throw new Error("Imported execution Plan identity changed.");
    if (workflow?.legacyContinuation?.attemptId !== undefined && workflow.legacyContinuation.attemptId !== prior?.id)
        throw new Error("Imported execution binding no longer matches the recorded attempt.");
    return { reference, prior, evidence, unfinished: unfinished.length !== 0 };
}

type OriginalWorktreeIdentity = Pick<
    WorktreeRegistryEntry,
    | "id"
    | "planId"
    | "planName"
    | "path"
    | "branch"
    | "baseBranch"
    | "baseCommit"
    | "baseRef"
    | "baseTree"
    | "checkoutId"
    | "checkoutReattachments"
>;

function provesCheckoutReattachment(prior: WorktreeRegistryEntry, live: OriginalWorktreeIdentity) {
    const previous = prior.checkoutReattachments ?? [];
    const current = live.checkoutReattachments ?? [];
    if (!Array.isArray(previous) || !Array.isArray(current) || current.length <= previous.length) return false;
    for (const [index, link] of previous.entries()) {
        if (link.fromCheckoutId !== current[index].fromCheckoutId || link.toCheckoutId !== current[index].toCheckoutId)
            return false;
    }
    let id = prior.checkoutId ?? null;
    for (const link of current.slice(previous.length)) {
        if (link.fromCheckoutId !== id || !link.toCheckoutId) return false;
        id = link.toCheckoutId;
    }
    return id === live.checkoutId;
}

export function assertOriginalWorktree(prior: WorktreeRegistryEntry, live: OriginalWorktreeIdentity | null) {
    if (
        live &&
        (live.id !== prior.id ||
            live.planId !== prior.planId ||
            live.planName !== prior.planName ||
            live.path !== prior.path ||
            live.branch !== prior.branch ||
            live.baseBranch !== prior.baseBranch ||
            live.baseCommit !== prior.baseCommit ||
            live.baseRef !== prior.baseRef ||
            (prior.baseTree && live.baseTree !== prior.baseTree) ||
            (live.checkoutId !== prior.checkoutId && !provesCheckoutReattachment(prior, live)))
    )
        throw new Error("Imported execution owner changed; preserve the original attempt for recovery.");
}

async function currentPackage(identity: ProjectIdentity, planId: string) {
    const current = await readPlanPackage(identity, { planId });
    if (current.kind !== "loaded") throw new Error(current.message);
    return current;
}

async function checkOriginalExecution(identity: ProjectIdentity, prior: WorktreeRegistryEntry) {
    const current = await readPublicationRegistryEntry(identity.checkoutRoot, prior.id);
    assertOriginalWorktree(prior, current);
    return current;
}

/** Transfer the current controller once, while the original controller and attempt cannot advance. */
export async function admitImportedPlanExecution(identity: ProjectIdentity, selected: LoadedPlanPackage) {
    const imported = await readImportedExecution(identity, selected);
    if (!imported) return selected.metadata.revision;
    const { reference, prior, evidence, unfinished } = imported;
    const { planId, name } = selected.metadata;
    // Current imports save the controller with the Plan. Older imports may still need a transfer.
    if (
        !prior &&
        (!evidence.repositoryId ||
            (selected.metadata.workflow?.legacyContinuation?.importRecordId === reference.recordId &&
                selected.metadata.workflow.controller))
    )
        return selected.metadata.revision;
    if (selected.metadata.workflow?.legacyContinuation?.controllerTransferred && !unfinished)
        return selected.metadata.revision;
    const runtime = await enterProjectRuntime(identity.checkoutRoot);
    const originalName = prior?.planName ?? evidence.controller?.planName ?? name;
    return await withPlanPackageLocks(identity, [planId], () =>
        withCheckoutPlanLock(runtime, originalName, () =>
            withWorktreeRegistryLock(identity.checkoutRoot, async () => {
                const current = await currentPackage(identity, planId);
                if (current.metadata.name !== name || current.metadata.revision !== selected.metadata.revision)
                    throw new Error("Package selection changed; reload the saved Plan.");
                if (prior && unfinished) {
                    const attempt = await checkOriginalExecution(identity, prior);
                    if (!attempt)
                        throw new Error("Original execution attempt is unavailable; no replacement was started.");
                    // A proved publication can still need cleanup after its checkout was removed.
                    const cleanupWithoutCheckout =
                        isPublicationCleanupPending(attempt.publication) &&
                        !(await executionWorktreePathExists(attempt.path));
                    if (attempt.status !== "abandoned" && !cleanupWithoutCheckout) {
                        const git = await inspectEntryGit(identity.checkoutRoot, attempt);
                        if (git.kind !== "attached" || attempt.reattachment)
                            throw new Error(
                                `Original execution code is unavailable: ${git.kind === "unattached" ? git.reason : git.kind === "attached" ? "reattachment is incomplete" : git.kind}. Use Plan Recovery to continue the recorded attempt.`,
                            );
                    }
                }
                if (current.metadata.workflow?.legacyContinuation?.controllerTransferred)
                    return current.metadata.revision;

                const legacyId = evidence.controller?.planId ?? planId;
                const key = evidence.controller && !evidence.controller.planId ? `name:${originalName}` : legacyId;
                const path = join(runtime.primary.controllerPlansDir, `${encodeURIComponent(key)}.json`);
                await mkdir(dirname(path), { recursive: true });
                const lock = openNativeFileLock(`${path}.lock`);
                try {
                    await lock.lock(true);
                    const record = await readControllerRecordAtPath(runtime.primary.controllerPlansDir, {
                        planId: key === legacyId ? legacyId : undefined,
                        planName: originalName,
                    });
                    if (
                        record &&
                        (record.planId !== (key === legacyId ? planId : undefined) || record.planName !== originalName)
                    )
                        throw new Error("Original execution controller belongs to a different Plan.");
                    if (!record && evidence.controller)
                        throw new Error(
                            "Original execution controller is unavailable; retained import bytes cannot replace it.",
                        );
                    const checkpoint = record?.state.validationCheckpoint;
                    if (checkpoint && checkpoint.attemptId !== prior?.id)
                        throw new Error("Imported validation checkpoint belongs to another attempt.");
                    const generation = await storePackageControllerGeneration(identity, planId, record?.state ?? {});
                    const result = await updatePlanPackageMetadata(identity, planId, current.metadata.revision, {
                        controller: generation.controller,
                        ...(checkpoint && {
                            definition: {
                                ...current.metadata.definition,
                                status:
                                    canonicalPlanStatus(checkpoint.expectedStatus) ??
                                    current.metadata.definition.status,
                            },
                        }),
                        workflow: {
                            ...current.metadata.workflow,
                            controller: generation.reference,
                            legacyContinuation: {
                                importRecordId: reference.recordId,
                                attemptId: unfinished ? prior?.id : undefined,
                                controllerTransferred: true,
                            },
                        },
                    });
                    return result.revision;
                } finally {
                    lock.close();
                }
            }),
        ),
    );
}

/** Read the immutable identity and check it against the execution owner's current registry. */
export async function readImportedAttempt(identity: ProjectIdentity, selected: LoadedPlanPackage) {
    const imported = await readImportedExecution(identity, selected);
    if (!imported?.prior || !imported.unfinished) return null;
    if (imported.evidence.repositoryId !== identity.repositoryId)
        throw new Error("The imported attempt has no matching execution repository.");
    return await checkOriginalExecution(identity, imported.prior);
}

export type ImportedValidationInput = { kind: "other" } | { kind: "missing" } | { kind: "frozen"; markdown: string };

/** Read Git input bound to the original attempt, never the documents captured by import. */
export async function readImportedExecutionPlan(
    identity: ProjectIdentity,
    selected: LoadedPlanPackage,
): Promise<ImportedValidationInput> {
    const imported = await readImportedExecution(identity, selected);
    if (!imported?.unfinished || !imported.prior) return { kind: "other" };
    const prior = imported.prior;
    const baseline = prior.executionBaselineTree;
    if (!baseline) return { kind: "missing" };
    const live = await checkOriginalExecution(identity, prior);
    if (!live || live.executionBaselineTree !== baseline || live.reattachment) return { kind: "missing" };
    const checkout = await inspectEntryGit(identity.checkoutRoot, live);
    // Older recovery can use the worktree creation tree as its code baseline.
    // The creation tree does not establish which Plan reached the Engineer.
    if (checkout.kind !== "attached" || baseline === checkout.baseTree) return { kind: "missing" };
    const markdown = await readExecutionBaselinePlan(checkout.path, baseline, prior.planName, selected.metadata.planId);
    return markdown === undefined ? { kind: "missing" } : { kind: "frozen", markdown };
}

/** Check the original owner without reserving a new package execution. */
export async function ownsImportedPublication(
    identity: ProjectStoreIdentity,
    selected: LoadedPlanPackage,
    attemptId: string,
): Promise<boolean> {
    const workflow = selected.metadata.workflow;
    if (
        projects.home.isOwner(identity) ||
        workflow?.attempt ||
        workflow?.legacySettlement ||
        !workflow?.legacyContinuation?.controllerTransferred ||
        workflow.legacyContinuation.attemptId !== attemptId
    )
        return false;
    await assertImportedPublicationAttempt(identity, selected, attemptId, true);
    return true;
}

/** Keep only the approved legacy document and its package verification pointer. */
export async function retainImportedPublicationInput(
    identity: ProjectIdentity,
    selected: LoadedPlanPackage,
): Promise<PackageInputReference> {
    const input = await readImportedExecutionPlan(identity, selected);
    if (input.kind !== "frozen") throw new Error("The original attempt's approved Plan input is unavailable.");
    const { body } = parsePlanFrontMatter(input.markdown);
    const documents = (["context.md", "validation.md"] as const).map((name) => {
        const bytes = new TextEncoder().encode(name === "context.md" ? body : LEGACY_PLAN_VALIDATION_DOCUMENT);
        return { name, role: packageResourceRoles[name], bytes, hash: packageFileDigest(bytes) };
    });
    const staged = await stageRetainedPlanInput(identity, {
        planId: selected.metadata.planId,
        metadataRevision: selected.metadata.revision,
        documents,
    });
    return await staged.commit();
}

/** Check the exact imported attempt before any publication cleanup effects. */
export async function assertImportedPublicationAttempt(
    identity: ProjectIdentity,
    selected: LoadedPlanPackage,
    attemptId: string,
    registered: boolean,
) {
    const imported = await readImportedExecution(identity, selected, true);
    const settlement = selected.metadata.workflow?.legacySettlement;
    if (
        imported?.evidence.repositoryId !== identity.repositoryId ||
        imported.prior?.id !== attemptId ||
        selected.metadata.workflow?.attempt ||
        (settlement && (settlement.outcome !== "published" || settlement.attemptId !== attemptId)) ||
        (registered ? !(await checkOriginalExecution(identity, imported.prior)) : !settlement)
    )
        throw new Error("Publication cleanup does not match the recorded attempt for this saved Plan.");
}

/** Settle only proved publication or an explicit abandonment; never write a document. */
export async function settleImportedPlanExecution(identity: ProjectIdentity, planId: string) {
    const selected = await currentPackage(identity, planId);
    const { references, workflow, revision } = selected.metadata;
    if (!references.legacyImport || workflow?.legacySettlement || workflow?.attempt) return revision;
    return await withPlanPackageLocks(identity, [planId], () =>
        withWorktreeRegistryLock(identity.checkoutRoot, async () => {
            const current = await currentPackage(identity, planId);
            const imported = await readImportedExecution(identity, current);
            if (!imported?.prior || current.metadata.workflow?.attempt) return current.metadata.revision;
            const { prior, reference, evidence } = imported;
            const entry = await checkOriginalExecution(identity, prior);
            const publication = entry?.publication;
            if (publication && !isPublicationAttemptCleanupComplete(publication)) return current.metadata.revision;
            const abandoned = entry?.status === "abandoned";
            let targetBranch: string | undefined;
            let commit: string | undefined;
            if (!abandoned) {
                if (evidence.repositoryId !== identity.repositoryId || (entry && entry.status !== "validated"))
                    return current.metadata.revision;
                let receipt;
                if (publication) {
                    if (
                        publication.attemptId !== prior.id ||
                        publication.planId !== planId ||
                        publication.planName !== prior.planName ||
                        publication.executionBranch !== prior.branch ||
                        publication.executionCwd !== prior.path
                    )
                        return current.metadata.revision;
                    receipt = publication;
                } else {
                    // Containment alone cannot bind a controller claim to the original attempt.
                    const state = await readPlanPackageControllerState(identity, current.metadata);
                    if (
                        state.publicationObservation?.attemptId !== prior.id ||
                        !hasApplicablePublicationReceipt({
                            ...current.metadata.definition,
                            publicationReceipt: state.publicationReceipt,
                            deliveryEvidence: state.deliveryEvidence,
                        })
                    )
                        return current.metadata.revision;
                    receipt = state.publicationReceipt;
                }
                if (!receipt?.publishedCommit) return current.metadata.revision;
                targetBranch = receipt.targetBranch;
                commit = receipt.validatedCommit;
                const proof = await inspectTargetCommits(identity.checkoutRoot, targetBranch, [
                    ...new Set([commit, receipt.publishedCommit]),
                ]);
                if (proof.kind !== "contained") return current.metadata.revision;
            }
            const result = await updatePlanPackageMetadata(identity, planId, current.metadata.revision, {
                ...(!abandoned && { definition: { ...current.metadata.definition, status: "verified" } }),
                workflow: {
                    ...current.metadata.workflow,
                    legacySettlement: {
                        outcome: abandoned ? "abandoned" : "published",
                        attemptId: prior.id,
                        importRecordId: reference.recordId,
                        settledAt: new Date().toISOString(),
                        ...(!abandoned && { targetBranch, commit }),
                    },
                },
            });
            return result.revision;
        }),
    );
}

/** Deliberate archive recovery can abandon a lost checkout without consulting Plan prose. */
export async function abandonLostImportedExecution(identity: ProjectIdentity, plan: string): Promise<boolean> {
    const byId = isPlanId(plan) ? await readPlanPackage(identity, { planId: plan }) : undefined;
    const selected = byId?.kind === "loaded" ? byId : await readPlanPackage(identity, { name: plan });
    if (selected.kind === "missing") return false;
    if (selected.kind !== "loaded") throw new Error(selected.message);
    const { planId } = selected.metadata;
    return await withPlanPackageLocks(identity, [planId], () =>
        withWorktreeRegistryLock(identity.checkoutRoot, async () => {
            const current = await currentPackage(identity, planId);
            if (current.metadata.workflow?.attempt) return false;
            const imported = await readImportedExecution(identity, current);
            if (!imported?.prior || !imported.unfinished || imported.evidence.repositoryId !== identity.repositoryId)
                return false;
            const { prior, reference } = imported;
            const recorded = (await checkOriginalExecution(identity, prior)) ?? prior;
            if (
                recorded.publication ||
                recorded.reattachment ||
                recorded.replacement ||
                (await executionWorktreePathExists(recorded.path))
            )
                return false;
            const [branch, checkouts] = await Promise.all([
                inspectLocalBranch(identity.checkoutRoot, prior.branch),
                listGitWorktreeLocations(identity.checkoutRoot),
            ]);
            if (
                branch.kind !== "absent" ||
                !checkouts.length ||
                checkouts.some(({ path, branch }) => path === prior.path || branch === prior.branch)
            )
                return false;
            await updatePlanPackageMetadata(identity, planId, current.metadata.revision, {
                workflow: {
                    ...current.metadata.workflow,
                    legacySettlement: {
                        outcome: "abandoned",
                        attemptId: prior.id,
                        importRecordId: reference.recordId,
                        settledAt: new Date().toISOString(),
                    },
                },
            });
            return true;
        }),
    );
}

/** Enter a deliberate recovery action while the original execution directory is missing. */
export async function withMissingImportedExecutionRecovery(
    identity: ProjectIdentity,
    selected: LoadedPlanPackage,
    confirm: (attempt: WorktreeRegistryEntry) => Promise<boolean>,
): Promise<boolean> {
    const attempt = await readImportedAttempt(identity, selected);
    if (!attempt) throw new Error("The original imported attempt is unavailable; no checkout was created.");
    if (!attempt.reattachment && (await executionWorktreePathExists(attempt.path))) return false;
    if (!(await confirm(attempt))) return false;
    const { planId } = selected.metadata;
    return await withPlanPackageLocks(identity, [planId], () =>
        withWorktreeRegistryLock(identity.checkoutRoot, async () => {
            const current = await currentPackage(identity, planId);
            const live = await readImportedAttempt(identity, current);
            if (!live || live.id !== attempt.id || current.metadata.workflow?.attempt)
                throw new Error("The recorded imported attempt changed before reattachment.");
            assertOriginalWorktree(attempt, live);
            await recoverRecordedCheckout(identity, live);
            return true;
        }),
    );
}
