import { retainedPublicationCopiesForCheckout } from "./publication-copies.ts";
import {
    pruneWorkRecordIndex,
    rebuildWorkRecordIndex,
    syncWorkRecordToIndex,
    type WorkRecordIndexOptions,
} from "./work-records/index-storage.ts";
import { readWorkRecordById, searchWorkRecordEvidence, searchWorkRecords } from "./work-records/search.ts";

export type { WorkRecordIndexOptions, WorkRecordIndexSyncResult } from "./work-records/index-storage.ts";
export type { WorkRecordReadOptions, WorkRecordSearchOptions } from "./work-records/search.ts";

/** Derive the index and observed Plan classifications from the same confirmed published bytes. */
async function indexPublishedWorkRecords(
    projectRoot: string,
    gitRoot: string,
    commit: string,
    planPaths: string[],
    options: WorkRecordIndexOptions,
    sourcePlanCommit = commit,
): Promise<Map<string, string>> {
    const { planKinds, records } = await retainedPublicationCopiesForCheckout(projectRoot).readWorkRecordIndex(
        gitRoot,
        commit,
        planPaths,
        sourcePlanCommit,
    );
    for (const record of records) await syncWorkRecordToIndex(projectRoot, record, options);
    return planKinds;
}

/** Maintain and query the derived index for an admitted Work Record owner. */
export const workRecordIndex = {
    /** Add or replace the index entry derived from the supplied canonical Work Record. */
    sync: syncWorkRecordToIndex,
    /** Index confirmed Work Record copies and return the associated Plan classifications. */
    syncPublished: indexPublishedWorkRecords,
    /** Rebuild the owner’s derived collection from its canonical catalog. */
    rebuild: rebuildWorkRecordIndex,
    /** Delete index entries for a pruned Work Record and return any repair warning. */
    prune: pruneWorkRecordIndex,
    /** Rank candidates in Mnemoteca and return summaries hydrated from canonical Markdown. */
    search: searchWorkRecords,
    /** Read the canonical document by its stable Work Record ID. */
    read: readWorkRecordById,
    /** Return the current records' canonical Markdown for the selected managed-owner protocol. */
    searchEvidence: searchWorkRecordEvidence,
} as const;
