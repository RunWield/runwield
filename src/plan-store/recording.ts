import { readManagedRecordingContext, settleManagedPublication } from "@runwield/plans/managed-publication";
import { readLocalArchivedPlan } from "@runwield/plans/project-plan-catalog";
import { withLocalProjectAction } from "@runwield/plans/local-plan-owner";
import type { PlanRecordingContext } from "@runwield/plans/work-records";
import { listManagedWorkRecords, searchManagedWorkRecords } from "@runwield/plans/managed-work-records";
import { currentPackageSelection } from "@runwield/plans/project-workflow-scope";
import type { PackagePublicationReference } from "@runwield/plans/publication-copies";
import { projects } from "@runwield/projects";
import { managedPersonalStoreActive, managedExecutionRoot } from "@runwield/plans/managed-project-connection";
import { generateManagedPreparedRecord, verifyManagedRecording } from "./managed.ts";
import { selectManagedPlan, withManagedPlan } from "@runwield/plans/managed-plan-review";
import {
    generatePreparedPackageRecord as generateLocalPreparedRecord,
    settlePreparedPackageRecord as settleLocalPreparedRecord,
    readPreparedPackageRecord,
} from "../shared/work-records/package-recording.ts";
/** Plan-side recording evidence. Work Record content and publication remain with their owners. */
import { selectedPackage } from "@runwield/plans/lifecycle-metadata";
import { withPackageWorkflow } from "@runwield/plans/project-workflow-access";
import { readPlanPackage, readPlanPackagePublication } from "@runwield/plans/package-storage";
import { preparePublishedWorkRecordSource } from "./recording-source-repair.ts";
import { planPublicationRecovery } from "@runwield/plans/publication-recovery";
import { getPlanDocumentRoot } from "@runwield/plans/checkout-plan-read";

export async function readPlanRecordingContext(
    planName: string,
    automatic: boolean,
    pendingPublication?: boolean,
): Promise<PlanRecordingContext | undefined> {
    if (managedPersonalStoreActive()) return await readManagedRecordingContext(planName, automatic, pendingPublication);
    const selection = currentPackageSelection();
    if (!selection) return undefined;
    const selected = await selectedPackage(planName);
    const preparation = automatic && pendingPublication ? selected.metadata.workflow?.recordingPreparation : undefined;
    const retained = preparation ? await readPlanPackagePublication(selection.identity, preparation) : undefined;
    const publishedReference = !automatic
        ? selected.metadata.workflow?.recordingSource || selected.metadata.workflow?.delivery?.source
        : undefined;
    const reference = preparation || publishedReference;
    const preparedRecord = reference
        ? ((await readPreparedPackageRecord(reference.attemptId)) ?? undefined)
        : undefined;
    return { preparation, autoGenerateRecords: retained?.autoGenerateRecords, publishedReference, preparedRecord };
}

/** Verify receipt and retained source before exposing the publication manifest to the Recorder. */
export async function readRecordingPublication(cwd: string, planName: string, reference: PackagePublicationReference) {
    if (managedPersonalStoreActive()) {
        return await verifyManagedRecording(cwd, reference);
    }
    const selection = currentPackageSelection();
    if (!selection) throw new Error("Recording requires admitted Plan authority.");
    await planPublicationRecovery.verifyRecordingDelivery(cwd, reference);
    await preparePublishedWorkRecordSource(cwd, planName);
    return await readPlanPackagePublication(selection.identity, reference);
}

export function planRecordingSourceRoot(sourcePath: string): string {
    if (managedPersonalStoreActive()) return managedExecutionRoot();
    const owner = currentPackageSelection()?.identity;
    return owner ? projects.home.storeLocation(owner) : getPlanDocumentRoot(sourcePath);
}

/** A Recorder may target a parent; the owner admits that Plan using its current revision. */
export async function withRecordingPlan<T>(cwd: string, planId: string, run: () => Promise<T>): Promise<T> {
    if (managedPersonalStoreActive()) return await withManagedPlan(cwd, await selectManagedPlan(cwd, planId), run);
    const selection = currentPackageSelection();
    if (!selection) return await run();
    const plan = await readPlanPackage(selection.identity, { planId });
    if (plan.kind !== "loaded") throw new Error(plan.message);
    return await withPackageWorkflow(cwd, { ...selection, planId, expectedRevision: plan.metadata.revision }, run);
}

export async function readPlanPublicationReference(cwd: string, planName: string) {
    const { withLocalPlanWorkflow } = await import("./access.ts");
    return await withLocalPlanWorkflow(cwd, planName, async () =>
        currentPackageSelection() ? (await selectedPackage(planName)).metadata.workflow?.delivery?.source : undefined,
    );
}

export interface PlanRecordingSource {
    name: string;
    planId: string;
    sourceKind: "active" | "archived";
    recordingAttemptId?: string;
    documentRevision?: string;
}
/** Backlinks are bookkeeping, never recovery that can retire another publication's journal. */
export async function recordPlanWorkRecord(
    cwd: string,
    source: PlanRecordingSource,
    workRecord: import("@runwield/plans").PlanFrontMatter["workRecord"],
): Promise<void> {
    const { recordRetainedRecordingBacklink } = await import("./retained-recording.ts");
    if (await recordRetainedRecordingBacklink(source, workRecord)) return;
    const { loadPlan, updateArchivedPlanFrontMatter } = await import("../plan-store.ts");
    const { withPlanLock } = await import("@runwield/plans/checkout-locks");
    const { runPlanFrontMatterTransition } = await import("./transitions.ts");
    await withLocalProjectAction(cwd, () =>
        withPlanLock(cwd, source.name, async () => {
            if (source.recordingAttemptId && currentPackageSelection()) {
                const live = await selectedPackage({ planId: source.planId });
                const attempt = live.metadata.workflow?.attempt;
                if (attempt && attempt.attemptId !== source.recordingAttemptId) return;
            }
            const plan =
                source.sourceKind === "archived"
                    ? await readLocalArchivedPlan(cwd, source.name)
                    : await loadPlan(cwd, source.name);
            if (!plan || plan.attrs.planId !== source.planId)
                throw new Error("Work Record source Plan identity changed.");
            if (source.sourceKind === "archived") {
                await updateArchivedPlanFrontMatter(cwd, source.name, { workRecord });
                return;
            }
            const result = await runPlanFrontMatterTransition({
                projectRoot: cwd,
                planName: source.name,
                operation: "work_record_backlink",
                expectedRevision: source.documentRevision,
                updates: { workRecord },
            });
            if (result.status !== "committed")
                throw new Error(result.message || `Could not link Work Record to Plan ${source.name}.`);
        }),
    );
}

/** Assign an identity to an explicit retained archive before recording its provenance. */
export async function ensureArchivedPlanIdentity(cwd: string, name: string) {
    const { updateArchivedPlanFrontMatter } = await import("../plan-store.ts");
    const { withPlanCatalogLock } = await import("@runwield/plans/checkout-locks");
    return await withPlanCatalogLock(cwd, async () => {
        const plan = await readLocalArchivedPlan(cwd, name);
        if (!plan) throw new Error(`Archived Plan not found: ${name}`);
        if (plan.attrs.planId) return plan.attrs;
        return await updateArchivedPlanFrontMatter(cwd, name, { planId: crypto.randomUUID() });
    });
}

type PreparedRecordArguments = [
    ...Parameters<typeof generateLocalPreparedRecord>,
    reference: PackagePublicationReference,
];
export async function generatePlanPreparedRecord(
    ...args: PreparedRecordArguments
): ReturnType<typeof generateLocalPreparedRecord> {
    const [cwd, source, attemptId, options, reference] = args;
    return managedPersonalStoreActive()
        ? await generateManagedPreparedRecord(cwd, source, attemptId, options, reference)
        : await generateLocalPreparedRecord(cwd, source, attemptId, options);
}
export async function settlePlanPreparedRecord(
    ...args: Parameters<typeof settleLocalPreparedRecord>
): ReturnType<typeof settleLocalPreparedRecord> {
    if (managedPersonalStoreActive()) {
        const reference = (
            await readManagedRecordingContext(
                args[1].members.find((member) => member.metadata.planId === args[1].planId)!.metadata.name,
                false,
            )
        )?.publishedReference;
        if (!reference) throw new Error("Prepared record has no confirmed delivery.");
        await settleManagedPublication(args[0], reference);
        return undefined;
    }
    return await settleLocalPreparedRecord(...args);
}

/** Canonical record retrieval uses the same personal owner as Plans. */
export async function listOwnedWorkRecords(
    cwd: string,
    options: import("@runwield/plans/work-record-files").ListWorkRecordsOptions = {},
) {
    const { listLocalWorkRecords } = await import("../shared/work-records/store.ts");
    return managedPersonalStoreActive() ? await listManagedWorkRecords(cwd) : await listLocalWorkRecords(cwd, options);
}
export async function searchOwnedWorkRecords(
    cwd: string,
    query: string,
    options: import("../shared/work-records/search.ts").WorkRecordSearchOptions,
) {
    const { searchLocalWorkRecords } = await import("../shared/work-records/search.ts");
    return managedPersonalStoreActive()
        ? await searchManagedWorkRecords(cwd, query, options)
        : await searchLocalWorkRecords(cwd, query, options);
}

export async function readOwnedWorkRecord(
    cwd: string,
    fileName: string,
): Promise<import("@runwield/plans/work-records").WorkRecordResource> {
    const { readLocalWorkRecord } = await import("../shared/work-records/store.ts");
    if (!managedPersonalStoreActive()) return await readLocalWorkRecord(cwd, fileName);
    const { basename } = await import("node:path");
    if (basename(fileName) !== fileName || !fileName.endsWith(".md"))
        throw new Error("Work Record requires a flat Markdown filename.");
    const record = (await listOwnedWorkRecords(cwd)).find((entry) => basename(entry.path) === fileName);
    if (!record) throw new Error(`Work Record not found: ${fileName}`);
    return record;
}
export { readWorkRecordById as readOwnedWorkRecordById } from "../shared/work-records/search.ts";
