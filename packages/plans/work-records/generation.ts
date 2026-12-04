import { basename } from "node:path";
import { isPlanId } from "@runwield/plan-storage-format";
import { checkoutPlanDocuments } from "../checkout-plan-documents.ts";
import { ensurePlanIdentity } from "../checkout-plan-identity.ts";
import {
    compareChildPlansByOrder,
    dedupeTicketReferencesByUrl,
    readPlanDeviations,
    renderPlanDeviationsForWorkRecord,
} from "../format.ts";
import { workRecordIndex } from "../work-record-index.ts";
import { currentWorkRecordOwner, requireOwnedWorkRecordFiles, workRecordFiles } from "../work-record-files.ts";
import { getLocalWorkRecordIndexProcess } from "./local-index-process.ts";
import {
    beginWorkRecordCreation,
    deleteWorkRecord,
    listWorkRecords,
    readWorkRecordCreation,
    replaceWorkRecord,
    resumePreparedWorkRecordCreation,
} from "../work-record-store.ts";
import {
    applyWorkRecordSupersession,
    projectFreshCanonicalRecords,
    writeWorkRecordSupersession,
    WorkRecordSupersessionRollbackError,
} from "../work-record-supersession.ts";
import {
    documents,
    isWorkRecordId,
    type WorkRecordFrontMatter,
    type WorkRecordResource,
    type WorkRecordSupersessionCandidate,
    type GeneratedWorkRecordSections,
} from "./documents.ts";
import {
    DEFAULT_CLOSURE_REASON,
    evaluateWorkRecordSource,
    findLinkableExistingRecord,
    recordsBySourcePlanId,
    retainedRecordingId,
} from "./eligibility.ts";
import { approveWorkRecord } from "./lifecycle.ts";
import type { PreparedRecordCopy, RecordingPreparation } from "./retained-files.ts";
import { normalizeRecorderOutput } from "./recorder-output.ts";
import { assertRecordingSourceCurrent, replacedCandidateRecordId } from "./recording-authority.ts";
import { ensureArchivedPlanIdentity, recordPlanWorkRecord, withRecordingSourceMutation } from "./recording-backlink.ts";
import type { WorkRecordSource } from "../work-records.ts";
import type { WorkRecordRecorderTask, WorkRecordRecordingOptions } from "./recording.ts";
import { recordingAttemptKey, recordingCheckpoint } from "./sources.ts";

type RecordingSuccess = {
    source: WorkRecordSource;
    status: "generated" | "linked";
    recordId: string;
    path: string;
    indexWarning?: string;
    supersessionProposals?: WorkRecordSupersessionCandidate[];
};

type RecordingFailure = {
    source: WorkRecordSource;
    status: "failed";
    recordId?: string;
    error: string;
};

export type WorkRecordGenerationOutcome = RecordingSuccess | RecordingFailure;

const SKIPPED_VERIFICATION_TEXT = "RunWield Workflow Validation was skipped";
const DONE_ENOUGH_TEXT = "The Epic was closed as done enough.";
const USER_VERIFIED_TEXT = "The user attested verification; RunWield Workflow Validation did not establish this result";

function nonEmptyString(value: string | null | undefined) {
    return typeof value === "string" && value.trim() ? value.trim() : "";
}

export function conciseRecordingError<Value>(value: Value) {
    const message = value instanceof Error ? value.message : String(value || "Unknown Work Record generation failure.");
    const normalized = message.replace(/\s+/g, " ").trim();
    if (value instanceof WorkRecordSupersessionRollbackError) return normalized;
    return normalized.slice(0, 240) || "Unknown Work Record generation failure.";
}

export async function ensureSourcePlanId(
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
            documentRevision: resource.revision,
        };
    }
    const attrs = await ensureArchivedPlanIdentity(cwd, source.name, expectedAnonymousRevision);
    const current = await checkoutPlanDocuments.open(cwd).archived(attrs.planId!, true);
    if (!current || current.name !== source.name) throw new Error("Archived Work Record source changed.");
    return {
        ...source,
        planId: current.attrs.planId!,
        attrs: current.attrs,
        body: current.body,
        markdown: current.markdown,
        documentRevision: current.revision,
    };
}

function declaredSupersessionIds(source: WorkRecordSource) {
    const values = source.attrs.supersedes || [];
    const ids = [];
    const seen = new Set();
    for (const value of values) {
        const id = nonEmptyString(value);
        if (!isWorkRecordId(id)) {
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
async function validateRecorderProposals(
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

function prepareGeneratedSections(source: WorkRecordSource, sections: GeneratedWorkRecordSections) {
    const normalized = normalizeRecorderOutput(sections);
    if (source.completionMode === "user_verified") {
        const note =
            nonEmptyString(source.attrs.userVerificationNote)
                .replace(/[\u2500-\u257f]/g, "")
                .replace(/\s+/g, " ")
                .trim() || DEFAULT_CLOSURE_REASON;
        const summaryParts = [];
        if (!normalized.summary.includes(USER_VERIFIED_TEXT)) summaryParts.push(`${USER_VERIFIED_TEXT}.`);
        if (!normalized.summary.includes(note)) summaryParts.push(`User verification note: ${note}`);
        return { ...normalized, summary: [...summaryParts, normalized.summary].join(" ").trim() };
    }
    if (source.completionMode === "done_enough" && !normalized.summary.includes(DONE_ENOUGH_TEXT)) {
        return { ...normalized, summary: `${DONE_ENOUGH_TEXT} ${normalized.summary}` };
    }
    if (source.completionMode !== "closed_without_verification") return normalized;
    const reason = source.closureReason || DEFAULT_CLOSURE_REASON;
    const summaryParts = [];
    if (!normalized.summary.includes(SKIPPED_VERIFICATION_TEXT)) {
        summaryParts.push(`This work was completed but ${SKIPPED_VERIFICATION_TEXT}.`);
    }
    if (!normalized.summary.includes(reason)) summaryParts.push(`Closure reason: ${reason}`);
    return { ...normalized, summary: [...summaryParts, normalized.summary].join(" ").trim() };
}

function aggregateWorkRecordTickets(source: WorkRecordSource) {
    if (source.scope === "epic") {
        return dedupeTicketReferencesByUrl(
            source.attrs.tickets,
            ...[...(source.children || [])].sort(compareChildPlansByOrder).map((child) => child.attrs.tickets),
        );
    }
    return dedupeTicketReferencesByUrl(source.attrs.tickets);
}

function aggregatePlanDeviations(source: WorkRecordSource) {
    const own = source.planDeviations || readPlanDeviations(source.attrs.planDeviations);
    if (source.scope !== "epic") return own;
    return [
        ...own,
        ...[...(source.children || [])]
            .sort(compareChildPlansByOrder)
            .flatMap((child) => child.planDeviations || readPlanDeviations(child.attrs.planDeviations)),
    ];
}

/**
 * Plans may require durable, deterministic statements in their Work Record.
 * The recorder can improve prose around them, but it cannot omit this section.
 */
function extractWorkRecordRequirements(body: string) {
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

async function validatedSections(
    cwd: string,
    recordId: string,
    declaredSupersedes: readonly string[],
    sections: GeneratedWorkRecordSections,
): Promise<GeneratedWorkRecordSections> {
    const { supersessionProposals, ...body } = normalizeRecorderOutput(sections);
    const declared = new Set(declaredSupersedes.map((id) => id.toLowerCase()));
    const proposals = await validateRecorderProposals(
        cwd,
        recordId,
        (supersessionProposals ?? []).filter(({ recordId }) => !declared.has(recordId.toLowerCase())),
    );
    return { ...body, ...(proposals.length && { supersessionProposals: proposals }) };
}

function recorderTask(
    cwd: string,
    source: WorkRecordSource,
    recordId: string,
    declaredSupersedes: string[],
    executionCwd: string,
    acceptSections: WorkRecordRecorderTask["acceptSections"],
): WorkRecordRecorderTask {
    if (!isPlanId(source.planId) || !source.scope || !source.completionMode)
        throw new Error("The Recorder requires an eligible, identified Plan.");
    return {
        cwd: executionCwd,
        recordId,
        prompt: buildRecorderPrompt(source, recordId, declaredSupersedes),
        declaredSupersedes: Object.freeze([...declaredSupersedes]),
        source: {
            planId: source.planId,
            name: source.name,
            path: source.relativePath,
            childPaths: (source.children || []).map((child) => child.relativePath),
            scope: source.scope,
            completionMode: source.completionMode,
            closureReason: source.closureReason,
            userVerificationNote: source.attrs.userVerificationNote ?? undefined,
            userVerifiedAt: source.attrs.userVerifiedAt ?? undefined,
        },
        acceptSections,
        validateSections: (sections) => validatedSections(cwd, recordId, declaredSupersedes, sections),
    };
}

function requireEligibleSource(source: WorkRecordSource) {
    const evaluated = evaluateWorkRecordSource(source);
    if (evaluated.skipReason)
        throw new Error(`Source is not eligible for Work Record generation: ${evaluated.skipReason}.`);
    return evaluated;
}

/** Validate against the canonical catalog and fence the retained identity before linking. */
async function reconcileExistingRecord(cwd: string, source: WorkRecordSource, attemptKey: string) {
    const retainedId = retainedRecordingId(source);
    const reservedId = source.preparation ? undefined : await readWorkRecordCreation(cwd, attemptKey);
    if (retainedId && reservedId && retainedId.toLowerCase() !== reservedId.toLowerCase())
        throw new Error("The Recorder checkpoint belongs to a different Work Record identity.");
    const recordingId = retainedId ?? reservedId ?? undefined;
    const catalog = await listWorkRecords(cwd, { createDir: false });
    const records = recordsBySourcePlanId(catalog);
    let record = findLinkableExistingRecord(source, records, recordingId);
    if (!record && recordingId && source.preparation && !source.pendingPublication) {
        const preparation = await requireOwnedWorkRecordFiles().readPreparation(source.preparation.attemptId);
        if (preparation?.settled) {
            record = records
                .get(source.planId)
                ?.find(
                    ({ attrs }) =>
                        attrs.recordId.toLowerCase() === recordingId.toLowerCase() &&
                        attrs.origin === "internal" &&
                        attrs.scope === source.scope &&
                        attrs.completionMode === source.completionMode &&
                        (attrs.status === "approved" || attrs.status === "superseded"),
                );
        }
    }
    if (recordingId) {
        const identities = catalog.filter(({ attrs }) => attrs.recordId.toLowerCase() === recordingId.toLowerCase());
        if (
            identities.length > 1 ||
            (identities.length === 1 && (!record || record.attrs.provenance?.sourcePlans?.length !== 1))
        )
            throw new Error("Reserved Work Record identity belongs to a different recording.");
    }
    return { recordingId, record };
}

function recordFields(
    source: WorkRecordSource,
    sections: GeneratedWorkRecordSections,
    declaredIds: string[],
    createdAt: string,
): Omit<WorkRecordFrontMatter, "recordId"> {
    if (!source.scope || !source.completionMode) throw new Error("Missing Work Record completion evidence.");
    const tickets = aggregateWorkRecordTickets(source);
    return {
        kind: "work_record",
        status: source.pendingPublication || source.preparation ? "pending_verification" : "approved",
        scope: source.scope,
        workKind: source.attrs.workKind,
        origin: "internal",
        completionMode: source.completionMode,
        createdAt,
        ...(tickets && { tickets }),
        ...(declaredIds.length && { supersedes: declaredIds }),
        ...(sections.supersessionProposals?.length && {
            supersessionProposal: { candidates: sections.supersessionProposals },
        }),
        provenance: { sourcePlans: [source.planId] },
    };
}

function buildAcceptedRecord(
    source: WorkRecordSource,
    preparation: RecordingPreparation,
    sections: GeneratedWorkRecordSections,
    declaredIds: string[],
): PreparedRecordCopy {
    const attrs = {
        ...recordFields(source, sections, declaredIds, preparation.createdAt),
        recordId: preparation.recordId,
    };
    const body = buildBody(source, sections);
    const title = body.match(/^#\s+(.+)$/m)?.[1] || attrs.recordId;
    return {
        kind: "work-record",
        path: `docs/work-records/${workRecordFiles.fileName(source.preparation?.recordId || title, new Date(attrs.createdAt))}`,
        text: documents.format(attrs, body),
    };
}

function recordSupersedes(attrs: WorkRecordFrontMatter): string[] {
    return [attrs.supersedes ?? []].flat();
}

async function retainPreparedArtifact(source: WorkRecordSource, record: WorkRecordResource, markdown: string) {
    if (!source.preparation) return;
    const files = requireOwnedWorkRecordFiles();
    const preparation = await files.readPreparation(source.preparation.attemptId);
    if (!preparation || preparation.recordId !== record.attrs.recordId)
        throw new Error("Retained Work Record preparation does not match this recording attempt.");
    if (preparation.record) return;
    await files.writePreparation({
        ...preparation,
        record: { kind: "work-record", path: `docs/work-records/${basename(record.path)}`, text: markdown },
    });
}

async function settlePublishedRecord(
    cwd: string,
    source: WorkRecordSource,
    record: WorkRecordResource,
    status: RecordingSuccess["status"],
): Promise<RecordingSuccess> {
    const files = requireOwnedWorkRecordFiles();
    const preparation = await files.readPreparation(source.preparation!.attemptId);
    if (!preparation?.record || preparation.recordId !== record.attrs.recordId)
        throw new Error("The published Work Record has no matching retained preparation.");
    const recordId = record.attrs.recordId;
    const frozen = documents.parse(preparation.record.text);
    const declaredIds = recordSupersedes(frozen.attrs);
    if (!preparation.settled && declaredIds.length) {
        await validateDeclaredSupersession(cwd, recordId, declaredIds);
        const records = await writeWorkRecordSupersession(cwd, {
            successorRecordId: recordId,
            predecessorRecordIds: declaredIds,
        });
        record = records.find((candidate) => candidate.attrs.recordId === recordId)!;
    }
    await recordPlanWorkRecord(cwd, source, {
        status: "generated",
        recordId,
        path: record.relativePath,
        lastAttemptAt: preparation.createdAt,
    });
    if (record.attrs.status === "pending_verification")
        record = await replaceWorkRecord(cwd, record, documents.format(approveWorkRecord(record.attrs), record.body));
    if (!preparation.settled) await files.writePreparation({ ...preparation, settled: true });
    const projection = await projectFreshCanonicalRecords(
        cwd,
        [recordId, ...declaredIds],
        getLocalWorkRecordIndexProcess(),
    );
    return {
        source,
        status,
        recordId,
        path: record.path,
        indexWarning: projection.warning,
        supersessionProposals: record.attrs.supersessionProposal?.candidates,
    };
}

async function settleRecord(
    cwd: string,
    source: WorkRecordSource,
    record: WorkRecordResource,
    declaredIds: string[],
    status: RecordingSuccess["status"],
    createdAt: string,
): Promise<RecordingSuccess> {
    if (source.preparation && !source.pendingPublication)
        return await settlePublishedRecord(cwd, source, record, status);
    let indexWarning: string | undefined;
    if (!source.pendingPublication) {
        const mnemotecaPort = getLocalWorkRecordIndexProcess();
        if (declaredIds.length) {
            try {
                const applied = await applyWorkRecordSupersession(cwd, {
                    successorRecordId: record.attrs.recordId,
                    predecessorRecordIds: declaredIds,
                    mnemotecaPort,
                });
                record =
                    applied.records.find((candidate) => candidate.attrs.recordId === record.attrs.recordId) || record;
                indexWarning = applied.indexWarning;
            } catch (error) {
                if (error instanceof WorkRecordSupersessionRollbackError || status === "linked") throw error;
                try {
                    await deleteWorkRecord(cwd, record);
                } catch (cleanupError) {
                    throw new Error(
                        `${conciseRecordingError(error)} Generated Work Record cleanup also failed: ${conciseRecordingError(cleanupError)}`,
                        { cause: error },
                    );
                }
                throw error;
            }
        } else {
            try {
                await workRecordIndex.sync(cwd, record, { mnemotecaPort });
            } catch (error) {
                indexWarning = `Work Record index sync failed for ${record.attrs.recordId}: ${conciseRecordingError(error)} Run wld wr index rebuild.`;
            }
        }
    }
    const recordId = record.attrs.recordId;
    const path = currentWorkRecordOwner() ? record.path : record.relativePath;
    await recordPlanWorkRecord(
        cwd,
        { ...source, replacedRecordId: replacedCandidateRecordId() },
        {
            status: "generated",
            recordId,
            path: record.relativePath,
            lastAttemptAt: createdAt,
        },
    );
    const supersessionProposals = record.attrs.supersessionProposal?.candidates;
    return {
        source,
        status,
        recordId,
        path,
        ...(supersessionProposals?.length && { supersessionProposals }),
        ...(indexWarning && { indexWarning }),
    };
}

type RecordingPass = RecordingSuccess | { status: "needs_sections"; task: WorkRecordRecorderTask };
type RecorderSubmission = { submitted?: GeneratedWorkRecordSections; failure?: string };

export async function generateWorkRecordForSource(
    cwd: string,
    inputSource: WorkRecordSource,
    options: WorkRecordRecordingOptions,
    executionCwd = cwd,
): Promise<WorkRecordGenerationOutcome> {
    let source = inputSource;
    let reservedRecordId = inputSource.preparation?.recordId;
    let reservedCreatedAt: string | undefined;
    let checked = false;

    async function fail<Value>(error: Value): Promise<RecordingFailure> {
        const message = conciseRecordingError(error);
        if (checked && !options.signal?.aborted) {
            try {
                await withRecordingSourceMutation(cwd, source, async () => {
                    const revision = await assertRecordingSourceCurrent(cwd, source, reservedRecordId);
                    await recordPlanWorkRecord(
                        cwd,
                        { ...source, documentRevision: revision, replacedRecordId: replacedCandidateRecordId() },
                        {
                            status: "failed",
                            lastAttemptAt: reservedCreatedAt ?? new Date().toISOString(),
                            error: message,
                        },
                    );
                });
            } catch {
                // Return the original diagnostic if the owner or its revision changed.
            }
        }
        return { source, status: "failed", recordId: reservedRecordId, error: message };
    }

    async function write({ submitted, failure }: RecorderSubmission): Promise<RecordingPass> {
        return await withRecordingSourceMutation(cwd, source, async () => {
            options.signal?.throwIfAborted();
            const revision = await assertRecordingSourceCurrent(cwd, source, reservedRecordId);
            if (!checked) source = { ...source, documentRevision: revision };
            checked = true;
            const current = { ...source, documentRevision: revision };
            const attemptKey = recordingAttemptKey(source);
            const { recordingId, record: existing } = await reconcileExistingRecord(cwd, current, attemptKey);
            if (existing && !recordingId) {
                const declared = await validateDeclaredSupersession(
                    cwd,
                    existing.attrs.recordId,
                    declaredSupersessionIds(current),
                );
                return await settleRecord(cwd, current, existing, declared, "linked", existing.attrs.createdAt);
            }
            const creation = current.preparation
                ? await resumePreparedWorkRecordCreation(cwd, current.preparation.attemptId)
                : await beginWorkRecordCreation(cwd, attemptKey, recordingId);
            const { recordId, preparation } = creation;
            if (
                (recordingId && recordingId.toLowerCase() !== recordId.toLowerCase()) ||
                (reservedRecordId && reservedRecordId !== recordId)
            )
                throw new Error("Retained Work Record preparation does not match this recording attempt.");
            reservedRecordId = recordId;
            reservedCreatedAt = preparation.createdAt;
            const frozen = preparation.record ?? preparation.acceptedRecord;
            const declared = frozen
                ? recordSupersedes(documents.parse(frozen.text).attrs)
                : declaredSupersessionIds(current);
            if (existing) {
                let markdown = frozen?.text ?? existing.markdown;
                if (!frozen && current.preparation && preparation.sections) {
                    const declaredIds = await validateDeclaredSupersession(cwd, recordId, declared);
                    markdown = buildAcceptedRecord(current, preparation, preparation.sections, declaredIds).text;
                }
                if (
                    existing.attrs.status === "pending_verification" &&
                    ((!frozen && !preparation.sections) || markdown !== existing.markdown)
                )
                    throw new Error("Reserved Work Record identity belongs to a different recording.");
                await retainPreparedArtifact(current, existing, markdown);
                return await settleRecord(cwd, current, existing, declared, "linked", existing.attrs.createdAt);
            }

            const declaredIds = await validateDeclaredSupersession(cwd, recordId, declared);
            async function retainSections(proposed: GeneratedWorkRecordSections) {
                const normalized = await validatedSections(cwd, recordId, declaredIds, proposed);
                return await creation.acceptSections(
                    normalized,
                    buildAcceptedRecord(current, preparation, normalized, declaredIds),
                );
            }

            const proposed = preparation.sections ?? recordingCheckpoint(current)?.hostRecorder?.sections ?? submitted;
            if (!proposed) {
                if (failure !== undefined) throw new Error(failure);
                return {
                    status: "needs_sections",
                    task: recorderTask(cwd, current, recordId, declaredIds, executionCwd, (sections) =>
                        withRecordingSourceMutation(cwd, current, async () => {
                            options.signal?.throwIfAborted();
                            await assertRecordingSourceCurrent(cwd, current, recordId);
                            const saved = await retainSections(sections);
                            if (!saved.acceptedRecord || !saved.sections)
                                throw new Error("The accepted Work Record document is missing.");
                            return saved.sections;
                        }),
                    ),
                };
            }

            const accepted = frozen ?? (await retainSections(proposed)).acceptedRecord;
            if (!accepted) throw new Error("The accepted Work Record document is missing.");
            const { attrs, body } = documents.parse(accepted.text);
            if (
                accepted.kind !== "work-record" ||
                attrs.recordId !== recordId ||
                attrs.createdAt !== preparation.createdAt ||
                attrs.origin !== "internal" ||
                attrs.provenance?.sourcePlans?.length !== 1 ||
                attrs.provenance.sourcePlans[0] !== current.planId
            )
                throw new Error("The accepted Work Record belongs to a different recording.");
            const { record, disposition } = await creation.create(attrs, body, {
                fileName: basename(accepted.path),
                markdown: accepted.text,
            });
            await retainPreparedArtifact(current, record, record.markdown);
            return await settleRecord(
                cwd,
                current,
                record,
                declaredIds,
                disposition === "created" ? "generated" : "linked",
                attrs.createdAt,
            );
        });
    }

    let initial: RecordingPass;
    try {
        source = await ensureSourcePlanId(cwd, source);
        source = requireEligibleSource(source);
        initial = await write({});
        if (initial.status !== "needs_sections") return initial;
    } catch (error) {
        return await fail(error);
    }

    // The external host may suspend the workflow. Its control exceptions must reach Workflow.
    const result = await options.runRecorder(initial.task, options.signal);
    try {
        const saved = await write(
            result.kind === "failed" ? { failure: result.error } : { submitted: result.sections },
        );
        if (saved.status === "needs_sections") throw new Error("Recorder returned no sections.");
        return saved;
    } catch (error) {
        return await fail(error);
    }
}
