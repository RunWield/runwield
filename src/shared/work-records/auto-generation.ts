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
import { findWorkRecordById } from "./store.ts";
import { readPublishedDeliverySources } from "../../plan-store/index.ts";

/**
 * @module shared/work-records/auto-generation
 * Targeted Work Record auto-generation after terminal Plan outcomes.
 */

import { ValidationHostRejected, ValidationHostWait } from "@runwield/workflow/host-contract";
import { isPlannedChangeClassification, isChildFeaturePlan, isProjectPlan } from "@runwield/plans/format";

import { planDocumentsForCheckout } from "../../plan-store/index.ts";
import { resolveWorkflowPlanLocation } from "../../plan-store/index.ts";
import { shouldAutoGenerateWorkRecordsOnPlanCompletion } from "../settings.ts";
import type { WorkRecordMnemotecaPort } from "./mnemoteca-port.ts";
import {
    attachEpicChildren,
    buildActiveWorkRecordSource,
    evaluateWorkRecordSource,
    generateWorkRecordForSource,
} from "./generation.ts";

type WorkRecordSource = import("@runwield/plans/work-records").WorkRecordSource;
type WorkRecordSupersessionCandidate = import("@runwield/plans/work-records").WorkRecordSupersessionCandidate;

export interface WorkRecordAutoGenerationResult {
    status: "disabled" | "skipped" | "generated" | "linked" | "failed";
    planName: string;
    targetPlanName?: string;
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

interface TargetedWorkRecordSource {
    source?: WorkRecordSource;
    skipReason?: string;
    targetPlanName?: string;
}

type WorkRecordParentState = Pick<import("@runwield/plans").PlanFrontMatter, "status" | "epicCompletionMode">;

/** The parent must be terminal before a child completion can record its Epic. */
export function isTerminalWorkRecordParent(attrs: WorkRecordParentState): boolean {
    return (
        (["verified", "closed_without_verification"].includes(attrs.status) &&
            attrs.epicCompletionMode === "done_enough") ||
        attrs.status === "user_verified"
    );
}

function conciseError(value: Error | string): string {
    const message = value instanceof Error ? value.message : value || "Unknown Work Record generation failure.";
    return message.replace(/\s+/g, " ").trim().slice(0, 240) || "Unknown Work Record generation failure.";
}

async function loadActiveSource(cwd: string, name: string): Promise<WorkRecordSource | null> {
    const { plan } = await resolveWorkflowPlanLocation(cwd, name, { readOnly: true });
    return plan ? buildActiveWorkRecordSource(name, plan) : null;
}

async function withEpicChildren(cwd: string, source: WorkRecordSource): Promise<WorkRecordSource> {
    if (!isProjectPlan(source.attrs)) return source;
    const children: WorkRecordSource[] = [];
    for (const child of await planDocumentsForCheckout(cwd).children(source.name)) {
        const loaded = await loadActiveSource(cwd, child.name);
        if (loaded) children.push(loaded);
    }
    for (const child of await planDocumentsForCheckout(cwd).archives()) {
        if (!isPlannedChangeClassification(child.attrs.classification) || child.attrs.parentPlan !== source.name) {
            continue;
        }
        const loaded = await planDocumentsForCheckout(cwd).archived(child.name);
        if (!loaded) continue;
        children.push({
            sourceKind: "archived",
            name: child.name,
            relativePath: child.relativePath,
            path: loaded.path,
            planId: loaded.attrs.planId || "",
            attrs: loaded.attrs,
            body: loaded.body,
            markdown: loaded.markdown,
        });
    }
    return attachEpicChildren([source, ...children])[0] || source;
}

/**
 * Resolve a targeted active Plan to the source eligible for automatic generation.
 * Child Plans resolve to their parent Epic and skip quietly until the parent is terminal.
 */
export async function resolveTargetedWorkRecordSource(
    cwd: string,
    planName: string,
    pendingPublication = false,
): Promise<TargetedWorkRecordSource> {
    const source = await loadActiveSource(cwd, planName);
    if (!source) return { skipReason: "plan_not_found", targetPlanName: planName };

    if (isChildFeaturePlan(source)) {
        const parentName = source.attrs.parentPlan || "";
        const parent = parentName ? await loadActiveSource(cwd, parentName) : null;
        if (!parent) return { skipReason: "parent_not_found", targetPlanName: parentName || planName };
        const parentWithChildren = await withEpicChildren(cwd, parent);
        if (
            !isTerminalWorkRecordParent(parentWithChildren.attrs) &&
            !(
                pendingPublication &&
                parentWithChildren.attrs.status === "reviewed" &&
                parentWithChildren.attrs.epicCompletionMode === "done_enough"
            )
        ) {
            return { skipReason: "parent_not_terminal", targetPlanName: parent.name };
        }
        return {
            source: { ...parentWithChildren, deliveryCheckpoint: source.attrs.validationCheckpoint ?? null },
            targetPlanName: parentWithChildren.name,
        };
    }

    return { source: await withEpicChildren(cwd, source), targetPlanName: source.name };
}

function withMessage(result: WorkRecordAutoGenerationResult): WorkRecordAutoGenerationResult {
    return { ...result, message: formatWorkRecordAutoGenerationResult(result) };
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
        }. Code delivery is unchanged. Retry this Plan with wld wr retry ${
            result.targetPlanName || result.planName
        }. The wld wr backfill command regenerates missing or failed records across completed Plans.`;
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
export function retryWorkRecordForPlan(args: AutoGenerateWorkRecordArgs): Promise<WorkRecordAutoGenerationResult> {
    return generateTargetedWorkRecord(args, false);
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
    const recording = await readPlanRecordingContext(planName, automatic, pendingPublication);
    const preparation = recording?.preparation;
    if (
        automatic &&
        !(preparation ? recording!.autoGenerateRecords !== false : shouldAutoGenerateWorkRecordsOnPlanCompletion(cwd))
    ) {
        return withMessage({ status: "disabled", planName, message: "" });
    }

    try {
        const { loadPublishedWorkRecordSource } = await import("../../plan-store/index.ts");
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

        const published = automatic ? null : await loadPublishedWorkRecordSource(cwd, planName);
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
              : await resolveTargetedWorkRecordSource(cwd, planName, automatic && pendingPublication);
        if (!resolved.source) {
            return withMessage({
                status: "skipped",
                planName,
                targetPlanName: resolved.targetPlanName,
                reason: resolved.skipReason || "not_found",
                message: "",
            });
        }

        const executingPlan = frozen ? await loadActiveSource(cwd, planName) : null;
        const deliveryCheckpoint = frozen
            ? ((executingPlan?.planId === frozen.delivered.planId ? executingPlan : frozen.delivered)?.attrs
                  .validationCheckpoint ?? null)
            : resolved.source.deliveryCheckpoint;
        const sourceRoot = planRecordingSourceRoot(resolved.source.path);
        // Store discovery belongs inside generation's failure-persistence boundary.
        // Eligibility alone does not need existing records; generation reconciles them.
        const evaluated = evaluateWorkRecordSource({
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
