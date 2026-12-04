import { isPlanId, type PlanId } from "@runwield/plan-storage-format";
import { readExactRetainedPlanMarkdown } from "../checkout-markdown.ts";
import { checkoutPlanAccess } from "../checkout-access.ts";
import { checkoutPlanDocuments, type CheckoutPlanDocuments } from "../checkout-plan-documents.ts";
import { getPlanRevisionForText, isProjectPlan } from "../format.ts";
import { inspectLocalHomeStore, readLocalHomeStore } from "../local-plan-owner.ts";
import { listWorkRecords } from "../work-record-store.ts";
import type { WorkRecordSource } from "../work-records.ts";
import type { WorkRecordCompletionMode } from "./documents.ts";
import {
    evaluateWorkRecordSource,
    findLinkableExistingRecord,
    recordsBySourcePlanId,
    type WorkRecordSkipReason,
} from "./eligibility.ts";
import { attachEpicChildren, buildActiveWorkRecordSource, loadArchiveWorkRecordSource } from "./sources.ts";

/** The Plan catalog that owns the displayed source. */
export type WorkRecordBackfillSourceKind = "active" | "archived";

/** A source’s literal catalog name, display path and observed identity. */
export interface WorkRecordBackfillSource {
    planName: string;
    sourceKind: WorkRecordBackfillSourceKind;
    planPath: string;
    planId?: PlanId;
    /** Opaque revision of the exact reviewed document, present until the Plan has an ID. */
    anonymousRevision?: string;
}

/** The current estimate of whether recording would link or generate. */
export type WorkRecordBackfillDisposition =
    { kind: "link_existing"; recordId: string; recordPath: string } | { kind: "generate" };

/** A completed source with its recording route and completion confidence. */
export interface WorkRecordBackfillEligible extends WorkRecordBackfillSource {
    route: "retry" | "legacy_backfill";
    scope: "planned_change" | "epic";
    completionMode: WorkRecordCompletionMode;
    disposition: WorkRecordBackfillDisposition;
}

/** A source and the reason it cannot be recorded by backfill. */
export interface WorkRecordBackfillSkipped extends WorkRecordBackfillSource {
    reason: WorkRecordSkipReason;
}

/** The passive review of eligible and skipped sources in catalog order. */
export interface WorkRecordBackfillPreview {
    eligible: readonly WorkRecordBackfillEligible[];
    skipped: readonly WorkRecordBackfillSkipped[];
}

async function loadActiveSource(plans: CheckoutPlanDocuments, name: string): Promise<WorkRecordSource | null> {
    const loaded = await plans.load(name);
    return loaded ? buildActiveWorkRecordSource(name, loaded) : null;
}

async function discoverSources(plans: CheckoutPlanDocuments, admitted: boolean): Promise<WorkRecordSource[]> {
    const sources: WorkRecordSource[] = [];
    for (const entry of await plans.list()) {
        const source = await loadActiveSource(plans, entry.name);
        if (source) sources.push(source);
    }
    // Repository archives retain their legacy owner. An admitted retry reads package sources.
    if (admitted) return sources;
    for (const entry of await plans.archives()) {
        const source = await loadArchiveWorkRecordSource(plans, entry);
        if (source) sources.push(source);
    }
    return sources;
}

async function reviewedAnonymousRevision(source: WorkRecordSource): Promise<string> {
    const document = await readExactRetainedPlanMarkdown(source.path);
    if (document.kind !== "read" || document.markdown !== source.markdown)
        throw new Error("The anonymous Plan changed while it was being read. Refresh the backfill preview.");
    return await getPlanRevisionForText(document.markdown);
}

function activeBackfillRoute(checkout: string): WorkRecordBackfillEligible["route"] {
    if (checkoutPlanAccess.capture()) return "retry";
    const { kind } = inspectLocalHomeStore(checkout);
    return kind === "local" || kind === "managed-remote" ? "retry" : "legacy_backfill";
}

export async function previewBackfill(checkout: string): Promise<WorkRecordBackfillPreview> {
    const preview = async () => {
        const existingByPlanId = recordsBySourcePlanId(await listWorkRecords(checkout, { createDir: false }));
        const admitted = Boolean(checkoutPlanAccess.capture());
        const activeRoute = activeBackfillRoute(checkout);
        const plans = checkoutPlanDocuments.open(checkout);
        const eligible: WorkRecordBackfillEligible[] = [];
        const skipped: WorkRecordBackfillSkipped[] = [];
        for (const source of attachEpicChildren(await discoverSources(plans, admitted))) {
            const candidate = evaluateWorkRecordSource(source);
            const row: WorkRecordBackfillSource = {
                planName: source.name,
                sourceKind: source.sourceKind,
                planPath: source.relativePath,
                ...(isPlanId(source.planId)
                    ? { planId: source.planId }
                    : { anonymousRevision: await reviewedAnonymousRevision(source) }),
            };
            if (candidate.skipReason) {
                skipped.push({ ...row, reason: candidate.skipReason });
                continue;
            }
            const record = findLinkableExistingRecord(candidate, existingByPlanId);
            eligible.push({
                ...row,
                route: source.sourceKind === "active" ? activeRoute : "legacy_backfill",
                scope: candidate.scope,
                completionMode: candidate.completionMode,
                disposition: record
                    ? { kind: "link_existing", recordId: record.attrs.recordId, recordPath: record.relativePath }
                    : { kind: "generate" },
            });
        }
        return { eligible, skipped };
    };
    return await readLocalHomeStore(checkout, preview, preview);
}

export type ReviewedBackfillSelection = Pick<
    WorkRecordBackfillEligible,
    "planName" | "sourceKind" | "planId" | "anonymousRevision" | "scope" | "completionMode"
>;

/** Check the current recording evidence against the completion confidence displayed for approval. */
export function assertReviewedBackfillEligibility(
    source: WorkRecordSource,
    selection: ReviewedBackfillSelection,
): void {
    const current = evaluateWorkRecordSource(source);
    if (current.skipReason)
        throw new Error(`The reviewed Plan is no longer eligible for backfill: ${current.skipReason}.`);
    if (current.scope !== selection.scope || current.completionMode !== selection.completionMode)
        throw new Error("The reviewed Plan's recording eligibility changed. Refresh the backfill preview.");
}

async function loadBackfillSource(
    plans: CheckoutPlanDocuments,
    name: string,
    sourceKind: WorkRecordBackfillSourceKind,
) {
    if (sourceKind === "active") {
        const entry = (await plans.list()).find((plan) => plan.name === name);
        return entry ? await loadActiveSource(plans, name) : null;
    }
    const entry = (await plans.archives()).find((archive) => archive.name === name);
    return entry ? await loadArchiveWorkRecordSource(plans, entry) : null;
}

/** Reopen a literal legacy source and confirm its identity and eligibility before legacy recording. */
export async function withLegacyBackfillSource<T>(
    checkout: string,
    selection: ReviewedBackfillSelection,
    record: (source: WorkRecordSource) => Promise<T>,
): Promise<T> {
    const { planName, sourceKind, planId, anonymousRevision } = selection;
    if (checkoutPlanAccess.capture() || (sourceKind === "active" && activeBackfillRoute(checkout) === "retry"))
        throw new Error("An admitted Plan must use targeted Work Record retry.");

    const plans = checkoutPlanDocuments.open(checkout);
    const source = await loadBackfillSource(plans, planName, sourceKind);
    if (
        !source ||
        (source.planId || undefined) !== planId ||
        (!planId && (!anonymousRevision || anonymousRevision !== (await reviewedAnonymousRevision(source))))
    )
        throw new Error("The backfill Plan source changed. Refresh the preview before recording.");

    assertReviewedBackfillEligibility(source, selection);
    if (!isProjectPlan(source.attrs)) return await record(source);

    const catalog = await discoverSources(plans, false);
    const family = attachEpicChildren([
        source,
        ...catalog.filter((candidate) => candidate.name !== planName || candidate.sourceKind !== sourceKind),
    ]);
    return await record(family[0]);
}
