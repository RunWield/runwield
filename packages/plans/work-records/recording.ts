import { isPlanId } from "@runwield/plan-storage-format";
import { isProjectPlan } from "../format.ts";
import { checkoutPlanAccess } from "../checkout-access.ts";
import { preparePublishedWorkRecordSource } from "../published-recording-source.ts";
import { PlanNotFoundError } from "../store-errors.ts";
import { hasRetainedCheckoutSource } from "../retained-checkout.ts";
import { loadActiveSource, resolveTargetedWorkRecordSource } from "./checkout-sources.ts";
import { readPlanPackagePublication } from "../package-storage.ts";
import { settlePreparedRecord } from "../prepared-work-record.ts";
import { currentPackageProject, currentPackageSelection } from "../project-workflow-scope.ts";
import type { PackagePublicationReference } from "../publication-copies.ts";
import { planPublicationRecovery } from "../publication-recovery.ts";
import { readPublishedDeliverySources } from "../published-sources.ts";
import { findWorkRecordById, listWorkRecords } from "../work-record-store.ts";
import { getLocalWorkRecordIndexProcess } from "./local-index-process.ts";
import type { PlanId } from "../index.ts";
import type {
    GeneratedWorkRecordSections,
    WorkRecordCompletionMode,
    WorkRecordSource,
    WorkRecordSupersessionCandidate,
} from "../work-records.ts";
import {
    assertReviewedBackfillEligibility,
    withLegacyBackfillSource,
    type WorkRecordBackfillEligible,
} from "./backfill.ts";
import { documents } from "./documents.ts";
import { evaluateWorkRecordSource, type WorkRecordSkipReason } from "./eligibility.ts";
import { ensureSourcePlanId, generateWorkRecordForSource, type WorkRecordGenerationOutcome } from "./generation.ts";
import { generatePreparedPackageRecord } from "./package-recording.ts";
import {
    assertRecordingSourceCurrent,
    planRecordingSourceRoot,
    readPlanRecordingContext,
    withPackageRecordingAuthority,
    withRecordingDocumentCheck,
} from "./recording-authority.ts";
import { recordPlanWorkRecord, withRecordingSourceMutation } from "./recording-backlink.ts";
/** Completion handoffs eligible to request automatic recording. */
export type WorkRecordRecordingStage = "completion" | "prepare_publication";

/** Select automatic recording, deliberate retry, or a reviewed backfill row. */
export type WorkRecordRecordingIntent =
    | { kind: "automatic"; planName: string; stage: WorkRecordRecordingStage; effectiveAutomatic: boolean }
    | { kind: "retry"; planName: string }
    | { kind: "backfill"; reviewed: WorkRecordBackfillEligible };

/** The external Recorder turn and cancellation signal for this operation. */
export type WorkRecordRecordingOptions = {
    runRecorder: WorkRecordRecorder;
    signal?: AbortSignal;
};

/** Run a Recorder turn when the durable reservation still needs sections. */
export type WorkRecordRecorder = (
    task: WorkRecordRecorderTask,
    signal?: AbortSignal,
) => Promise<WorkRecordRecorderResult>;

/** Return accepted sections or a concise diagnostic for an ended turn. */
export type WorkRecordRecorderResult =
    { kind: "submitted"; sections: GeneratedWorkRecordSections } | { kind: "failed"; error: string };

/** The prompt, validation, and durable submission for a Plans-reserved record. */
export type WorkRecordRecorderTask = {
    readonly cwd: string;
    readonly prompt: string;
    readonly recordId: string;
    readonly declaredSupersedes: readonly string[];
    readonly source: WorkRecordRecorderSource;
    /** Persist the first accepted sections and exact Markdown before acknowledging the tool call. */
    acceptSections(sections: GeneratedWorkRecordSections): Promise<GeneratedWorkRecordSections>;
    /** Normalize submitted sections and check predecessor IDs without writing. */
    validateSections(sections: GeneratedWorkRecordSections): Promise<GeneratedWorkRecordSections>;
};

/** Plan family evidence and verification confidence for the Recorder host. */
export type WorkRecordRecorderSource = {
    readonly planId: PlanId;
    readonly name: string;
    readonly path: string;
    readonly childPaths: readonly string[];
    readonly scope: "planned_change" | "epic";
    readonly completionMode: WorkRecordCompletionMode;
    readonly closureReason?: string;
    readonly userVerificationNote?: string;
    readonly userVerifiedAt?: string;
};

/** The requested delivery and, when resolved, the Plan that owns its record. */
export type WorkRecordRecordingTarget = {
    planName: string;
    targetPlanName?: string;
    recordingPlanId?: PlanId;
};

/** The recording outcome, including pending publication or completed settlement. */
export type WorkRecordRecordingResult = WorkRecordRecordingTarget &
    (
        | { status: "disabled" }
        | { status: "skipped"; reason: WorkRecordSkipReason; recordId?: string }
        | {
              status: "generated" | "linked";
              targetPlanName: string;
              recordingPlanId: PlanId;
              recordId: string;
              path: string;
              state: "pending_verification" | "settled";
              indexWarning?: string;
              supersessionProposals?: WorkRecordSupersessionCandidate[];
          }
        | { status: "failed"; error: string; recordId?: string }
    );

type TargetedIntent = Exclude<WorkRecordRecordingIntent, { kind: "backfill" }>;

function describeError(error: Error | string): string {
    const message = error instanceof Error ? error.message : error;
    return message.replace(/\s+/g, " ").trim().slice(0, 240) || "Work Record generation failed.";
}

class RecorderControlSignal extends Error {}

/** This is the checkout's recording entry point, including the selection and proof for each intent. */
export async function recordWorkRecord(
    cwd: string,
    intent: WorkRecordRecordingIntent,
    options: WorkRecordRecordingOptions,
): Promise<WorkRecordRecordingResult> {
    const planName = intent.kind === "backfill" ? intent.reviewed.planName : intent.planName;
    let reservedRecordId: string | undefined;
    const protectedOptions: WorkRecordRecordingOptions = {
        signal: options.signal,
        async runRecorder(task, signal) {
            reservedRecordId = task.recordId;
            try {
                return await options.runRecorder(task, signal);
            } catch (error) {
                throw new RecorderControlSignal("The Recorder host suspended the turn.", { cause: error });
            }
        },
    };
    try {
        if (intent.kind === "backfill" && intent.reviewed.route === "legacy_backfill")
            return await withLegacyBackfillSource(cwd, intent.reviewed, async (source) => {
                const identified = await ensureSourcePlanId(cwd, source, intent.reviewed.anonymousRevision);
                const outcome = await withRecordingDocumentCheck(() =>
                    generateWorkRecordForSource(cwd, identified, protectedOptions),
                );
                return recordingResult(planName, outcome, false);
            });
        const outcome = await recordTargeted(
            cwd,
            intent.kind === "backfill" ? { kind: "retry", planName } : intent,
            protectedOptions,
            intent.kind === "backfill" ? intent.reviewed : undefined,
        );
        return outcome.status === "failed" && !outcome.recordId && reservedRecordId
            ? { ...outcome, recordId: reservedRecordId }
            : outcome;
    } catch (error) {
        if (error instanceof RecorderControlSignal) throw error.cause;
        return {
            status: "failed",
            planName,
            error: describeError(error instanceof Error ? error : String(error)),
            ...(reservedRecordId && { recordId: reservedRecordId }),
        };
    }
}

function recordingResult(
    planName: string,
    outcome: WorkRecordGenerationOutcome,
    pending: boolean,
): WorkRecordRecordingResult {
    const { name: targetPlanName, planId: recordingPlanId } = outcome.source;
    const target = {
        planName,
        targetPlanName,
        recordingPlanId: isPlanId(recordingPlanId) ? recordingPlanId : undefined,
    };
    if (outcome.status === "failed")
        return { ...target, status: "failed", error: describeError(outcome.error), recordId: outcome.recordId };
    if (!isPlanId(recordingPlanId)) throw new Error("Work Record source has no Plan identity.");
    return {
        ...target,
        recordingPlanId,
        status: outcome.status,
        path: outcome.path,
        recordId: outcome.recordId,
        state: pending ? "pending_verification" : "settled",
        indexWarning: outcome.indexWarning,
        supersessionProposals: outcome.supersessionProposals,
    };
}

async function recordTargeted(
    cwd: string,
    intent: TargetedIntent,
    options: WorkRecordRecordingOptions,
    reviewed?: WorkRecordBackfillEligible,
): Promise<WorkRecordRecordingResult> {
    const { planName } = intent;
    if (reviewed && reviewed.sourceKind !== "active")
        throw new Error("The reviewed archive requires its original backfill route.");
    if (checkoutPlanAccess.requiresWorkflow(cwd) && !hasRetainedCheckoutSource(cwd)) {
        const source = await loadActiveSource(cwd, planName).catch((error) => {
            if (error instanceof PlanNotFoundError) return null;
            throw error;
        });
        if (!source) {
            if (reviewed) throw new Error("The reviewed Plan source is unavailable. Refresh the backfill preview.");
            return { status: "skipped", planName, reason: "not_found" };
        }
        if (!isPlanId(source.planId)) throw new Error("Recording requires an identified Plan.");
        return await checkoutPlanAccess.withWorkflow(
            cwd,
            planName,
            () => recordSelected(cwd, intent, options, reviewed),
            source.planId,
        );
    }
    if (reviewed && !currentPackageSelection())
        throw new Error("The reviewed Plan's backfill route changed. Refresh the backfill preview.");
    return await recordSelected(cwd, intent, options, reviewed);
}

async function withRecordingOwner<Result>(cwd: string, source: WorkRecordSource, write: () => Promise<Result>) {
    const selectedId = currentPackageSelection()?.planId;
    return selectedId && selectedId !== source.planId
        ? await checkoutPlanAccess.withWorkflow(cwd, source.name, write, source.planId)
        : await write();
}

function hasIndependentCompletion(attrs: WorkRecordSource["attrs"] | undefined): boolean {
    if (!attrs || attrs.verifiedAt || attrs.publicationReceipt || attrs.deliveryEvidence) return false;
    if (attrs.status === "user_verified") return Boolean(attrs.userVerifiedAt && attrs.userVerificationNote?.trim());
    if (attrs.status !== "closed_without_verification") return false;
    if (isProjectPlan(attrs) && attrs.epicCompletionMode === "done_enough")
        return Boolean(attrs.epicDoneEnoughAt && attrs.epicDoneEnoughSummary?.trim());
    return Boolean(attrs.closedWithoutVerificationAt && attrs.closedWithoutVerificationReason?.trim());
}

async function recordSelected(
    cwd: string,
    intent: TargetedIntent,
    options: WorkRecordRecordingOptions,
    reviewed?: WorkRecordBackfillEligible,
): Promise<WorkRecordRecordingResult> {
    const { planName } = intent;
    const automatic = intent.kind === "automatic";
    const pending = automatic && intent.stage === "prepare_publication";
    let target: WorkRecordRecordingTarget = { planName };
    try {
        if (reviewed) {
            const active = await loadActiveSource(cwd, planName);
            if (!active || !reviewed.planId || active.planId !== reviewed.planId)
                throw new Error("The reviewed Plan source changed. Refresh the backfill preview.");
            assertReviewedBackfillEligibility(active, reviewed);
        }
        const context = await readPlanRecordingContext(cwd, planName, automatic, pending);
        const preparation = context?.preparation;
        if (automatic && !(context?.autoGenerateRecords ?? intent.effectiveAutomatic))
            return { ...target, status: "disabled" };

        if (pending && !preparation && currentPackageSelection())
            throw new Error("The admitted Plan has no sealed Work Record preparation for this attempt.");
        const published = context?.publishedReference;
        const reference = preparation ?? published;
        const manifest = published ? await readRecordingPublication(cwd, published) : undefined;
        const publishedSource = automatic ? null : await preparePublishedWorkRecordSource(cwd, planName);
        if (published && !publishedSource && !manifest?.preparedRecord)
            return { ...target, status: "skipped", reason: "parent_not_terminal" };
        if (published && manifest?.preparedRecord) {
            if (!publishedSource || !isPlanId(publishedSource.planId))
                throw new Error("The retained recording owner is unavailable.");
            target = { planName, targetPlanName: publishedSource.name, recordingPlanId: publishedSource.planId };
            const prepared = documents.parse(manifest.preparedRecord.text);
            if (
                prepared.attrs.origin !== "internal" ||
                (prepared.attrs.status !== "pending_verification" && prepared.attrs.status !== "approved") ||
                prepared.attrs.provenance?.sourcePlans?.length !== 1 ||
                prepared.attrs.provenance.sourcePlans[0] !== publishedSource.planId
            )
                throw new Error("The prepared Work Record belongs to another Plan.");
            const indexWarning = await withRecordingOwner(cwd, publishedSource, () =>
                withPackageRecordingAuthority({ cwd, reference: published, phase: "published" }, () =>
                    withRecordingSourceMutation(cwd, publishedSource, async () => {
                        const documentRevision = await assertRecordingSourceCurrent(
                            cwd,
                            publishedSource,
                            prepared.attrs.recordId,
                        );
                        const matches = (await listWorkRecords(cwd, { createDir: false })).filter(
                            ({ attrs }) => attrs.recordId.toLowerCase() === prepared.attrs.recordId.toLowerCase(),
                        );
                        const record = matches[0];
                        if (!record) throw new Error("The prepared Work Record is unavailable.");
                        if (
                            matches.length !== 1 ||
                            record.attrs.origin !== prepared.attrs.origin ||
                            record.attrs.scope !== prepared.attrs.scope ||
                            record.attrs.completionMode !== prepared.attrs.completionMode ||
                            !["pending_verification", "approved", "superseded"].includes(record.attrs.status) ||
                            record.attrs.provenance?.sourcePlans?.length !== 1 ||
                            record.attrs.provenance.sourcePlans[0] !== publishedSource.planId
                        )
                            throw new Error("The prepared Work Record identity belongs to another recording.");
                        await recordPlanWorkRecord(
                            cwd,
                            { ...publishedSource, documentRevision },
                            {
                                status: "generated",
                                recordId: record.attrs.recordId,
                                path: record.relativePath,
                                lastAttemptAt: prepared.attrs.createdAt,
                            },
                        );
                        return await settlePreparedRecord(cwd, manifest, getLocalWorkRecordIndexProcess());
                    }),
                ),
            );
            const record = await findWorkRecordById(cwd, prepared.attrs.recordId);
            if (!record) throw new Error("The prepared Work Record is unavailable.");
            return {
                planName,
                targetPlanName: publishedSource.name,
                recordingPlanId: publishedSource.planId,
                status: "linked",
                path: record.path,
                recordId: record.attrs.recordId,
                state: "settled",
                indexWarning,
                supersessionProposals: record.attrs.supersessionProposal?.candidates,
            };
        }

        const frozen = preparation
            ? await readPublishedDeliverySources(cwd, {
                  packageInput: preparation,
                  planName,
                  planId: preparation.planId,
                  phase: "candidate_sealed",
              })
            : undefined;
        const resolved = frozen
            ? {
                  source: frozen.workRecordOwner,
                  targetPlanName: frozen.workRecordOwner?.name,
                  skipReason: "parent_not_terminal",
              }
            : publishedSource
              ? { source: publishedSource, targetPlanName: publishedSource.name, skipReason: undefined }
              : await resolveTargetedWorkRecordSource(cwd, planName, pending);
        const executingPlan = frozen || !publishedSource ? await loadActiveSource(cwd, planName) : undefined;
        if (
            context &&
            !automatic &&
            !published &&
            (context.requiresPublicationProof || !hasIndependentCompletion(executingPlan?.attrs))
        )
            throw new Error(
                "The admitted Plan has no retained publication source. Retry when its evidence is available.",
            );
        target.targetPlanName = resolved.targetPlanName;
        if (!resolved.source) {
            switch (resolved.skipReason) {
                case "parent_not_terminal":
                    return { ...target, status: "skipped", reason: "parent_not_terminal" };
                case "parent_identity_changed":
                    throw new Error("The parent Plan identity changed after delivery.");
                case "record_identity_changed":
                    throw new Error("The Work Record identity changed after delivery.");
                case "recording_source_unproved":
                    throw new Error("The retained Work Record source cannot be proved.");
                default:
                    return { ...target, status: "skipped", reason: "not_found" };
            }
        }
        target.recordingPlanId = isPlanId(resolved.source.planId) ? resolved.source.planId : undefined;

        const deliveryCheckpoint = frozen
            ? ((executingPlan?.planId === frozen.delivered.planId ? executingPlan : frozen.delivered).attrs
                  .validationCheckpoint ?? null)
            : resolved.source.deliveryCheckpoint;
        const evaluated = evaluateWorkRecordSource({
            ...resolved.source,
            deliveryCheckpoint,
            ...(preparation ? { attrs: { ...resolved.source.attrs, workRecord: undefined } } : {}),
            ...(published &&
                context?.preparedRecord &&
                (!resolved.source.attrs.workRecord?.recordId ||
                    resolved.source.attrs.workRecord.recordId === context.preparedRecord.recordId) && {
                    preparation: {
                        attemptId: context.preparedRecord.attemptId,
                        recordId: context.preparedRecord.recordId,
                    },
                }),
            pendingPublication: pending && Boolean(preparation || resolved.source.attrs.status === "reviewed"),
        });
        if (evaluated.skipReason)
            return {
                ...target,
                status: "skipped",
                reason: evaluated.skipReason,
                recordId:
                    evaluated.skipReason === "existing_backlink" ? evaluated.attrs.workRecord?.recordId : undefined,
            };

        const sourceRoot = planRecordingSourceRoot(evaluated.path);
        const generate = async (source: WorkRecordSource) => {
            if (!reference)
                return await withRecordingDocumentCheck(
                    () => generateWorkRecordForSource(sourceRoot, source, options, cwd),
                    executingPlan ? { cwd, source: executingPlan } : undefined,
                );
            return await withPackageRecordingAuthority(
                { cwd, reference, phase: preparation ? "candidate" : "published" },
                () => generatePreparedPackageRecord(sourceRoot, source, reference.attemptId, options, cwd),
            );
        };
        const outcome = await withRecordingOwner(cwd, evaluated, () => generate(evaluated));
        return recordingResult(planName, outcome, Boolean(evaluated.pendingPublication));
    } catch (error) {
        if (error instanceof RecorderControlSignal) throw error;
        return { ...target, status: "failed", error: describeError(error instanceof Error ? error : String(error)) };
    }
}

/** Verify the retained source and the delivery target before replay or generation. */
async function readRecordingPublication(cwd: string, reference: PackagePublicationReference) {
    const owner = currentPackageProject();
    if (!currentPackageSelection() || !owner) throw new Error("Recording requires admitted Plan authority.");
    await planPublicationRecovery.verifyRecordingDelivery(cwd, reference);
    return await readPlanPackagePublication(owner, reference);
}
