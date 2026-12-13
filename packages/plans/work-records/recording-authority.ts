import { AsyncLocalStorage } from "node:async_hooks";
import { realpath } from "node:fs/promises";
import { isDeepStrictEqual } from "node:util";
import { extractYaml, splitYamlFrontMatter } from "@runwield/parsing/front-matter";
import { readPlanActionWorktreeEvidence } from "@runwield/project-runtime/retained-registry";
import { projects } from "@runwield/projects";
import { checkoutPlanDocuments } from "../checkout-plan-documents.ts";
import { checkoutPlanLocations } from "../checkout-plan-locations.ts";
import { getPlanDocumentRoot } from "../checkout-plan-read.ts";
import { loadPackageWorkflowPlan, selectedPackage } from "../lifecycle-metadata.ts";
import { ownsImportedPublication } from "../imported-publication.ts";
import { readPreparedPackageRecord } from "../prepared-work-record.ts";
import { readPlanPackagePublication } from "../package-storage.ts";
import { currentPackageProject, currentPackageSelection } from "../project-workflow-scope.ts";
import { samePackagePublicationReference, type PackagePublicationReference } from "../publication-copies.ts";
import { planPublicationRecovery } from "../publication-recovery.ts";
import type { PlanRecordingContext, WorkRecordSource } from "../work-records.ts";
import { loadActiveSource } from "./checkout-sources.ts";

async function readRetainedRecordingPolicy(cwd: string, planName: string) {
    const { plan, registryRoot } = await checkoutPlanLocations.inspect(cwd, planName);
    if (!plan?.attrs.planId) return undefined;
    const evidence = await readPlanActionWorktreeEvidence(registryRoot, plan.attrs.planId);
    if (evidence.kind !== "ok") throw new Error(evidence.message);
    const entry = evidence.live;
    const record = entry?.publication;
    if (!entry || !record || record.packageInput) return undefined;
    if (
        record.planId !== plan.attrs.planId ||
        record.planName !== planName ||
        entry.planName !== record.planName ||
        entry.branch !== record.executionBranch ||
        (entry.path !== record.executionCwd && (await realpath(entry.path)) !== (await realpath(record.executionCwd)))
    )
        throw new Error("Retained publication belongs to a different Plan or checkout.");
    return record.retainedPublicationPolicy;
}

export async function readPlanRecordingContext(
    cwd: string,
    planName: string,
    automatic: boolean,
    pendingPublication?: boolean,
): Promise<PlanRecordingContext | undefined> {
    const selection = currentPackageSelection();
    if (!selection) {
        if (!automatic || !pendingPublication) return undefined;
        const policy = await readRetainedRecordingPolicy(cwd, planName);
        return policy && { autoGenerateRecords: policy.autoGenerateRecords };
    }
    const selected = await selectedPackage(planName);
    const { metadata } = selected;
    if (metadata.planId !== selection.planId) throw new Error("The requested Plan does not match the selected Plan.");
    const workflow = metadata.workflow;
    const candidate = automatic && pendingPublication ? workflow?.recordingPreparation : undefined;
    if (
        candidate &&
        workflow?.attempt?.attemptId !== candidate.attemptId &&
        !(await ownsImportedPublication(selection.identity, selected, candidate.attemptId))
    )
        throw new Error("Recording preparation belongs to another execution attempt.");
    const retained = candidate ? await readPlanPackagePublication(selection.identity, candidate) : undefined;
    if (retained && retained.stage !== "recording")
        throw new Error("Recording requires the sealed preparation for this attempt.");
    const publishedReference = !automatic ? workflow?.recordingSource || workflow?.delivery?.source : undefined;
    const reference = candidate || publishedReference;
    const frozen = workflow?.publicationPolicy;
    const preparedRecord = reference
        ? ((await readPreparedPackageRecord(reference.attemptId)) ?? undefined)
        : undefined;
    return {
        preparation: candidate,
        autoGenerateRecords:
            retained?.autoGenerateRecords ??
            (frozen && frozen.attemptId === workflow?.attempt?.attemptId ? frozen.autoGenerateRecords : undefined),
        publishedReference,
        requiresPublicationProof: Boolean(
            workflow?.publication ||
            workflow?.delivery ||
            workflow?.recordingPreparation ||
            workflow?.legacySettlement?.outcome === "published",
        ),
        preparedRecord,
    };
}

export function planRecordingSourceRoot(sourcePath: string): string {
    const owner = currentPackageSelection()?.identity;
    return owner ? projects.home.storeLocation(owner) : getPlanDocumentRoot(sourcePath);
}

export type PackageRecordingAuthority = {
    cwd: string;
    reference: PackagePublicationReference;
    phase: "candidate" | "published";
};

type RecordingDocumentSnapshot = Pick<WorkRecordSource, "attrs" | "body" | "markdown">;
type CheckoutRecordingDelivery = {
    cwd: string;
    source: WorkRecordSource;
};

type RecordingDocumentCheck = {
    authority?: PackageRecordingAuthority;
    baseline?: RecordingDocumentSnapshot;
    delivery?: CheckoutRecordingDelivery;
    publishedAttempt?: { attemptId?: string };
    candidateBacklink?: { recordId?: string };
};

const recordingDocument = new AsyncLocalStorage<RecordingDocumentCheck>();

export function withRecordingDocumentCheck<T>(run: () => Promise<T>, delivery?: CheckoutRecordingDelivery) {
    return recordingDocument.run({ delivery }, run);
}

export function withPackageRecordingAuthority<T>(authority: PackageRecordingAuthority, run: () => Promise<T>) {
    return recordingDocument.run({ authority }, run);
}

/** Only the sealed candidate may replace the preceding delivery's backlink. */
export function replacedCandidateRecordId(): string | undefined {
    return recordingDocument.getStore()?.candidateBacklink?.recordId;
}

function withoutRecordingMetadata(attrs: WorkRecordSource["attrs"], preserveCreatedAt: boolean) {
    const {
        workRecord: _workRecord,
        validationCheckpoint: _validationCheckpoint,
        updatedAt: _updatedAt,
        createdAt,
        ...evidence
    } = attrs;
    return { ...evidence, ...(preserveCreatedAt && { createdAt }) };
}

function sameCheckpoint(
    before: WorkRecordSource["attrs"]["validationCheckpoint"],
    after: WorkRecordSource["attrs"]["validationCheckpoint"],
): boolean {
    return before?.attemptId === after?.attemptId && before?.generation === after?.generation;
}

/** Fence the document and delivery after the external Recorder runs. */
export async function assertRecordingSourceCurrent(
    cwd: string,
    source: WorkRecordSource,
    recordId?: string,
): Promise<string | undefined> {
    const check = recordingDocument.getStore();
    const authority = check?.authority;
    const delivery = check?.delivery;
    if (delivery && delivery.source.planId !== source.planId) {
        const observed = delivery.source;
        const live = await loadActiveSource(delivery.cwd, observed.name);
        if (
            !live ||
            live.planId !== observed.planId ||
            live.body !== observed.body ||
            live.attrs.parentPlan !== observed.attrs.parentPlan ||
            live.attrs.status !== observed.attrs.status ||
            live.attrs.inPlaceAttemptId !== observed.attrs.inPlaceAttemptId ||
            !isDeepStrictEqual(live.attrs.deliveryEvidence, observed.attrs.deliveryEvidence) ||
            !sameCheckpoint(live.attrs.validationCheckpoint, observed.attrs.validationCheckpoint)
        )
            throw new Error("The delivered child Plan changed during the Recorder turn.");
    }
    if (authority) {
        const delivery = await selectedPackage({ planId: authority.reference.planId });
        const workflow = delivery.metadata.workflow;
        if (authority.phase === "candidate") {
            const owner = currentPackageProject();
            if (
                !samePackagePublicationReference(workflow?.recordingPreparation, authority.reference) ||
                (workflow?.attempt?.attemptId !== authority.reference.attemptId &&
                    (!owner || !(await ownsImportedPublication(owner, delivery, authority.reference.attemptId))))
            )
                throw new Error("The recording preparation changed during the Recorder turn.");
            const live = await loadPackageWorkflowPlan({ planId: authority.reference.planId });
            if (!sameCheckpoint(source.deliveryCheckpoint, live.attrs.validationCheckpoint))
                throw new Error("The recording validation checkpoint changed during the Recorder turn.");
        } else {
            const current = workflow?.recordingSource ?? workflow?.delivery?.source;
            const attemptId = workflow?.attempt?.attemptId;
            if (
                !samePackagePublicationReference(current, authority.reference) ||
                (check.publishedAttempt && check.publishedAttempt.attemptId !== attemptId)
            )
                throw new Error("The recording delivery changed during the Recorder turn.");
            await planPublicationRecovery.verifyRecordingDelivery(authority.cwd, authority.reference);
            check.publishedAttempt ??= { attemptId };
        }
    }

    const plans = checkoutPlanDocuments.open(cwd);
    const current =
        source.sourceKind === "archived" ? await plans.archived(source.planId, true) : await plans.load(source.name);
    if (!current || current.attrs.planId !== source.planId)
        throw new Error("The Work Record source Plan identity changed.");
    if (source.sourceKind === "archived" && "name" in current && current.name !== source.name)
        throw new Error("The Work Record source archive changed.");
    const currentBacklink = current.attrs.workRecord;
    if (check?.authority?.phase === "candidate") check.candidateBacklink ??= { recordId: currentBacklink?.recordId };
    if (
        currentBacklink?.recordId &&
        currentBacklink.recordId !== recordId &&
        ((authority?.phase === "published" && recordId !== undefined) ||
            (currentBacklink.status !== "failed" &&
                currentBacklink.recordId !== check?.candidateBacklink?.recordId &&
                currentBacklink.recordId !== source.attrs.workRecord?.recordId))
    )
        throw new Error("The Work Record source already links a different record.");
    const baseline = check?.baseline;
    if (source.documentRevision !== undefined && current.revision !== source.documentRevision) {
        const before = baseline ?? source;
        const checkpointChanged = !isDeepStrictEqual(
            before.attrs.validationCheckpoint,
            current.attrs.validationCheckpoint,
        );
        const matchingRecording = currentBacklink?.recordId === recordId && recordId !== undefined;
        const failedRecording = currentBacklink?.status === "failed" && !currentBacklink.recordId;
        // Legacy documents without a saved creation time receive a parsed default on each read.
        const preserveCreatedAt =
            !splitYamlFrontMatter(before.markdown) || Object.hasOwn(extractYaml(before.markdown).attrs, "createdAt");
        if (
            (!checkpointChanged && !matchingRecording && !failedRecording) ||
            !sameCheckpoint(before.attrs.validationCheckpoint, current.attrs.validationCheckpoint) ||
            current.body !== before.body ||
            !isDeepStrictEqual(
                withoutRecordingMetadata(current.attrs, preserveCreatedAt),
                withoutRecordingMetadata(before.attrs, preserveCreatedAt),
            )
        )
            throw new Error("The Work Record source Plan revision changed.");
    }
    if (check && !baseline) check.baseline = { body: current.body, attrs: current.attrs, markdown: current.markdown };
    return current.revision;
}
