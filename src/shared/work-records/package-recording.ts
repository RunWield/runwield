import { readPreparedPackageRecord, reservePreparedPackageRecord } from "@runwield/plans/prepared-work-record";
import { normalizeRecorderOutput, recordingCheckpoint } from "@runwield/plans/work-records";
/** Durable Recorder acceptance and canonical settlement for one admitted delivery attempt. */
import { basename } from "node:path";
import { requireOwnedWorkRecordFiles } from "@runwield/plans/work-record-files";
import { findWorkRecordById } from "@runwield/plans/work-record-store";
import { generateRecorderSections, generateWorkRecordForSource, validateRecorderProposals } from "./generation.ts";

type Source = import("@runwield/plans/work-records").WorkRecordSource;
type Options = import("./generation.ts").WorkRecordGenerationOptions;
/** Acceptance is retained before canonical persistence; retries keep the identity, date and sections. */
export async function generatePreparedPackageRecord(cwd: string, source: Source, attemptId: string, options: Options) {
    const prepared = source.preparation
        ? await readPreparedPackageRecord(attemptId)
        : await reservePreparedPackageRecord(attemptId, recordingCheckpoint(source)?.hostRecorder);
    if (
        !prepared ||
        (source.preparation &&
            (source.preparation.attemptId !== attemptId || source.preparation.recordId !== prepared.recordId))
    )
        throw new Error("Retained Work Record preparation does not match this recording attempt.");
    const result = await generateWorkRecordForSource(
        cwd,
        { ...source, preparation: { attemptId: prepared.attemptId, recordId: prepared.recordId } },
        {
            ...options,
            now: () => new Date(prepared.createdAt),
            runRecorderStep: async (prompt: string) => {
                if (prepared.sections) return normalizeRecorderOutput(prepared.sections);
                const request: { settledSupersedes: string[] } = JSON.parse(prompt);
                const sections = await generateRecorderSections(
                    cwd,
                    source,
                    options,
                    prepared.recordId,
                    request.settledSupersedes,
                );
                await validateRecorderProposals(
                    cwd,
                    prepared.recordId,
                    (sections.supersessionProposals || []).filter(
                        (candidate) => !request.settledSupersedes.includes(candidate.recordId),
                    ),
                );
                prepared.sections = sections;
                await requireOwnedWorkRecordFiles().writePreparation(prepared);
                return sections;
            },
        },
    );
    if (result.status === "generated" || result.status === "linked") {
        const record = await findWorkRecordById(cwd, prepared.recordId);
        if (!record) throw new Error("Prepared canonical Work Record is missing.");
        if (!prepared.record) {
            prepared.record = {
                kind: "work-record",
                path: `docs/work-records/${basename(record.path)}`,
                text: record.markdown,
            };
            await requireOwnedWorkRecordFiles().writePreparation(prepared);
        }
    }
    return result;
}
