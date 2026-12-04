import { createHash } from "node:crypto";
import { withLocalProjectAction, readLocalHomeStore } from "./local-plan-owner.ts";
import {
    workRecordFiles,
    requireOwnedWorkRecordFiles,
    type WorkRecordLocation,
    type WorkRecordLocations,
    type ListWorkRecordsOptions,
    type WorkRecordCreation,
    type WriteWorkRecordOptions,
    ownedWorkRecordFiles,
} from "./work-record-files.ts";
import type { WorkRecordFrontMatter, WorkRecordResource } from "./work-records.ts";
import { basename } from "node:path";
import { listManagedWorkRecords } from "./managed-work-records.ts";
import { managedPersonalStoreActive, managedPlanStoreActive } from "./managed-project-connection.ts";
import { requestWorkspaceSearchRefresh } from "@runwield/resources/workspace-search-refresh";

function localFiles(cwd: string) {
    return ownedWorkRecordFiles() ?? workRecordFiles.forCheckout(cwd);
}

async function readLocalWorkRecord(cwd: string, fileName: string): Promise<WorkRecordResource> {
    const owned = ownedWorkRecordFiles();
    if (owned) return await owned.read(fileName);
    return await readLocalHomeStore(
        cwd,
        () => localFiles(cwd).read(fileName),
        () => {
            throw new Error(`Work Record not found: ${fileName}`);
        },
    );
}

export async function listLocalWorkRecords(
    cwd: string,
    options: ListWorkRecordsOptions = {},
): Promise<WorkRecordResource[]> {
    const owned = ownedWorkRecordFiles();
    if (owned) return await owned.list(options);
    return await readLocalHomeStore(
        cwd,
        () => localFiles(cwd).list({ createDir: false }),
        () => [],
    );
}

export async function findWorkRecordById(cwd: string, recordId: string): Promise<WorkRecordResource | null> {
    const identity = String(recordId).toLowerCase();
    const records = await listWorkRecords(cwd, { createDir: false });
    return records.find((record) => record.attrs.recordId.toLowerCase() === identity) || null;
}

export async function readWorkRecordCreation(cwd: string, attemptId: string): Promise<string | null> {
    return await withLocalProjectAction(cwd, () => localFiles(cwd).readRecordingCreation(attemptId));
}

export async function beginWorkRecordCreation(
    cwd: string,
    attemptId: string,
    expectedRecordId?: string,
): Promise<WorkRecordCreation> {
    const creation = await withLocalProjectAction(cwd, async () => {
        const files = localFiles(cwd);
        if (expectedRecordId) await files.reserveRecordingIdentity(attemptId, expectedRecordId);
        return await files.beginRecordingCreation(attemptId);
    });
    return withSearchRefresh(cwd, creation);
}

export async function resumePreparedWorkRecordCreation(cwd: string, attemptId: string): Promise<WorkRecordCreation> {
    const creation = await withLocalProjectAction(cwd, () => {
        const owned = ownedWorkRecordFiles();
        if (!owned) throw new Error("Recording preparation requires explicit personal-store admission.");
        return owned.resumePreparedRecordingCreation(attemptId);
    });
    return withSearchRefresh(cwd, creation);
}

function withSearchRefresh(cwd: string, creation: WorkRecordCreation): WorkRecordCreation {
    return {
        recordId: creation.recordId,
        create: (attrs, body, options) =>
            withLocalProjectAction(cwd, async () => {
                const record = await creation.create(attrs, body, options);
                await requestWorkspaceSearchRefresh(cwd);
                return record;
            }),
    };
}

export async function restoreWorkRecordDocument(
    cwd: string,
    attrs: WorkRecordFrontMatter,
    body: string,
    options: WriteWorkRecordOptions = {},
): Promise<WorkRecordResource> {
    return await withLocalProjectAction(cwd, () =>
        withLocalWorkRecordMutation(cwd, async () => {
            const record = await localFiles(cwd).restoreRecord(attrs, body, options);
            await requestWorkspaceSearchRefresh(cwd);
            return record;
        }),
    );
}

/** Serialize preparation settlement with other writers in the selected native record store. */
export async function withLocalWorkRecordMutation<T>(cwd: string, run: () => Promise<T>): Promise<T> {
    if (managedPlanStoreActive()) throw new Error("Work Record writes require the managed personal owner.");
    return await withLocalProjectAction(cwd, () => localFiles(cwd).mutate(run));
}

export async function replaceWorkRecord(
    cwd: string,
    current: WorkRecordResource,
    markdown: string,
): Promise<WorkRecordResource> {
    return await withLocalProjectAction(cwd, () =>
        withLocalWorkRecordMutation(cwd, async () => {
            const record = await localFiles(cwd).replace(current, markdown);
            await requestWorkspaceSearchRefresh(cwd);
            return record;
        }),
    );
}

export async function deleteWorkRecord(cwd: string, current: WorkRecordResource): Promise<void> {
    await withLocalProjectAction(cwd, () =>
        withLocalWorkRecordMutation(cwd, async () => {
            await localFiles(cwd).delete(current);
            await requestWorkspaceSearchRefresh(cwd);
        }),
    );
}

/** Canonical record retrieval uses the same personal owner as Plans. */
export async function listWorkRecords(cwd: string, options: ListWorkRecordsOptions = {}) {
    return managedPersonalStoreActive() ? await listManagedWorkRecords(cwd) : await listLocalWorkRecords(cwd, options);
}
export async function readWorkRecord(cwd: string, fileName: string): Promise<WorkRecordResource> {
    if (!managedPersonalStoreActive()) return await readLocalWorkRecord(cwd, fileName);
    if (basename(fileName) !== fileName || !fileName.endsWith(".md"))
        throw new Error("Work Record requires a flat Markdown filename.");
    const record = (await listWorkRecords(cwd)).find((entry) => basename(entry.path) === fileName);
    if (!record) throw new Error(`Work Record not found: ${fileName}`);
    return record;
}

export function workRecordDigest(markdown: string): string {
    return createHash("sha256").update(markdown).digest("hex");
}
export async function readWorkRecordLocations(recordId: string): Promise<WorkRecordLocations | null> {
    return await requireOwnedWorkRecordFiles().readLocations(recordId);
}

export async function retainWorkRecordLocation(recordId: string, location: WorkRecordLocation): Promise<void> {
    await requireOwnedWorkRecordFiles().retainLocation(recordId, location);
}

/** Called under the record mutation lock after pruning the canonical identity. */
export async function forgetWorkRecordLocations(recordId: string) {
    await requireOwnedWorkRecordFiles().forgetLocations(recordId);
}
