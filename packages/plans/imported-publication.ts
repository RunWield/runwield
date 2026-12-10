import { join } from "node:path";
import { readPublicationRegistryEntry, withWorktreeRegistryLock } from "@runwield/project-runtime/publication-registry";
import { executionWorktreePathExists, readCheckoutWorktree } from "@runwield/project-runtime/retained-worktrees";
import type { WorktreeRegistryEntry } from "@runwield/project-runtime/registry-inspection";
import type { ProjectIdentity } from "@runwield/projects";
import { isPlanId } from "@runwield/plan-storage-format";
import { isPublicationAttemptCleanupComplete } from "@runwield/workflow-publication-format";
import { canonicalizeStoredPlanName, PLANS_DIR_NAME, type PlanTextLoaded } from "./format.ts";
import { pickControllerState } from "./controller-state.ts";
import {
    readPlanImportEvidence,
    readPlanPackage,
    savePlanPackageDocument,
    updatePlanPackageMetadata,
    withPlanPackageLocks,
    writePackageControllerEvidence,
    type LoadedPlanPackage,
} from "./package-storage.ts";
import { verifyRecordedPublication } from "./recorded-publication.ts";
import { projectRetainedExecutionPlan, RetainedExecutionUnavailableError } from "./retained-execution.ts";
import { withRetainedCheckoutSource } from "./retained-checkout.ts";
import { assertControllerDocumentAvailable, inspectControllerDocumentWorktrees } from "./workflow-controller.ts";

export type ImportedSettlementDocument = Pick<PlanTextLoaded, "attrs" | "markdown" | "body">;

export interface ImportedPlanRecovery {
    /** Name of the document owned by the imported attempt. */
    readonly planName: string;
    /** Check that any current registry entry still identifies the imported attempt. */
    checkOriginalWorktree(): Promise<void>;
    /** Require the original attached checkout before continuing its workflow. */
    assertOriginalDocumentAvailable(): Promise<void>;
    /** Run through the retained checkout and exact original document. */
    withOriginalCheckout<T>(run: () => Promise<T>): Promise<T>;
    /** Settle the canonical package and return its revision, or false while evidence remains open. */
    settle(plan: ImportedSettlementDocument | null): Promise<number | false>;
}

async function readImportedRecovery(
    identity: ProjectIdentity,
    selected: LoadedPlanPackage,
    purpose: "continue" | "missing_checkout",
) {
    const reference = selected.metadata.references.legacyImport;
    if (!reference || selected.metadata.workflow?.legacySettlement) return;
    const planId = selected.metadata.planId;
    if (!isPlanId(planId)) throw new Error("Imported execution Plan identity changed.");
    const retained = await readPlanImportEvidence(identity, reference, planId);
    if (!retained.attempts.length && purpose === "continue") return;
    if (retained.repositoryId !== identity.repositoryId)
        throw new Error("Imported execution belongs to another repository.");
    const unfinished = retained.attempts.filter((entry) => !["validated", "abandoned"].includes(entry.status));
    if (purpose === "missing_checkout" && unfinished.length !== 1) return;
    if (unfinished.length > 1)
        throw new Error("Imported execution ownership is ambiguous; preserve all attempts for recovery.");
    const prior = unfinished[0] || retained.attempts.at(-1)!;
    if (prior.planId !== selected.metadata.planId) throw new Error("Imported execution Plan identity changed.");
    return { reference, prior };
}

type OriginalWorktreeIdentity = Pick<
    WorktreeRegistryEntry,
    "id" | "planId" | "planName" | "path" | "branch" | "baseBranch" | "baseCommit"
>;

export function assertOriginalWorktree(prior: WorktreeRegistryEntry, live: OriginalWorktreeIdentity | null) {
    if (
        live &&
        (live.id !== prior.id ||
            live.planId !== prior.planId ||
            live.planName !== prior.planName ||
            live.path !== prior.path ||
            live.branch !== prior.branch ||
            live.baseBranch !== prior.baseBranch ||
            live.baseCommit !== prior.baseCommit)
    )
        throw new Error("Imported execution owner changed; preserve the original attempt for recovery.");
}

async function readOriginalWorktree(identity: ProjectIdentity, prior: WorktreeRegistryEntry) {
    const live = await readCheckoutWorktree(identity.checkoutRoot, prior.id);
    assertOriginalWorktree(prior, live);
    return live;
}

/** Bind the imported Plan to its original attempt and durable settlement authority. */
export async function openImportedPlanRecovery(
    identity: ProjectIdentity,
    selected: LoadedPlanPackage,
): Promise<ImportedPlanRecovery | undefined> {
    const importEvidence = await readImportedRecovery(identity, selected, "continue");
    if (!importEvidence) return;
    const { reference, prior } = importEvidence;
    const { segments } = canonicalizeStoredPlanName(prior.planName);
    const originalDocument = {
        planId: selected.metadata.planId,
        path: join(prior.path, PLANS_DIR_NAME, ...segments) + ".md",
    };
    return {
        planName: prior.planName,
        async checkOriginalWorktree() {
            await readOriginalWorktree(identity, prior);
        },
        async assertOriginalDocumentAvailable() {
            const live = await readOriginalWorktree(identity, prior);
            if (!live) throw new Error("Original execution attempt is unavailable; no replacement was started.");
            const [checked] = await inspectControllerDocumentWorktrees(identity.checkoutRoot, [live]);
            assertControllerDocumentAvailable(checked);
        },
        withOriginalCheckout<T>(run: () => Promise<T>) {
            return withRetainedCheckoutSource(identity, run, originalDocument);
        },
        async settle(plan) {
            const entry = await readPublicationRegistryEntry(identity.checkoutRoot, prior.id);
            assertOriginalWorktree(prior, entry);
            if (!plan || plan.attrs.planId !== selected.metadata.planId)
                throw new Error("Original execution Plan evidence is unavailable.");
            const proof = await verifyRecordedPublication(identity.checkoutRoot, plan.attrs, {
                planName: prior.planName,
                markdown: plan.markdown,
            });
            const abandoned = entry?.status === "abandoned";
            if (entry?.publication && !isPublicationAttemptCleanupComplete(entry.publication)) return false;
            if (plan.attrs.validationCheckpoint && plan.attrs.validationCheckpoint.attemptId !== prior.id)
                throw new Error("Imported validation checkpoint belongs to another attempt.");
            if (!abandoned && (!proof.published || (entry && entry.status !== "validated"))) return false;
            return await withPlanPackageLocks(identity, [selected.metadata.planId], () =>
                withWorktreeRegistryLock(identity.checkoutRoot, async () => {
                    const currentEntry = await readPublicationRegistryEntry(identity.checkoutRoot, prior.id);
                    assertOriginalWorktree(prior, currentEntry);
                    if (
                        currentEntry?.status !== entry?.status ||
                        currentEntry?.publication?.revision !== entry?.publication?.revision
                    )
                        throw new Error("Imported execution changed during settlement; reload its current evidence.");
                    const current = await readPlanPackage(identity, { planId: selected.metadata.planId });
                    if (current.kind !== "loaded") throw new Error(current.message);
                    if (
                        current.metadata.name !== selected.metadata.name ||
                        current.metadata.revision !== selected.metadata.revision ||
                        (current.metadata.archive && !current.metadata.archive.restoredAt)
                    )
                        throw new Error("Package selection changed; reload its current metadata.");
                    if (current.metadata.workflow?.legacySettlement) return current.metadata.revision;
                    const context = current.documents.find((doc) => doc.name === "context.md")!;
                    await savePlanPackageDocument(
                        identity,
                        current.metadata.planId,
                        "context.md",
                        context.hash,
                        plan.body,
                    );
                    const controller = await writePackageControllerEvidence(
                        identity,
                        current.metadata.planId,
                        pickControllerState(plan.attrs),
                    );
                    const settled = await updatePlanPackageMetadata(
                        identity,
                        current.metadata.planId,
                        current.metadata.revision,
                        {
                            definition: {
                                ...current.metadata.definition,
                                status:
                                    abandoned || plan.attrs.status === "user_verified" ? plan.attrs.status : "verified",
                            },
                            workflow: {
                                ...current.metadata.workflow,
                                attempt: undefined,
                                controller,
                                workRecord: plan.attrs.workRecord,
                                legacySettlement: {
                                    outcome: abandoned ? "abandoned" : "published",
                                    attemptId: prior.id,
                                    importRecordId: reference.recordId,
                                    settledAt: new Date().toISOString(),
                                    ...(proof.targetBranch ? { targetBranch: proof.targetBranch } : {}),
                                    ...(plan.attrs.validatedCommit ? { commit: plan.attrs.validatedCommit } : {}),
                                },
                            },
                        },
                    );
                    return settled.revision;
                }),
            );
        },
    };
}

/**
 * Settle an imported Plan as abandoned when its original execution directory and
 * every Git copy of its Plan are gone, so the saved package becomes its only source.
 * Returns false when the import is settled or its execution still exists.
 */
export async function abandonLostImportedExecution(identity: ProjectIdentity, plan: string): Promise<boolean> {
    const byId = isPlanId(plan) ? await readPlanPackage(identity, { planId: plan }) : undefined;
    const selected = byId?.kind === "loaded" ? byId : await readPlanPackage(identity, { name: plan });
    if (selected.kind === "missing") return false;
    if (selected.kind !== "loaded") throw new Error(selected.message);
    const importEvidence = await readImportedRecovery(identity, selected, "continue");
    if (!importEvidence) return false;
    const { reference, prior } = importEvidence;
    if (await executionWorktreePathExists(prior.path)) return false;
    try {
        await projectRetainedExecutionPlan(identity, selected);
        return false;
    } catch (error) {
        if (!(error instanceof RetainedExecutionUnavailableError)) throw error;
    }
    const { planId, revision } = selected.metadata;
    return await withPlanPackageLocks(identity, [planId], async () => {
        const current = await readPlanPackage(identity, { planId });
        if (current.kind !== "loaded" || current.metadata.revision !== revision)
            throw new Error("Package selection changed; reload its current metadata.");
        await updatePlanPackageMetadata(identity, planId, revision, {
            workflow: {
                ...current.metadata.workflow,
                attempt: undefined,
                legacySettlement: {
                    outcome: "abandoned",
                    attemptId: prior.id,
                    importRecordId: reference.recordId,
                    settledAt: new Date().toISOString(),
                },
            },
        });
        return true;
    });
}

/** Load Plan may inspect the recorded missing checkout before the user chooses restoration. */
export async function withMissingImportedExecutionRecovery(
    identity: ProjectIdentity,
    selected: LoadedPlanPackage,
    run: () => Promise<void>,
): Promise<boolean> {
    const importEvidence = await readImportedRecovery(identity, selected, "missing_checkout");
    if (!importEvidence) return false;
    return await withRetainedCheckoutSource(identity, async () => {
        const live = await readOriginalWorktree(identity, importEvidence.prior);
        if (!live) throw new Error("Imported execution owner changed; preserve the original attempt for recovery.");
        if (await executionWorktreePathExists(live.path)) return false;
        await run();
        return true;
    });
}
