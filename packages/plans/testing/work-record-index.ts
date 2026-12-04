import {
    findIndexedDocumentIdsByRecordId,
    getWorkRecordIndexCollectionName,
    runMnemotecaWorkRecordCommand,
    type WorkRecordIndexOptions,
} from "../work-records/index-storage.ts";

async function exportTo(cwd: string, path: string, options: WorkRecordIndexOptions): Promise<void> {
    const collection = await getWorkRecordIndexCollectionName(cwd);
    await runMnemotecaWorkRecordCommand(
        cwd,
        ["export", "--name", collection, "--no-embeddings", "--output", path],
        options,
    );
}

/** Read derived index evidence in isolated tests without triggering search bootstrap. */
export const inspectWorkRecordIndex = {
    /** Identify the selected namespace. */
    collectionName: getWorkRecordIndexCollectionName,
    /** Read the existing numeric locators for one canonical ID. */
    documentIds: findIndexedDocumentIdsByRecordId,
    /** Write an export for inspecting the indexed text. */
    exportTo,
} as const;
