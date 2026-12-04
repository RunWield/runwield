import { normalizeRecorderOutput, recordingAttemptKey } from "@runwield/plans/work-records";
import { workRecordRecordingHost } from "@runwield/plans/work-record-recording-host";
import { workRecordIndex } from "@runwield/plans/work-record-index";
import type { WorkRecordSource } from "@runwield/plans/work-records";
import { workRecordFiles, currentWorkRecordOwner } from "@runwield/plans/work-record-files";
import { recordPlanWorkRecord, ensureArchivedPlanIdentity } from "../../plan-store/index.ts";
import {
    checkoutWorkRecords,
    type WorkRecordBackfillEligible,
    type WorkRecordBackfillPreview,
} from "@runwield/plans/checkout-work-records";
/**
 * @module shared/work-records/generation
 * Generate canonical internal Work Records from completed Plans.
 */

import type { WorkRecordMnemotecaPort } from "@runwield/plans/work-record-mnemoteca";
import type {
    GeneratedWorkRecordSections,
    WorkRecordFrontMatter,
    WorkRecordResource,
    WorkRecordSupersessionCandidate,
} from "@runwield/plans/work-records";
import { ValidationHostRejected, ValidationHostWait } from "@runwield/workflow/host-contract";
import {
    type PlanFrontMatter,
    compareChildPlansByOrder,
    dedupeTicketReferencesByUrl,
    readPlanDeviations,
    renderPlanDeviationsForWorkRecord,
} from "@runwield/plans/format";
import { ensurePlanIdentity } from "../../plan-store/index.ts";
import { runNativeWorkRecordRecorder } from "@runwield/session-runtime/work-record-recorder";
import {
    beginWorkRecordCreation,
    deleteWorkRecord,
    listWorkRecords,
    resumePreparedWorkRecordCreation,
} from "@runwield/plans/work-record-store";
import {
    applyWorkRecordSupersession,
    WorkRecordSupersessionRollbackError,
} from "@runwield/plans/work-record-supersession";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const SKIPPED_VERIFICATION_TEXT = "RunWield Workflow Validation was skipped";
const DONE_ENOUGH_TEXT = "The Epic was closed as done enough.";
const USER_VERIFIED_TEXT = "The user attested verification; RunWield Workflow Validation did not establish this result";

export interface GenerationOptions {
    /** Cancellation of the recording operation. */
    signal?: AbortSignal;
    now?: () => Date;
    runRecorderStep?: (prompt: string) => Promise<GeneratedWorkRecordSections>;
    mnemotecaPort?: WorkRecordMnemotecaPort;
}

export interface WorkRecordGenerationOptions extends GenerationOptions {
    mnemotecaPort: WorkRecordMnemotecaPort;
}

export interface WorkRecordGenerationOutcome {
    source: WorkRecordSource;
    status: "generated" | "linked" | "failed";
    recordId?: string;
    path?: string;
    error?: string;
    indexWarning?: string;
    supersessionProposals?: WorkRecordSupersessionCandidate[];
}

interface WorkRecordBackfillOutcome extends Omit<WorkRecordGenerationOutcome, "source"> {
    planName: string;
}

export interface BackfillResult extends WorkRecordBackfillPreview {
    outcomes: WorkRecordBackfillOutcome[];
}

function iso(date: Date) {
    return date.toISOString();
}

function nonEmptyString(value: string | null | undefined) {
    return typeof value === "string" && value.trim() ? value.trim() : "";
}

function conciseError(value: unknown) {
    const message = value instanceof Error ? value.message : String(value || "Unknown Work Record generation failure.");
    const normalized = message.replace(/\s+/g, " ").trim();
    if (value instanceof WorkRecordSupersessionRollbackError) return normalized;
    return normalized.slice(0, 240) || "Unknown Work Record generation failure.";
}

function parseJsonObjectFromText(text: string): unknown {
    const trimmed = String(text || "").trim();
    if (!trimmed) throw new Error("Recorder returned no structured output.");
    try {
        return JSON.parse(trimmed);
    } catch {
        const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i)?.[1]?.trim();
        if (fenced) return JSON.parse(fenced);
        const start = trimmed.indexOf("{");
        const end = trimmed.lastIndexOf("}");
        if (start >= 0 && end > start) return JSON.parse(trimmed.slice(start, end + 1));
        throw new Error("Recorder output must be structured JSON.");
    }
}

export function parseRecorderSections(text: string): GeneratedWorkRecordSections {
    return normalizeRecorderOutput(parseJsonObjectFromText(text));
}

async function updateSourceFrontMatter(cwd: string, source: WorkRecordSource, updates: Partial<PlanFrontMatter>) {
    await recordPlanWorkRecord(cwd, source, updates.workRecord);
}

async function ensureSourcePlanId(
    cwd: string,
    source: WorkRecordSource,
    expectedAnonymousRevision?: string,
): Promise<WorkRecordSource> {
    if (source.planId) return source;
    if (source.sourceKind === "active") {
        const resource = await ensurePlanIdentity(cwd, source.name, { expectedAnonymousRevision });
        return {
            ...source,
            planId: resource.planId,
            attrs: resource.attrs,
            body: resource.body,
            markdown: resource.markdown,
            children: source.children,
        };
    }
    const attrs = await ensureArchivedPlanIdentity(cwd, source.name, expectedAnonymousRevision);
    return { ...source, planId: attrs.planId || "", attrs };
}

function declaredSupersessionIds(source: WorkRecordSource) {
    const values = source.attrs.supersedes || [];
    const ids = [];
    const seen = new Set();
    for (const value of values) {
        const id = nonEmptyString(value);
        if (!UUID_RE.test(id)) {
            throw new Error(`Plan supersedes contains an invalid Work Record UUID: ${id || "blank"}.`);
        }
        const identity = id.toLowerCase();
        if (seen.has(identity)) continue;
        seen.add(identity);
        ids.push(id);
    }
    return ids;
}

/**
 * Validate against a fresh canonical read. The supersession operation repeats these checks under its lock.
 */
async function validateDeclaredSupersession(cwd: string, successorRecordId: string, predecessorRecordIds: string[]) {
    if (!predecessorRecordIds.length) return [];
    const records = await listWorkRecords(cwd, { createDir: false });
    const byId = new Map(records.map((record) => [record.attrs.recordId.toLowerCase(), record]));
    const canonicalIds = [];
    for (const predecessorRecordId of predecessorRecordIds) {
        const identity = predecessorRecordId.toLowerCase();
        if (identity === successorRecordId.toLowerCase()) throw new Error("A Work Record cannot supersede itself.");
        const predecessor = byId.get(identity);
        if (!predecessor) throw new Error(`Declared predecessor Work Record was not found: ${predecessorRecordId}.`);
        if (
            predecessor.attrs.supersededBy &&
            predecessor.attrs.supersededBy.toLowerCase() !== successorRecordId.toLowerCase()
        ) {
            throw new Error(
                `Work Record ${predecessor.attrs.recordId} is already superseded by ${predecessor.attrs.supersededBy}.`,
            );
        }
        canonicalIds.push(predecessor.attrs.recordId);
    }
    return canonicalIds;
}

/**
 * Recorder proposals must identify canonical Work Records. Superseded records are
 * still valid candidates because the recorded reason supplies their status context.
 */
export async function validateRecorderProposals(
    cwd: string,
    successorRecordId: string,
    candidates: WorkRecordSupersessionCandidate[],
) {
    if (!candidates.length) return [];
    const records = await listWorkRecords(cwd, { createDir: false });
    const byId = new Map(records.map((record) => [record.attrs.recordId.toLowerCase(), record]));
    return candidates.map((candidate) => {
        const identity = candidate.recordId.toLowerCase();
        if (identity === successorRecordId.toLowerCase()) {
            throw new Error("Recorder supersession proposal cannot target the successor Work Record itself.");
        }
        const target = byId.get(identity);
        if (!target) {
            throw new Error(`Recorder supersession proposal Work Record was not found: ${candidate.recordId}.`);
        }
        return { ...candidate, recordId: target.attrs.recordId };
    });
}

function buildRecorderPrompt(source: WorkRecordSource, successorRecordId: string, settledSupersedes: string[]) {
    return JSON.stringify(
        {
            successorRecordId,
            settledSupersedes,
            source: {
                name: source.name,
                path: source.relativePath,
                planId: source.planId,
                scope: source.scope,
                completionMode: source.completionMode,
                closureReason: source.closureReason,
                userVerificationNote: source.attrs.userVerificationNote,
                userVerifiedAt: source.attrs.userVerifiedAt,
                executionReport: source.executionReport,
                attrs: source.attrs,
                planDeviations: aggregatePlanDeviations(source),
                body: source.body,
                children: (source.children || []).map((child) => ({
                    name: child.name,
                    path: child.relativePath,
                    status: child.attrs.status,
                    summary: child.attrs.summary,
                    planDeviations: child.planDeviations || readPlanDeviations(child.attrs.planDeviations),
                })),
            },
        },
        null,
        2,
    );
}

export async function generateRecorderSections(
    cwd: string,
    source: WorkRecordSource,
    options: GenerationOptions,
    successorRecordId: string,
    settledSupersedes: string[] = [],
): Promise<GeneratedWorkRecordSections> {
    const prompt = buildRecorderPrompt(source, successorRecordId, settledSupersedes);
    if (options.runRecorderStep) return normalizeRecorderOutput(await options.runRecorderStep(prompt));
    const { runIsolatedAgentSession } = await import("../session/session.ts");
    return runNativeWorkRecordRecorder({ cwd, prompt, signal: options.signal }, { runIsolatedAgentSession });
}

function prepareGeneratedSections(source: WorkRecordSource, sections: GeneratedWorkRecordSections) {
    const normalized = normalizeRecorderOutput(sections);
    if (source.completionMode === "user_verified") {
        const note =
            nonEmptyString(source.attrs.userVerificationNote)
                .replace(/[\u2500-\u257f]/g, "")
                .replace(/\s+/g, " ")
                .trim() || workRecordRecordingHost.defaultClosureReason;
        const summaryParts = [];
        if (!normalized.summary.includes(USER_VERIFIED_TEXT)) summaryParts.push(`${USER_VERIFIED_TEXT}.`);
        if (!normalized.summary.includes(note)) summaryParts.push(`User verification note: ${note}`);
        return { ...normalized, summary: [...summaryParts, normalized.summary].join(" ").trim() };
    }
    if (source.completionMode === "done_enough" && !normalized.summary.includes(DONE_ENOUGH_TEXT)) {
        return { ...normalized, summary: `${DONE_ENOUGH_TEXT} ${normalized.summary}` };
    }
    if (source.completionMode !== "closed_without_verification") return normalized;
    const reason = source.closureReason || workRecordRecordingHost.defaultClosureReason;
    const summaryParts = [];
    if (!normalized.summary.includes(SKIPPED_VERIFICATION_TEXT)) {
        summaryParts.push(`This work was completed but ${SKIPPED_VERIFICATION_TEXT}.`);
    }
    if (!normalized.summary.includes(reason)) summaryParts.push(`Closure reason: ${reason}`);
    return { ...normalized, summary: [...summaryParts, normalized.summary].join(" ").trim() };
}

export function aggregateWorkRecordTickets(source: WorkRecordSource) {
    if (source.scope === "epic") {
        return dedupeTicketReferencesByUrl(
            source.attrs.tickets,
            ...(source.children || []).sort(compareChildPlansByOrder).map((child) => child.attrs.tickets),
        );
    }
    return dedupeTicketReferencesByUrl(source.attrs.tickets);
}

function aggregatePlanDeviations(source: WorkRecordSource) {
    const own = source.planDeviations || readPlanDeviations(source.attrs.planDeviations);
    if (source.scope !== "epic") return own;
    return [
        ...own,
        ...(source.children || [])
            .sort(compareChildPlansByOrder)
            .flatMap((child) => child.planDeviations || readPlanDeviations(child.attrs.planDeviations)),
    ];
}

/**
 * Plans may require durable, deterministic statements in their Work Record.
 * The recorder can improve prose around them, but it cannot omit this section.
 */
export function extractWorkRecordRequirements(body: string) {
    const lines = String(body || "").split(/\r?\n/);
    const heading = lines.findIndex((line) => line.trim() === "## Work Record Requirements");
    if (heading === -1) return "";
    const collected = [];
    for (const line of lines.slice(heading + 1)) {
        if (/^##\s+/.test(line)) break;
        collected.push(line);
    }
    return collected.join("\n").trim();
}

function buildBody(source: WorkRecordSource, sections: GeneratedWorkRecordSections) {
    const normalized = prepareGeneratedSections(source, sections);
    const lines = [`# ${normalized.title}`, "", "## Summary", "", normalized.summary];
    sections = normalized;
    const deviationText = renderPlanDeviationsForWorkRecord(aggregatePlanDeviations(source));
    if (deviationText) lines.push("", "## Deviations from Plan", "", deviationText);
    if (nonEmptyString(sections.outOfScope)) {
        lines.push("", "## Out of Scope", "", nonEmptyString(sections.outOfScope));
    }
    if (nonEmptyString(sections.futurePlanningNotes)) {
        lines.push("", "## Future Planning Notes", "", nonEmptyString(sections.futurePlanningNotes));
    }
    const requiredNotes = extractWorkRecordRequirements(source.body);
    if (requiredNotes) lines.push("", "## Required Record Notes", "", requiredNotes);
    return lines.join("\n");
}

async function linkSourceToRecord(cwd: string, source: WorkRecordSource, record: WorkRecordResource, now: Date) {
    await updateSourceFrontMatter(cwd, source, {
        workRecord: {
            status: "generated",
            recordId: record.attrs.recordId,
            path: currentWorkRecordOwner() ? record.path : record.relativePath,
            lastAttemptAt: iso(now),
        },
    });
}

async function bestEffortSyncGeneratedRecord(
    cwd: string,
    record: WorkRecordResource,
    options: WorkRecordGenerationOptions,
) {
    try {
        await workRecordIndex.sync(cwd, record, {
            mnemotecaPort: options.mnemotecaPort,
        });
        return "";
    } catch (error) {
        return `Work Record index sync failed for ${record.attrs.recordId}: ${conciseError(
            error,
        )} Run wld wr index rebuild.`;
    }
}

async function recordGenerationFailure(cwd: string, source: WorkRecordSource, now: Date, error: unknown) {
    try {
        await updateSourceFrontMatter(cwd, source, {
            workRecord: {
                status: "failed",
                lastAttemptAt: iso(now),
                error: conciseError(error),
            },
        });
    } catch {
        // The original generation failure is more useful to callers than a secondary backlink failure.
    }
}

function pendingSupersessionCandidates(record: WorkRecordResource) {
    return record.attrs.supersessionProposal?.candidates || [];
}

export async function generateWorkRecordForSource(
    cwd: string,
    inputSource: WorkRecordSource,
    options: WorkRecordGenerationOptions,
): Promise<WorkRecordGenerationOutcome> {
    const now = options.now ? options.now() : new Date();
    let source = inputSource;
    let reservedRecordId: string | undefined;
    try {
        source = await ensureSourcePlanId(cwd, source);
        source = workRecordRecordingHost.evaluate(source);
        if (source.skipReason) {
            throw new Error(`Source is not eligible for Work Record generation: ${source.skipReason}.`);
        }
        const attemptKey = recordingAttemptKey(source);
        const { retainedId, record: existingRecord } = await workRecordRecordingHost.reconcileExistingRecord(
            cwd,
            source,
            attemptKey,
        );
        let declaredIds = declaredSupersessionIds(source);
        if (existingRecord) {
            let record = existingRecord;
            let indexWarning = "";
            declaredIds = await validateDeclaredSupersession(cwd, record.attrs.recordId, declaredIds);
            if (source.pendingPublication) {
                // Reuse the exact pending artifact after a crash without publishing index effects.
            } else if (declaredIds.length) {
                const applied = await applyWorkRecordSupersession(cwd, {
                    successorRecordId: record.attrs.recordId,
                    predecessorRecordIds: declaredIds,
                    mnemotecaPort: options.mnemotecaPort,
                });
                record =
                    applied.records.find((candidate) => candidate.attrs.recordId === record.attrs.recordId) || record;
                indexWarning = applied.indexWarning || "";
            } else {
                indexWarning = await bestEffortSyncGeneratedRecord(cwd, record, options);
            }
            await linkSourceToRecord(cwd, source, record, now);
            const supersessionProposals = pendingSupersessionCandidates(record);
            return {
                source,
                status: "linked",
                recordId: record.attrs.recordId,
                path: currentWorkRecordOwner() ? record.path : record.relativePath,
                ...(supersessionProposals.length ? { supersessionProposals } : {}),
                ...(indexWarning ? { indexWarning } : {}),
            };
        }

        const creation = source.preparation
            ? await resumePreparedWorkRecordCreation(cwd, source.preparation.attemptId)
            : await beginWorkRecordCreation(cwd, attemptKey, retainedId);
        const { recordId } = creation;
        reservedRecordId = recordId;
        declaredIds = await validateDeclaredSupersession(cwd, recordId, declaredIds);
        const sections = await generateRecorderSections(cwd, source, options, recordId, declaredIds);
        const declaredIdentities = new Set(declaredIds.map((id) => id.toLowerCase()));
        const undeclaredProposals = (sections.supersessionProposals || []).filter(
            (candidate) => !declaredIdentities.has(candidate.recordId.toLowerCase()),
        );
        const supersessionProposals = await validateRecorderProposals(cwd, recordId, undeclaredProposals);

        // A source without a scope or completion mode was rejected above.
        const attrs: Omit<WorkRecordFrontMatter, "recordId"> = {
            kind: "work_record",
            status: source.pendingPublication ? "pending_verification" : "approved",
            scope: source.scope!,
            workKind: source.attrs.workKind,
            origin: "internal",
            completionMode: source.completionMode!,
            createdAt: iso(now),
            ...(aggregateWorkRecordTickets(source) ? { tickets: aggregateWorkRecordTickets(source) } : {}),
            ...(declaredIds.length ? { supersedes: declaredIds } : {}),
            ...(supersessionProposals.length ? { supersessionProposal: { candidates: supersessionProposals } } : {}),
            provenance: {
                sourcePlans: [source.planId],
            },
        };
        const body = buildBody(source, sections);
        const title = body.match(/^#\s+(.+)$/m)?.[1] || recordId;
        const { record, disposition } = await creation.create(attrs, body, {
            fileName: workRecordFiles.fileName(source.preparation?.recordId || title, now),
        });
        let settledRecord = record;
        let indexWarning = "";
        if (source.pendingPublication) {
            // Prepared records are committed with the reviewed candidate; publication approves them.
        } else if (declaredIds.length) {
            try {
                const applied = await applyWorkRecordSupersession(cwd, {
                    successorRecordId: recordId,
                    predecessorRecordIds: declaredIds,
                    mnemotecaPort: options.mnemotecaPort,
                });
                settledRecord = applied.records.find((candidate) => candidate.attrs.recordId === recordId) || record;
                indexWarning = applied.indexWarning || "";
            } catch (error) {
                if (error instanceof WorkRecordSupersessionRollbackError || disposition === "existing") throw error;
                try {
                    await deleteWorkRecord(cwd, record);
                } catch (cleanupError) {
                    throw new Error(
                        `${conciseError(error)} Generated Work Record cleanup also failed: ${conciseError(
                            cleanupError,
                        )}`,
                        { cause: error },
                    );
                }
                throw error;
            }
        } else {
            indexWarning = await bestEffortSyncGeneratedRecord(cwd, settledRecord, options);
        }
        await linkSourceToRecord(cwd, source, settledRecord, now);
        const pending = pendingSupersessionCandidates(settledRecord);
        return {
            source,
            status: disposition === "created" ? "generated" : "linked",
            recordId: settledRecord.attrs.recordId,
            path: currentWorkRecordOwner() ? settledRecord.path : settledRecord.relativePath,
            ...(pending.length ? { supersessionProposals: pending } : {}),
            ...(indexWarning ? { indexWarning } : {}),
        };
    } catch (error) {
        if (error instanceof ValidationHostWait || error instanceof ValidationHostRejected) throw error;
        await recordGenerationFailure(cwd, source, now, error);
        return { source, status: "failed", recordId: reservedRecordId, error: conciseError(error) };
    }
}

type BackfillSelection = Pick<
    WorkRecordBackfillEligible,
    "planName" | "planId" | "anonymousRevision" | "route" | "sourceKind" | "scope" | "completionMode"
>;

/** Recheck the selected Plan before handing it to its recording owner. */
export async function recordBackfillSource(
    cwd: string,
    selection: BackfillSelection,
    options: WorkRecordGenerationOptions,
): Promise<WorkRecordBackfillOutcome> {
    const { planName, route } = selection;
    try {
        if (route === "retry") {
            const { retryWorkRecordForPlan } = await import("./auto-generation.ts");
            const result = await workRecordRecordingHost.withReviewedActiveSource(cwd, selection, () =>
                retryWorkRecordForPlan({ cwd, planName, ...options }),
            );
            return {
                ...result,
                planName,
                status: result.status === "generated" || result.status === "linked" ? result.status : "failed",
                ...(result.status === "skipped" ? { error: result.reason || "Source is not eligible." } : {}),
            };
        }
        const { status, recordId, path, error, indexWarning, supersessionProposals } =
            await workRecordRecordingHost.withLegacyBackfillSource(cwd, selection, async (source) =>
                generateWorkRecordForSource(
                    cwd,
                    await ensureSourcePlanId(cwd, source, selection.anonymousRevision),
                    options,
                ),
            );
        return { planName, status, recordId, path, error, indexWarning, supersessionProposals };
    } catch (error) {
        if (error instanceof ValidationHostWait || error instanceof ValidationHostRejected) throw error;
        return { planName, status: "failed", error: conciseError(error) };
    }
}

export async function runWorkRecordBackfill(
    cwd: string,
    options: WorkRecordGenerationOptions,
    reviewed?: readonly WorkRecordBackfillEligible[],
): Promise<BackfillResult> {
    const current = await checkoutWorkRecords.previewBackfill(cwd);
    const outcomes: WorkRecordBackfillOutcome[] = [];
    for (const row of reviewed ?? current.eligible) {
        const eligible = current.eligible.find(
            ({ planName, sourceKind }) => planName === row.planName && sourceKind === row.sourceKind,
        );
        if (
            eligible &&
            eligible.planId === row.planId &&
            eligible.anonymousRevision === row.anonymousRevision &&
            eligible.route === row.route &&
            eligible.scope === row.scope &&
            eligible.completionMode === row.completionMode
        ) {
            outcomes.push(await recordBackfillSource(cwd, eligible, options));
            continue;
        }
        const skipped = current.skipped.find(
            ({ planName, sourceKind, planId }) =>
                planName === row.planName && sourceKind === row.sourceKind && planId === row.planId,
        );
        outcomes.push({
            planName: row.planName,
            status: "failed",
            error: skipped
                ? `The reviewed Plan is no longer eligible for backfill: ${skipped.reason}.`
                : "The reviewed backfill Plan changed. Review the current preview before recording.",
        });
    }
    return { ...current, outcomes };
}
