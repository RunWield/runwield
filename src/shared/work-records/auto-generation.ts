import { workflowExecutionPreferences } from "@runwield/workflow/execution-preferences";
import { readPublishedDeliverySources } from "@runwield/plans/published-sources";
import { checkoutPlanAccess } from "@runwield/plans/checkout-access";
import { checkoutPlanPublication } from "@runwield/plans/checkout-publication";
import { checkoutWorkRecords } from "@runwield/plans/checkout-work-records";
import { workRecords } from "@runwield/plans/work-records";
import {
    readPlanRecordingContext,
    generateRetainedPlanRecord,
    readRecordingPublication,
    planRecordingSourceRoot,
    withRecordingPlan,
} from "../../plan-store/index.ts";
import {
    generatePlanPreparedRecord as generatePreparedPackageRecord,
    settlePlanPreparedRecord as settlePreparedPackageRecord,
} from "../../plan-store/index.ts";
import { findWorkRecordById } from "@runwield/plans/work-record-store";

/**
 * @module shared/work-records/auto-generation
 * Targeted Work Record auto-generation after terminal Plan outcomes.
 */

import { ValidationHostRejected, ValidationHostWait } from "@runwield/workflow/host-contract";

import type { WorkRecordMnemotecaPort } from "@runwield/plans/work-record-mnemoteca";
import { workRecordRecordingHost } from "@runwield/plans/work-record-recording-host";
import { generateWorkRecordForSource } from "./generation.ts";

type WorkRecordSupersessionCandidate = import("@runwield/plans/work-records").WorkRecordSupersessionCandidate;

export interface WorkRecordAutoGenerationResult {
    status: "disabled" | "skipped" | "generated" | "linked" | "failed";
    planName: string;
    targetPlanName?: string;
    recordingPlanId?: string;
    message: string;
    path?: string;
    recordId?: string;
    reason?: string;
    error?: string;
    indexWarning?: string;
    supersessionProposals?: WorkRecordSupersessionCandidate[];
}

export interface AutoGenerateWorkRecordArgs {
    pendingPublication?: boolean;
    cwd: string;
    planName: string;
    mnemotecaPort: WorkRecordMnemotecaPort;
    signal?: AbortSignal;
    runRecorderStep?: import("./generation.ts").GenerationOptions["runRecorderStep"];
}

function conciseError(value: Error | string): string {
    const message = value instanceof Error ? value.message : value || "Unknown Work Record generation failure.";
    return message.replace(/\s+/g, " ").trim().slice(0, 240) || "Unknown Work Record generation failure.";
}

function withMessage(result: WorkRecordAutoGenerationResult): WorkRecordAutoGenerationResult {
    return { ...result, message: formatWorkRecordAutoGenerationResult(result) };
}

/** Format the retry command so the delivered Plan name is one literal POSIX shell argument. */
export function formatWorkRecordRetryCommand(planName: string): string {
    const argument = /^[a-zA-Z0-9_./+-]+$/.test(planName) ? planName : `'${planName.replaceAll("'", "'\\''")}'`;
    return `wld wr retry ${planName.startsWith("-") ? "-- " : ""}${argument}`;
}

export function formatWorkRecordAutoGenerationResult(result: WorkRecordAutoGenerationResult): string {
    if (result.status === "disabled") return "Work Record auto-generation disabled by settings.";
    if (result.status === "skipped") {
        if (result.reason === "parent_not_terminal") {
            return "Work Record auto-generation skipped: parent Epic is not terminal yet.";
        }
        return `Work Record auto-generation skipped: ${result.reason || "not eligible"}.`;
    }
    if (result.status === "failed") {
        return `Work Record generation failed for ${result.targetPlanName || result.planName}: ${
            result.error || "unknown error"
        }. Code delivery is unchanged. Retry this delivery with ${formatWorkRecordRetryCommand(result.planName)}. The wld wr backfill command regenerates missing or failed records across completed Plans.`;
    }
    const verb = result.status === "linked" ? "linked" : "generated";
    const warning = result.indexWarning ? ` Warning: ${result.indexWarning}` : "";
    const proposals = result.supersessionProposals?.length
        ? ` Pending supersession proposals: ${result.supersessionProposals
              .map((candidate) => `${candidate.recordId} (${candidate.reason})`)
              .join(", ")}. Run wld wr supersede ${result.recordId}.`
        : "";
    return `Work Record ${verb}: ${result.path || result.recordId || "record available"}.${proposals}${warning}`;
}

/** Generate or reconcile a Work Record for the targeted terminal active Plan. */
export function autoGenerateWorkRecordForCompletedPlan(
    args: AutoGenerateWorkRecordArgs,
): Promise<WorkRecordAutoGenerationResult> {
    return generateTargetedWorkRecord(args, true);
}

/** Explicit retry regenerates only this source record; it never re-enters delivery. */
export async function retryWorkRecordForPlan(
    args: AutoGenerateWorkRecordArgs,
): Promise<WorkRecordAutoGenerationResult> {
    const { cwd, planName } = args;
    if (checkoutPlanAccess.requiresWorkflow(cwd)) {
        const plan = await checkoutWorkRecords.readActiveSource(cwd, planName);
        const delivery = plan?.planId
            ? await checkoutPlanPublication.readReference(cwd, planName, plan.planId)
            : undefined;
        if (delivery)
            return await checkoutPlanAccess.withWorkflow(
                cwd,
                planName,
                () => generateTargetedWorkRecord(args, false),
                delivery.planId,
            );
    }
    return await generateTargetedWorkRecord(args, false);
}

async function generateTargetedWorkRecord(
    { cwd, planName, mnemotecaPort, signal, pendingPublication, runRecorderStep }: AutoGenerateWorkRecordArgs,
    automatic: boolean,
): Promise<WorkRecordAutoGenerationResult> {
    const retained = await generateRetainedPlanRecord(
        { cwd, planName, mnemotecaPort, signal, pendingPublication, runRecorderStep },
        automatic,
    );
    if (retained) return retained;
    const recording = await readPlanRecordingContext(cwd, planName, automatic, pendingPublication);
    const preparation = recording?.preparation;
    if (
        automatic &&
        !(
            recording?.autoGenerateRecords ??
            (preparation ? true : workflowExecutionPreferences.read(cwd).publication.autoGenerateRecords)
        )
    ) {
        return withMessage({ status: "disabled", planName, message: "" });
    }

    try {
        const publishedReference = recording?.publishedReference;
        if (recording && !automatic && !publishedReference)
            throw new Error(
                "The admitted Plan has no retained publication source; recording can retry when its evidence is available.",
            );
        if (publishedReference) {
            const manifest = await readRecordingPublication(cwd, planName, publishedReference);
            if (manifest.preparedRecord) {
                const indexWarning = await settlePreparedPackageRecord(cwd, manifest, mnemotecaPort);
                const record = workRecords.documents.parse(manifest.preparedRecord.text);
                return withMessage({
                    status: "linked",
                    planName,
                    recordId: record.attrs.recordId,
                    path: (await findWorkRecordById(cwd, record.attrs.recordId))!.path,
                    indexWarning,
                    message: "",
                });
            }
        }

        const published = automatic ? null : await checkoutWorkRecords.preparePublishedSource(cwd, planName);
        const frozen = preparation
            ? await readPublishedDeliverySources(cwd, {
                  packageInput: preparation,
                  planName,
                  planId: preparation.planId,
                  phase: "candidate_sealed",
              })
            : null;
        const resolved = frozen
            ? {
                  source: frozen.workRecordOwner,
                  targetPlanName: frozen.workRecordOwner?.name,
                  skipReason: "parent_not_terminal",
              }
            : published
              ? { source: published, targetPlanName: published.name }
              : await checkoutWorkRecords.resolveSource(cwd, planName, automatic && pendingPublication);
        if (!resolved.source) {
            return withMessage({
                status: "skipped",
                planName,
                targetPlanName: resolved.targetPlanName,
                reason: resolved.skipReason || "not_found",
                message: "",
            });
        }

        const executingPlan = frozen ? await checkoutWorkRecords.readActiveSource(cwd, planName) : null;
        const deliveryCheckpoint = frozen
            ? ((executingPlan?.planId === frozen.delivered.planId ? executingPlan : frozen.delivered)?.attrs
                  .validationCheckpoint ?? null)
            : resolved.source.deliveryCheckpoint;
        const sourceRoot = planRecordingSourceRoot(resolved.source.path);
        // Store discovery belongs inside generation's failure-persistence boundary.
        // Eligibility alone does not need existing records; generation reconciles them.
        const evaluated = workRecordRecordingHost.evaluate({
            ...resolved.source,
            deliveryCheckpoint,
            ...(preparation ? { attrs: { ...resolved.source.attrs, workRecord: undefined } } : {}),
            pendingPublication: Boolean(
                automatic && pendingPublication && (preparation || resolved.source.attrs.status === "reviewed"),
            ),
        });
        if (evaluated.skipReason) {
            return withMessage({
                status: "skipped",
                planName,
                targetPlanName: evaluated.name,
                recordingPlanId: evaluated.planId,
                recordId:
                    evaluated.skipReason === "existing_backlink" ? evaluated.attrs.workRecord?.recordId : undefined,
                reason: evaluated.skipReason,
                message: "",
            });
        }

        const generate = () =>
            preparation || publishedReference
                ? generatePreparedPackageRecord(
                      sourceRoot,
                      evaluated,
                      (preparation || publishedReference)!.attemptId,
                      {
                          mnemotecaPort,
                          signal,
                          runRecorderStep,
                      },
                      (preparation || publishedReference)!,
                  )
                : generateWorkRecordForSource(sourceRoot, evaluated, { mnemotecaPort, signal, runRecorderStep });
        const outcome = await withRecordingPlan(sourceRoot, evaluated.planId, generate);
        const status = outcome.status === "generated" || outcome.status === "linked" ? outcome.status : "failed";
        return withMessage({
            status,
            planName,
            targetPlanName: outcome.source.name || evaluated.name,
            recordingPlanId: outcome.source.planId,
            path: "path" in outcome ? outcome.path : undefined,
            recordId: "recordId" in outcome ? outcome.recordId : undefined,
            error: "error" in outcome ? outcome.error : undefined,
            indexWarning: "indexWarning" in outcome ? outcome.indexWarning : undefined,
            supersessionProposals: "supersessionProposals" in outcome ? outcome.supersessionProposals : undefined,
            message: "",
        });
    } catch (caught) {
        if (caught instanceof ValidationHostWait || caught instanceof ValidationHostRejected) throw caught;
        const error = caught instanceof Error ? caught : String(caught);
        return withMessage({ status: "failed", planName, error: conciseError(error), message: "" });
    }
}
